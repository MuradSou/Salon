-- =========================================================
-- Upgrade 3: 40-min schedule, closed days, drop-ins, Swish,
--            customer cancel/reschedule link, no-show fee,
--            Bokadirekt clicks, founder report
-- Run AFTER schema.sql and upgrade-booking.sql.
-- Paste ALL of this into Supabase > SQL Editor > New query > Run
-- Safe to run more than once. Does NOT delete any data.
-- =========================================================

create extension if not exists pgcrypto;
create extension if not exists btree_gist;

-- 1) Appointments: new columns ---------------------------------
alter table public.appointments add column if not exists payment_method  text not null default 'salon';
alter table public.appointments add column if not exists payment_status  text not null default 'pay_at_salon';
alter table public.appointments add column if not exists paid_at         timestamptz;
-- secret part of the customer's "manage my booking" link: /b/<manage_token>
alter table public.appointments add column if not exists manage_token    uuid not null default gen_random_uuid();
-- short code shown to the customer and used as Swish reference, e.g. "7KQ2XD"
alter table public.appointments add column if not exists booking_code    text not null
  default upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 6));
alter table public.appointments add column if not exists cancelled_by    text;          -- 'customer' | 'admin'
alter table public.appointments add column if not exists no_show_fee     int;           -- kr, 50 % of the price
alter table public.appointments add column if not exists no_show_fee_paid boolean not null default false;
alter table public.appointments add column if not exists rescheduled_at  timestamptz;

create unique index if not exists appointments_manage_token_idx on public.appointments (manage_token);

-- allowed values
alter table public.appointments drop constraint if exists appointments_status_check;
alter table public.appointments add constraint appointments_status_check
  check (status in ('confirmed', 'completed', 'cancelled', 'no_show'));

alter table public.appointments drop constraint if exists appointments_payment_method_check;
alter table public.appointments add constraint appointments_payment_method_check
  check (payment_method in ('swish', 'salon'));

-- pay_at_salon   = customer pays in the salon
-- swish_awaiting = chose Swish but has not pressed "Jag har betalat" yet
-- swish_pending  = pressed "Jag har betalat" -> barber must check the Swish app
-- paid           = barber confirmed the money arrived
alter table public.appointments drop constraint if exists appointments_payment_status_check;
alter table public.appointments add constraint appointments_payment_status_check
  check (payment_status in ('pay_at_salon', 'swish_awaiting', 'swish_pending', 'paid'));

-- 2) Closed days (🔒) ----------------------------------------------
create table if not exists public.closed_days (
  day         date primary key,
  note        text,
  created_at  timestamptz not null default now()
);
alter table public.closed_days enable row level security;

-- 3) Drop-ins and blocked times --------------------------------
-- kind 'dropin'  = walk-in customer in the chair (green "Upptagen")
-- kind 'blocked' = barber switched the time off (break, errand...)
create table if not exists public.slot_blocks (
  day         date not null,
  slot_time   time not null,
  kind        text not null check (kind in ('dropin', 'blocked')),
  created_at  timestamptz not null default now(),
  primary key (day, slot_time)
);
alter table public.slot_blocks enable row level security;

-- 4) Bokadirekt click log -----------------------------------------
create table if not exists public.bokadirekt_clicks (
  id          bigint generated always as identity primary key,
  sms_sent    boolean not null default false,
  created_at  timestamptz not null default now()
);
create index if not exists bokadirekt_clicks_created_idx on public.bokadirekt_clicks (created_at desc);
alter table public.bokadirekt_clicks enable row level security;

grant all on table public.closed_days, public.slot_blocks, public.bokadirekt_clicks to service_role;

-- 5) Helper: is this time free of closures / blocks? --------------
create or replace function public.slot_problem(p_date date, p_time time, p_duration_min int)
returns text
language sql
stable
set search_path = public
as $$
  select case
    when exists (select 1 from public.closed_days where day = p_date) then 'day_closed'
    when exists (
      select 1 from public.slot_blocks b
       where b.day = p_date
         and b.slot_time <  p_time + p_duration_min * interval '1 minute'
         and b.slot_time + interval '40 minutes' > p_time
    ) then 'slot_blocked'
    else null
  end
