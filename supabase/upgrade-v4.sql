-- =========================================================
-- Upgrade 4: 30-min schedule (11:00–18:30), fixed 300 kr no-show fee,
--            founder analytics (no commission)
-- Run AFTER schema.sql, upgrade-booking.sql and upgrade-v3.sql.
-- Paste ALL of this into Supabase > SQL Editor > New query > Run
-- Safe to run more than once. Does NOT delete any data.
-- =========================================================

-- 1) No-show fee column: now a fixed amount in kr -------------------
comment on column public.appointments.no_show_fee is
  'kr. Fixed "Ej dykt upp" fee (300 kr since v4). 0 = customer had already paid with Swish.';
alter table public.appointments alter column duration_min set default 30;

-- 2) Blocks / drop-ins now cover a 30-minute slot ---------------------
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
         and b.slot_time + interval '30 minutes' > p_time
    ) then 'slot_blocked'
    else null
  end
$$;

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
       and appointment_time < p_time + interval '30 minutes'
       and appointment_time + duration_min * interval '1 minute' > p_time
  ) then
    raise exception 'slot_booked' using errcode = 'P0001';
  end if;
  insert into public.slot_blocks (day, slot_time, kind) values (p_date, p_time, p_kind)
  on conflict (day, slot_time) do update set kind = excluded.kind;
  return json_build_object('day', p_date, 'slot_time', p_time, 'kind', p_kind);
end $$;

-- 3) "Ej dykt upp" -> fixed fee (default 300 kr) ----------------------
-- The amount comes from NO_SHOW_FEE_KR in lib/booking.js (300 if not sent).
drop function if exists public.mark_no_show(uuid);

create or replace function public.mark_no_show(p_appointment_id uuid, p_fee int default 300)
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
         no_show_fee  = case when payment_status = 'paid' then 0 else greatest(coalesce(p_fee, 300), 0) end
   where id = p_appointment_id
     and status = 'confirmed'
     and (appointment_date + appointment_time) <= (now() at time zone 'Europe/Stockholm')  -- the time has started
  returning * into a;
  if not found then
    return null;
  end if;
  return row_to_json(a);
end $$;

-- 4) Founder analytics (replaces founder_report) -----------------------
-- bookings  = website bookings that were not cancelled (upcoming + completed + no-show)
-- revenue   = price of bookings the barber marked "Klar"
-- active    = customers with a visit or a booking in the last 90 days
drop function if exists public.founder_report(date, date);

create or replace function public.founder_stats(p_from date, p_to date)
returns json
language sql
stable
security definer
set search_path = public
as $$
  with today as (select (now() at time zone 'Europe/Stockholm')::date as d),
  a as (select * from public.appointments where status <> 'cancelled'),
  totals as (
    select
      count(*) filter (where appointment_date = t.d)                                  as today_bookings,
      count(*) filter (where appointment_date = t.d and status = 'completed')         as today_completed,
      count(*) filter (where appointment_date = t.d and status = 'no_show')           as today_no_shows,
      coalesce(sum(service_price) filter (where appointment_date = t.d and status = 'completed'), 0) as today_revenue,

      count(*) filter (where appointment_date between p_from and p_to)                as month_bookings,
      count(*) filter (where appointment_date between p_from and p_to and status = 'completed') as month_completed,
      count(*) filter (where appointment_date between p_from and p_to and status = 'no_show')   as month_no_shows,
      coalesce(sum(service_price) filter (where appointment_date between p_from and p_to and status = 'completed'), 0) as month_revenue,
      coalesce(sum(no_show_fee) filter (where appointment_date between p_from and p_to and status = 'no_show' and no_show_fee_paid), 0) as month_fees_paid,

      count(*)                                                                        as all_bookings,
      count(*) filter (where status = 'completed')                                    as all_completed,
      count(*) filter (where status = 'no_show')                                      as all_no_shows,
      coalesce(sum(service_price) filter (where status = 'completed'), 0)             as all_revenue,
      coalesce(sum(no_show_fee) filter (where status = 'no_show' and no_show_fee_paid), 0) as all_fees_paid,
      coalesce(sum(no_show_fee) filter (where status = 'no_show' and not no_show_fee_paid), 0) as all_fees_unpaid,

      count(*) filter (where status = 'confirmed' and appointment_date >= t.d)        as upcoming
    from a, today t
  ),
  cust as (
    select
      count(*)                                                                    as total,
      count(*) filter (where (created_at at time zone 'Europe/Stockholm')::date between p_from and p_to) as new_month,
      count(*) filter (where last_visit_at >= now() - interval '90 days'
                          or exists (select 1 from a where a.customer_phone = c.phone
                                        and a.created_at >= now() - interval '90 days')) as active_90d
    from public.customers c
  ),
  days as (
    select appointment_date as day,
           count(*)::int                                                   as bookings,
           (count(*) filter (where status = 'completed'))::int             as completed,
           (count(*) filter (where status = 'no_show'))::int               as no_shows,
           coalesce(sum(service_price) filter (where status = 'completed'), 0)::int as revenue
      from a
     where appointment_date between p_from and p_to
     group by appointment_date
  ),
  months as (   -- last 6 months up to the chosen month
    select to_char(m, 'YYYY-MM') as month,
           (select count(*) from public.customers c
             where date_trunc('month', c.created_at at time zone 'Europe/Stockholm') = m)::int as new_customers,
           (select count(*) from public.customers c
             where c.created_at at time zone 'Europe/Stockholm' < m + interval '1 month')::int as customers_total,
           (select count(*) from a where date_trunc('month', a.appointment_date) = m)::int as bookings,
           (select coalesce(sum(service_price), 0) from a
             where date_trunc('month', a.appointment_date) = m and a.status = 'completed')::int as revenue
      from generate_series(date_trunc('month', p_from) - interval '5 months', date_trunc('month', p_from), interval '1 month') m
  )
  select json_build_object(
    'totals',    (select row_to_json(totals) from totals),
    'customers', (select row_to_json(cust) from cust),
    'days',      (select coalesce(json_agg(d order by d.day), '[]'::json) from days d),
    'months',    (select coalesce(json_agg(m order by m.month), '[]'::json) from months m)
  )
$$;

-- 5) Security --------------------------------------------------------
revoke all on function public.slot_problem(date,time,int) from public, anon, authenticated;
revoke all on function public.set_slot_block(date,time,text) from public, anon, authenticated;
revoke all on function public.mark_no_show(uuid,int) from public, anon, authenticated;
revoke all on function public.founder_stats(date,date) from public, anon, authenticated;

grant execute on function public.slot_problem(date,time,int) to service_role;
grant execute on function public.set_slot_block(date,time,text) to service_role;
grant execute on function public.mark_no_show(uuid,int) to service_role;
grant execute on function public.founder_stats(date,date) to service_role;

-- Make the API see the new functions right away
notify pgrst, 'reload schema';
