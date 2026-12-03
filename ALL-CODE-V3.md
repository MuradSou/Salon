# الكود الكامل – النسخة 3

كل ملف جديد أو معدّل مع مساره. (أسهل طريقة: ارفع الـ zip كما في الدليل.)

---

## `supabase/upgrade-v3.sql`

```sql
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
```

---

## `lib/booking.js`

```js
// =========================================================
// Booking settings – change services, prices and opening hours HERE.
// (Used both on the website and on the server.)
// =========================================================

// Services shown on the booking page. "id" must be unique and never change.
// Every booking takes ONE 40-minute slot in the schedule.
export const SERVICES = [
  { id: "klippning", name: "Klippning", price: 350, duration: 40 },
  { id: "skagg", name: "Skäggtrimning", price: 200, duration: 40 },
  { id: "klipp-skagg", name: "Klippning + Skägg", price: 450, duration: 40 },
];

// Opening hours per weekday. null = closed every week.
// 0 = Sunday, 1 = Monday ... 6 = Saturday. Times in Swedish time.
// Single days (holidays, vacation) are closed from the admin page with 🔒.
export const OPENING_HOURS = {
  0: null,
  1: ["11:00", "18:00"],
  2: ["11:00", "18:00"],
  3: ["11:00", "18:00"],
  4: ["11:00", "18:00"],
  5: ["11:00", "18:00"],
  6: ["11:00", "18:00"],
};

export const SLOT_MINUTES = 40; // 11:00, 11:40, 12:20, 13:00 ... (the last slot must END before closing)
export const DAYS_AHEAD = 21; // how many days ahead customers can book
export const MIN_NOTICE_MINUTES = 30; // can't book a time that starts in less than 30 min
export const REMINDER_WINDOW_MINUTES = 120; // SMS reminder goes out ~2 hours before
export const CANCEL_LIMIT_HOURS = 24; // customers can cancel / move their time up to 24 h before
export const NO_SHOW_PERCENT = 50; // "Ej dykt upp" fee (also written in SQL: mark_no_show)

export const TIME_ZONE = "Europe/Stockholm";

// ---------------------------------------------------------
// Helpers (no need to edit below this line)
// ---------------------------------------------------------

export function findService(id) {
  return SERVICES.find((s) => s.id === id) || null;
}

export function toMinutes(hhmm) {
  const [h, m] = String(hhmm).split(":").map(Number);
  return h * 60 + m;
}

export function toHHMM(minutes) {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

// Current date + time in Sweden, whatever time zone the server runs in.
export function stockholmNow(date = new Date()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: TIME_ZONE,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(date)
      .map((p) => [p.type, p.value])
  );
  const day = `${parts.year}-${parts.month}-${parts.day}`;
  const time = `${parts.hour}:${parts.minute}`;
  return { date: day, time, minutes: toMinutes(time) };
}

// "2026-12-03" + n days -> "2026-12-06" (pure calendar math, no time zones involved)
export function addDays(isoDate, n) {
  const d = new Date(`${isoDate}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function weekday(isoDate) {
  return new Date(`${isoDate}T12:00:00Z`).getUTCDay();
}

export function isValidIsoDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s))) return false;
  const d = new Date(`${s}T12:00:00Z`);
  return !isNaN(d) && d.toISOString().slice(0, 10) === s;
}

// "2026-12-03" -> "tor 3 dec"
export function prettyDate(isoDate, locale = "sv-SE") {
  return new Intl.DateTimeFormat(locale, {
    weekday: "short",
    day: "numeric",
    month: "short",
    timeZone: "UTC",
  })
    .format(new Date(`${isoDate}T12:00:00Z`))
    .replace(/\./g, ""); // "ons 2 dec." -> "ons 2 dec"
}

// The list of days a customer can pick from (today + DAYS_AHEAD).
export function bookableDays(now = stockholmNow()) {
  const days = [];
  for (let i = 0; i <= DAYS_AHEAD; i++) {
    const d = addDays(now.date, i);
    days.push({ date: d, open: !!OPENING_HOURS[weekday(d)] });
  }
  return days;
}

// The fixed grid of start times for a day, e.g. ["11:00", "11:40", ..., "17:00"]
export function daySlots(isoDate) {
  const hours = OPENING_HOURS[weekday(isoDate)];
  if (!hours) return [];
  const open = toMinutes(hours[0]);
  const close = toMinutes(hours[1]);
  const out = [];
  for (let m = open; m + SLOT_MINUTES <= close; m += SLOT_MINUTES) out.push(toHHMM(m));
  return out;
}

// One state per slot. booked = appointments [{appointment_time, duration_min}], blocks = [{slot_time, kind}]
// state: "free" | "booked" (green Upptagen) | "blocked" (switched off) | "past"
export function slotStates(isoDate, booked, blocks, now = stockholmNow()) {
  const busy = booked.map((b) => {
    const start = toMinutes(String(b.appointment_time).slice(0, 5));
    return [start, start + (b.duration_min || SLOT_MINUTES)];
  });
  return daySlots(isoDate).map((time) => {
    const start = toMinutes(time);
    const end = start + SLOT_MINUTES;
    const block = blocks.find((x) => String(x.slot_time).slice(0, 5) === time);
    let state = "free";
    if (busy.some(([bs, be]) => start < be && end > bs)) state = "booked";
    else if (block) state = block.kind === "dropin" ? "booked" : "blocked";
    else if (isoDate < now.date || (isoDate === now.date && start < now.minutes + MIN_NOTICE_MINUTES)) state = "past";
    return { time, state };
  });
}

// Minutes from now (Swedish time) until a date + time. Negative = in the past.
export function minutesUntil(isoDate, hhmm, now = stockholmNow()) {
  const dayDiff = (Date.parse(`${isoDate}T00:00:00Z`) - Date.parse(`${now.date}T00:00:00Z`)) / 86400000;
  return dayDiff * 1440 + toMinutes(hhmm) - now.minutes;
}

// "2026-12-03" -> "03/12/2026"
export function dmy(isoDate) {
  const [y, m, d] = String(isoDate).split("-");
  return `${d}/${m}/${y}`;
}
```

---

## `lib/schedule.js`

```js
import "server-only";
import { db } from "./supabase";
import { slotStates, stockholmNow, weekday, addDays, OPENING_HOURS, DAYS_AHEAD } from "./booking";

// Everything needed to draw one day of the schedule.
// Returns { closed, locked, slots: [{ time, state }], appointments, blocks }
export async function loadDay(date, { withDetails = false } = {}) {
  const fields = withDetails
    ? "id, customer_id, customer_name, customer_phone, service_name, service_price, duration_min, appointment_date, appointment_time, status, reminder_sent, payment_method, payment_status, booking_code, no_show_fee, no_show_fee_paid, cancelled_by, customers(points, unsubscribed_at)"
    : "appointment_time, duration_min, status";

  const [appts, blocks, closed] = await Promise.all([
    db().from("appointments").select(fields).eq("appointment_date", date).order("appointment_time", { ascending: true }),
    db().from("slot_blocks").select("slot_time, kind").eq("day", date),
    db().from("closed_days").select("day").eq("day", date),
  ]);
  const error = appts.error || blocks.error || closed.error;
  if (error) throw error;

  const locked = closed.data.length > 0; // closed with 🔒 by the barber
  const weeklyClosed = !OPENING_HOURS[weekday(date)];
  const active = appts.data.filter((a) => a.status !== "cancelled");
  return {
    locked,
    closed: locked || weeklyClosed,
    slots: slotStates(date, active, blocks.data, stockholmNow()),
    appointments: appts.data,
    blocks: blocks.data,
  };
}

// The next DAYS_AHEAD days with open/closed info (for the day picker).
export async function loadDays() {
  const now = stockholmNow();
  const last = addDays(now.date, DAYS_AHEAD);
  const { data, error } = await db().from("closed_days").select("day").gte("day", now.date).lte("day", last);
  if (error) throw error;
  const locked = new Set(data.map((d) => String(d.day).slice(0, 10)));
  const days = [];
  for (let i = 0; i <= DAYS_AHEAD; i++) {
    const date = addDays(now.date, i);
    days.push({ date, closed: locked.has(date) || !OPENING_HOURS[weekday(date)] });
  }
  return days;
}

// Can this exact time be booked right now?  -> null if OK, otherwise "closed" or "taken"
export async function bookingProblem(date, time) {
  const day = await loadDay(date);
  if (day.closed) return "closed";
  return day.slots.some((s) => s.time === time && s.state === "free") ? null : "taken";
}
```

---

## `lib/sms.js`

```js
import "server-only";
import { normalizePhone } from "./phone";

// Sends one SMS through 46elks. Never throws.
// Returns { ok: true } or { ok: false, error }.
// Docs: https://46elks.com/docs/send-sms
export async function sendSms(to, message) {
  const username = process.env.ELKS_API_USERNAME;
  const password = process.env.ELKS_API_PASSWORD;
  const from = process.env.ELKS_SENDER || "Salong";

  if (!username || !password) {
    console.error("[sms] 46elks credentials missing (ELKS_API_USERNAME / ELKS_API_PASSWORD)");
    return { ok: false, error: "SMS not configured" };
  }
  if (!to) return { ok: false, error: "No phone number" };

  const body = new URLSearchParams({ from, to, message });
  // ELKS_DRY_RUN=yes -> 46elks checks the request but sends nothing and charges nothing.
  if ((process.env.ELKS_DRY_RUN || "").toLowerCase() === "yes") body.set("dryrun", "yes");

  // Up to 2 tries: a second try only for network problems / 46elks server errors (5xx).
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetch("https://api.46elks.com/a1/sms", {
        method: "POST",
        headers: {
          Authorization: "Basic " + Buffer.from(`${username}:${password}`).toString("base64"),
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body,
        cache: "no-store",
        signal: AbortSignal.timeout(10_000), // give up after 10 seconds
      });
      if (res.ok) return { ok: true };
      const text = await res.text().catch(() => "");
      console.error(`[sms] 46elks error ${res.status} to ${to}: ${text}`);
      if (res.status < 500) return { ok: false, error: text || `HTTP ${res.status}` }; // wrong number, no credit...
    } catch (err) {
      console.error(`[sms] 46elks request failed (try ${attempt})`, err?.name || err);
    }
    if (attempt === 1) await new Promise((r) => setTimeout(r, 800));
  }
  return { ok: false, error: "46elks not reachable" };
}

// SMS to the salon owner (Vercel variable ADMIN_PHONE_NUMBER). Never throws.
export async function notifyAdmin(message) {
  const to = normalizePhone(process.env.ADMIN_PHONE_NUMBER || "");
  if (!to) {
    console.warn("[sms] ADMIN_PHONE_NUMBER missing – admin SMS skipped");
    return { ok: false, error: "ADMIN_PHONE_NUMBER missing" };
  }
  return sendSms(to, message);
}

export function siteUrl() {
  return (process.env.NEXT_PUBLIC_SITE_URL || "http://localhost:3000").replace(/\/+$/, "");
}

export function cardUrl(id) {
  return `${siteUrl()}/card/${id}`;
}

export function manageUrl(token) {
  return `${siteUrl()}/b/${token}`;
}

export function salonName() {
  return process.env.NEXT_PUBLIC_SALON_NAME || "Salong";
}

// Swish number shown to customers, e.g. "123 456 78 90"
export function swishNumber() {
  return (process.env.SALON_SWISH_NUMBER || "").trim();
}

// Bokadirekt page of the salon (Vercel variable BOKADIREKT_URL). "" if not set.
export function bokadirektUrl() {
  const url = (process.env.BOKADIREKT_URL || process.env.NEXT_PUBLIC_BOKADIREKT_URL || "").trim();
  return /^https?:\/\//i.test(url) ? url : "";
}
```

---

## `lib/founderAuth.js`

```js
import "server-only";
import crypto from "crypto";
import { cookies } from "next/headers";

// Separate login for the founder (/founder), password = FOUNDER_PASSWORD.
// The salon's ADMIN_PASSWORD does NOT open this page.
export const FOUNDER_COOKIE = "founder_session";