$$;

-- 6) Book a time (replaces the version from upgrade 2) --------------
drop function if exists public.book_appointment(text,text,text,text,int,int,date,time,boolean,boolean);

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
  p_reminder_sent  boolean,
  p_payment_method text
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
  problem  text;
  a        public.appointments;
begin
  problem := public.slot_problem(p_date, p_time, p_duration_min);
  if problem is not null then
    raise exception '%', problem using errcode = 'P0001';
  end if;

  select * into c from public.customers where phone = p_phone for update;
  if not found then
    insert into public.customers (first_name, phone, lang, points, total_visits, sms_consent, consent_at)
    values (left(split_part(trim(p_name), ' ', 1), 50), p_phone,
            case when p_lang in ('sv','en','ar') then p_lang else 'sv' end,
            0, 0, p_marketing, case when p_marketing then now() end)
    on conflict (phone) do nothing
    returning * into c;
    if c.id is null then
      select * into c from public.customers where phone = p_phone for update;
    else
      is_new := true;
    end if;
  elsif p_marketing and not c.sms_consent then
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
     duration_min, appointment_date, appointment_time, reminder_sent,
     payment_method, payment_status)
  values
    (c.id, trim(p_name), p_phone, p_service_name, p_service_price,
     p_duration_min, p_date, p_time, coalesce(p_reminder_sent, false),
     case when p_payment_method = 'swish' then 'swish' else 'salon' end,
     case when p_payment_method = 'swish' then 'swish_awaiting' else 'pay_at_salon' end)
  returning * into a;            -- error 23P01 = time already taken

  return json_build_object(
    'appointment_id', a.id,
    'manage_token',   a.manage_token,
    'booking_code',   a.booking_code,
    'customer_id',    c.id,
    'points',         c.points,
    'is_new',         is_new
  );
end $$;

-- 7) Customer: move own booking (only more than 24 h before) --------
create or replace function public.reschedule_appointment(
  p_token uuid, p_date date, p_time time, p_reminder_sent boolean
)
returns json
language plpgsql
security definer
set search_path = public
as $$
declare
  a       public.appointments;
  problem text;
begin
  select * into a from public.appointments where manage_token = p_token for update;
  if not found or a.status <> 'confirmed' then
    raise exception 'not_active' using errcode = 'P0001';
  end if;
  if (a.appointment_date + a.appointment_time) <= (now() at time zone 'Europe/Stockholm') + interval '24 hours' then
    raise exception 'too_late' using errcode = 'P0001';
  end if;
  problem := public.slot_problem(p_date, p_time, a.duration_min);
  if problem is not null then
    raise exception '%', problem using errcode = 'P0001';
  end if;

  update public.appointments
     set appointment_date = p_date,
         appointment_time = p_time,
         reminder_sent    = coalesce(p_reminder_sent, false),
         rescheduled_at   = now()
   where id = a.id
  returning * into a;            -- error 23P01 = new time already taken

  return row_to_json(a);
end $$;

-- 8) Customer: cancel own booking (only more than 24 h before) ------
create or replace function public.cancel_by_token(p_token uuid)
returns json
language plpgsql
security definer
set search_path = public
as $$
declare
  a public.appointments;
begin
  select * into a from public.appointments where manage_token = p_token for update;
  if not found or a.status <> 'confirmed' then
    raise exception 'not_active' using errcode = 'P0001';
  end if;
  if (a.appointment_date + a.appointment_time) <= (now() at time zone 'Europe/Stockholm') + interval '24 hours' then
    raise exception 'too_late' using errcode = 'P0001';
  end if;
  update public.appointments
     set status = 'cancelled', cancelled_at = now(), cancelled_by = 'customer'
   where id = a.id
  returning * into a;
  return row_to_json(a);
end $$;

-- 9) Barber: "Ej dykt upp" (no-show) -> 50 % fee ---------------------
create or replace function public.mark_no_show(p_appointment_id uuid)
returns json
language plpgsql
security definer
set search_path = public
as $$
declare
  a public.appointments;
