-- =========================================================
-- Upgrade 5: Swish 10-min hold + admin approval + reminder,
--            auto-cancel of unpaid Swish bookings, short booking links
-- Run AFTER upgrade-v4.sql.
-- Paste ALL of this into Supabase > SQL Editor > New query > Run
-- Safe to run more than once. Does NOT delete any data.
-- After this, do NOT run upgrade-v3.sql again (it would bring back the old payment names).
-- =========================================================

create extension if not exists pgcrypto;

-- 1) New payment states ------------------------------------------------
-- pay_at_salon         = customer pays in the salon
-- pending_payment      = chose Swish, time is held 10 min until "Jag har betalat"
-- awaiting_admin_swish = pressed "Jag har betalat" -> barber presses "Godkänn Swish"
-- paid                 = paid (approved by the barber, or paid in the salon)
-- expired              = never pressed "Jag har betalat" within 10 min -> time released
alter table public.appointments drop constraint if exists appointments_payment_status_check;
update public.appointments set payment_status = 'pending_payment'      where payment_status = 'swish_awaiting';
update public.appointments set payment_status = 'awaiting_admin_swish' where payment_status = 'swish_pending';
alter table public.appointments add constraint appointments_payment_status_check
  check (payment_status in ('pay_at_salon', 'pending_payment', 'awaiting_admin_swish', 'paid', 'expired'));

alter table public.appointments add column if not exists hold_until               timestamptz;
alter table public.appointments add column if not exists payment_reminder_sent_at timestamptz;

-- 2) Short link code: /b/k3m9xq instead of a 36-character id -------------
-- 6 characters, no look-alikes (no 0/o, 1/l/i)
create or replace function public.new_short_code()
returns text
language plpgsql
volatile
set search_path = public
as $$
declare
  alphabet constant text := 'abcdefghjkmnpqrstuvwxyz23456789';
  code text;
  bytes bytea;
begin
  loop
    bytes := gen_random_bytes(6);
    code := '';
    for i in 0..5 loop
      code := code || substr(alphabet, 1 + (get_byte(bytes, i) % length(alphabet)), 1);
    end loop;
    exit when not exists (select 1 from public.appointments where short_code = code);
  end loop;
  return code;
end $$;

alter table public.appointments add column if not exists short_code text;
update public.appointments set short_code = public.new_short_code() where short_code is null;
alter table public.appointments alter column short_code set default public.new_short_code();
alter table public.appointments alter column short_code set not null;
create unique index if not exists appointments_short_code_idx on public.appointments (short_code);

-- 3) Housekeeping: release expired Swish holds + cancel unpaid bookings ---
-- Runs automatically whenever the schedule is loaded (and from the cron).
-- Returns the bookings that were cancelled because Swish was never approved,
-- so the website can text those customers.
create or replace function public.swish_housekeeping(p_cancel_minutes int default 30)
returns json
language plpgsql
security definer
set search_path = public
as $$
declare
  cancelled json;
begin
  -- a) "Jag har betalat" never pressed within 10 min -> free the time again (no SMS was sent yet)
  update public.appointments
     set status = 'cancelled', cancelled_at = now(), cancelled_by = 'system', payment_status = 'expired'
   where status = 'confirmed'
     and payment_status = 'pending_payment'
     and hold_until is not null
     and hold_until < now();

  -- b) Swish still not approved X minutes before the time -> cancel
  if coalesce(p_cancel_minutes, 0) > 0 then
    with c as (
      update public.appointments
         set status = 'cancelled', cancelled_at = now(), cancelled_by = 'unpaid'
       where status = 'confirmed'
         and payment_method = 'swish'
         and payment_status = 'awaiting_admin_swish'
         and (appointment_date + appointment_time) - p_cancel_minutes * interval '1 minute'
             <= (now() at time zone 'Europe/Stockholm')
         and (appointment_date + appointment_time) > (now() at time zone 'Europe/Stockholm')  -- not started yet
      returning id, customer_name, customer_phone, customer_id, appointment_date, appointment_time
    )
    select coalesce(json_agg(c), '[]'::json) into cancelled from c;
  end if;

  return coalesce(cancelled, '[]'::json);
end $$;

-- 4) Book a time (replaces the version from upgrade 3) -------------------
drop function if exists public.book_appointment(text,text,text,text,int,int,date,time,boolean,boolean,text);
drop function if exists public.book_appointment(text,text,text,text,int,int,date,time,boolean,boolean,text,int);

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
  p_payment_method text,
  p_hold_minutes   int default 10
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
  swish    boolean := (p_payment_method = 'swish');
begin
  -- free expired Swish holds first, so their times can be booked
  update public.appointments
     set status = 'cancelled', cancelled_at = now(), cancelled_by = 'system', payment_status = 'expired'
   where status = 'confirmed' and payment_status = 'pending_payment'
     and hold_until is not null and hold_until < now();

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
     payment_method, payment_status, hold_until)
  values
    (c.id, trim(p_name), p_phone, p_service_name, p_service_price,
     p_duration_min, p_date, p_time, coalesce(p_reminder_sent, false),
     case when swish then 'swish' else 'salon' end,
     case when swish then 'pending_payment' else 'pay_at_salon' end,
     case when swish then now() + greatest(coalesce(p_hold_minutes, 10), 1) * interval '1 minute' end)
  returning * into a;            -- error 23P01 = time already taken

  return json_build_object(
    'appointment_id', a.id,
    'manage_token',   a.manage_token,
    'short_code',     a.short_code,
    'booking_code',   a.booking_code,
    'hold_until',     a.hold_until,
    'customer_id',    c.id,
    'points',         c.points,
    'is_new',         is_new
  );
end $$;

-- 5) Customer pressed "Jag har betalat" -----------------------------------
-- Returns the booking, or raises 'expired' (10 min passed) / 'not_pending'.
create or replace function public.swish_customer_paid(p_appointment_id uuid)
returns json
language plpgsql
security definer
set search_path = public
as $$
declare
  a public.appointments;
begin
  update public.appointments
     set payment_status = 'awaiting_admin_swish', hold_until = null
   where id = p_appointment_id
     and status = 'confirmed'
     and payment_status = 'pending_payment'
     and (hold_until is null or hold_until >= now())
  returning * into a;
  if found then
    return row_to_json(a);
  end if;

  select * into a from public.appointments where id = p_appointment_id;
  if a.payment_status = 'pending_payment' or a.payment_status = 'expired' then
    raise exception 'expired' using errcode = 'P0001';
  end if;
  raise exception 'not_pending' using errcode = 'P0001';
end $$;

-- 6) Security --------------------------------------------------------------
revoke all on function public.new_short_code() from public, anon, authenticated;
revoke all on function public.swish_housekeeping(int) from public, anon, authenticated;
revoke all on function public.book_appointment(text,text,text,text,int,int,date,time,boolean,boolean,text,int) from public, anon, authenticated;
revoke all on function public.swish_customer_paid(uuid) from public, anon, authenticated;

grant execute on function public.new_short_code() to service_role;
grant execute on function public.swish_housekeeping(int) to service_role;
grant execute on function public.book_appointment(text,text,text,text,int,int,date,time,boolean,boolean,text,int) to service_role;
grant execute on function public.swish_customer_paid(uuid) to service_role;

-- Make the API see the changes right away
notify pgrst, 'reload schema';