function token() {
  const pw = process.env.FOUNDER_PASSWORD;
  if (!pw) return null;
  return crypto.createHmac("sha256", pw).update("loyalty-founder-v1").digest("hex");
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

export function checkFounderPassword(input) {
  const pw = process.env.FOUNDER_PASSWORD;
  return !!pw && typeof input === "string" && safeEqual(input, pw);
}

export function founderSessionValue() {
  return token();
}

export async function isFounder() {
  const t = token();
  if (!t) return false;
  const value = (await cookies()).get(FOUNDER_COOKIE)?.value;
  return !!value && safeEqual(value, t);
}
```

---

## `lib/i18n.js`

```js
// All visible texts live here. To add Arabic later: copy the "en" block,
// rename it to "ar", translate, and add "ar" to LANGS below.
// (Arabic is right-to-left; layout.js already switches dir="rtl" for "ar".)

export const LANGS = ["sv", "en"];
export const DEFAULT_LANG = "sv";

export function pickLang(value) {
  return LANGS.includes(value) ? value : DEFAULT_LANG;
}

export const dict = {
  sv: {
    langName: "Svenska",
    offerTitle: "20 % rabatt på ditt nästa besök",
    offerSub: "+ gratis klippning efter 5 besök!",
    firstName: "Förnamn",
    firstNamePh: "t.ex. Ali",
    phone: "Mobilnummer",
    phonePh: "+46 70 123 45 67",
    consent:
      "Jag godkänner att få SMS med erbjudanden och mitt stämpelkort. Jag kan avregistrera mig när som helst genom att svara STOP.",
    submit: "Aktivera kortet",
    sending: "Aktiverar…",
    success: "Klart! Kolla dina SMS – din rabattkod och ditt kort är på väg.",
    openCard: "Öppna mitt kort",
    errName: "Skriv ditt förnamn.",
    errPhone: "Ogiltigt nummer. Använd t.ex. +46701234567.",
    errConsent: "Du måste godkänna SMS för att aktivera kortet.",
    errExists: "Det här numret har redan ett stämpelkort. Vi har skickat länken till dig via SMS.",
    errGeneric: "Något gick fel. Försök igen.",
    privacy: "Vi delar aldrig ditt nummer. Dina uppgifter används endast för lojalitetsprogrammet.",
    cardHello: "Hej",
    cardOf: "av",
    cardStamps: "stämplar",
    cardLeft: (n) => `${n} besök kvar till en gratis klippning`,
    cardFree: "Grattis! Din nästa klippning är gratis – visa detta kort.",
    cardCode: "Din rabattkod",
    cardNotFound: "Kortet hittades inte.",
    smsWelcome: (name, salon, url) =>
      `Hej ${name}! Välkommen till ${salon}. Din kod: VIP20 ger 20% rabatt på nästa besök. Följ dina stämplar: ${url}`,
    smsVisit: (name, points, url) =>
      `Tack för besöket ${name}! Du har nu ${points}/5 stämplar. ${5 - points} kvar till gratis klippning. ${url}`,
    smsFree: (name, url) =>
      `Grattis ${name}! Du har samlat 5/5 stämplar – din nästa klippning är GRATIS. ${url}`,
    stopFooter: "Avregistrera: STOP",
    // ---- booking (Boka tid) ----
    tabBook: "Boka tid",
    tabCard: "Mitt stämpelkort",
    stepService: "Välj tjänst",
    stepDay: "Välj dag",
    stepTime: "Välj tid",
    stepDetails: "Dina uppgifter",
    name: "Namn",
    namePh: "t.ex. Ali Hassan",
    today: "Idag",
    tomorrow: "Imorgon",
    closed: "Stängt",
    loadingTimes: "Hämtar lediga tider…",
    noTimes: "Inga lediga tider denna dag. Välj en annan dag.",
    minutes: "min",
    terms:
      "Jag godkänner att mitt namn och nummer sparas för bokningen och mitt stämpelkort och att jag får SMS om bokningen. Avbokning senast 24 h innan. Uteblivet besök debiteras 50 % av priset.",
    marketing: "Ja tack, skicka mig erbjudanden via SMS (valfritt).",
    book: (time) => `Boka kl ${time}`,
    booking: "Bokar…",
    bookedTitle: "Din tid är bokad!",
    bookedSms: "En bekräftelse skickas till din mobil via SMS.",
    bookedNewCard: "Vi har skapat ett stämpelkort åt dig. Du får din första stämpel efter besöket.",
    bookedPoints: (n) => `Ditt stämpelkort: ${n}/5 stämplar`,
    bookAgain: "Boka en till tid",
    errTaken: "Tiden blev precis bokad av någon annan. Välj en annan tid.",
    errTooMany: "Du har redan 3 kommande bokningar. Ring oss om du vill boka fler.",
    errTerms: "Du måste godkänna villkoren för att boka.",
    errMobile: "Ange ett svenskt mobilnummer, t.ex. 070 123 45 67.",
    errPickTime: "Välj en tid först.",
    bokadirekt: "Boka i Bokadirekt",
    cardIntro: "Ny kund i salongen? Registrera dig här och få 20 % rabatt + gratis klippning efter 5 besök.",
    findCardTitle: "Har du redan ett kort?",
    findCardBtn: "Skicka min kortlänk via SMS",
    findCardDone: "Om numret finns hos oss får du ett SMS med länken inom en minut.",
    smsBooked: (name, salon, service, price, day, time, points, url) =>
      `Hej ${name}! Din tid hos ${salon} är bokad: ${service} (${price} kr) ${day} kl ${time}. Stämpelkort: ${points}/5 ${url}`,
    smsReminder: (name, salon, time) => `Hej ${name}! Påminnelse om din tid hos ${salon} idag kl ${time}. Välkommen!`,
    smsCancelled: (name, salon, day, time) =>
      `Hej ${name}! Din tid hos ${salon} ${day} kl ${time} är avbokad. Välkommen att boka en ny tid.`,
    smsCardLink: (name, url) => `Hej ${name}! Här är ditt stämpelkort: ${url}`,
    // ---- v3: schedule, payment, manage link ----
    stepPayment: "Betalning",
    payNow: "Betala nu med Swish",
    payNowSub: "Swisha direkt efter bokningen",
    paySalon: "Betala på salongen",
    paySalonSub: "Betala på plats när du kommer",
    slotBooked: "Upptagen",
    slotBlocked: "Ej bokbar",
    slotPast: "–",
    dayLocked: "Stängt",
    swishTitle: "Betala med Swish",
    swishTo: "Swish-nummer",
    swishAmount: "Belopp",
    swishRef: "Meddelande",
    swishPaidBtn: "Jag har betalat",
    swishThanks: "Tack! Salongen kontrollerar betalningen.",
    swishMissing: "Swish är inte aktiverat ännu – betala på salongen.",
    copy: "Kopiera",
    copied: "Kopierat",
    bookingCode: "Bokningskod",
    manageLink: "Avboka eller ändra tid",
    manageTitle: "Din bokning",
    status_confirmed: "Bekräftad",
    status_completed: "Genomförd",
    status_cancelled: "Avbokad",
    status_no_show: "Ej dykt upp",
    pay_pay_at_salon: "Betalas på salongen",
    pay_swish_awaiting: "Swish – väntar på betalning",
    pay_swish_pending: "Swish – kontrolleras av salongen",
    pay_paid: "Betald",
    cancelBtn: "Avboka tiden",
    rescheduleBtn: "Ändra tid",
    confirmCancel: "Vill du verkligen avboka din tid?",
    cancelledDone: "Din tid är avbokad. Välkommen åter!",
    movedDone: "Klart! Din tid är ändrad. Ett SMS är på väg.",
    moveTo: (time) => `Flytta till kl ${time}`,
    tooLate: "Det är mindre än 24 timmar kvar. Avbokning och ändring går inte online – ring salongen.",
    callSalon: "Ring salongen",
    refundNote: "Har du betalat med Swish återbetalar salongen beloppet.",
    errNotActive: "Bokningen är redan avbokad eller genomförd.",
    errClosed: "Salongen är stängd den dagen. Välj en annan dag.",
    backHome: "Till startsidan",
    smsBooked3: (name, salon, service, price, day, time, url) =>
      `Hej ${name}! Din tid hos ${salon} är bokad: ${service} (${price} kr) ${day} kl ${time}. Avboka/ändra senast 24 h innan: ${url}`,
    smsSwish: (amount, number, code) => `Swisha ${amount} kr till ${number}, märk: ${code}.`,
    smsMoved: (name, salon, day, time, url) => `Hej ${name}! Din tid hos ${salon} är ändrad till ${day} kl ${time}. ${url}`,
    smsSelfCancelled: (name, salon, day, time) => `Hej ${name}! Din tid hos ${salon} ${day} kl ${time} är avbokad. Välkommen åter!`,
    smsNoShow: (name, salon, day, time, fee, swish, ref) =>
      `Hej ${name}! Din tid hos ${salon} ${day} kl ${time} avbokades eftersom du inte dök upp. Enligt våra villkor debiteras 50 % av priset: ${fee} kr. ${swish ? `Swisha till ${swish}, märk: ${ref}.` : `Betala vid ditt nästa besök (ref ${ref}).`} Tack!`,
    smsNoShowPaid: (name, salon, day, time) =>
      `Hej ${name}! Du dök inte upp till din tid hos ${salon} ${day} kl ${time}. Din förskottsbetalning behålls enligt våra villkor.`,
  },
  en: {
    langName: "English",
    offerTitle: "20% off your next visit",
    offerSub: "+ a free haircut after 5 visits!",
    firstName: "First name",
    firstNamePh: "e.g. Ali",
    phone: "Mobile number",
    phonePh: "+46 70 123 45 67",
    consent:
      "I agree to receive SMS with offers and my stamp card. I can unsubscribe at any time by replying STOP.",
    submit: "Activate card",
    sending: "Activating…",
    success: "Done! Check your SMS – your discount code and card are on the way.",
    openCard: "Open my card",
    errName: "Please enter your first name.",
    errPhone: "Invalid number. Use e.g. +46701234567.",
    errConsent: "You must accept SMS to activate the card.",
    errExists: "This number already has a stamp card. We have sent you the link by SMS.",
    errGeneric: "Something went wrong. Please try again.",
    privacy: "We never share your number. Your data is only used for the loyalty program.",
    cardHello: "Hi",
    cardOf: "of",
    cardStamps: "stamps",
    cardLeft: (n) => `${n} ${n === 1 ? "visit" : "visits"} left until a free haircut`,
    cardFree: "Congratulations! Your next haircut is free – show this card.",
    cardCode: "Your discount code",
    cardNotFound: "Card not found.",
    smsWelcome: (name, salon, url) =>
      `Hi ${name}! Welcome to ${salon}. Your code VIP20 gives 20% off your next visit. Track your stamps: ${url}`,
    smsVisit: (name, points, url) =>
      `Thanks for visiting ${name}! You now have ${points}/5 stamps. ${5 - points} left until a free haircut. ${url}`,
    smsFree: (name, url) =>
      `Congrats ${name}! You've collected 5/5 stamps – your next haircut is FREE. ${url}`,
    stopFooter: "Avregistrera: STOP",
    // ---- booking ----
    tabBook: "Book",
    tabCard: "My stamp card",
    stepService: "Choose service",
    stepDay: "Choose day",
    stepTime: "Choose time",
    stepDetails: "Your details",
    name: "Name",
    namePh: "e.g. Ali Hassan",
    today: "Today",
    tomorrow: "Tomorrow",
    closed: "Closed",
    loadingTimes: "Loading free times…",
    noTimes: "No free times this day. Please pick another day.",
    minutes: "min",
    terms:
      "I agree that my name and number are saved for the booking and my stamp card and that I get SMS about the booking. Cancel at least 24 h before. A no-show is charged 50% of the price.",
    marketing: "Yes please, send me offers by SMS (optional).",
    book: (time) => `Book ${time}`,
    booking: "Booking…",
    bookedTitle: "You're booked!",
    bookedSms: "A confirmation is on its way to your phone by SMS.",
    bookedNewCard: "We created a stamp card for you. You get your first stamp after the visit.",
    bookedPoints: (n) => `Your stamp card: ${n}/5 stamps`,
    bookAgain: "Book another time",
    errTaken: "Someone just booked that time. Please choose another one.",
    errTooMany: "You already have 3 upcoming bookings. Please call us to book more.",
    errTerms: "You must accept the terms to book.",
    errMobile: "Enter a Swedish mobile number, e.g. 070 123 45 67.",
    errPickTime: "Pick a time first.",
    bokadirekt: "Book on Bokadirekt",
    cardIntro: "New customer in the salon? Sign up here for 20% off + a free haircut after 5 visits.",
    findCardTitle: "Already have a card?",
    findCardBtn: "Text me my card link",
    findCardDone: "If we have your number, you'll get an SMS with the link within a minute.",
    smsBooked: (name, salon, service, price, day, time, points, url) =>
      `Hi ${name}! You're booked at ${salon}: ${service} (${price} kr) ${day} at ${time}. Stamp card: ${points}/5 ${url}`,
    smsReminder: (name, salon, time) => `Hi ${name}! Reminder of your appointment at ${salon} today at ${time}. Welcome!`,
    smsCancelled: (name, salon, day, time) =>
      `Hi ${name}! Your appointment at ${salon} ${day} at ${time} has been cancelled. You're welcome to book a new time.`,
    smsCardLink: (name, url) => `Hi ${name}! Here is your stamp card: ${url}`,
    // ---- v3: schedule, payment, manage link ----
    stepPayment: "Payment",
    payNow: "Pay now with Swish",
    payNowSub: "Swish right after booking",
    paySalon: "Pay at the salon",
    paySalonSub: "Pay when you arrive",
    slotBooked: "Booked",
    slotBlocked: "Unavailable",
    slotPast: "–",
    dayLocked: "Closed",
    swishTitle: "Pay with Swish",
    swishTo: "Swish number",
    swishAmount: "Amount",
    swishRef: "Message",
    swishPaidBtn: "I have paid",
    swishThanks: "Thank you! The salon will check the payment.",
    swishMissing: "Swish is not activated yet – please pay at the salon.",
    copy: "Copy",
    copied: "Copied",
    bookingCode: "Booking code",
    manageLink: "Cancel or change time",
    manageTitle: "Your booking",
    status_confirmed: "Confirmed",
    status_completed: "Completed",
    status_cancelled: "Cancelled",
    status_no_show: "No-show",
    pay_pay_at_salon: "Pay at the salon",
    pay_swish_awaiting: "Swish – awaiting payment",
    pay_swish_pending: "Swish – being checked by the salon",
    pay_paid: "Paid",
    cancelBtn: "Cancel booking",
    rescheduleBtn: "Change time",
    confirmCancel: "Do you really want to cancel your booking?",
    cancelledDone: "Your booking is cancelled. Welcome back!",
    movedDone: "Done! Your time is changed. An SMS is on its way.",
    moveTo: (time) => `Move to ${time}`,
    tooLate: "Less than 24 hours left. Cancelling or changing online is not possible – please call the salon.",
    callSalon: "Call the salon",
    refundNote: "If you paid with Swish, the salon will refund you.",
    errNotActive: "This booking is already cancelled or completed.",
    errClosed: "The salon is closed that day. Please pick another day.",
    backHome: "Back to start",
    smsBooked3: (name, salon, service, price, day, time, url) =>
      `Hi ${name}! You're booked at ${salon}: ${service} (${price} kr) ${day} at ${time}. Cancel/change up to 24 h before: ${url}`,
    smsSwish: (amount, number, code) => `Swish ${amount} kr to ${number}, message: ${code}.`,
    smsMoved: (name, salon, day, time, url) => `Hi ${name}! Your time at ${salon} is changed to ${day} at ${time}. ${url}`,
    smsSelfCancelled: (name, salon, day, time) => `Hi ${name}! Your time at ${salon} ${day} at ${time} is cancelled. Welcome back!`,
    smsNoShow: (name, salon, day, time, fee, swish, ref) =>
      `Hi ${name}! Your appointment at ${salon} ${day} at ${time} was cancelled because you did not show up. Per our terms, 50% of the price is charged: ${fee} kr. ${swish ? `Swish to ${swish}, message: ${ref}.` : `Please pay at your next visit (ref ${ref}).`} Thanks!`,
    smsNoShowPaid: (name, salon, day, time) =>
      `Hi ${name}! You did not show up for your appointment at ${salon} ${day} at ${time}. Your prepayment is kept per our terms.`,
  },
};

export function t(lang) {
  return dict[pickLang(lang)];
}
```

---

## `components/SlotPicker.js`

```js
"use client";

import { useEffect, useState } from "react";
import { t } from "@/lib/i18n";
import { prettyDate, stockholmNow, addDays } from "@/lib/booking";

// Day picker (🔒 on closed days) + 40-minute time grid.
// White = free · Green = "Upptagen" · Grey = not bookable / passed.
// value = { date, time }, onChange({ date, time })
export default function SlotPicker({ lang, value, onChange, reloadKey = 0 }) {
  const tx = t(lang);
  const locale = lang === "en" ? "en-GB" : "sv-SE";
  const [days, setDays] = useState(null);
  const [day, setDay] = useState(null); // { closed, slots }
  const date = value?.date;
  const today = stockholmNow().date;
  const tomorrow = addDays(today, 1);

  // load the list of days once
  useEffect(() => {
    let alive = true;
    fetch("/api/days")
      .then((r) => r.json())
      .then((d) => {
        if (!alive) return;
        const list = d.days || [];
        setDays(list);
        if (!date) {
          const first = list.find((x) => !x.closed) || list[0];
          if (first) onChange({ date: first.date, time: "" });
        }
      })
      .catch(() => alive && setDays([]));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reloadKey]);

  // load the times of the selected day
  useEffect(() => {
    if (!date) return;
    let alive = true;
    setDay(null);
    fetch(`/api/slots?date=${date}`, { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => alive && setDay(d))
      .catch(() => alive && setDay({ closed: false, slots: [] }));
    return () => {
      alive = false;
    };
  }, [date, reloadKey]);

  function label(d) {
    if (d === today) return tx.today;
    if (d === tomorrow) return tx.tomorrow;
    return prettyDate(d, locale);
  }

  const free = day?.slots?.filter((s) => s.state === "free").length ?? 0;

  return (
    <div className="flex flex-col gap-4">
      {/* Days */}
      <div className="-mx-1 flex gap-2 overflow-x-auto px-1 pb-2">
        {(days || []).map((d) => {
          const selected = d.date === date;
          return (
            <button
              type="button"
              key={d.date}
              disabled={d.closed}
              onClick={() => onChange({ date: d.date, time: "" })}
              aria-label={d.closed ? `${label(d.date)} – ${tx.dayLocked}` : label(d.date)}
              className={`relative shrink-0 rounded-2xl border px-3 py-2 text-sm transition ${
                selected
                  ? "border-gold-400 bg-gold-400 font-semibold text-black"
                  : d.closed
                  ? "cursor-not-allowed border-white/5 text-white/30"
                  : "border-white/10 bg-white/5 hover:border-white/25"
              }`}
            >
              {d.closed && <span aria-hidden className="mr-1">🔒</span>}
              {label(d.date)}
            </button>
          );
        })}
        {days === null && <span className="text-sm text-white/50">{tx.loadingTimes}</span>}
      </div>

      {/* Times */}
      {date &&
        (day === null ? (
          <p className="text-sm text-white/50">{tx.loadingTimes}</p>
        ) : day.closed ? (
          <p className="rounded-xl bg-white/5 px-3 py-3 text-center text-sm text-white/60">🔒 {tx.dayLocked}</p>
        ) : (
          <>
            <div className="grid grid-cols-3 gap-2 sm:grid-cols-4">
              {day.slots.map((s) => {
                const selected = value?.time === s.time && s.state === "free";
                const base = "flex h-14 flex-col items-center justify-center rounded-xl border text-sm transition";
                if (s.state === "booked") {
                  return (
                    <div key={s.time} className={`${base} border-emerald-600 bg-emerald-600/90 text-white`}>
                      <span className="font-semibold">{s.time}</span>
                      <span className="text-[11px] uppercase tracking-wide">{tx.slotBooked}</span>
                    </div>
                  );
                }
                if (s.state !== "free") {
                  return (
                    <div key={s.time} className={`${base} border-white/5 bg-white/5 text-white/25`}>
                      <span className="line-through">{s.time}</span>
                      {s.state === "blocked" && <span className="text-[11px]">{tx.slotBlocked}</span>}
                    </div>
                  );
                }
                return (
                  <button
                    type="button"
                    key={s.time}
                    onClick={() => onChange({ date, time: s.time })}
                    className={`${base} ${
                      selected
                        ? "border-gold-400 bg-gold-400 font-bold text-black ring-2 ring-gold-300"
                        : "border-white bg-white font-semibold text-black hover:bg-gold-300"
                    }`}
                  >
                    {s.time}
                  </button>
                );
              })}
            </div>
            {free === 0 && <p className="text-sm text-white/60">{tx.noTimes}</p>}
          </>
        ))}
    </div>
  );
}
```

---

## `components/BookingForm.js`

```js
"use client";

import { useState } from "react";
import { t } from "@/lib/i18n";
import { SERVICES, prettyDate, findService } from "@/lib/booking";
import SlotPicker from "./SlotPicker";
import SwishBox from "./SwishBox";

function Step({ n, title, children }) {
  return (
    <div>
      <p className="mb-2 flex items-center gap-2 text-sm text-white/70">
        <span className="flex h-6 w-6 items-center justify-center rounded-full bg-gold-400/15 text-xs font-bold text-gold-300">
          {n}
        </span>
        {title}
      </p>
      {children}
    </div>
  );
}

function Choice({ active, onClick, title, sub, icon }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`flex items-start gap-3 rounded-2xl border px-4 py-3 text-left transition ${
        active ? "border-gold-400 bg-gold-400/10" : "border-white/10 bg-white/5 hover:border-white/25"
      }`}
    >
      <span
        className={`mt-1 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border ${
          active ? "border-gold-400" : "border-white/30"
        }`}
      >
        {active && <span className="h-2 w-2 rounded-full bg-gold-400" />}
      </span>
      <span>
        <span className="font-semibold">
          {icon} {title}
        </span>
        <span className="block text-xs text-white/50">{sub}</span>
      </span>
    </button>
  );
}

