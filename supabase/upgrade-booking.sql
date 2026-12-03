-- =========================================================
-- Upgrade 2: Online booking + SMS reminders
-- Run AFTER schema.sql (which you already ran once).
-- Paste ALL of this into Supabase > SQL Editor > New query > Run
-- Safe to run more than once. Does NOT delete any data.
-- =========================================================

create extension if not exists pgcrypto;
create extension if not exists btree_gist;   -- needed to stop double bookings

-- 1) Customers: small additions -----------------------------
-- When we last sent the "my card link" SMS (stops people spamming a number).
alter table public.customers add column if not exists card_link_sent_at timestamptz;

-- 2) Appointments ---------------------------------------------
create table if not exists public.appointments (
  id                uuid primary key default gen_random_uuid(),
  customer_id       uuid references public.customers(id) on delete set null,  -- link to the loyalty card
  customer_name     text not null check (char_length(customer_name) between 1 and 80),
  customer_phone    text not null check (customer_phone ~ '^\+[1-9][0-9]{7,14}$'),
  service_name      text not null,
  service_price     int  not null check (service_price >= 0),          -- in kr
  duration_min      int  not null default 30 check (duration_min between 5 and 240),
  appointment_date  date not null,                                     -- Swedish local date
  appointment_time  time not null,                                     -- Swedish local time
  status            text not null default 'confirmed'
                    check (status in ('confirmed', 'completed', 'cancelled')),
  reminder_sent     boolean not null default false,
  completed_at      timestamptz,
  cancelled_at      timestamptz,
  created_at        timestamptz not null default now()
);

-- Two bookings can never overlap (cancelled ones do not count).
-- This works even if two customers press "Boka" at the exact same second.
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'appointments_no_overlap') then
    alter table public.appointments
      add constraint appointments_no_overlap
      exclude using gist (
        tsrange(
          appointment_date + appointment_time,
          appointment_date + appointment_time + duration_min * interval '1 minute',
          '[)'
        ) with &&
      ) where (status <> 'cancelled');
  end if;
end $$;

create index if not exists appointments_day_idx      on public.appointments (appointment_date, appointment_time);
create index if not exists appointments_phone_idx    on public.appointments (customer_phone);
create index if not exists appointments_customer_idx on public.appointments (customer_id);
create index if not exists appointments_reminder_idx on public.appointments (appointment_date)
  where status = 'confirmed' and reminder_sent = false;

alter table public.appointments enable row level security;   -- no policies = browsers can't read it

-- 3) Book a time (atomic) -------------------------------------
-- * New phone number  -> new customer with 0 stamps.
-- * Known phone number -> uses the existing card (stamps are kept).
-- * Max 3 upcoming bookings per number (stops spam).
-- Returns: { appointment_id, customer_id, points, is_new }
create or replace function public.book_appointment(
  p_name           text,
  p_phone          text,
  p_lang           text,
  p_service_name   text,
  p_service_price  int,
  p_duration_min   int,
  p_date           date,
  p_time           time,
  p_marketing      boolean,
  p_reminder_sent  boolean
)
returns json
language plpgsql
security definer
set search_path = public
as $$
declare
  c        public.customers;
  is_new   boolean := false;
  upcoming int;
  appt_id  uuid;
begin
  -- find or create the loyalty card for this phone number
  select * into c from public.customers where phone = p_phone for update;

  if not found then
    insert into public.customers (first_name, phone, lang, points, total_visits, sms_consent, consent_at)
    values (left(split_part(trim(p_name), ' ', 1), 50), p_phone,
            case when p_lang in ('sv','en','ar') then p_lang else 'sv' end,
            0, 0, p_marketing, case when p_marketing then now() end)
    on conflict (phone) do nothing
    returning * into c;

    if c.id is null then  -- someone else created it a millisecond ago
      select * into c from public.customers where phone = p_phone for update;
    else
      is_new := true;
    end if;
  elsif p_marketing and not c.sms_consent then
    -- existing customer ticked the offers box -> (re)subscribe
    update public.customers
       set sms_consent = true, consent_at = now(), unsubscribed_at = null
     where id = c.id
    returning * into c;
  end if;

  select count(*) into upcoming
    from public.appointments
   where customer_phone = p_phone
     and status = 'confirmed'
     and appointment_date >= (now() at time zone 'Europe/Stockholm')::date;
  if upcoming >= 3 then
    raise exception 'too_many_bookings' using errcode = 'P0001';
  end if;

  insert into public.appointments
    (customer_id, customer_name, customer_phone, service_name, service_price,
     duration_min, appointment_date, appointment_time, reminder_sent)
  values
    (c.id, trim(p_name), p_phone, p_service_name, p_service_price,
     p_duration_min, p_date, p_time, coalesce(p_reminder_sent, false))
  returning id into appt_id;     -- error 23P01 = time already taken

  return json_build_object(
    'appointment_id', appt_id,
    'customer_id',    c.id,
    'points',         c.points,
    'is_new',         is_new
  );
end $$;

-- 4) "Klar & +1 stämpel" (atomic) ------------------------------
-- Marks the booking completed and gives +1 stamp (max 5).
-- Returns { appointment, customer, stamped } or null if it was not 'confirmed' (or is in the future).
create or replace function public.complete_appointment(p_appointment_id uuid)
returns json
language plpgsql
security definer
set search_path = public
as $$
declare
  a       public.appointments;
  c       public.customers;
  stamped boolean := false;
begin
  update public.appointments
     set status = 'completed', completed_at = now()
   where id = p_appointment_id and status = 'confirmed'
     and appointment_date <= (now() at time zone 'Europe/Stockholm')::date  -- not future bookings
  returning * into a;
  if not found then
    return null;
  end if;

  -- old bookings without a link: find the card by phone
  if a.customer_id is null then
    select id into a.customer_id from public.customers where phone = a.customer_phone;
    if a.customer_id is not null then
      update public.appointments set customer_id = a.customer_id where id = a.id;
    end if;
  end if;

  if a.customer_id is not null then
    update public.customers
       set points        = least(points + 1, 5),
           total_visits  = total_visits + 1,
           last_visit_at = now()
     where id = a.customer_id and points < 5
    returning * into c;
    stamped := found;
    if not stamped then
      select * into c from public.customers where id = a.customer_id;  -- card already full (5/5)
    end if;
  end if;

  return json_build_object('appointment', row_to_json(a), 'customer', row_to_json(c), 'stamped', stamped);
end $$;

-- 5) Security ---------------------------------------------------
revoke all on function public.book_appointment(text,text,text,text,int,int,date,time,boolean,boolean) from public, anon, authenticated;
revoke all on function public.complete_appointment(uuid) from public, anon, authenticated;
grant execute on function public.book_appointment(text,text,text,text,int,int,date,time,boolean,boolean) to service_role;
grant execute on function public.complete_appointment(uuid) to service_role;
grant all on table public.appointments to service_role;