begin
  update public.appointments
     set status       = 'no_show',
         cancelled_at = now(),
         cancelled_by = 'admin',
         -- already paid with Swish (verified) -> no extra fee
         no_show_fee  = case when payment_status = 'paid' then 0 else round(service_price * 0.5) end
   where id = p_appointment_id
     and status = 'confirmed'
     and (appointment_date + appointment_time) <= (now() at time zone 'Europe/Stockholm')  -- the time has started
  returning * into a;
  if not found then
    return null;
  end if;
  return row_to_json(a);
end $$;

-- 10) Barber: drop-in / block a time (only if no booking is there) ---
create or replace function public.set_slot_block(p_date date, p_time time, p_kind text)
returns json
language plpgsql
security definer
set search_path = public
as $$
begin
  if exists (
    select 1 from public.appointments
     where appointment_date = p_date
       and status in ('confirmed', 'completed')
       and appointment_time < p_time + interval '40 minutes'
       and appointment_time + duration_min * interval '1 minute' > p_time
  ) then
    raise exception 'slot_booked' using errcode = 'P0001';
  end if;
  insert into public.slot_blocks (day, slot_time, kind) values (p_date, p_time, p_kind)
  on conflict (day, slot_time) do update set kind = excluded.kind;
  return json_build_object('day', p_date, 'slot_time', p_time, 'kind', p_kind);
end $$;

-- 11) "Klar & +1 stämpel" also marks salon payments as paid ----------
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
     set status = 'completed', completed_at = now(),
         payment_status = case when payment_status = 'pay_at_salon' then 'paid' else payment_status end,
         paid_at = case when payment_status = 'pay_at_salon' then now() else paid_at end
   where id = p_appointment_id and status = 'confirmed'
     and appointment_date <= (now() at time zone 'Europe/Stockholm')::date
  returning * into a;
  if not found then
    return null;
  end if;

  if a.customer_id is null then
    select id into a.customer_id from public.customers where phone = a.customer_phone;
    if a.customer_id is not null then
      update public.appointments set customer_id = a.customer_id where id = a.id;
    end if;
  end if;

  if a.customer_id is not null then
    update public.customers
       set points = least(points + 1, 5), total_visits = total_visits + 1, last_visit_at = now()
     where id = a.customer_id and points < 5
    returning * into c;
    stamped := found;
    if not stamped then
      select * into c from public.customers where id = a.customer_id;
    end if;
  end if;

  return json_build_object('appointment', row_to_json(a), 'customer', row_to_json(c), 'stamped', stamped);
end $$;

-- 12) Founder report: completed website bookings per day --------------
create or replace function public.founder_report(p_from date, p_to date)
returns json
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(json_agg(r order by r.day), '[]'::json)
    from (
      select appointment_date as day,
             count(*)::int                 as bookings,
             coalesce(sum(service_price), 0)::int as revenue
        from public.appointments
       where status = 'completed'
         and appointment_date between p_from and p_to
       group by appointment_date
    ) r
$$;

-- 13) Security --------------------------------------------------------
revoke all on function public.slot_problem(date,time,int) from public, anon, authenticated;
revoke all on function public.book_appointment(text,text,text,text,int,int,date,time,boolean,boolean,text) from public, anon, authenticated;
revoke all on function public.reschedule_appointment(uuid,date,time,boolean) from public, anon, authenticated;
revoke all on function public.cancel_by_token(uuid) from public, anon, authenticated;
revoke all on function public.mark_no_show(uuid) from public, anon, authenticated;
revoke all on function public.set_slot_block(date,time,text) from public, anon, authenticated;
revoke all on function public.complete_appointment(uuid) from public, anon, authenticated;
revoke all on function public.founder_report(date,date) from public, anon, authenticated;

grant execute on function public.slot_problem(date,time,int) to service_role;
grant execute on function public.book_appointment(text,text,text,text,int,int,date,time,boolean,boolean,text) to service_role;
grant execute on function public.reschedule_appointment(uuid,date,time,boolean) to service_role;
grant execute on function public.cancel_by_token(uuid) to service_role;
grant execute on function public.mark_no_show(uuid) to service_role;
grant execute on function public.set_slot_block(date,time,text) to service_role;
grant execute on function public.complete_appointment(uuid) to service_role;
grant execute on function public.founder_report(date,date) to service_role;