export default function BookingForm({ lang, swishEnabled }) {
  const tx = t(lang);
  const locale = lang === "en" ? "en-GB" : "sv-SE";

  const [serviceId, setServiceId] = useState(SERVICES[0].id);
  const [pick, setPick] = useState({ date: "", time: "" });
  const [payment, setPayment] = useState("salon");
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [terms, setTerms] = useState(false);
  const [marketing, setMarketing] = useState(false);
  const [status, setStatus] = useState("idle"); // idle | sending | done
  const [error, setError] = useState("");
  const [result, setResult] = useState(null);
  const [reload, setReload] = useState(0);

  const service = findService(serviceId);

  async function onSubmit(e) {
    e.preventDefault();
    setError("");
    if (!pick.time) return setError(tx.errPickTime);
    if (!name.trim()) return setError(tx.errName);
    if (!terms) return setError(tx.errTerms);

    setStatus("sending");
    try {
      const res = await fetch("/api/book", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, phone, service: serviceId, ...pick, payment, terms, marketing, lang }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const map = {
          name: tx.errName,
          phone: tx.errMobile,
          terms: tx.errTerms,
          taken: tx.errTaken,
          closed: tx.errClosed,
          too_many: tx.errTooMany,
        };
        setError(map[data.error] || tx.errGeneric);
        if (data.error === "taken" || data.error === "closed") {
          setPick((p) => ({ ...p, time: "" }));
          setReload((n) => n + 1);
        }
        setStatus("idle");
        return;
      }
      setResult({ ...data, ...pick, service });
      setStatus("done");
      window.scrollTo({ top: 0, behavior: "smooth" });
    } catch {
      setError(tx.errGeneric);
      setStatus("idle");
    }
  }

  if (status === "done" && result) {
    return (
      <div className="flex flex-col items-center gap-3 py-2 text-center">
        <div className="flex h-14 w-14 items-center justify-center rounded-full bg-gold-400 text-2xl text-black">✓</div>
        <h2 className="text-xl font-bold">{tx.bookedTitle}</h2>
        <p className="w-full rounded-2xl bg-white/5 px-4 py-3 text-base">
          <span className="font-semibold text-gold-300">{result.service.name}</span>
          <br />
          {prettyDate(result.date, locale)} · kl {result.time} · {result.service.price} kr
          <br />
          <span className="text-xs text-white/50">
            {tx.bookingCode}: <span className="font-mono tracking-widest text-white/80">{result.code}</span>
          </span>
        </p>

        {result.swish && <SwishBox lang={lang} token={result.token} swish={result.swish} />}

        <p className="text-sm text-white/70">{tx.bookedSms}</p>

        <div className="w-full rounded-2xl border border-gold-400/30 p-4">
          <p className="font-semibold text-gold-300">{tx.bookedPoints(result.points)}</p>
          <div className="mt-2 flex justify-center gap-2" aria-hidden>
            {[0, 1, 2, 3, 4].map((i) => (
              <span key={i} className={`h-4 w-4 rounded-full ${i < result.points ? "bg-gold-400" : "border border-white/20"}`} />
            ))}
          </div>
          {result.isNew && <p className="mt-2 text-xs text-white/60">{tx.bookedNewCard}</p>}
        </div>

        <a href={`/b/${result.token}`} className="text-sm text-gold-300 underline underline-offset-4">
          {tx.manageLink}
        </a>
        <button
          type="button"
          className="text-sm text-white/50 underline underline-offset-4"
          onClick={() => {
            setStatus("idle");
            setResult(null);
            setPick({ date: pick.date, time: "" });
            setReload((n) => n + 1);
          }}
        >
          {tx.bookAgain}
        </button>
      </div>
    );
  }

  return (
    <form onSubmit={onSubmit} className="flex flex-col gap-6" noValidate>
      <Step n={1} title={tx.stepService}>
        <div className="flex flex-col gap-2">
          {SERVICES.map((s) => (
            <button
              type="button"
              key={s.id}
              onClick={() => setServiceId(s.id)}
              className={`flex items-center justify-between rounded-2xl border px-4 py-3 text-left transition ${
                s.id === serviceId ? "border-gold-400 bg-gold-400/10" : "border-white/10 bg-white/5 hover:border-white/25"
              }`}
            >
              <span className="font-semibold">{s.name}</span>
              <span className={s.id === serviceId ? "font-bold text-gold-300" : "text-white/80"}>{s.price} kr</span>
            </button>
          ))}
        </div>
      </Step>

      <Step n={2} title={`${tx.stepDay} & ${tx.stepTime.toLowerCase()}`}>
        <SlotPicker lang={lang} value={pick} onChange={setPick} reloadKey={reload} />
      </Step>

      <Step n={3} title={tx.stepDetails}>
        <div className="flex flex-col gap-3">
          <input
            className="input"
            type="text"
            autoComplete="name"
            placeholder={`${tx.name} – ${tx.namePh}`}
            aria-label={tx.name}
            maxLength={80}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <input
            className="input"
            type="tel"
            inputMode="tel"
            autoComplete="tel"
            placeholder={tx.phonePh}
            aria-label={tx.phone}
            dir="ltr"
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
          />
        </div>
      </Step>

      <Step n={4} title={tx.stepPayment}>
        <div className="flex flex-col gap-2">
          {swishEnabled && (
            <Choice
              active={payment === "swish"}
              onClick={() => setPayment("swish")}
              icon="📱"
              title={tx.payNow}
              sub={`${tx.payNowSub} · ${service.price} kr`}
            />
          )}
          <Choice
            active={payment === "salon"}
            onClick={() => setPayment("salon")}
            icon="💈"
            title={tx.paySalon}
            sub={tx.paySalonSub}
          />
        </div>
      </Step>

      <div className="flex flex-col gap-3">
        <label className="flex cursor-pointer items-start gap-3 rounded-2xl bg-white/5 p-3">
          <input
            type="checkbox"
            className="mt-1 h-5 w-5 shrink-0 accent-[#d4a64f]"
            checked={terms}
            onChange={(e) => setTerms(e.target.checked)}
          />
          <span className="text-sm leading-snug text-white/80">{tx.terms}</span>
        </label>
        <label className="flex cursor-pointer items-start gap-3 px-3">
          <input
            type="checkbox"
            className="mt-1 h-4 w-4 shrink-0 accent-[#d4a64f]"
            checked={marketing}
            onChange={(e) => setMarketing(e.target.checked)}
          />
          <span className="text-xs leading-snug text-white/60">{tx.marketing}</span>
        </label>
      </div>

      {error && (
        <p role="alert" className="rounded-xl bg-red-500/15 px-3 py-2 text-sm text-red-300">
          {error}
        </p>
      )}

      <button type="submit" className="btn-gold text-lg" disabled={status === "sending"}>
        {status === "sending" ? tx.booking : pick.time ? `${tx.book(pick.time)} · ${service.price} kr` : tx.book("…")}
      </button>
    </form>
  );
}
```

---

## `components/SwishBox.js`

```js
"use client";

import { useState } from "react";
import { t } from "@/lib/i18n";

function CopyRow({ label, value, copyValue, tx }) {
  const [done, setDone] = useState(false);
  return (
    <div className="flex items-center justify-between gap-3 py-1.5">
      <span className="text-sm text-white/60">{label}</span>
      <span className="flex items-center gap-2">
        <span className="font-mono text-lg font-bold text-white">{value}</span>
        <button
          type="button"
          onClick={() => {
            navigator.clipboard?.writeText(String(copyValue ?? value)).catch(() => {});
            setDone(true);
            setTimeout(() => setDone(false), 1500);
          }}
          className="rounded-lg border border-white/15 px-2 py-0.5 text-xs text-white/60"
        >
          {done ? tx.copied : tx.copy}
        </button>
      </span>
    </div>
  );
}

// Swish details + "Jag har betalat" button.
export default function SwishBox({ lang, token, swish, initialStatus = "swish_awaiting" }) {
  const tx = t(lang);
  const [status, setStatus] = useState(initialStatus);
  const [busy, setBusy] = useState(false);

  async function paid() {
    setBusy(true);
    const res = await fetch("/api/manage", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token, action: "paid" }),
    }).catch(() => null);
    const data = res ? await res.json().catch(() => ({})) : {};
    setBusy(false);
    if (res?.ok) setStatus(data.payment_status || "swish_pending");
  }

  return (
    <div className="w-full rounded-2xl border border-gold-400/40 bg-black/30 p-4 text-left">
      <p className="mb-2 text-center font-semibold text-gold-300">📱 {tx.swishTitle}</p>
      <CopyRow label={tx.swishTo} value={swish.number} copyValue={swish.number.replace(/\s/g, "")} tx={tx} />
      <CopyRow label={tx.swishAmount} value={`${swish.amount} kr`} copyValue={swish.amount} tx={tx} />
      <CopyRow label={tx.swishRef} value={swish.ref} tx={tx} />
      {status === "swish_awaiting" ? (
        <button type="button" onClick={paid} disabled={busy} className="btn-gold mt-3 w-full">
          {busy ? "…" : `✓ ${tx.swishPaidBtn}`}
        </button>
      ) : (
        <p className="mt-3 rounded-xl bg-emerald-500/15 px-3 py-2 text-center text-sm text-emerald-300">
          ✓ {status === "paid" ? tx.pay_paid : tx.swishThanks}
        </p>
      )}
    </div>
  );
}
```

---

## `components/ManageBooking.js`

```js
"use client";

