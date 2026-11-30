-- =========================================================
-- Loyalty MVP – database setup
-- Paste ALL of this into Supabase > SQL Editor > New query > Run
-- Safe to run more than once.
-- =========================================================

create extension if not exists pgcrypto;

-- 1) Customers ------------------------------------------------
create table if not exists public.customers (
  id                uuid primary key default gen_random_uuid(),  -- used in /card/<id>
  first_name        text not null check (char_length(first_name) between 1 and 50),
  phone             text not null unique check (phone ~ '^\+[1-9][0-9]{7,14}$'), -- E.164, e.g. +46701234567
  lang              text not null default 'sv' check (lang in ('sv','en','ar')),
  points            int  not null default 1 check (points between 0 and 5),  -- stamps on the card (5 = free cut)
  total_visits      int  not null default 1 check (total_visits >= 0),
  rewards_redeemed  int  not null default 0 check (rewards_redeemed >= 0),
  sms_consent       boolean not null default false,
  consent_at        timestamptz,            -- when the customer ticked the GDPR box
  unsubscribed_at   timestamptz,            -- set when the customer replies STOP
  last_visit_at     timestamptz not null default now(),
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);

create index if not exists customers_created_at_idx on public.customers (created_at desc);

-- 2) Campaign log (what was sent, when, to how many) ----------
create table if not exists public.campaigns (
  id          bigint generated always as identity primary key,
  message     text not null,
  recipients  int  not null default 0,
  sent_ok     int  not null default 0,
  failed      int  not null default 0,
  created_at  timestamptz not null default now()
);

-- 3) Keep updated_at fresh ------------------------------------
create or replace function public.touch_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at := now();
  return new;
end $$;

drop trigger if exists customers_touch on public.customers;
create trigger customers_touch before update on public.customers
for each row execute function public.touch_updated_at();

-- 4) +1 visit (atomic, max 5 stamps) ---------------------------
create or replace function public.add_visit(p_customer_id uuid)
returns public.customers
language plpgsql
security definer
set search_path = public
as $$
declare
  c public.customers;
begin
  update public.customers
     set points        = least(points + 1, 5),
         total_visits  = total_visits + 1,
         last_visit_at = now()
   where id = p_customer_id
     and points < 5
  returning * into c;
  return c;   -- null if card already full (redeem first) or not found
end $$;

-- 5) Redeem the free haircut (card goes back to 0) ------------
create or replace function public.redeem_reward(p_customer_id uuid)
returns public.customers
language plpgsql
security definer
set search_path = public
as $$
declare
  c public.customers;
begin
  update public.customers
     set points           = 0,
         rewards_redeemed = rewards_redeemed + 1,
         total_visits     = total_visits + 1,
         last_visit_at    = now()
   where id = p_customer_id
     and points >= 5
  returning * into c;
  return c;
end $$;

-- 6) Security ---------------------------------------------------
-- Row Level Security ON with NO policies = the public "anon" key can read/write NOTHING.
-- Our website talks to the database only from the server using the service_role key,
-- which bypasses RLS. So customer data is never exposed to browsers.
alter table public.customers enable row level security;
alter table public.campaigns enable row level security;

revoke all on function public.add_visit(uuid)     from public, anon, authenticated;
revoke all on function public.redeem_reward(uuid) from public, anon, authenticated;
grant execute on function public.add_visit(uuid)     to service_role;
grant execute on function public.redeem_reward(uuid) to service_role;
