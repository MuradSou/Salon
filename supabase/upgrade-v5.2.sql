-- =========================================================
-- Upgrade 5.2: 20-day re-engagement SMS ("Dags för klippning?")
-- Run AFTER upgrade-v5.sql.
-- Paste ALL of this into Supabase > SQL Editor > New query > Run
-- Safe to run more than once. Does NOT delete any data.
-- =========================================================

-- When we last sent "Dags för klippning?" to this customer
alter table public.customers add column if not exists last_reengagement_sms_at timestamptz;

-- Picks the customers who should get the reminder today AND marks them as sent
-- (last_reengagement_sms_at = now()) in the same step, so two runs can never send twice.
--
-- A customer is picked when ALL of these are true:
--  * last visit was p_min_days..p_max_days-1 days ago (default 20..44)
--      last visit = latest appointment that was completed, or confirmed with a date before today,
--      or the last "+1 besök" stamp in the salon (only if the customer has at least 1 visit)
--  * NO upcoming booking (confirmed, today or later)
--  * has NOT replied STOP
--  * (if p_require_consent) ticked the SMS offers box
--  * did not get this reminder in the last p_every_days days (default 20)
create or replace function public.claim_reengagement(
  p_min_days        int     default 20,
  p_max_days        int     default 45,
  p_every_days      int     default 20,
  p_require_consent boolean default true,
  p_limit           int     default 200
)
returns json
language sql
volatile
security definer
set search_path = public
as $$
  with today as (
    select (now() at time zone 'Europe/Stockholm')::date as d
  ),
  last_appt as (
    select a.customer_phone as phone, max(a.appointment_date) as last_day
      from public.appointments a, today t
     where a.status = 'completed'
        or (a.status = 'confirmed' and a.appointment_date < t.d)
     group by a.customer_phone
  ),
  candidates as (
    select c.id,
           c.last_reengagement_sms_at as previous_sent_at,
           greatest(
             la.last_day,
             case when c.total_visits > 0 then (c.last_visit_at at time zone 'Europe/Stockholm')::date end
           ) as last_day
      from public.customers c
      left join last_appt la on la.phone = c.phone
     where c.unsubscribed_at is null
       and (not p_require_consent or c.sms_consent)
       and (c.last_reengagement_sms_at is null
            or c.last_reengagement_sms_at < now() - p_every_days * interval '1 day')
       and not exists (
             select 1 from public.appointments f, today t
              where f.customer_phone = c.phone
                and f.status = 'confirmed'
                and f.appointment_date >= t.d)
  ),
  picked as (
    select cand.*, (t.d - cand.last_day) as days
      from candidates cand, today t
     where cand.last_day is not null
       and (t.d - cand.last_day) >= p_min_days
       and (t.d - cand.last_day) <  p_max_days
     order by cand.last_day
     limit greatest(coalesce(p_limit, 200), 0)
  ),
  claimed as (
    update public.customers c
       set last_reengagement_sms_at = now()
      from picked p
     where c.id = p.id
       -- only if nobody else claimed it in the meantime
       and c.last_reengagement_sms_at is not distinct from p.previous_sent_at
    returning c.id, c.first_name, c.phone, c.lang, p.days, p.previous_sent_at
  )
  select coalesce(json_agg(claimed), '[]'::json) from claimed
$$;

revoke all on function public.claim_reengagement(int,int,int,boolean,int) from public, anon, authenticated;
grant execute on function public.claim_reengagement(int,int,int,boolean,int) to service_role;

notify pgrst, 'reload schema';