import { useState } from "react";
import { t } from "@/lib/i18n";
import { prettyDate, minutesUntil, CANCEL_LIMIT_HOURS } from "@/lib/booking";
import SlotPicker from "./SlotPicker";
import SwishBox from "./SwishBox";

// Customer page /b/<token>: see the booking, pay with Swish, cancel or change time (> 24 h before).
export default function ManageBooking({ lang, token, booking, swishNumber, salonPhone }) {
  const tx = t(lang);
  const locale = lang === "en" ? "en-GB" : "sv-SE";
  const [b, setB] = useState(booking);
  const [mode, setMode] = useState("view"); // view | move
  const [pick, setPick] = useState({ date: "", time: "" });
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);

  const active = b.status === "confirmed";
  const canChange = active && minutesUntil(b.appointment_date, b.appointment_time) > CANCEL_LIMIT_HOURS * 60;
  const errors = {
    taken: tx.errTaken,
    closed: tx.errClosed,
    too_late: tx.tooLate,
    not_active: tx.errNotActive,
  };

  async function call(payload) {
    setBusy(true);
    setError("");
    setMsg("");
    const res = await fetch("/api/manage", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token, ...payload }),
    }).catch(() => null);
    const data = res ? await res.json().catch(() => ({})) : {};
    setBusy(false);
    if (!res || !res.ok) {
      setError(errors[data.error] || tx.errGeneric);
      if (data.error === "taken") setReload((n) => n + 1);
      return null;
    }
    return data;
  }

  async function cancel() {
    if (!confirm(tx.confirmCancel)) return;
    if (await call({ action: "cancel" })) {
      setB((x) => ({ ...x, status: "cancelled" }));
      setMsg(tx.cancelledDone + (["swish_pending", "paid"].includes(b.payment_status) ? " " + tx.refundNote : ""));
    }
  }

  async function move() {
    if (!pick.time) return setError(tx.errPickTime);
    const data = await call({ action: "reschedule", date: pick.date, time: pick.time });
    if (data) {
      setB((x) => ({ ...x, appointment_date: data.date, appointment_time: data.time }));
      setMode("view");
      setMsg(tx.movedDone);
    }
  }

  const statusColor = {
    confirmed: "bg-emerald-500/15 text-emerald-300",
    completed: "bg-white/10 text-white/70",
    cancelled: "bg-red-500/15 text-red-300",
    no_show: "bg-red-500/15 text-red-300",
  }[b.status];

  return (
    <section className="mt-6 flex flex-col gap-4">
      <div className="rounded-3xl bg-gradient-to-br from-ink-700 via-ink-800 to-black p-6 shadow-2xl ring-1 ring-gold-400/30">
        <div className="flex items-start justify-between gap-3">
          <div>
            <p className="text-sm text-white/60">{tx.manageTitle}</p>
            <h1 className="text-2xl font-extrabold">{b.customer_name}</h1>
          </div>
          <span className={`rounded-full px-3 py-1 text-xs font-semibold ${statusColor}`}>{tx[`status_${b.status}`]}</span>
        </div>
        <div className="mt-5 grid grid-cols-2 gap-3 text-sm">
          <div>
            <p className="text-white/50">{tx.stepService}</p>
            <p className="font-semibold">{b.service_name}</p>
          </div>
          <div>
            <p className="text-white/50">{tx.swishAmount}</p>
            <p className="font-semibold">{b.service_price} kr</p>
          </div>
          <div>
            <p className="text-white/50">{tx.stepDay}</p>
            <p className="text-lg font-bold text-gold-300">{prettyDate(b.appointment_date, locale)}</p>
          </div>
          <div>
            <p className="text-white/50">{tx.stepTime}</p>
            <p className="text-lg font-bold text-gold-300">kl {b.appointment_time}</p>
          </div>
          <div>
            <p className="text-white/50">{tx.stepPayment}</p>
            <p>{tx[`pay_${b.payment_status}`]}</p>
          </div>
          <div>
            <p className="text-white/50">{tx.bookingCode}</p>
            <p className="font-mono tracking-widest">{b.booking_code}</p>
          </div>
        </div>
      </div>

      {msg && <p className="rounded-xl bg-emerald-500/15 px-3 py-2 text-sm text-emerald-300">✓ {msg}</p>}
      {error && (
        <p role="alert" className="rounded-xl bg-red-500/15 px-3 py-2 text-sm text-red-300">
          {error}
        </p>
      )}

      {active && b.payment_method === "swish" && b.payment_status !== "paid" && swishNumber && mode === "view" && (
        <SwishBox
          lang={lang}
          token={token}
          initialStatus={b.payment_status}
          swish={{ number: swishNumber, amount: b.service_price, ref: b.booking_code }}
        />
      )}

      {active && !canChange && (
        <div className="glass rounded-2xl p-4 text-sm text-white/70">
          <p>{tx.tooLate}</p>
          {salonPhone && (
            <a href={`tel:${salonPhone.replace(/\s/g, "")}`} className="btn-gold mt-3 block text-center">
              📞 {tx.callSalon}
            </a>
          )}
        </div>
      )}

      {canChange && mode === "view" && (
        <div className="flex gap-2">
          <button type="button" onClick={() => setMode("move")} className="btn-gold flex-1">
            {tx.rescheduleBtn}
          </button>
          <button
            type="button"
            onClick={cancel}
            disabled={busy}
            className="rounded-xl border border-red-400/40 px-4 py-3 text-sm text-red-300"
          >
            {tx.cancelBtn}
          </button>
        </div>
      )}

      {canChange && mode === "move" && (
        <div className="glass flex flex-col gap-4 rounded-3xl p-5">
          <SlotPicker lang={lang} value={pick} onChange={setPick} reloadKey={reload} />
          <div className="flex gap-2">
            <button type="button" onClick={move} disabled={busy || !pick.time} className="btn-gold flex-1">
              {busy ? "…" : pick.time ? tx.moveTo(pick.time) : tx.errPickTime}
            </button>
            <button
              type="button"
              onClick={() => setMode("view")}
              className="rounded-xl border border-white/15 px-4 py-3 text-sm text-white/60"
            >
              ✕
            </button>
          </div>
        </div>
      )}

      <a href="/" className="mt-2 text-center text-sm text-white/50 underline underline-offset-4">
        {tx.backHome}
      </a>
    </section>
  );
}
```

---

## `components/HomeTabs.js`

```js
"use client";

import { useState } from "react";
import { t } from "@/lib/i18n";
import BookingForm from "./BookingForm";
import RegisterForm from "./RegisterForm";
import FindCard from "./FindCard";

// Two tabs on the start page: "Boka tid" and "Mitt stämpelkort".
// Open the card tab directly with /?tab=kort (use this link in the QR code in the salon).
export default function HomeTabs({ lang, initialTab = "boka", swishEnabled = false }) {
  const tx = t(lang);
  const [tab, setTab] = useState(initialTab);

  function choose(next) {
    setTab(next);
    const url = next === "kort" ? "/?tab=kort" : "/";
    window.history.replaceState(null, "", url);
  }

  const tabs = [
    { id: "boka", label: tx.tabBook, icon: "📅" },
    { id: "kort", label: tx.tabCard, icon: "✂" },
  ];

  return (
    <div>
      <div role="tablist" className="glass grid grid-cols-2 gap-1 rounded-2xl p-1">
        {tabs.map((x) => (
          <button
            key={x.id}
            role="tab"
            type="button"
            aria-selected={tab === x.id}
            onClick={() => choose(x.id)}
            className={`rounded-xl px-3 py-3 text-sm font-semibold transition ${
              tab === x.id
                ? "bg-gradient-to-br from-gold-300 to-gold-500 text-black shadow-[0_0_20px_rgba(232,195,122,0.25)]"
                : "text-white/60 hover:text-white"
            }`}
          >
            <span aria-hidden className="mr-1.5">
              {x.icon}
            </span>
            {x.label}
          </button>
        ))}
      </div>

      <section className="glass mt-4 rounded-3xl p-5" role="tabpanel">
        {tab === "boka" ? (
          <BookingForm lang={lang} swishEnabled={swishEnabled} />
        ) : (
          <div className="flex flex-col gap-6">
            <div>
              <p className="mb-4 text-sm text-white/70">{tx.cardIntro}</p>
              <RegisterForm lang={lang} />
            </div>
            <div className="border-t border-white/10 pt-5">
              <FindCard lang={lang} />
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
```

---

## `components/AdminDashboard.js`

```js
"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { addDays, prettyDate, minutesUntil } from "@/lib/booking";

const STOP = "Avregistrera: STOP";

function Stat({ label, value, accent }) {
  return (
    <div className="glass rounded-2xl p-4">
      <p className="text-xs uppercase tracking-wider text-white/50">{label}</p>
      <p className={`mt-1 text-3xl font-extrabold ${accent ? "text-gold-300" : ""}`}>{value}</p>
    </div>
  );
}

function Stamps({ points = 0, small }) {
  const size = small ? "h-3 w-3" : "h-4 w-4";
  return (
    <div className="flex gap-1.5" title={`${points}/5`}>
      {[0, 1, 2, 3, 4].map((i) => (
        <span key={i} className={`${size} rounded-full ${i < points ? "bg-gold-400" : "border border-white/20"}`} />
      ))}
    </div>
  );
}

const hhmm = (t) => String(t || "").slice(0, 5);

const PAY = {
  pay_at_salon: { label: "Betalar på salongen", cls: "bg-white/10 text-white/70" },
  swish_awaiting: { label: "Swish – ej betald ännu", cls: "bg-amber-500/20 text-amber-300" },
  swish_pending: { label: "Swish – kontrollera appen", cls: "bg-sky-500/20 text-sky-300" },
  paid: { label: "Betald ✓", cls: "bg-emerald-500/20 text-emerald-300" },
};

export default function AdminDashboard({ stats, today, salon }) {
  const router = useRouter();
  const unauthorized = useCallback(() => router.refresh(), [router]);

  // ---------- Schema (day grid) ----------
  const [day, setDay] = useState(today);
  const [dayData, setDayData] = useState(null); // { locked, closed, slots, appointments, blocks }
  const [apptBusy, setApptBusy] = useState(null);
  const [apptNotice, setApptNotice] = useState("");
  const [fullCards, setFullCards] = useState({}); // appointment id -> customer (card was already 5/5)

  const loadAppts = useCallback(
    async (d = day) => {
      const res = await fetch(`/api/admin/appointments?date=${d}`, { cache: "no-store" });
      if (res.status === 401) return unauthorized();
      const data = await res.json().catch(() => ({}));
      if (data.date === d || !data.date) setDayData(data.error ? { error: true, slots: [], appointments: [], blocks: [] } : data);
    },
    [day, unauthorized]
  );

  useEffect(() => {
    setDayData(null);
    setApptNotice("");
    loadAppts(day);
    const timer = setInterval(() => loadAppts(day), 60_000); // refresh every minute
    return () => clearInterval(timer);
  }, [day, loadAppts]);

  async function post(url, body) {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) unauthorized();
    return { ok: res.ok, data };
  }

  async function complete(a) {
    setApptBusy(a.id);
    setApptNotice("");
    const { ok, data } = await post("/api/admin/appointments/complete", { id: a.id });
    setApptBusy(null);
    if (!ok) {
      setApptNotice("Fel – bokningen är redan klar, avbokad eller i framtiden.");
      return loadAppts();
    }
    const c = data.customer;
    if (!c) setApptNotice(`✓ ${a.customer_name}: klar (inget stämpelkort hittades).`);
    else if (!data.stamped) {
      setFullCards((m) => ({ ...m, [a.id]: c }));
      setApptNotice(`✓ ${a.customer_name}: klar. Kortet är redan fullt (5/5) – lös in gratis klippning.`);
    } else {
      setApptNotice(
        `✓ ${a.customer_name}: ${c.points}/5 stämplar` +
          (c.points >= 5 ? " 🎉 nästa klippning GRATIS" : "") +
          (data.smsSent ? " · SMS skickat" : " · SMS ej skickat")
      );
    }
    loadAppts();
    router.refresh();
  }

  async function cancel(a) {
    if (!confirm(`Avboka ${a.customer_name} kl ${hhmm(a.appointment_time)}?\nKunden får ett SMS om avbokningen.`)) return;
    setApptBusy(a.id);
    const { ok, data } = await post("/api/admin/appointments/cancel", { id: a.id });
    setApptBusy(null);
    setApptNotice(
      ok
        ? `✓ Avbokad: ${a.customer_name}${data.smsSent ? " · SMS skickat" : ""}` +
            (data.refund ? ` · OBS: kunden har Swishat ${data.refund} kr – återbetala.` : "")
        : "Fel – försök igen."
    );
    loadAppts();
    router.refresh();
  }

  async function noShow(a) {
    const fee = a.payment_status === "paid" ? 0 : Math.round(a.service_price / 2);
    const text = fee
      ? `Markera ${a.customer_name} som "Ej dykt upp"?\nKunden får ett SMS med en avgift på ${fee} kr (50 %) att Swisha.`
      : `Markera ${a.customer_name} som "Ej dykt upp"? (Redan betald – ingen extra avgift.)`;
    if (!confirm(text)) return;
    setApptBusy(a.id);
    const { ok, data } = await post("/api/admin/appointments/no-show", { id: a.id });
    setApptBusy(null);
    setApptNotice(
      ok
        ? `✓ ${a.customer_name}: ej dykt upp · avgift ${data.fee} kr` + (data.smsSent ? " · SMS skickat" : " · SMS ej skickat")
        : "Går inte – tiden har inte börjat än, eller bokningen är redan ändrad."
    );
    loadAppts();
  }

  async function payment(a, action) {
    setApptBusy(a.id);
    const { ok } = await post("/api/admin/appointments/payment", { id: a.id, action });
    setApptBusy(null);
    setApptNotice(ok ? `✓ Betalning registrerad för ${a.customer_name}` : "Fel – försök igen.");
    loadAppts();
  }

  async function setSlot(time, kind) {
    setApptBusy(time);
    const { ok, data } = await post("/api/admin/slot", { date: day, time, kind });
    setApptBusy(null);
    if (!ok) setApptNotice(data.error === "slot_booked" ? "Tiden är redan bokad." : "Fel – försök igen.");
    loadAppts();
  }

  async function toggleDay() {
    const closing = !dayData?.locked;
    const active = (dayData?.appointments || []).filter((a) => a.status === "confirmed").length;
    const q = closing
      ? `Stäng ${prettyDate(day)}? Kunderna ser 🔒 och kan inte boka.` +
        (active ? `\n\nOBS: ${active} bokning(ar) finns redan – avboka dem själv om de inte ska komma.` : "")
      : `Öppna ${prettyDate(day)} för bokning igen?`;
    if (!confirm(q)) return;
    const { ok } = await post("/api/admin/day", { date: day, closed: closing });
    setApptNotice(ok ? (closing ? "🔒 Dagen är stängd för bokning." : "🔓 Dagen är öppen igen.") : "Fel – försök igen.");
    loadAppts();
  }

  async function redeemFromAppt(a) {
    const c = fullCards[a.id];
    if (!c || !(await redeem(c))) return;
    setFullCards((m) => {
      const n = { ...m };
      delete n[a.id];
      return n;
    });
    loadAppts();
  }

  // ---------- Instant search ----------
  const [q, setQ] = useState("");
  const [results, setResults] = useState([]);
  const [searching, setSearching] = useState(false);
  const [selected, setSelected] = useState(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [smsText, setSmsText] = useState("");
  const [smsState, setSmsState] = useState("");
  const lastQuery = useRef("");

  useEffect(() => {
    const term = q.trim();
    lastQuery.current = term;
    if (term.length < 2) {
      setResults([]);
      setSearching(false);
      return;
    }
    setSearching(true);
    const timer = setTimeout(async () => {
      const res = await fetch(`/api/admin/search?q=${encodeURIComponent(term)}`);
      if (res.status === 401) return unauthorized();
      const data = await res.json().catch(() => ({}));
      if (lastQuery.current !== term) return; // user kept typing
      setResults(data.results || []);
      setSearching(false);
    }, 250);
    return () => clearTimeout(timer);
  }, [q, unauthorized]);

  function reminderTemplate(c) {
    const b = c.next_booking;
    if (b) {
      const when = b.appointment_date === today ? "idag" : prettyDate(b.appointment_date);
      return `Hej ${c.first_name}! Påminnelse om din tid hos ${salon} ${when} kl ${hhmm(b.appointment_time)}. Välkommen!`;
    }
    return `Hej ${c.first_name}! Det var ett tag sedan – välkommen tillbaka till ${salon}. Boka enkelt: ${window.location.origin}`;
  }

  function pick(c) {
    setSelected(c);
    setResults([]);
    setQ("");
    setNotice("");
    setSmsState("");
    setSmsText(reminderTemplate(c));
  }

  async function addVisit(c) {
    setBusy(true);
    setNotice("");
    const res = await fetch("/api/admin/add-visit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: c.id }),
    });
    const data = await res.json().catch(() => ({}));
    setBusy(false);
    if (res.status === 401) return unauthorized();
    if (!res.ok) {
      setNotice(data.error === "card_full_or_not_found" ? "Kortet är fullt – lös in gratis klippning först." : "Fel – försök igen.");
      return;
    }
    setSelected((s) => ({ ...s, ...data.customer }));
    setNotice(
      `✓ ${data.customer.first_name}: ${data.customer.points}/5` +
        (data.customer.points >= 5 ? " 🎉 GRATIS klippning!" : "") +
        (data.smsSent ? " · SMS skickat" : " · SMS ej skickat")
    );
    router.refresh();
  }

  // returns true when done
  async function redeem(c) {
    if (!confirm(`Lös in gratis klippning för ${c.first_name}? Kortet nollställs.`)) return false;
    setBusy(true);
    const res = await fetch("/api/admin/redeem", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: c.id }),
    });
    const data = await res.json().catch(() => ({}));
    setBusy(false);
    if (res.status === 401) {
      unauthorized();
      return false;
    }
    if (!res.ok) {
      setNotice("Fel – försök igen.");
      return false;
    }
    if (selected?.id === c.id) setSelected((s) => ({ ...s, ...data.customer }));
    const msg = `✓ Gratis klippning inlöst för ${data.customer.first_name}. Nytt kort: 0/5`;
    setNotice(msg);
    setApptNotice(msg);
    router.refresh();
    return true;
  }

  async function sendOne() {
    const text = smsText.trim();
    if (!text || !selected) return;
    setSmsState("sending");
    const res = await fetch("/api/admin/send-sms", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: selected.id, message: text }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) return unauthorized();
    if (res.ok) setSmsState("✓ SMS skickat");
    else if (data.error === "unsubscribed") setSmsState("Kunden har avregistrerat sig (STOP) – inget SMS skickat.");
    else setSmsState("Fel – SMS skickades inte.");
  }

  // ---------- Campaign (unchanged) ----------
  const [campaign, setCampaign] = useState("");
  const [sending, setSending] = useState(false);
  const [campaignResult, setCampaignResult] = useState("");

  async function sendCampaign() {
    const text = campaign.trim();
    if (!text) return;
    if (!confirm(`Skicka till ${stats.subscribed} kunder?\n\n${text}\n${STOP}`)) return;
    setSending(true);
    setCampaignResult("");
    const res = await fetch("/api/admin/campaign", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: text }),
    });
    const data = await res.json().catch(() => ({}));
    setSending(false);
    if (res.status === 401) return unauthorized();
    if (!res.ok) return setCampaignResult("Fel – kampanjen skickades inte.");
    setCampaignResult(`✓ Skickat: ${data.sent} av ${data.recipients}` + (data.failed ? ` · Misslyckades: ${data.failed}` : ""));
    setCampaign("");
  }

  async function logout() {
    await fetch("/api/admin/logout", { method: "POST" });
    router.refresh();
  }

  const appts = dayData?.appointments || [];
  const active = appts.filter((a) => a.status !== "cancelled");
  const cancelled = appts.filter((a) => a.status === "cancelled");
  const dayTitle = day === today ? "Dagens schema" : `Schema ${prettyDate(day)}`;
  const dayTotal = active.filter((a) => a.status !== "no_show").reduce((s, a) => s + (a.service_price || 0), 0);
  const weeklyClosed = dayData && !dayData.error && dayData.closed && !dayData.locked;

  // One row per 40-min slot (+ any booking at an odd time, e.g. from the old system)
  const rows = [];
  if (dayData && !dayData.error) {
    const times = new Set([...(dayData.slots || []).map((s) => s.time), ...active.map((a) => hhmm(a.appointment_time))]);
    for (const time of [...times].sort()) {
      const slot = (dayData.slots || []).find((s) => s.time === time);
      const appt = active.find((a) => hhmm(a.appointment_time) === time);
      const block = (dayData.blocks || []).find((b) => hhmm(b.slot_time) === time);
      if (appt || block || slot) rows.push({ time, appt, block, state: slot?.state });
    }
  }

  return (
    <main className="mx-auto max-w-2xl px-5 pb-16 pt-6">
      <header className="flex items-center justify-between">
        <h1 className="text-2xl font-bold">
          Admin <span className="text-gold-400">✂</span>
        </h1>
        <button onClick={logout} className="text-sm text-white/50 hover:text-white">
          Logga ut
        </button>
      </header>

      {/* Stats */}
      <section className="mt-6 grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Stat label="Bokningar idag" value={stats.bookingsToday} accent />
        <Stat label="Kunder totalt" value={stats.total} />
        <Stat label="Nya (7 dagar)" value={stats.newThisWeek} />
        <Stat label="Gratis klipp redo" value={stats.rewardsReady} />
      </section>

      {/* Schema */}
      <section className="glass mt-8 rounded-3xl p-5">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-lg font-semibold">{dayTitle}</h2>
          <div className="flex items-center gap-1 text-sm">
            <button
              onClick={() => setDay((d) => addDays(d, -1))}
              className="rounded-lg border border-white/15 px-2.5 py-1 text-white/70"
              aria-label="Föregående dag"
            >
              ◀
            </button>
            {day !== today && (
              <button onClick={() => setDay(today)} className="rounded-lg border border-white/15 px-2.5 py-1 text-white/70">
                Idag
              </button>
            )}
            <button
              onClick={() => setDay((d) => addDays(d, 1))}
              className="rounded-lg border border-white/15 px-2.5 py-1 text-white/70"
              aria-label="Nästa dag"
            >
              ▶
            </button>
          </div>
        </div>

        <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-white/40">
            {dayData && !dayData.error ? `${active.length} bokningar · ${dayTotal} kr` : ""}
          </p>
          {dayData && !dayData.error && (weeklyClosed && !dayData.locked ? (
            <span className="text-xs text-white/40">🔒 Stängt varje vecka (ändras i lib/booking.js)</span>
          ) : (
            <button
              onClick={toggleDay}
              className={`rounded-lg px-3 py-1.5 text-xs font-semibold ${
                dayData.locked ? "bg-gold-400 text-black" : "border border-white/20 text-white/70"
              }`}
            >
              {dayData.locked ? "🔓 Öppna dagen" : "🔒 Stäng dagen"}
            </button>
          ))}
        </div>

        {dayData?.locked && (
          <p className="mt-3 rounded-xl bg-gold-400/10 px-3 py-2 text-sm text-gold-300">🔒 Dagen är stängd – kunder kan inte boka.</p>
        )}
        {apptNotice && <p className="mt-3 rounded-xl bg-white/5 px-3 py-2 text-sm">{apptNotice}</p>}

        <ul className="mt-4 flex flex-col gap-2">
          {dayData === null && <p className="text-sm text-white/50">Laddar…</p>}
          {dayData?.error && <p className="text-sm text-red-300">Kunde inte läsa schemat. Försök igen.</p>}
          {dayData && !dayData.error && rows.length === 0 && <p className="text-sm text-white/50">Inga tider denna dag.</p>}
          {rows.map((row) => {
            const a = row.appt;
            const busyRow = apptBusy === (a?.id || row.time);

            // ---- booked by a customer ----
            if (a) {
              const done = a.status === "completed";
              const ns = a.status === "no_show";
              const full = fullCards[a.id];
              return (
                <li
                  key={a.id}
                  className={`rounded-2xl border-l-4 p-4 ${
                    ns ? "border-red-400 bg-red-500/5" : done ? "border-white/20 bg-white/[0.03]" : "border-emerald-500 bg-emerald-500/10"
                  }`}
                >
                  <div className="flex items-start gap-3">
                    <p className="w-14 shrink-0 text-lg font-bold text-gold-300">{row.time}</p>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-lg font-semibold">{a.customer_name}</p>
                      <p className="text-sm text-white/70">
                        {a.service_name} · {a.service_price} kr
                      </p>
                      <a href={`tel:${a.customer_phone}`} className="text-sm text-white/50" dir="ltr">
                        {a.customer_phone}
                      </a>
                      <p className="mt-1 flex flex-wrap gap-1.5 text-[11px]">
                        <span className={`rounded-full px-2 py-0.5 ${PAY[a.payment_status]?.cls}`}>{PAY[a.payment_status]?.label}</span>
                        <span className="rounded-full bg-white/5 px-2 py-0.5 text-white/40">#{a.booking_code}</span>
                        {a.reminder_sent && a.status === "confirmed" && (
                          <span className="rounded-full bg-white/5 px-2 py-0.5 text-white/40">påminnelse skickad</span>
                        )}
                      </p>
                    </div>
                    <Stamps points={a.customers?.points ?? 0} small />
                  </div>

                  {a.status === "confirmed" && (
                    <div className="mt-3 flex flex-wrap gap-2">
                      {day <= today ? (
                        <>
                          <button
                            onClick={() => complete(a)}
                            disabled={busyRow}
                            className="flex-1 rounded-xl bg-emerald-500 px-4 py-3 font-bold text-black transition active:scale-[0.98] disabled:opacity-60"
                          >
                            {busyRow ? "…" : "✓ Klar & +1 stämpel"}
                          </button>
                          {minutesUntil(day, row.time) <= 0 && (
                            <button
                              onClick={() => noShow(a)}
                              disabled={busyRow}
                              className="rounded-xl border border-red-400/50 px-3 py-3 text-sm text-red-300"
                            >
                              Ej dykt upp
                            </button>
                          )}
                        </>
                      ) : (
                        <span className="flex-1 self-center text-xs text-white/40">Kommande</span>
                      )}
                      <button
                        onClick={() => cancel(a)}
                        disabled={busyRow}
                        className="rounded-xl border border-white/15 px-3 py-3 text-sm text-white/60"
                      >
                        Avboka
                      </button>
                    </div>
                  )}
                  {["swish_pending", "swish_awaiting"].includes(a.payment_status) && a.status !== "cancelled" && (
                    <button
                      onClick={() => payment(a, "swish_ok")}
                      disabled={busyRow}
                      className="mt-2 w-full rounded-xl border border-sky-400/50 px-3 py-2 text-sm text-sky-300"
                    >
                      ✓ Swish mottagen ({a.service_price} kr, märkt {a.booking_code})
                    </button>
                  )}
                  {done && <p className="mt-3 text-sm text-emerald-300">✓ Klar</p>}
                  {ns && (
                    <div className="mt-3 flex items-center justify-between gap-2 text-sm">
                      <span className="text-red-300">
                        Ej dykt upp · avgift {a.no_show_fee} kr {a.no_show_fee_paid ? "· betald ✓" : ""}
                      </span>
                      {a.no_show_fee > 0 && !a.no_show_fee_paid && (
                        <button
                          onClick={() => payment(a, "fee_paid")}
                          disabled={busyRow}
                          className="rounded-lg border border-white/20 px-3 py-1.5 text-xs text-white/70"
                        >
                          Avgift betald
                        </button>
                      )}
                    </div>
                  )}
                  {full && (
                    <button onClick={() => redeemFromAppt(a)} disabled={busy} className="btn-gold mt-3 w-full">
                      🎁 Lös in gratis klippning för {full.first_name}
                    </button>
                  )}
                </li>
              );
            }

            // ---- drop-in / blocked ----
            if (row.block) {
              const dropin = row.block.kind === "dropin";
              return (
                <li
                  key={row.time}
                  className={`flex items-center gap-3 rounded-2xl p-3 ${dropin ? "bg-emerald-600/80" : "bg-white/5"}`}
                >
                  <p className={`w-14 shrink-0 text-lg font-bold ${dropin ? "text-white" : "text-white/40"}`}>{row.time}</p>
                  <p className={`flex-1 text-sm font-semibold ${dropin ? "text-white" : "text-white/40"}`}>
                    {dropin ? "Drop-in · Upptagen" : "Blockerad"}
                  </p>
                  <button
                    onClick={() => setSlot(row.time, null)}
                    disabled={busyRow}
                    className="rounded-lg border border-white/30 px-3 py-1.5 text-xs text-white/80"
                  >
                    {busyRow ? "…" : "Gör ledig"}
                  </button>
                </li>
              );
            }

            // ---- free time ----
            return (
              <li key={row.time} className="flex items-center gap-2 rounded-2xl bg-white/[0.06] p-3">
                <p className="w-14 shrink-0 text-lg font-bold text-white/80">{row.time}</p>
                <p className="flex-1 text-sm text-white/40">{row.state === "past" ? "Passerad" : "Ledig"}</p>
                <button
                  onClick={() => setSlot(row.time, "dropin")}
                  disabled={busyRow}
                  className="rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-bold text-black"
                >
                  {busyRow ? "…" : "+ Drop-in"}
                </button>
                <button
                  onClick={() => setSlot(row.time, "blocked")}
                  disabled={busyRow}
                  className="rounded-lg border border-white/20 px-3 py-1.5 text-xs text-white/60"
                >
                  Blockera
                </button>
              </li>
            );
          })}
        </ul>
        {cancelled.length > 0 && (
          <p className="mt-3 text-xs text-white/30">
            Avbokade:{" "}
            {cancelled
              .map((a) => `${hhmm(a.appointment_time)} ${a.customer_name}${a.cancelled_by === "customer" ? " (av kunden)" : ""}`)
              .join(" · ")}
          </p>
        )}
      </section>

      {/* Instant search */}
      <section className="glass mt-8 rounded-3xl p-5">
        <h2 className="text-lg font-semibold">Sök kund</h2>
        <p className="mt-1 text-sm text-white/50">Skriv en del av namnet eller numret – välj kunden i listan.</p>
        <div className="relative mt-3">
          <input
            className="input"
            type="search"
            placeholder="t.ex. Ali eller 4567"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            autoComplete="off"
          />
          {q.trim().length >= 2 && (
            <ul className="absolute inset-x-0 top-full z-10 mt-1 max-h-80 overflow-y-auto rounded-2xl border border-white/10 bg-ink-800 p-1 shadow-2xl">
              {searching && results.length === 0 && <li className="px-3 py-2 text-sm text-white/50">Söker…</li>}
              {!searching && results.length === 0 && (
                <li className="px-3 py-2 text-sm text-white/50">Ingen kund hittades.</li>
              )}
              {results.map((c) => (
                <li key={c.id}>
                  <button
                    onClick={() => pick(c)}
                    className="flex w-full items-center justify-between gap-3 rounded-xl px-3 py-2.5 text-left hover:bg-white/10"
                  >
                    <span>
                      <span className="font-semibold">{c.first_name}</span>
                      <span className="ml-2 text-sm text-white/50" dir="ltr">
                        {c.phone}
                      </span>
                    </span>
                    <Stamps points={c.points} small />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>

        {notice && <p className="mt-4 rounded-xl bg-white/5 px-3 py-2 text-sm">{notice}</p>}

        {selected && (
          <div className="mt-4 rounded-2xl bg-white/5 p-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-lg font-semibold">{selected.first_name}</p>
                <a href={`tel:${selected.phone}`} className="text-sm text-white/50" dir="ltr">
                  {selected.phone}
                </a>
                <p className="mt-1 text-xs text-white/40">
                  Besök totalt: {selected.total_visits} · Gratis klipp: {selected.rewards_redeemed}
                  {selected.unsubscribed_at ? " · avregistrerad SMS" : ""}
                </p>
                {selected.next_booking && (
                  <p className="mt-1 text-xs text-gold-300">
                    Nästa bokning: {prettyDate(selected.next_booking.appointment_date)} kl{" "}
                    {hhmm(selected.next_booking.appointment_time)} · {selected.next_booking.service_name}
                  </p>
                )}
              </div>
              <Stamps points={selected.points} />
            </div>

            <div className="mt-4 flex gap-2">
              {selected.points >= 5 ? (
                <button onClick={() => redeem(selected)} disabled={busy} className="btn-gold flex-1">
                  🎁 Lös in gratis klippning
                </button>
              ) : (
                <button onClick={() => addVisit(selected)} disabled={busy} className="btn-gold flex-1 text-lg">
                  {busy ? "…" : "+1 besök"}
                </button>
              )}
              <a
                href={`/card/${selected.id}`}
                target="_blank"
                rel="noreferrer"
                className="rounded-xl border border-white/15 px-4 py-3 text-sm text-white/70"
              >
                Kort
              </a>
            </div>

            <div className="mt-4 border-t border-white/10 pt-4">
              <p className="text-sm font-semibold">Skicka SMS / påminnelse</p>
              {selected.unsubscribed_at ? (
                <p className="mt-2 text-sm text-white/50">Kunden har svarat STOP – inga SMS.</p>
              ) : (
                <>
                  <textarea
                    className="input mt-2 min-h-24 text-sm"
                    maxLength={400}
                    value={smsText}
                    onChange={(e) => {
                      setSmsText(e.target.value);
                      setSmsState("");
                    }}
                  />
                  <div className="mt-2 flex items-center justify-between gap-3">
                    <span className="text-xs text-white/40">&quot;{STOP}&quot; läggs till automatiskt.</span>
                    <button
                      onClick={sendOne}
                      disabled={smsState === "sending" || !smsText.trim()}
                      className="btn-gold shrink-0 px-4 py-2 text-sm"
                    >
                      {smsState === "sending" ? "Skickar…" : "Skicka SMS"}
                    </button>
                  </div>
                  {smsState && smsState !== "sending" && <p className="mt-2 text-sm">{smsState}</p>}
                </>
              )}
            </div>
          </div>
        )}
      </section>

      {/* Campaign */}
      <section className="glass mt-8 rounded-3xl p-5">
        <h2 className="text-lg font-semibold">Skicka kampanj</h2>
        <p className="mt-1 text-sm text-white/50">
          Går endast till kunder som godkänt SMS ({stats.subscribed} st). &quot;{STOP}&quot; läggs till automatiskt.
        </p>
        <textarea
          className="input mt-3 min-h-32"
          maxLength={600}
          placeholder="t.ex. Helgerbjudande! 15% på skäggtrim lör–sön."
          value={campaign}
          onChange={(e) => setCampaign(e.target.value)}
        />
        <div className="mt-2 whitespace-pre-wrap rounded-xl bg-black/30 p-3 text-sm text-white/60">
          <span className="text-xs uppercase tracking-wider text-white/30">Förhandsvisning</span>
          {"\n"}
          {campaign.trim() || "…"}
          {"\n"}
          {STOP}
        </div>
        <div className="mt-3 flex items-center justify-between">
          <span className="text-xs text-white/40">{campaign.length}/600</span>
          <button
            onClick={sendCampaign}
            disabled={sending || !campaign.trim() || stats.subscribed === 0}
            className="btn-gold"
          >
            {sending ? "Skickar…" : "Skicka till alla"}
          </button>
        </div>
        {campaignResult && <p className="mt-3 text-sm">{campaignResult}</p>}
      </section>
    </main>
  );
}
```

---

## `components/FounderLogin.js`

```js
"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

export default function FounderLogin() {
  const router = useRouter();
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  async function onSubmit(e) {
    e.preventDefault();
    setLoading(true);
    setError("");
    const res = await fetch("/api/founder/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password }),
    });
    setLoading(false);
    if (res.ok) router.refresh();
    else setError("Fel lösenord");
  }

  return (
    <main className="flex min-h-dvh items-center justify-center p-5">
      <form onSubmit={onSubmit} className="glass w-full max-w-sm rounded-3xl p-6">
        <h1 className="text-2xl font-bold">
          Founder <span className="text-gold-400">◆</span>
        </h1>
        <p className="mt-1 text-sm text-white/50">Ekonomisk rapport</p>
        <input
          type="password"
          className="input mt-5"
          placeholder="Lösenord"
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          autoFocus
        />
        {error && <p className="mt-3 text-sm text-red-300">{error}</p>}
        <button className="btn-gold mt-5 w-full" disabled={loading || !password}>
          {loading ? "…" : "Logga in"}
        </button>
      </form>
    </main>
  );
}
```

---

## `components/FounderLogout.js`

```js
"use client";

import { useRouter } from "next/navigation";

export default function FounderLogout() {
  const router = useRouter();
  return (
    <button
      onClick={async () => {
        await fetch("/api/founder/logout", { method: "POST" });
        router.refresh();
      }}
      className="text-sm text-white/50 hover:text-white"
    >
      Logga ut
    </button>
  );
}
```

---

## `app/page.js`

```js
import Logo from "@/components/Logo";
import LanguageSwitch from "@/components/LanguageSwitch";
import HomeTabs from "@/components/HomeTabs";
import { getLang } from "@/lib/lang";
import { t } from "@/lib/i18n";
import { bokadirektUrl, swishNumber } from "@/lib/sms";

export const dynamic = "force-dynamic"; // free times + "today" must always be fresh

export default async function Home({ searchParams }) {
  const lang = await getLang();
  const tx = t(lang);
  const salon = process.env.NEXT_PUBLIC_SALON_NAME || "Salong";
  const params = await searchParams;
  const initialTab = params?.tab === "kort" ? "kort" : "boka";

  // Optional external booking link (Vercel variable BOKADIREKT_URL)
  const showBokadirekt = !!bokadirektUrl();

  return (
    <main className="relative mx-auto flex min-h-dvh max-w-md flex-col px-5 pb-10 pt-6">
      {/* soft gold glow in the background */}
      <div className="pointer-events-none absolute inset-x-0 top-0 -z-10 h-80 bg-[radial-gradient(ellipse_at_top,rgba(232,195,122,0.18),transparent_70%)]" />

      <header className="flex justify-end">
        <LanguageSwitch current={lang} />
      </header>

      <section className="mt-4 flex flex-col items-center text-center">
        <Logo size={72} />
        <p className="mt-3 text-sm uppercase tracking-[0.3em] text-gold-400">{salon}</p>
        <h1 className="mt-2 text-2xl font-extrabold leading-tight">{tx.offerTitle}</h1>
        <p className="mt-1 text-base text-gold-300">{tx.offerSub}</p>
      </section>

      <div className="mt-6">
        <HomeTabs lang={lang} initialTab={initialTab} swishEnabled={!!swishNumber()} />
      </div>

      {showBokadirekt && (
        // A small form (not a plain link) so bots that follow links don't trigger the owner SMS.
        <form action="/api/bokadirekt" method="post" target="_blank" className="mt-4">
          <button
            type="submit"
            className="flex w-full items-center justify-center gap-2 rounded-2xl border-2 border-gold-400/70 bg-gold-400/5 px-4 py-4 text-base font-bold text-gold-300 transition hover:bg-gold-400/15"
          >
            {tx.bokadirekt} <span aria-hidden>↗</span>
          </button>
        </form>
      )}

      <p className="mt-6 text-center text-xs text-white/40">{tx.privacy}</p>
    </main>
  );
}
```

---

## `app/b/[token]/page.js`

```js
import { notFound } from "next/navigation";
import Logo from "@/components/Logo";
import LanguageSwitch from "@/components/LanguageSwitch";
import ManageBooking from "@/components/ManageBooking";
import { db } from "@/lib/supabase";
import { getLang } from "@/lib/lang";
import { swishNumber, salonName } from "@/lib/sms";

export const dynamic = "force-dynamic";
export const metadata = { title: "Min bokning", robots: { index: false, follow: false } };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The customer's own booking page (link in the confirmation SMS).
export default async function BookingPage({ params }) {
  const { token } = await params;
  if (!UUID.test(token)) notFound();

  const { data: a } = await db()
    .from("appointments")
    .select("customer_name, service_name, service_price, appointment_date, appointment_time, status, payment_method, payment_status, booking_code, no_show_fee")
    .eq("manage_token", token)
    .maybeSingle();
  if (!a) notFound();

  const lang = await getLang();
  const phone = (process.env.SALON_PHONE || "").trim();

  return (
    <main className="relative mx-auto flex min-h-dvh max-w-md flex-col px-5 pb-10 pt-6">
      <div className="pointer-events-none absolute inset-x-0 top-0 -z-10 h-80 bg-[radial-gradient(ellipse_at_top,rgba(232,195,122,0.18),transparent_70%)]" />
      <header className="flex justify-end">
        <LanguageSwitch current={lang} />
      </header>
      <div className="mt-4 flex flex-col items-center text-center">
        <Logo size={56} />
        <p className="mt-3 text-xs uppercase tracking-[0.3em] text-gold-400">{salonName()}</p>
      </div>
      <ManageBooking
        lang={lang}
        token={token}
        booking={{ ...a, appointment_time: String(a.appointment_time).slice(0, 5) }}
        swishNumber={swishNumber()}
        salonPhone={phone}
      />
    </main>
  );
}
```

---

## `app/founder/page.js`

```js
import Link from "next/link";
import { isFounder } from "@/lib/founderAuth";
import { db } from "@/lib/supabase";
import { stockholmNow, addDays, dmy } from "@/lib/booking";
import FounderLogin from "@/components/FounderLogin";
import FounderLogout from "@/components/FounderLogout";

export const dynamic = "force-dynamic";
export const metadata = { title: "Founder", robots: { index: false, follow: false } };

const MONTHS = ["januari", "februari", "mars", "april", "maj", "juni", "juli", "augusti", "september", "oktober", "november", "december"];

// Founder's share in percent (Vercel variable FOUNDER_SHARE_PERCENT, default 10)
function sharePercent() {
  const n = Number(process.env.FOUNDER_SHARE_PERCENT || 10);
  return Number.isFinite(n) && n >= 0 && n <= 100 ? n : 10;
}

const kr = (n) => `${Math.round(n).toLocaleString("sv-SE")} kr`;

function lastDayOfMonth(y, m) {
  return new Date(Date.UTC(y, m, 0)).getUTCDate(); // m = 1..12
}

function Card({ label, value, sub, accent }) {
  return (
    <div className={`rounded-2xl p-4 ${accent ? "bg-gradient-to-br from-gold-300 to-gold-500 text-black" : "glass"}`}>
      <p className={`text-xs uppercase tracking-wider ${accent ? "text-black/60" : "text-white/50"}`}>{label}</p>
      <p className="mt-1 text-2xl font-extrabold">{value}</p>
      {sub && <p className={`text-xs ${accent ? "text-black/60" : "text-white/40"}`}>{sub}</p>}
    </div>
  );
}

// /founder?m=2026-12  – daily + monthly report of COMPLETED website bookings and the founder's 10 %.
export default async function FounderPage({ searchParams }) {
  if (!(await isFounder())) return <FounderLogin />;

  const now = stockholmNow();
  const params = await searchParams;
  const m = /^\d{4}-\d{2}$/.test(params?.m || "") ? params.m : now.date.slice(0, 7);
  const [y, mo] = m.split("-").map(Number);
  const from = `${m}-01`;
  const to = `${m}-${String(lastDayOfMonth(y, mo)).padStart(2, "0")}`;
  const prev = addDays(from, -1).slice(0, 7);
  const next = addDays(to, 1).slice(0, 7);
  const pct = sharePercent();

  const [{ data: rows, error }, { data: all }, upcoming] = await Promise.all([
    db().rpc("founder_report", { p_from: from, p_to: to }),
    db().rpc("founder_report", { p_from: "2000-01-01", p_to: now.date }),
    db()
      .from("appointments")
      .select("id", { count: "exact", head: true })
      .eq("status", "confirmed")
      .gte("appointment_date", now.date),
  ]);

  const days = (rows || []).map((r) => ({ ...r, day: String(r.day).slice(0, 10) }));
  const monthBookings = days.reduce((s, r) => s + r.bookings, 0);
  const monthRevenue = days.reduce((s, r) => s + r.revenue, 0);
  const todayRow = days.find((r) => r.day === now.date) || { bookings: 0, revenue: 0 };
  const allRevenue = (all || []).reduce((s, r) => s + r.revenue, 0);
  const allBookings = (all || []).reduce((s, r) => s + r.bookings, 0);

  return (
    <main className="mx-auto max-w-2xl px-5 pb-16 pt-6">
      <header className="flex items-center justify-between">
        <h1 className="text-2xl font-bold">
          Founder <span className="text-gold-400">◆</span>
        </h1>
        <FounderLogout />
      </header>
      <p className="mt-1 text-sm text-white/50">
        Genomförda bokningar via webbplatsen · din andel {pct} %
      </p>

      {error && <p className="mt-4 rounded-xl bg-red-500/15 px-3 py-2 text-sm text-red-300">Kunde inte läsa rapporten.</p>}

      <section className="mt-6 grid grid-cols-2 gap-3">
        <Card label="Idag" value={kr(todayRow.revenue)} sub={`${todayRow.bookings} bokningar`} />
        <Card label={`Din vinst idag (${pct} %)`} value={kr((todayRow.revenue * pct) / 100)} accent />
        <Card label={`${MONTHS[mo - 1]} ${y}`} value={kr(monthRevenue)} sub={`${monthBookings} bokningar`} />
        <Card label={`Din vinst ${MONTHS[mo - 1]}`} value={kr((monthRevenue * pct) / 100)} accent />
        <Card label="Totalt sedan start" value={kr(allRevenue)} sub={`${allBookings} bokningar`} />
        <Card label="Din vinst totalt" value={kr((allRevenue * pct) / 100)} sub={`${upcoming.count ?? 0} kommande bokningar`} accent />
      </section>

      <section className="glass mt-8 rounded-3xl p-5">
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-semibold capitalize">
            {MONTHS[mo - 1]} {y}
          </h2>
          <div className="flex gap-1 text-sm">
            <Link href={`/founder?m=${prev}`} className="rounded-lg border border-white/15 px-2.5 py-1 text-white/70">
              ◀
            </Link>
            <Link href={`/founder?m=${next}`} className="rounded-lg border border-white/15 px-2.5 py-1 text-white/70">
              ▶
            </Link>
          </div>
        </div>

        {days.length === 0 ? (
          <p className="mt-4 text-sm text-white/50">Inga genomförda bokningar denna månad.</p>
        ) : (
          <table className="mt-4 w-full text-sm">
            <thead>
              <tr className="text-left text-xs uppercase tracking-wider text-white/40">
                <th className="pb-2 font-normal">Datum</th>
                <th className="pb-2 text-right font-normal">Bokn.</th>
                <th className="pb-2 text-right font-normal">Omsättning</th>
                <th className="pb-2 text-right font-normal">{pct} %</th>
              </tr>
            </thead>
            <tbody>
              {days.map((r) => (
                <tr key={r.day} className="border-t border-white/5">
                  <td className="py-2">{dmy(r.day)}</td>
                  <td className="py-2 text-right">{r.bookings}</td>
                  <td className="py-2 text-right">{kr(r.revenue)}</td>
                  <td className="py-2 text-right font-semibold text-gold-300">{kr((r.revenue * pct) / 100)}</td>
                </tr>
              ))}
              <tr className="border-t border-gold-400/30 font-bold">
                <td className="py-2">Summa</td>
                <td className="py-2 text-right">{monthBookings}</td>
                <td className="py-2 text-right">{kr(monthRevenue)}</td>
                <td className="py-2 text-right text-gold-300">{kr((monthRevenue * pct) / 100)}</td>
              </tr>
            </tbody>
          </table>
        )}
        <p className="mt-4 text-xs text-white/30">
          Räknas: bokningar gjorda på webbplatsen som barberaren markerat &quot;Klar&quot;. Drop-ins, avbokade och &quot;ej dykt upp&quot; räknas inte.
        </p>
      </section>
    </main>
  );
}
```

---

## `app/api/days/route.js`

```js
import { NextResponse } from "next/server";
import { loadDays } from "@/lib/schedule";

export const dynamic = "force-dynamic";

// GET /api/days -> { days: [{ date: "2026-12-03", closed: false }, ...] }
export async function GET() {
  try {
    return NextResponse.json({ days: await loadDays() });
  } catch (err) {
    console.error("days failed", err);
    return NextResponse.json({ error: "server" }, { status: 500 });
  }
}
```

---

## `app/api/slots/route.js`

```js
import { NextResponse } from "next/server";
import { loadDay } from "@/lib/schedule";
import { isValidIsoDate, stockholmNow, addDays, DAYS_AHEAD } from "@/lib/booking";

export const dynamic = "force-dynamic";

// GET /api/slots?date=2026-12-03
//  -> { closed: false, slots: [{ time: "11:00", state: "free" | "booked" | "blocked" | "past" }, ...] }
// GDPR: the public only sees the state ("Upptagen"), never names or numbers.
export async function GET(request) {
  const date = new URL(request.url).searchParams.get("date");
  const now = stockholmNow();
  if (!isValidIsoDate(date)) return NextResponse.json({ error: "bad_request" }, { status: 400 });
  if (date < now.date || date > addDays(now.date, DAYS_AHEAD)) return NextResponse.json({ closed: true, slots: [] });

  try {
    const day = await loadDay(date);
    // a closed day shows a 🔒 and no times at all
    return NextResponse.json(day.closed ? { closed: true, slots: [] } : { closed: false, slots: day.slots });
  } catch (err) {
    console.error("slots failed", err);
    return NextResponse.json({ error: "server" }, { status: 500 });
  }
}
```

---

## `app/api/book/route.js`

```js
import { NextResponse } from "next/server";
import { db } from "@/lib/supabase";
import { sendSms, notifyAdmin, manageUrl, salonName, swishNumber } from "@/lib/sms";
import { normalizeSwedishMobile } from "@/lib/phone";
import { bookingProblem } from "@/lib/schedule";
import { t, pickLang } from "@/lib/i18n";
import {
  findService, isValidIsoDate, stockholmNow, addDays, dmy, minutesUntil,
  DAYS_AHEAD, REMINDER_WINDOW_MINUTES,
} from "@/lib/booking";

const DB_ERRORS = {
  day_closed: ["closed", 409],
  slot_blocked: ["taken", 409],
  too_many_bookings: ["too_many", 429],
};

// Customer books a time on the start page.
export async function POST(request) {
  const body = await request.json().catch(() => null);
  if (!body) return NextResponse.json({ error: "bad_request" }, { status: 400 });

  const name = String(body.name || "").trim().replace(/\s+/g, " ").slice(0, 80);
  const phone = normalizeSwedishMobile(String(body.phone || ""));
  const service = findService(body.service);
  const date = String(body.date || "");
  const time = String(body.time || "");
  const lang = pickLang(body.lang);
  // Swish only if the salon has a Swish number
  const payment = body.payment === "swish" && swishNumber() ? "swish" : "salon";
  const now = stockholmNow();

  if (!name) return NextResponse.json({ error: "name" }, { status: 400 });
  if (!phone) return NextResponse.json({ error: "phone" }, { status: 400 });
  if (body.terms !== true) return NextResponse.json({ error: "terms" }, { status: 400 });
  if (!service || !isValidIsoDate(date) || !/^\d{2}:\d{2}$/.test(time)) {
    return NextResponse.json({ error: "bad_request" }, { status: 400 });
  }
  if (date > addDays(now.date, DAYS_AHEAD)) return NextResponse.json({ error: "taken" }, { status: 409 });

  try {
    const problem = await bookingProblem(date, time);
    if (problem) return NextResponse.json({ error: problem }, { status: 409 });
  } catch (err) {
    console.error("isBookable failed", err);
    return NextResponse.json({ error: "server" }, { status: 500 });
  }

  // If the time is less than 2 hours away, the confirmation SMS is enough – no extra reminder.
  const startsSoon = minutesUntil(date, time, now) <= REMINDER_WINDOW_MINUTES;

  const { data, error } = await db().rpc("book_appointment", {
    p_name: name,
    p_phone: phone,
    p_lang: lang,
    p_service_name: service.name,
    p_service_price: service.price,
    p_duration_min: service.duration,
    p_date: date,
    p_time: time,
    p_marketing: body.marketing === true,
    p_reminder_sent: startsSoon,
    p_payment_method: payment,
  });

  if (error) {
    if (error.code === "23P01") return NextResponse.json({ error: "taken" }, { status: 409 });
    const known = Object.keys(DB_ERRORS).find((k) => String(error.message).includes(k));
    if (known) return NextResponse.json({ error: DB_ERRORS[known][0] }, { status: DB_ERRORS[known][1] });
    console.error("book_appointment failed", error);
    return NextResponse.json({ error: "server" }, { status: 500 });
  }

  // 1) Confirmation SMS to the customer (with "cancel/change" link + Swish details)
  const tx = t(lang);
  const firstName = name.split(" ")[0];
  let text = tx.smsBooked3(firstName, salonName(), service.name, service.price, dmy(date), time, manageUrl(data.manage_token));
  if (payment === "swish") text += ` ${tx.smsSwish(service.price, swishNumber(), data.booking_code)}`;
  const sms = await sendSms(phone, text);

  // 2) SMS to the salon owner
  const local = "0" + phone.slice(3); // +46701234567 -> 0701234567
  await notifyAdmin(
    `Ny bokning: ${dmy(date)} kl ${time} – ${service.name} (${service.price} kr) – ${name}, ${local}. ` +
      `Betalning: ${payment === "swish" ? "Swish" : "på salongen"}. Kod ${data.booking_code}`
  );

  return NextResponse.json({
    ok: true,
    points: data.points,
    isNew: data.is_new,
    smsSent: sms.ok,
    token: data.manage_token,
    code: data.booking_code,
    payment,
    swish: payment === "swish" ? { number: swishNumber(), amount: service.price, ref: data.booking_code } : null,
  });
}
```

---

## `app/api/manage/route.js`

```js
import { NextResponse } from "next/server";
import { db } from "@/lib/supabase";
import { sendSms, notifyAdmin, manageUrl, salonName } from "@/lib/sms";
import { bookingProblem } from "@/lib/schedule";
import { t } from "@/lib/i18n";
import { isValidIsoDate, stockholmNow, addDays, dmy, minutesUntil, DAYS_AHEAD, REMINDER_WINDOW_MINUTES } from "@/lib/booking";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const hhmm = (x) => String(x).slice(0, 5);

// Customer's own booking (link /b/<token> from the SMS).
// POST { token, action: "paid" | "cancel" | "reschedule", date?, time? }
export async function POST(request) {
  const body = await request.json().catch(() => ({}));
  const token = String(body.token || "");
  if (!UUID.test(token)) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const { data: a, error } = await db()
    .from("appointments")
    .select("id, customer_name, customer_phone, service_name, service_price, appointment_date, appointment_time, status, payment_method, payment_status, booking_code, customers(lang)")
    .eq("manage_token", token)
    .maybeSingle();
  if (error) return NextResponse.json({ error: "server" }, { status: 500 });
  if (!a) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const tx = t(a.customers?.lang);
  const first = a.customer_name.split(" ")[0];
  const local = "0" + a.customer_phone.slice(3);

  // "Jag har betalat" -> barber has to check the Swish app
  if (body.action === "paid") {
    if (a.payment_status !== "swish_awaiting") return NextResponse.json({ ok: true, payment_status: a.payment_status });
    const { error: e } = await db()
      .from("appointments")
      .update({ payment_status: "swish_pending" })
      .eq("id", a.id)
      .eq("payment_status", "swish_awaiting");
    if (e) return NextResponse.json({ error: "server" }, { status: 500 });
    await notifyAdmin(
      `Swish att kontrollera: ${a.service_price} kr från ${a.customer_name} (${local}), märkt ${a.booking_code}. ` +
        `Tid ${dmy(a.appointment_date)} kl ${hhmm(a.appointment_time)}.`
    );
    return NextResponse.json({ ok: true, payment_status: "swish_pending" });
  }

  if (body.action === "cancel") {
    const { error: e } = await db().rpc("cancel_by_token", { p_token: token });
    if (e) return rpcError(e);
    await sendSms(a.customer_phone, tx.smsSelfCancelled(first, salonName(), dmy(a.appointment_date), hhmm(a.appointment_time)));
    const paid = ["swish_pending", "paid"].includes(a.payment_status);
    await notifyAdmin(
      `Avbokad av kunden: ${dmy(a.appointment_date)} kl ${hhmm(a.appointment_time)} – ${a.customer_name}, ${local}.` +
        (paid ? ` Har betalat ${a.service_price} kr med Swish – återbetala.` : "")
    );
    return NextResponse.json({ ok: true, status: "cancelled" });
  }

  if (body.action === "reschedule") {
    const date = String(body.date || "");
    const time = String(body.time || "");
    const now = stockholmNow();
    if (!isValidIsoDate(date) || !/^\d{2}:\d{2}$/.test(time) || date > addDays(now.date, DAYS_AHEAD)) {
      return NextResponse.json({ error: "bad_request" }, { status: 400 });
    }
    const problem = await bookingProblem(date, time);
    if (problem) return NextResponse.json({ error: problem }, { status: 409 });

    const { error: e } = await db().rpc("reschedule_appointment", {
      p_token: token,
      p_date: date,
      p_time: time,
      p_reminder_sent: minutesUntil(date, time, now) <= REMINDER_WINDOW_MINUTES,
    });
    if (e) return rpcError(e);
    await sendSms(a.customer_phone, tx.smsMoved(first, salonName(), dmy(date), time, manageUrl(token)));
    await notifyAdmin(
      `Ändrad tid: ${a.customer_name} (${local}) flyttade från ${dmy(a.appointment_date)} kl ${hhmm(a.appointment_time)} ` +
        `till ${dmy(date)} kl ${time} – ${a.service_name}.`
    );
    return NextResponse.json({ ok: true, date, time });
  }

  return NextResponse.json({ error: "bad_request" }, { status: 400 });
}

function rpcError(e) {
  const m = String(e.message || "");
  if (e.code === "23P01" || m.includes("slot_blocked")) return NextResponse.json({ error: "taken" }, { status: 409 });
  if (m.includes("day_closed")) return NextResponse.json({ error: "closed" }, { status: 409 });
  if (m.includes("too_late")) return NextResponse.json({ error: "too_late" }, { status: 409 });
  if (m.includes("not_active")) return NextResponse.json({ error: "not_active" }, { status: 409 });
  console.error("manage rpc failed", e);
  return NextResponse.json({ error: "server" }, { status: 500 });
}
```

---

## `app/api/bokadirekt/route.js`

```js
import { NextResponse } from "next/server";
import { db } from "@/lib/supabase";
import { notifyAdmin, bokadirektUrl } from "@/lib/sms";

// Max one alert SMS every 2 minutes (protects your SMS credit against bots / double clicks).
// Every click is still saved in the table bokadirekt_clicks.
const SMS_EVERY_MINUTES = 2;

// The "Boka i Bokadirekt" button posts here -> log + SMS to the owner -> redirect to Bokadirekt.
export async function POST(request) {
  const target = bokadirektUrl();
  if (!target) return NextResponse.redirect(new URL("/", request.url), 303);

  try {
    const since = new Date(Date.now() - SMS_EVERY_MINUTES * 60_000).toISOString();
    const { data: recent } = await db()
      .from("bokadirekt_clicks")
      .select("id")
      .eq("sms_sent", true)
      .gte("created_at", since)
      .limit(1);
    let smsSent = false;
    if (!recent?.length) {
      smsSent = (await notifyAdmin("En kund har klickat vidare till Bokadirekt för att boka tid")).ok;
    }
    await db().from("bokadirekt_clicks").insert({ sms_sent: smsSent });
  } catch (err) {
    console.error("bokadirekt click log failed", err); // never stop the customer
  }

  return NextResponse.redirect(target, 303);
}
```

---

## `app/api/founder/login/route.js`

```js
import { NextResponse } from "next/server";
import { FOUNDER_COOKIE, checkFounderPassword, founderSessionValue } from "@/lib/founderAuth";

export async function POST(request) {
  const { password } = await request.json().catch(() => ({}));
  if (!checkFounderPassword(password)) {
    await new Promise((r) => setTimeout(r, 800));
    return NextResponse.json({ error: "wrong_password" }, { status: 401 });
  }
  const res = NextResponse.json({ ok: true });
  res.cookies.set(FOUNDER_COOKIE, founderSessionValue(), {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: 60 * 60 * 24 * 30,
  });
  return res;
}
```

---

## `app/api/founder/logout/route.js`

```js
import { NextResponse } from "next/server";
import { FOUNDER_COOKIE } from "@/lib/founderAuth";

export async function POST() {
  const res = NextResponse.json({ ok: true });
  res.cookies.set(FOUNDER_COOKIE, "", { path: "/", maxAge: 0 });
  return res;
}
```

---

## `app/api/admin/appointments/route.js`

```js
import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/adminGuard";
import { loadDay } from "@/lib/schedule";
import { isValidIsoDate, stockholmNow } from "@/lib/booking";

export const dynamic = "force-dynamic";

// GET /api/admin/appointments?date=2026-12-03  (default: today)
// -> the day's grid with full customer details (admin only)
export async function GET(request) {
  const denied = await requireAdmin();
  if (denied) return denied;

  let date = new URL(request.url).searchParams.get("date");
  if (!isValidIsoDate(date)) date = stockholmNow().date;

  try {
    const day = await loadDay(date, { withDetails: true });
    return NextResponse.json({ date, ...day });
  } catch (err) {
    console.error("admin day failed", err);
    return NextResponse.json({ error: "server" }, { status: 500 });
  }
}
```

---

## `app/api/admin/appointments/cancel/route.js`

```js
import { NextResponse } from "next/server";
import { db } from "@/lib/supabase";
import { requireAdmin } from "@/lib/adminGuard";
import { sendSms } from "@/lib/sms";
import { t } from "@/lib/i18n";
import { dmy } from "@/lib/booking";

// Cancel a booking (frees the time). Sends a short "your time is cancelled" SMS.
export async function POST(request) {
  const denied = await requireAdmin();
  if (denied) return denied;

  const { id, notify = true } = await request.json().catch(() => ({}));
  if (!id) return NextResponse.json({ error: "missing_id" }, { status: 400 });

  const { data: a, error } = await db()
    .from("appointments")
    .update({ status: "cancelled", cancelled_at: new Date().toISOString(), cancelled_by: "admin" })
    .eq("id", id)
    .eq("status", "confirmed")
    .select("id, customer_name, customer_phone, appointment_date, appointment_time, payment_status, service_price, customers(lang)")
    .maybeSingle();
  if (error) {
    console.error("cancel failed", error);
    return NextResponse.json({ error: "server" }, { status: 500 });
  }
  if (!a) return NextResponse.json({ error: "not_confirmed" }, { status: 409 });

  let smsSent = false;
  if (notify) {
    const lang = a.customers?.lang;
    const tx = t(lang);
    const salon = process.env.NEXT_PUBLIC_SALON_NAME || "Salong";
    const day = dmy(a.appointment_date);
    const text = tx.smsCancelled(a.customer_name.split(" ")[0], salon, day, String(a.appointment_time).slice(0, 5));
    smsSent = (await sendSms(a.customer_phone, `${text}\n${tx.stopFooter}`)).ok;
  }
  // paid with Swish -> remind the barber to refund
  const refund = ["swish_pending", "paid"].includes(a.payment_status) ? a.service_price : 0;
  return NextResponse.json({ ok: true, smsSent, refund });
}
```

---

## `app/api/admin/appointments/no-show/route.js`

```js
import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/adminGuard";
import { db } from "@/lib/supabase";
import { sendSms, salonName, swishNumber } from "@/lib/sms";
import { t } from "@/lib/i18n";
import { dmy } from "@/lib/booking";

// "Ej dykt upp": booking -> no_show, 50 % fee, SMS with Swish details to the customer.
export async function POST(request) {
  const denied = await requireAdmin();
  if (denied) return denied;

  const { id } = await request.json().catch(() => ({}));
  if (!id) return NextResponse.json({ error: "missing_id" }, { status: 400 });

  const { data: a, error } = await db().rpc("mark_no_show", { p_appointment_id: id });
  if (error) {
    console.error("mark_no_show failed", error);
    return NextResponse.json({ error: "server" }, { status: 500 });
  }
  if (!a) return NextResponse.json({ error: "not_confirmed" }, { status: 409 });

  const { data: c } = await db().from("customers").select("lang").eq("phone", a.customer_phone).maybeSingle();
  const tx = t(c?.lang);
  const first = a.customer_name.split(" ")[0];
  const day = dmy(a.appointment_date);
  const time = String(a.appointment_time).slice(0, 5);
  const swish = swishNumber();

  const text =
    a.no_show_fee > 0
      ? tx.smsNoShow(first, salonName(), day, time, a.no_show_fee, swish, `NS ${a.booking_code}`)
      : tx.smsNoShowPaid(first, salonName(), day, time);
  const sms = await sendSms(a.customer_phone, text);

  return NextResponse.json({ ok: true, fee: a.no_show_fee, smsSent: sms.ok, smsError: sms.ok ? null : sms.error });
}
```

---

## `app/api/admin/appointments/payment/route.js`

```js
import { NextResponse } from "next/server";
import { db } from "@/lib/supabase";
import { requireAdmin } from "@/lib/adminGuard";

// POST { id, action: "swish_ok" }  -> barber saw the Swish payment in the app (status "paid")
// POST { id, action: "fee_paid" }  -> no-show fee received
export async function POST(request) {
  const denied = await requireAdmin();
  if (denied) return denied;

  const { id, action } = await request.json().catch(() => ({}));
  if (!id) return NextResponse.json({ error: "missing_id" }, { status: 400 });

  let q;
  if (action === "swish_ok") {
    q = db()
      .from("appointments")
      .update({ payment_status: "paid", paid_at: new Date().toISOString() })
      .eq("id", id)
      .in("payment_status", ["swish_awaiting", "swish_pending"]);
  } else if (action === "fee_paid") {
    q = db().from("appointments").update({ no_show_fee_paid: true }).eq("id", id).eq("status", "no_show");
  } else {
    return NextResponse.json({ error: "bad_request" }, { status: 400 });
  }

  const { data, error } = await q.select("id");
  if (error) {
    console.error("payment update failed", error);
    return NextResponse.json({ error: "server" }, { status: 500 });
  }
  if (!data.length) return NextResponse.json({ error: "not_changed" }, { status: 409 });
  return NextResponse.json({ ok: true });
}
```

---

## `app/api/admin/day/route.js`

```js
import { NextResponse } from "next/server";
import { db } from "@/lib/supabase";
import { requireAdmin } from "@/lib/adminGuard";
import { isValidIsoDate } from "@/lib/booking";

// 🔒 Close / open a whole day.  POST { date, closed: true | false }
// Existing bookings that day are NOT cancelled automatically (the barber decides).
export async function POST(request) {
  const denied = await requireAdmin();
  if (denied) return denied;

  const { date, closed } = await request.json().catch(() => ({}));
  if (!isValidIsoDate(date)) return NextResponse.json({ error: "bad_request" }, { status: 400 });

  const { error } = closed
    ? await db().from("closed_days").upsert({ day: date }, { onConflict: "day" })
    : await db().from("closed_days").delete().eq("day", date);
  if (error) {
    console.error("closed day failed", error);
    return NextResponse.json({ error: "server" }, { status: 500 });
  }
  return NextResponse.json({ ok: true, date, closed: !!closed });
}
```

---

## `app/api/admin/slot/route.js`

```js
import { NextResponse } from "next/server";
import { db } from "@/lib/supabase";
import { requireAdmin } from "@/lib/adminGuard";
import { isValidIsoDate, daySlots } from "@/lib/booking";

// One time in the grid.  POST { date, time, kind: "dropin" | "blocked" | null }
//  dropin  = walk-in in the chair (green "Upptagen" online)
//  blocked = time switched off
//  null    = make the time free again
export async function POST(request) {
  const denied = await requireAdmin();
  if (denied) return denied;

  const { date, time, kind } = await request.json().catch(() => ({}));
  if (!isValidIsoDate(date) || !daySlots(date).includes(time)) {
    return NextResponse.json({ error: "bad_request" }, { status: 400 });
  }

  if (!kind) {
    const { error } = await db().from("slot_blocks").delete().eq("day", date).eq("slot_time", time);
    if (error) return NextResponse.json({ error: "server" }, { status: 500 });
    return NextResponse.json({ ok: true });
  }
  if (!["dropin", "blocked"].includes(kind)) return NextResponse.json({ error: "bad_request" }, { status: 400 });

  const { error } = await db().rpc("set_slot_block", { p_date: date, p_time: time, p_kind: kind });
  if (error) {
    if (String(error.message).includes("slot_booked")) return NextResponse.json({ error: "slot_booked" }, { status: 409 });
    console.error("set_slot_block failed", error);
    return NextResponse.json({ error: "server" }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}
```

---

## `.env.example`

```bash
# ---- Supabase (Project Settings > API) ----
SUPABASE_URL=https://xxxxxxxx.supabase.co
SUPABASE_SERVICE_ROLE_KEY=paste-service-role-key-here

# ---- 46elks (https://46elks.com/account) ----
ELKS_API_USERNAME=uxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
ELKS_API_PASSWORD=xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
# Sender name: max 11 letters/digits, must start with a letter (e.g. SalongX)
ELKS_SENDER=SalongX
# "yes" = test mode, no real SMS is sent and nothing is charged. Set to "no" when going live.
ELKS_DRY_RUN=yes
# Optional: secret word used in the 46elks incoming-SMS URL (for STOP replies)
ELKS_WEBHOOK_SECRET=choose-a-random-word

# ---- Admin ----
ADMIN_PASSWORD=choose-a-strong-password

# ---- Site ----
NEXT_PUBLIC_SITE_URL=https://your-project.vercel.app
NEXT_PUBLIC_SALON_NAME=Salong X
# Optional: Google review link added to the end of the visit SMS (leave empty to skip)
NEXT_PUBLIC_GOOGLE_REVIEW_URL=https://g.page/r/your-salon-id/review

# ---- Booking (new) ----
# Secret word that protects the SMS-reminder job (/api/cron/reminders). Long random text, letters+digits only.
CRON_SECRET=choose-a-long-random-secret-123

# ---- Version 3 (new) ----
# Salon owner's mobile: gets an SMS for every new booking, cancellation, Swish payment and Bokadirekt click
ADMIN_PHONE_NUMBER=+46701234567
# Swish number shown to customers (Swish Företag / Handel). Leave empty to hide "Betala nu med Swish".
SALON_SWISH_NUMBER=123 456 78 90
# Bokadirekt page (replaces NEXT_PUBLIC_BOKADIREKT_URL – the old name still works)
BOKADIREKT_URL=https://www.bokadirekt.se/places/your-salon-12345
# Optional: salon phone shown when a customer can no longer cancel online (< 24 h)
SALON_PHONE=035-123 45 67
# Password for the founder report at /founder (different from ADMIN_PASSWORD!)
FOUNDER_PASSWORD=choose-another-strong-password
# Founder's share of website revenue in percent (default 10)
FOUNDER_SHARE_PERCENT=10
```
