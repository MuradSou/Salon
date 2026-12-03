# Version 5 – all new and changed files (full code)
Copy each file to the same path in your repository. Run `supabase/upgrade-v5.sql` in Supabase first.

## `supabase/upgrade-v5.sql`

```sql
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
```

## `lib/smsText.js`

```js
// =========================================================
// ALL SMS texts in one place. Every text is ONE SMS (max 155 GSM-7 characters).
// The salon name is NOT written in the text – the sender name (ELKS_SENDER,
// e.g. TREHJARTAN) already shows at the top of the SMS.
//
// Each function lists versions from nicest to shortest; fitSms() picks the
// first one that fits. Change the wording here if you want.
// =========================================================
import { fitSms, smsName, toGsm } from "./gsm";

const STOP = "Avreg: STOP";
const STOP_EN = "Unsub: STOP";

// "2026-12-05" -> "05/12"
export function dm(isoDate) {
  const [, m, d] = String(isoDate).split("-");
  return `${d}/${m}`;
}
const hm = (t) => String(t).slice(0, 5);
const en = (lang) => lang === "en";
// full link first, then the same link without "https://" (phones still make it clickable)
const urls = (url) => (url ? [url, url.replace(/^https?:\/\//, "")] : [""]);
const names = (name) => [smsName(name, 12), smsName(name, 8)];

function variants(build, name, url) {
  const out = [];
  for (const u of urls(url)) for (const n of names(name)) out.push(build(n, u));
  return out;
}

// ---------------- Customer ----------------

// Booking confirmed (salon payment: right away; Swish: after "Jag har betalat")
export function smsConfirmation(lang, { name, date, time, service, url }) {
  const d = dm(date), t = hm(time);
  if (en(lang))
    return fitSms([
      ...variants((n, u) => `Hi ${n}! Your time is booked:\n${d} at ${t} (${service})\n\nCancel/change (24h before):\n${u}\n\n${STOP_EN}`, name, url),
      ...variants((n, u) => `Hi ${n}! Booked: ${d} at ${t} (${service})\nCancel/change (24h before):\n${u}\n${STOP_EN}`, name, url),
    ]);
  return fitSms([
    ...variants((n, u) => `Hej ${n}! Din tid är bokad:\n${d} kl ${t} (${service})\n\nAvboka/ändra (senast 24h innan):\n${u}\n\n${STOP}`, name, url),
    ...variants((n, u) => `Hej ${n}! Bokad: ${d} kl ${t} (${service})\nAvboka/ändra (24h innan):\n${u}\n${STOP}`, name, url),
  ]);
}

// Customer moved the time
export function smsMoved(lang, { name, date, time, url }) {
  const d = dm(date), t = hm(time);
  if (en(lang))
    return fitSms(variants((n, u) => `Hi ${n}! Your time is changed to:\n${d} at ${t}\n\nCancel/change (24h before):\n${u}\n\n${STOP_EN}`, name, url));
  return fitSms(variants((n, u) => `Hej ${n}! Din tid är ändrad till:\n${d} kl ${t}\n\nAvboka/ändra (senast 24h innan):\n${u}\n\n${STOP}`, name, url));
}

// Cancelled (by the customer or the barber). reason "unpaid" = automatic cancel, no Swish.
export function smsCancelled(lang, { name, date, time, reason }) {
  const d = dm(date), t = hm(time);
  if (en(lang)) {
    const why = reason === "unpaid" ? " as the Swish payment is missing" : "";
    return fitSms(names(name).map((n) => `Hi ${n}! Your time ${d} at ${t} is cancelled${why}.\nWelcome back!\n\n${STOP_EN}`));
  }
  const why = reason === "unpaid" ? " eftersom Swish-betalningen saknas" : "";
  return fitSms(names(name).map((n) => `Hej ${n}! Din tid ${d} kl ${t} är avbokad${why}.\nVälkommen åter!\n\n${STOP}`));
}

// "Ej dykt upp" – fixed fee
export function smsNoShow(lang, { name, date, time, fee, swish, code }) {
  const d = dm(date), t = hm(time);
  if (en(lang)) {
    const pay = swish ? `Swish to ${swish}, message: ${code}` : `Pay at your next visit (ref ${code}).`;
    return fitSms(names(name).map((n) => `Hi ${n}! Missed appointment ${d} at ${t}.\nFee: ${fee} kr. ${pay}`));
  }
  const pay = swish ? `Swisha till ${swish}, märk: ${code}` : `Betalas vid nästa besök (ref ${code}).`;
  return fitSms(names(name).map((n) => `Hej ${n}! Uteblivet besök ${d} kl ${t}.\nAvgift: ${fee} kr. ${pay}`));
}

// "Ej dykt upp" when the customer had already paid with Swish
export function smsNoShowPaid(lang, { name, date, time }) {
  const d = dm(date), t = hm(time);
  if (en(lang)) return fitSms(names(name).map((n) => `Hi ${n}! Missed appointment ${d} at ${t}.\nYour prepayment is kept as per our terms.`));
  return fitSms(names(name).map((n) => `Hej ${n}! Uteblivet besök ${d} kl ${t}.\nDin förskottsbetalning behålls enligt villkoren.`));
}

// "Påminn om betalning" (Swish not approved yet)
export function smsPaymentReminder(lang, { name, amount, swish, code, date, time, cancelMinutes }) {
  const d = dm(date), t = hm(time);
  if (en(lang)) {
    return fitSms(names(name).flatMap((n) => [
      `Hi ${n}! Reminder: Swish ${amount} kr to ${swish} (message: ${code}) for your time ${d} at ${t}, or it is cancelled ${cancelMinutes} min before.`,
      `Hi ${n}! Reminder: Swish ${amount} kr to ${swish} (message: ${code}) for your time ${d} at ${t}, or it is cancelled.`,
    ]));
  }
  return fitSms(names(name).flatMap((n) => [
    cancelMinutes ? `Hej ${n}! Påminnelse: Swisha ${amount} kr till ${swish} (märk: ${code}) för din tid ${d} kl ${t}, annars avbokas den ${cancelMinutes} min innan.` : "",
    `Hej ${n}! Påminnelse: Swisha ${amount} kr till ${swish} (märk: ${code}) för din tid ${d} kl ${t}, annars avbokas den.`,
  ]));
}

// Reminder ~2 hours before (cron)
export function smsReminder(lang, { name, time }) {
  const t = hm(time);
  if (en(lang)) return fitSms(names(name).map((n) => `Hi ${n}! Reminder: your time today at ${t}.\nWelcome!\n\n${STOP_EN}`));
  return fitSms(names(name).map((n) => `Hej ${n}! Påminnelse: din tid idag kl ${t}.\nVälkommen!\n\n${STOP}`));
}

// ---------------- Loyalty card ----------------

export function smsWelcome(lang, { name, url }) {
  if (en(lang))
    return fitSms([
      ...variants((n, u) => `Hi ${n}! Welcome! Code VIP20 gives 20% off your next visit.\nYour stamp card:\n${u}\n\n${STOP_EN}`, name, url),
      ...variants((n, u) => `Hi ${n}! VIP20 = 20% off next visit. Card:\n${u}\n${STOP_EN}`, name, url),
      ...urls(url).map((u) => `VIP20 = 20% off next visit. Card:\n${u}\n${STOP_EN}`),
    ]);
  return fitSms([
    ...variants((n, u) => `Hej ${n}! Välkommen! Kod VIP20 ger 20% rabatt på nästa besök.\nDitt stämpelkort:\n${u}\n\n${STOP}`, name, url),
    ...variants((n, u) => `Hej ${n}! VIP20 = 20% rabatt nästa besök. Ditt kort:\n${u}\n${STOP}`, name, url),
    ...urls(url).map((u) => `VIP20 = 20% rabatt nästa besök. Kort:\n${u}\n${STOP}`),
  ]);
}

export function smsCardLink(lang, { name, url }) {
  if (en(lang)) return fitSms(variants((n, u) => `Hi ${n}! Your stamp card:\n${u}\n\n${STOP_EN}`, name, url));
  return fitSms(variants((n, u) => `Hej ${n}! Ditt stämpelkort:\n${u}\n\n${STOP}`, name, url));
}

// After a visit (+1 stamp). review = Google review link (optional), cardUrl = stamp card
export function smsVisit(lang, { name, points, review, cardUrl }) {
  const url = review || cardUrl;
  const left = Math.max(0, 5 - points);
  if (en(lang)) {
    const start = points >= 5 ? `Congrats! 5/5 stamps, your next haircut is FREE.` : `Thanks for your visit! ${points}/5 stamps.`;
    const ask = review ? "Rate us on Google:" : points >= 5 ? "Your card:" : `${left} left to a free cut:`;
    return fitSms([
      ...variants((n, u) => `Hi ${n}! ${start}\n${ask}\n${u}\n\n${STOP_EN}`, name, url),
      ...urls(url).map((u) => `${start}\n${ask}\n${u}\n${STOP_EN}`),
      ...urls(url).map((u) => `${start}\n${u}\n${STOP_EN}`),
    ]);
  }
  const start = points >= 5 ? `Grattis! 5/5 stämplar, nästa klippning är GRATIS.` : `Tack för besöket! ${points}/5 stämplar.`;
  const ask = review ? "Betygsätt oss gärna på Google:" : points >= 5 ? "Ditt kort:" : `${left} kvar till gratis klippning:`;
  return fitSms([
    ...variants((n, u) => `Hej ${n}! ${start}\n${ask}\n${u}\n\n${STOP}`, name, url),
    ...urls(url).map((u) => `${start}\n${ask}\n${u}\n${STOP}`),
    ...urls(url).map((u) => `${start}\n${u}\n${STOP}`),
  ]);
}

// ---------------- Admin (ADMIN_PHONE_NUMBER) – only 2 kinds ----------------

const ADMIN_PAY = {
  pay_at_salon: "Salong",
  awaiting_admin_swish: "Swish - godkänn",
  paid: "Swish betald",
};

// 0701234567 instead of +46701234567
export function localPhone(e164) {
  return String(e164).startsWith("+46") ? "0" + String(e164).slice(3) : String(e164);
}

// New booking, max 120 characters
export function smsAdminNewBooking({ name, phone, date, time, service, paymentStatus }) {
  const status = ADMIN_PAY[paymentStatus] || paymentStatus;
  const p = localPhone(phone);
  return fitSms(
    [20, 14, 8].map((max) => `Ny bokning: ${toGsm(name).slice(0, max).trim()} (${p}) ${dm(date)} kl ${hm(time)} - ${service} [${status}]`),
    120
  );
}

// Customer cancelled, max 110 characters. refund = kr already paid with Swish (0 = none)
export function smsAdminCancelled({ name, phone, date, time, refund }) {
  const p = localPhone(phone);
  const extra = refund ? ` - Swish ${refund} kr, återbetala` : "";
  return fitSms(
    [20, 14, 8].map((max) => `Avbokning: ${toGsm(name).slice(0, max).trim()} (${p}) ${dm(date)} kl ${hm(time)}${extra}`),
    110
  );
}

// Manual SMS / campaign: the barber's text + STOP line
export const MANUAL_FOOTER = `\n${STOP}`;
```

## `lib/gsm.js`

```js
// =========================================================
// GSM-7 helpers: keep every SMS to ONE segment (max 155 characters).
// GSM-7 is the normal SMS alphabet. Swedish å ä ö Å Ä Ö and é are part of it.
// Emojis, Arabic letters, “smart quotes”, – dashes etc. are NOT: one such
// character switches the whole SMS to UCS-2, where one segment is only 70 characters.
// Safe to use both on the server and in the browser.
// =========================================================

export const SMS_MAX = 155; // our own limit (one SMS segment is 160)

const BASIC =
  "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡" +
  "ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà";
const EXTENDED = "^{}\\[~]|€"; // allowed, but each counts as 2
const BASIC_SET = new Set(BASIC);
const EXT_SET = new Set(EXTENDED);

const REPLACE = {
  "–": "-", "—": "-", "‐": "-", "−": "-",
  "‘": "'", "’": "'", "´": "'", "`": "'",
  "“": '"', "”": '"', "„": '"', "«": '"', "»": '"',
  "…": "...", "•": "-", "·": "-", "×": "x",
  " ": " ", " ": " ", " ": " ", "\t": " ",
};

// Turns any text into GSM-7 only: fixes dashes/quotes, removes accents that
// GSM-7 does not have (á -> a), and drops everything else (emojis etc.).
export function toGsm(text) {
  let out = "";
  for (const ch of String(text ?? "")) {
    if (BASIC_SET.has(ch) || EXT_SET.has(ch)) { out += ch; continue; }
    if (REPLACE[ch] !== undefined) { out += REPLACE[ch]; continue; }
    const plain = ch.normalize("NFD").replace(/[̀-ͯ]/g, "");
    if (plain && [...plain].every((c) => BASIC_SET.has(c))) out += plain;
    // anything else is dropped
  }
  return out.replace(/ {2,}/g, " ");
}

export function isGsm(text) {
  return [...String(text ?? "")].every((ch) => BASIC_SET.has(ch) || EXT_SET.has(ch));
}

// Length the way the phone network counts it (€ [ ] { } etc. count as 2).
export function gsmLength(text) {
  let n = 0;
  for (const ch of String(text ?? "")) n += EXT_SET.has(ch) ? 2 : 1;
  return n;
}

// Picks the first text that fits (they are ordered from nicest to shortest).
export function fitSms(variants, max = SMS_MAX) {
  const list = variants.filter(Boolean).map(toGsm);
  const fit = list.find((v) => gsmLength(v) <= max);
  if (fit) return fit;
  const last = list[list.length - 1] || "";
  console.warn(`[sms] text is ${gsmLength(last)} characters (max ${max}) – use a shorter NEXT_PUBLIC_SITE_URL`);
  return last;
}

// Customer first name for SMS: GSM-7 only, max `max` characters.
export function smsName(fullName, max = 12) {
  let first = toGsm(String(fullName || "").trim().split(/\s+/)[0] || "");
  if (first.length > max && first.includes("-")) first = first.split("-")[0]; // Anna-Karin -> Anna
  return first.slice(0, max).replace(/[-.]+$/, "").trim() || "du";
}
```

## `lib/swish.js`

```js
// Link that opens the Swish app with number, amount and message already filled in.
// Uses Swish's own https link (app.swish.nu). On a phone with Swish it opens the app;
// without Swish it shows "Download Swish". NOTE: this link format is not officially
// documented by Swish for private/123 numbers – test it once on your own phone.
// The copy buttons (number, amount, message) always work as a backup.
export function swishPayee(number) {
  let digits = String(number || "").replace(/\D/g, "");
  if (/^07\d{8}$/.test(digits)) digits = "46" + digits.slice(1); // private mobile number -> 4670...
  return digits;
}

export function swishAppUrl(number, amount, message) {
  const params = new URLSearchParams({
    sw: swishPayee(number),
    amt: String(Number(amount) || 0),
    cur: "SEK",
    msg: String(message || "").slice(0, 50),
    src: "qr",
  });
  return `https://app.swish.nu/1/p/sw/?${params.toString()}`;
}
```

## `lib/booking.js`

```js
// =========================================================
// Booking settings – change services, prices and opening hours HERE.
// (Used both on the website and on the server.)
// =========================================================

// Services shown on the booking page. "id" must be unique and never change.
// Every booking takes ONE 30-minute slot in the schedule.
export const SERVICES = [
  { id: "klippning", name: "Klippning", price: 350, duration: 30 },
  { id: "skagg", name: "Skäggtrimning", price: 200, duration: 30 },
  { id: "klipp-skagg", name: "Klippning + Skägg", price: 450, duration: 30 },
];

// Opening hours per weekday. null = closed every week.
// 0 = Sunday, 1 = Monday ... 6 = Saturday. Times in Swedish time.
// ["11:00", "19:00"] = first time 11:00, last time 18:30 (it ends 19:00 when the salon closes).
// Single days (holidays, vacation) are closed from the admin page with 🔒.
export const OPENING_HOURS = {
  0: null,
  1: ["11:00", "19:00"],
  2: ["11:00", "19:00"],
  3: ["11:00", "19:00"],
  4: ["11:00", "19:00"],
  5: ["11:00", "19:00"],
  6: ["11:00", "19:00"],
};

export const SLOT_MINUTES = 30; // 11:00, 11:30, 12:00 ... 18:30 (the last slot must END by closing)
// (also written in supabase/upgrade-v4.sql: slot_problem + set_slot_block)
export const DAYS_AHEAD = 21; // how many days ahead customers can book
export const MIN_NOTICE_MINUTES = 30; // can't book a time that starts in less than 30 min
export const REMINDER_WINDOW_MINUTES = 120; // SMS reminder goes out ~2 hours before
export const CANCEL_LIMIT_HOURS = 24; // customers can cancel / move their time up to 24 h before
export const NO_SHOW_FEE_KR = 300; // "Ej dykt upp" fee in kr – fixed, same for every service
export const SWISH_HOLD_MINUTES = 10; // "Betala nu med Swish": the time is held 10 min until "Jag har betalat"
export const UNPAID_CANCEL_MINUTES = 30; // Swish not approved -> booking cancelled 30 min before (0 = never)
export const SWISH_MIN_NOTICE_MINUTES = 60; // Swish can only be chosen for times at least 60 min away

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

// The fixed grid of start times for a day, e.g. ["11:00", "11:30", ..., "18:30"]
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

## `lib/sms.js`

```js
import "server-only";
import { normalizePhone } from "./phone";
import { toGsm, gsmLength, SMS_MAX } from "./gsm";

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

  // Only GSM-7 characters (no emojis) so the SMS stays 1 segment. Texts are in lib/smsText.js.
  message = toGsm(message);
  if (gsmLength(message) > SMS_MAX) console.warn(`[sms] ${gsmLength(message)} characters (> ${SMS_MAX}) to ${to}`);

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

// Short link to the customer's own booking, e.g. https://site.se/b/k3m9xq
export function manageUrl(shortCode) {
  return `${siteUrl()}/b/${shortCode}`;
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

## `lib/schedule.js`

```js
import "server-only";
import { db } from "./supabase";
import { slotStates, stockholmNow, weekday, addDays, OPENING_HOURS, DAYS_AHEAD, UNPAID_CANCEL_MINUTES } from "./booking";
import { sendSms } from "./sms";
import { smsCancelled } from "./smsText";

// 1) Frees times whose 10-min Swish hold ran out (no "Jag har betalat").
// 2) Cancels Swish bookings that are still not approved UNPAID_CANCEL_MINUTES before
//    the time, and texts those customers. Runs every time a schedule is loaded + in the cron.
export async function swishHousekeeping() {
  const { data, error } = await db().rpc("swish_housekeeping", { p_cancel_minutes: UNPAID_CANCEL_MINUTES });
  if (error) {
    console.error("swish_housekeeping failed", error);
    return 0;
  }
  const rows = data || [];
  if (rows.length) {
    const ids = [...new Set(rows.map((a) => a.customer_id).filter(Boolean))];
    const langs = new Map();
    if (ids.length) {
      const { data: cs } = await db().from("customers").select("id, lang").in("id", ids);
      for (const c of cs || []) langs.set(c.id, c.lang);
    }
    await Promise.all(
      rows.map((a) =>
        sendSms(
          a.customer_phone,
          smsCancelled(langs.get(a.customer_id), {
            name: a.customer_name,
            date: a.appointment_date,
            time: a.appointment_time,
            reason: "unpaid",
          })
        )
      )
    );
  }
  return rows.length;
}

// Finds a booking from the link /b/<code>: the new 6-character code, or the old long id.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHORT = /^[a-z0-9]{5,8}$/;
export async function findBookingByLink(code, fields) {
  const value = String(code || "").trim();
  let q = db().from("appointments").select(fields);
  if (UUID.test(value)) q = q.eq("manage_token", value.toLowerCase());
  else if (SHORT.test(value.toLowerCase())) q = q.eq("short_code", value.toLowerCase());
  else return { data: null, error: null };
  return q.maybeSingle();
}

// Everything needed to draw one day of the schedule.
// Returns { closed, locked, slots: [{ time, state }], appointments, blocks }
export async function loadDay(date, { withDetails = false } = {}) {
  await swishHousekeeping();
  const fields = withDetails
    ? "id, customer_id, customer_name, customer_phone, service_name, service_price, duration_min, appointment_date, appointment_time, status, reminder_sent, payment_method, payment_status, booking_code, short_code, hold_until, payment_reminder_sent_at, no_show_fee, no_show_fee_paid, cancelled_by, customers(points, unsubscribed_at)"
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
      "Jag godkänner att mitt namn och nummer sparas för bokningen och mitt stämpelkort och att jag får SMS om bokningen. Avbokning senast 24 h innan. Uteblivet besök debiteras med en fast avgift på 300 kr.",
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
    // ---- v3: schedule, payment, manage link ----
    stepPayment: "Betalning",
    payNow: "Betala nu med Swish",
    payNowSub: "Tiden hålls 10 min medan du swishar",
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
    pay_pending_payment: "Swish – väntar på betalning",
    pay_awaiting_admin_swish: "Swish – kontrolleras av salongen",
    pay_expired: "Swish – tiden släpptes",
    // ---- v5: Swish hold ----
    swishOpen: (amount) => `Öppna Swish-appen (${amount} kr)`,
    swishHold: (left) => `Tiden hålls åt dig i ${left}. Tryck "Jag har betalat" när du har swishat.`,
    swishExpired: "10 minuter har gått och tiden är släppt. Boka gärna igen.",
    swishRule: "Ej godkänd Swish-betalning avbokas 30 min före tiden.",
    swishTooSoon: "Swish går bara för tider minst 1 timme bort – välj Betala på salongen.",
    bookedSwishSms: "Bekräftelsen skickas via SMS när du har tryckt \"Jag har betalat\".",
    heldTitle: "Tiden är reserverad – betala med Swish",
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
      "I agree that my name and number are saved for the booking and my stamp card and that I get SMS about the booking. Cancel at least 24 h before. A no-show is charged a fixed fee of 300 kr.",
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
    // ---- v3: schedule, payment, manage link ----
    stepPayment: "Payment",
    payNow: "Pay now with Swish",
    payNowSub: "Your time is held 10 min while you pay",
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
    pay_pending_payment: "Swish – awaiting payment",
    pay_awaiting_admin_swish: "Swish – being checked by the salon",
    pay_expired: "Swish – time released",
    // ---- v5: Swish hold ----
    swishOpen: (amount) => `Open the Swish app (${amount} kr)`,
    swishHold: (left) => `Your time is held for ${left}. Press "I have paid" when you have paid.`,
    swishExpired: "10 minutes have passed and the time is released. Please book again.",
    swishRule: "Unapproved Swish payments are cancelled 30 min before the time.",
    swishTooSoon: "Swish only works for times at least 1 hour away – choose Pay at the salon.",
    bookedSwishSms: "The confirmation SMS is sent when you have pressed \"I have paid\".",
    heldTitle: "Time reserved – pay with Swish",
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
  },
};

export function t(lang) {
  return dict[pickLang(lang)];
}
```

## `lib/cardLink.js`

```js
import "server-only";
import { db } from "./supabase";
import { sendSms, cardUrl } from "./sms";
import { smsCardLink } from "./smsText";

const WAIT_MINUTES = 10; // max one card-link SMS per number every 10 minutes

// Texts the customer the link to their stamp card (if the number exists).
// Never tells the caller whether the number exists (privacy).
export async function sendCardLink(phone) {
  const { data: c } = await db()
    .from("customers")
    .select("id, first_name, lang, card_link_sent_at, unsubscribed_at")
    .eq("phone", phone)
    .maybeSingle();
  if (!c) return false;

  const last = c.card_link_sent_at ? new Date(c.card_link_sent_at).getTime() : 0;
  if (Date.now() - last < WAIT_MINUTES * 60 * 1000) return false;

  await db().from("customers").update({ card_link_sent_at: new Date().toISOString() }).eq("id", c.id);
  return (await sendSms(phone, smsCardLink(c.lang, { name: c.first_name, url: cardUrl(c.id) }))).ok;
}
```

## `lib/visitSms.js`

```js
import "server-only";
import { sendSms, cardUrl } from "./sms";
import { smsVisit } from "./smsText";

// Link to the salon's Google review page (set in Vercel as NEXT_PUBLIC_GOOGLE_REVIEW_URL).
// If it is empty or not a real link, the SMS links to the stamp card instead.
export function googleReviewUrl() {
  const url = (process.env.NEXT_PUBLIC_GOOGLE_REVIEW_URL || "").trim();
  return /^https?:\/\//i.test(url) ? url : "";
}

// Sends the "thanks for your visit, you now have X/5 stamps (+ Google review)" SMS – one SMS.
// Not sent to customers who replied STOP. Returns true if the SMS went out.
export async function sendVisitSms(c) {
  if (!c || c.unsubscribed_at) return false;
  const text = smsVisit(c.lang, {
    name: c.first_name,
    points: c.points,
    review: googleReviewUrl(),
    cardUrl: cardUrl(c.id),
  });
  return (await sendSms(c.phone, text)).ok;
}
```

## `components/SwishBox.js`

```js
"use client";

import { useEffect, useState } from "react";
import { t } from "@/lib/i18n";
import { swishAppUrl } from "@/lib/swish";

function CopyRow({ label, value, copyValue, tx }) {
  const [done, setDone] = useState(false);
  return (
    <div className="flex items-center justify-between gap-3 py-1.5">
      <span className="shrink-0 text-sm text-white/60">{label}</span>
      <span className="flex items-center gap-2">
        <span className="whitespace-nowrap font-mono text-base font-bold text-white">{value}</span>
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

function secondsLeft(until) {
  return until ? Math.max(0, Math.floor((new Date(until).getTime() - Date.now()) / 1000)) : null;
}

const mmss = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;

// Swish payment: "Öppna Swish-appen" + copy rows + 10-min countdown + "Jag har betalat".
export default function SwishBox({ lang, token, swish, holdUntil, initialStatus = "pending_payment", onStatus }) {
  const tx = t(lang);
  const [status, setStatus] = useState(initialStatus);
  const [busy, setBusy] = useState(false);
  const [left, setLeft] = useState(() => secondsLeft(holdUntil));

  useEffect(() => {
    if (status !== "pending_payment" || !holdUntil) return;
    setLeft(secondsLeft(holdUntil));
    const timer = setInterval(() => setLeft(secondsLeft(holdUntil)), 1000);
    return () => clearInterval(timer);
  }, [status, holdUntil]);

  const expired = status === "expired" || (status === "pending_payment" && left === 0);

  function change(s) {
    setStatus(s);
    onStatus?.(s);
  }

  async function paid() {
    setBusy(true);
    const res = await fetch("/api/manage", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token, action: "paid" }),
    }).catch(() => null);
    const data = res ? await res.json().catch(() => ({})) : {};
    setBusy(false);
    if (res?.ok) change(data.payment_status || "awaiting_admin_swish");
    else if (data.error === "expired") change("expired");
  }

  if (expired) {
    return (
      <div className="w-full rounded-2xl border border-red-400/40 bg-red-500/10 p-4 text-center text-sm text-red-200">
        ⏱ {tx.swishExpired}
      </div>
    );
  }

  return (
    <div className="w-full rounded-2xl border border-gold-400/40 bg-black/30 p-4 text-left">
      <p className="mb-3 text-center font-semibold text-gold-300">{tx.swishTitle}</p>

      {status === "pending_payment" && (
        <a
          href={swishAppUrl(swish.number, swish.amount, swish.ref)}
          className="btn-gold mb-3 block w-full whitespace-nowrap text-center text-base"
        >
          {tx.swishOpen(swish.amount)}
        </a>
      )}

      <CopyRow label={tx.swishTo} value={swish.number} copyValue={swish.number.replace(/\s/g, "")} tx={tx} />
      <CopyRow label={tx.swishAmount} value={`${swish.amount} kr`} copyValue={swish.amount} tx={tx} />
      <CopyRow label={tx.swishRef} value={swish.ref} tx={tx} />

      {status === "pending_payment" ? (
        <>
          {left !== null && (
            <p className="mt-3 rounded-xl bg-amber-500/10 px-3 py-2 text-center text-sm text-amber-200">
              ⏱ {tx.swishHold(mmss(left))}
            </p>
          )}
          <button
            type="button"
            onClick={paid}
            disabled={busy}
            className="mt-3 w-full rounded-xl border-2 border-emerald-400 bg-emerald-500/15 px-4 py-3 font-bold text-emerald-200"
          >
            {busy ? "…" : `✓ ${tx.swishPaidBtn}`}
          </button>
          <p className="mt-2 text-center text-xs text-white/40">{tx.swishRule}</p>
        </>
      ) : (
        <p className="mt-3 rounded-xl bg-emerald-500/15 px-3 py-2 text-center text-sm text-emerald-300">
          ✓ {status === "paid" ? tx.pay_paid : tx.swishThanks}
        </p>
      )}
    </div>
  );
}
```

## `components/BookingForm.js`

```js
"use client";

import { useEffect, useState } from "react";
import { t } from "@/lib/i18n";
import { SERVICES, prettyDate, findService, minutesUntil, SWISH_MIN_NOTICE_MINUTES } from "@/lib/booking";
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
  // Swish needs at least 60 min (10-min hold + the barber's approval)
  const swishTooSoon = !!pick.time && minutesUntil(pick.date, pick.time) < SWISH_MIN_NOTICE_MINUTES;
  useEffect(() => {
    if (swishTooSoon && payment === "swish") setPayment("salon");
  }, [swishTooSoon, payment]);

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
          swish_too_soon: tx.swishTooSoon,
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
        <h2 className="text-xl font-bold">{result.swish ? tx.heldTitle : tx.bookedTitle}</h2>
        <p className="w-full rounded-2xl bg-white/5 px-4 py-3 text-base">
          <span className="font-semibold text-gold-300">{result.service.name}</span>
          <br />
          {prettyDate(result.date, locale)} · kl {result.time} · {result.service.price} kr
          <br />
          <span className="text-xs text-white/50">
            {tx.bookingCode}: <span className="font-mono tracking-widest text-white/80">{result.code}</span>
          </span>
        </p>

        {result.swish && (
          <SwishBox lang={lang} token={result.token} swish={result.swish} holdUntil={result.holdUntil} />
        )}

        <p className="text-sm text-white/70">{result.swish ? tx.bookedSwishSms : tx.bookedSms}</p>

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
          {swishEnabled && !swishTooSoon && (
            <Choice
              active={payment === "swish"}
              onClick={() => setPayment("swish")}
              icon="📱"
              title={tx.payNow}
              sub={`${tx.payNowSub} · ${service.price} kr`}
            />
          )}
          {swishEnabled && swishTooSoon && <p className="px-1 text-xs text-white/50">{tx.swishTooSoon}</p>}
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
      setMsg(tx.cancelledDone + (["awaiting_admin_swish", "paid"].includes(b.payment_status) ? " " + tx.refundNote : ""));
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
          holdUntil={b.hold_until}
          onStatus={(s) => setB((x) => ({ ...x, payment_status: s }))}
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

## `components/AdminDashboard.js`

```js
"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { addDays, prettyDate, minutesUntil, NO_SHOW_FEE_KR, UNPAID_CANCEL_MINUTES } from "@/lib/booking";
import { gsmLength, isGsm, SMS_MAX } from "@/lib/gsm";

const STOP = "Avreg: STOP";
const MAX_TEXT = SMS_MAX - gsmLength(`\n${STOP}`); // the barber's own text (STOP line is added)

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
  pending_payment: { label: "Swish – reserverad 10 min", cls: "bg-amber-500/20 text-amber-300" },
  awaiting_admin_swish: { label: "Swish – kontrollera appen & godkänn", cls: "bg-sky-500/20 text-sky-300" },
  expired: { label: "Swish – tiden släpptes", cls: "bg-white/10 text-white/50" },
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
    const fee = a.payment_status === "paid" ? 0 : NO_SHOW_FEE_KR;
    const text = fee
      ? `Markera ${a.customer_name} som "Ej dykt upp"?\nKunden får ett SMS med en fast avgift på ${fee} kr att Swisha.`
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

  async function remindPayment(a) {
    if (!confirm(`Skicka betalningspåminnelse (SMS) till ${a.customer_name}?`)) return;
    setApptBusy(a.id);
    const { ok, data } = await post("/api/admin/appointments/remind", { id: a.id });
    setApptBusy(null);
    setApptNotice(
      ok
        ? `✓ Påminnelse skickad till ${a.customer_name}`
        : data.error === "sms_failed"
          ? "SMS kunde inte skickas."
          : "Går inte – betalningen är redan godkänd eller bokningen ändrad."
    );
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

  // One row per 30-min slot (+ any booking at an odd time, e.g. from the old system)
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
                  {a.status === "confirmed" && a.payment_status === "awaiting_admin_swish" && (
                    <div className="mt-2 flex flex-col gap-2">
                      <p className="text-xs text-sky-200/80">
                        Kontrollera i Swish-appen: {a.service_price} kr, märkt {a.booking_code}.
                        {UNPAID_CANCEL_MINUTES > 0 && ` Avbokas automatiskt ${UNPAID_CANCEL_MINUTES} min före om den inte godkänns.`}
                      </p>
                      <div className="flex gap-2">
                        <button
                          onClick={() => payment(a, "swish_ok")}
                          disabled={busyRow}
                          className="flex-1 rounded-xl bg-sky-400 px-3 py-3 font-bold text-black"
                        >
                          ✓ Godkänn Swish
                        </button>
                        <button
                          onClick={() => remindPayment(a)}
                          disabled={busyRow}
                          className="rounded-xl border border-amber-400/50 px-3 py-3 text-sm text-amber-200"
                        >
                          Påminn om betalning
                        </button>
                      </div>
                      {a.payment_reminder_sent_at && (
                        <p className="text-[11px] text-white/40">
                          Påminnelse skickad{" "}
                          {new Date(a.payment_reminder_sent_at).toLocaleString("sv-SE", {
                            timeZone: "Europe/Stockholm",
                            day: "numeric",
                            month: "short",
                            hour: "2-digit",
                            minute: "2-digit",
                          })}
                        </p>
                      )}
                    </div>
                  )}
                  {a.status === "confirmed" && a.payment_status === "pending_payment" && (
                    <p className="mt-2 text-xs text-amber-200/80">
                      Kunden swishar nu – tiden hålls till kl{" "}
                      {a.hold_until
                        ? new Date(a.hold_until).toLocaleTimeString("sv-SE", { timeZone: "Europe/Stockholm", hour: "2-digit", minute: "2-digit" })
                        : "?"}
                      . Trycker kunden inte &quot;Jag har betalat&quot; släpps tiden automatiskt.
                    </p>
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
                    maxLength={MAX_TEXT}
                    value={smsText}
                    onChange={(e) => {
                      setSmsText(e.target.value);
                      setSmsState("");
                    }}
                  />
                  <div className="mt-2 flex items-center justify-between gap-3">
                    <span className={`text-xs ${gsmLength(smsText) > MAX_TEXT || !isGsm(smsText) ? "text-red-300" : "text-white/40"}`}>
                      {gsmLength(smsText)}/{MAX_TEXT} · &quot;{STOP}&quot; läggs till
                      {!isGsm(smsText) && " · emojis/specialtecken tas bort"}
                    </span>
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
          maxLength={MAX_TEXT}
          placeholder="t.ex. Helgerbjudande! 15% på skäggtrim lör-sön."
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
          <span className={`text-xs ${gsmLength(campaign) > MAX_TEXT || !isGsm(campaign) ? "text-red-300" : "text-white/40"}`}>
            {gsmLength(campaign)}/{MAX_TEXT} tecken · 1 SMS{!isGsm(campaign) && " · emojis/specialtecken tas bort"}
          </span>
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

## `app/b/[token]/page.js`

```js
import { notFound } from "next/navigation";
import Logo from "@/components/Logo";
import LanguageSwitch from "@/components/LanguageSwitch";
import ManageBooking from "@/components/ManageBooking";
import { findBookingByLink, swishHousekeeping } from "@/lib/schedule";
import { getLang } from "@/lib/lang";
import { swishNumber, salonName } from "@/lib/sms";

export const dynamic = "force-dynamic";
export const metadata = { title: "Min bokning", robots: { index: false, follow: false } };

// The customer's own booking page: /b/k3m9xq (short code from the SMS) – old long links still work.
export default async function BookingPage({ params }) {
  const { token } = await params;
  await swishHousekeeping(); // frees an expired Swish hold before we show it

  const { data: a } = await findBookingByLink(
    token,
    "short_code, customer_name, service_name, service_price, appointment_date, appointment_time, status, payment_method, payment_status, booking_code, hold_until, no_show_fee"
  );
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
        token={a.short_code}
        booking={{ ...a, appointment_time: String(a.appointment_time).slice(0, 5) }}
        swishNumber={swishNumber()}
        salonPhone={phone}
      />
    </main>
  );
}
```

## `app/api/book/route.js`

```js
import { NextResponse } from "next/server";
import { db } from "@/lib/supabase";
import { sendSms, notifyAdmin, manageUrl, swishNumber } from "@/lib/sms";
import { smsConfirmation, smsAdminNewBooking } from "@/lib/smsText";
import { normalizeSwedishMobile } from "@/lib/phone";
import { bookingProblem } from "@/lib/schedule";
import { pickLang } from "@/lib/i18n";
import {
  findService, isValidIsoDate, stockholmNow, addDays, dmy, minutesUntil,
  DAYS_AHEAD, REMINDER_WINDOW_MINUTES, SWISH_HOLD_MINUTES, SWISH_MIN_NOTICE_MINUTES,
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
  // Swish needs time for the 10-min hold + the barber's approval
  if (payment === "swish" && minutesUntil(date, time, now) < SWISH_MIN_NOTICE_MINUTES) {
    return NextResponse.json({ error: "swish_too_soon" }, { status: 409 });
  }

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
    p_hold_minutes: SWISH_HOLD_MINUTES,
  });

  if (error) {
    if (error.code === "23P01") return NextResponse.json({ error: "taken" }, { status: 409 });
    const known = Object.keys(DB_ERRORS).find((k) => String(error.message).includes(k));
    if (known) return NextResponse.json({ error: DB_ERRORS[known][0] }, { status: DB_ERRORS[known][1] });
    console.error("book_appointment failed", error);
    return NextResponse.json({ error: "server" }, { status: 500 });
  }

  // Swish: NO SMS yet. The time is held 10 min; the confirmation SMS (customer) and the
  // "Ny bokning" SMS (you) are sent when the customer presses "Jag har betalat".
  // Pay at the salon: send both SMS now.
  let smsSent = false;
  if (payment === "salon") {
    const sms = await sendSms(
      phone,
      smsConfirmation(lang, { name, date, time, service: service.name, url: manageUrl(data.short_code) })
    );
    smsSent = sms.ok;
    await notifyAdmin(
      smsAdminNewBooking({ name, phone, date, time, service: service.name, paymentStatus: "pay_at_salon" })
    );
  }

  return NextResponse.json({
    ok: true,
    points: data.points,
    isNew: data.is_new,
    smsSent,
    token: data.short_code,
    holdUntil: data.hold_until,
    code: data.booking_code,
    payment,
    swish: payment === "swish" ? { number: swishNumber(), amount: service.price, ref: data.booking_code } : null,
  });
}
```

## `app/api/manage/route.js`

```js
import { NextResponse } from "next/server";
import { db } from "@/lib/supabase";
import { sendSms, notifyAdmin, manageUrl } from "@/lib/sms";
import { bookingProblem, findBookingByLink } from "@/lib/schedule";
import { smsConfirmation, smsMoved, smsCancelled, smsAdminNewBooking, smsAdminCancelled } from "@/lib/smsText";
import { isValidIsoDate, stockholmNow, addDays, minutesUntil, DAYS_AHEAD, REMINDER_WINDOW_MINUTES } from "@/lib/booking";

const hhmm = (x) => String(x).slice(0, 5);

// Customer's own booking (link /b/<code> from the SMS).
// POST { token, action: "paid" | "cancel" | "reschedule", date?, time? }
// token = the short code (k3m9xq) or the old long id – both work.
export async function POST(request) {
  const body = await request.json().catch(() => ({}));

  const { data: a, error } = await findBookingByLink(
    body.token,
    "id, manage_token, short_code, customer_name, customer_phone, service_name, service_price, appointment_date, appointment_time, status, payment_method, payment_status, booking_code, customers(lang)"
  );
  if (error) return NextResponse.json({ error: "server" }, { status: 500 });
  if (!a) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const lang = a.customers?.lang;
  const token = a.manage_token; // the database functions use the long id

  // "Jag har betalat" (within 10 min) -> waits for the barber's "Godkänn Swish".
  // Now the booking is real: confirmation SMS to the customer + "Ny bokning" SMS to you.
  if (body.action === "paid") {
    if (a.payment_status !== "pending_payment") {
      if (a.payment_status === "expired") return NextResponse.json({ error: "expired" }, { status: 409 });
      return NextResponse.json({ ok: true, payment_status: a.payment_status });
    }
    const { error: e } = await db().rpc("swish_customer_paid", { p_appointment_id: a.id });
    if (e) {
      if (String(e.message).includes("expired")) return NextResponse.json({ error: "expired" }, { status: 409 });
      if (String(e.message).includes("not_pending")) return NextResponse.json({ error: "not_active" }, { status: 409 });
      console.error("swish_customer_paid failed", e);
      return NextResponse.json({ error: "server" }, { status: 500 });
    }
    const info = { name: a.customer_name, date: a.appointment_date, time: hhmm(a.appointment_time), service: a.service_name };
    await sendSms(a.customer_phone, smsConfirmation(lang, { ...info, url: manageUrl(a.short_code) }));
    await notifyAdmin(smsAdminNewBooking({ ...info, phone: a.customer_phone, paymentStatus: "awaiting_admin_swish" }));
    return NextResponse.json({ ok: true, payment_status: "awaiting_admin_swish" });
  }

  if (body.action === "cancel") {
    const { error: e } = await db().rpc("cancel_by_token", { p_token: token });
    if (e) return rpcError(e);
    const wasHeld = a.payment_status === "pending_payment"; // never confirmed -> no SMS at all
    if (!wasHeld) {
      await sendSms(
        a.customer_phone,
        smsCancelled(lang, { name: a.customer_name, date: a.appointment_date, time: hhmm(a.appointment_time) })
      );
      const paid = ["awaiting_admin_swish", "paid"].includes(a.payment_status);
      await notifyAdmin(
        smsAdminCancelled({
          name: a.customer_name,
          phone: a.customer_phone,
          date: a.appointment_date,
          time: hhmm(a.appointment_time),
          refund: paid ? a.service_price : 0,
        })
      );
    }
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
    // Only the customer gets an SMS (you get SMS only for new bookings and cancellations).
    await sendSms(a.customer_phone, smsMoved(lang, { name: a.customer_name, date, time, url: manageUrl(a.short_code) }));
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

## `app/api/admin/appointments/remind/route.js`

```js
import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/adminGuard";
import { db } from "@/lib/supabase";
import { sendSms, swishNumber } from "@/lib/sms";
import { smsPaymentReminder } from "@/lib/smsText";
import { UNPAID_CANCEL_MINUTES } from "@/lib/booking";

// "Påminn om betalning": short SMS to a customer whose Swish payment is not approved yet.
export async function POST(request) {
  const denied = await requireAdmin();
  if (denied) return denied;

  const { id } = await request.json().catch(() => ({}));
  if (!id) return NextResponse.json({ error: "missing_id" }, { status: 400 });

  const { data: a, error } = await db()
    .from("appointments")
    .select("id, customer_name, customer_phone, service_price, appointment_date, appointment_time, booking_code, status, payment_status, customers(lang)")
    .eq("id", id)
    .maybeSingle();
  if (error) return NextResponse.json({ error: "server" }, { status: 500 });
  if (!a || a.status !== "confirmed" || !["pending_payment", "awaiting_admin_swish"].includes(a.payment_status)) {
    return NextResponse.json({ error: "not_unpaid" }, { status: 409 });
  }
  const swish = swishNumber();
  if (!swish) return NextResponse.json({ error: "no_swish_number" }, { status: 409 });

  const text = smsPaymentReminder(a.customers?.lang, {
    name: a.customer_name,
    amount: a.service_price,
    swish,
    code: a.booking_code,
    date: a.appointment_date,
    time: a.appointment_time,
    cancelMinutes: UNPAID_CANCEL_MINUTES,
  });
  const sms = await sendSms(a.customer_phone, text);
  if (!sms.ok) return NextResponse.json({ error: "sms_failed" }, { status: 502 });

  await db().from("appointments").update({ payment_reminder_sent_at: new Date().toISOString() }).eq("id", a.id);
  return NextResponse.json({ ok: true });
}
```

## `app/api/admin/appointments/payment/route.js`

```js
import { NextResponse } from "next/server";
import { db } from "@/lib/supabase";
import { requireAdmin } from "@/lib/adminGuard";

// POST { id, action: "swish_ok" }  -> "Godkänn Swish": barber saw the payment in the Swish app (status "paid")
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
      .eq("status", "confirmed")
      .in("payment_status", ["pending_payment", "awaiting_admin_swish"]);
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

## `app/api/admin/appointments/cancel/route.js`

```js
import { NextResponse } from "next/server";
import { db } from "@/lib/supabase";
import { requireAdmin } from "@/lib/adminGuard";
import { sendSms } from "@/lib/sms";
import { smsCancelled } from "@/lib/smsText";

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
  // No SMS if the customer was still in the 10-min Swish hold (never got a confirmation)
  if (notify && a.payment_status !== "pending_payment") {
    const text = smsCancelled(a.customers?.lang, {
      name: a.customer_name,
      date: a.appointment_date,
      time: String(a.appointment_time).slice(0, 5),
    });
    smsSent = (await sendSms(a.customer_phone, text)).ok;
  }
  // paid with Swish -> remind the barber to refund
  const refund = ["awaiting_admin_swish", "paid"].includes(a.payment_status) ? a.service_price : 0;
  return NextResponse.json({ ok: true, smsSent, refund });
}
```

## `app/api/admin/appointments/no-show/route.js`

```js
import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/adminGuard";
import { db } from "@/lib/supabase";
import { sendSms, swishNumber } from "@/lib/sms";
import { smsNoShow, smsNoShowPaid } from "@/lib/smsText";
import { NO_SHOW_FEE_KR } from "@/lib/booking";

// "Ej dykt upp": booking -> no_show, fixed 300 kr fee (NO_SHOW_FEE_KR in lib/booking.js), SMS with Swish details to the customer.
export async function POST(request) {
  const denied = await requireAdmin();
  if (denied) return denied;

  const { id } = await request.json().catch(() => ({}));
  if (!id) return NextResponse.json({ error: "missing_id" }, { status: 400 });

  const { data: a, error } = await db().rpc("mark_no_show", { p_appointment_id: id, p_fee: NO_SHOW_FEE_KR });
  if (error) {
    console.error("mark_no_show failed", error);
    return NextResponse.json({ error: "server" }, { status: 500 });
  }
  if (!a) return NextResponse.json({ error: "not_confirmed" }, { status: 409 });

  const { data: c } = await db().from("customers").select("lang").eq("phone", a.customer_phone).maybeSingle();
  const info = { name: a.customer_name, date: a.appointment_date, time: String(a.appointment_time).slice(0, 5) };
  const text =
    a.no_show_fee > 0
      ? smsNoShow(c?.lang, { ...info, fee: a.no_show_fee, swish: swishNumber(), code: `NS ${a.booking_code}` })
      : smsNoShowPaid(c?.lang, info);
  const sms = await sendSms(a.customer_phone, text);

  return NextResponse.json({ ok: true, fee: a.no_show_fee, smsSent: sms.ok, smsError: sms.ok ? null : sms.error });
}
```

## `app/api/admin/campaign/route.js`

```js
import { NextResponse } from "next/server";
import { db } from "@/lib/supabase";
import { requireAdmin } from "@/lib/adminGuard";
import { sendSms } from "@/lib/sms";
import { toGsm, gsmLength, SMS_MAX } from "@/lib/gsm";
import { MANUAL_FOOTER } from "@/lib/smsText";

export const maxDuration = 300; // seconds; gives time for many SMS on Vercel

// Campaign = ONE SMS: your text + "Avreg: STOP" must fit in 155 GSM-7 characters.
const MAX_LEN = SMS_MAX - gsmLength(MANUAL_FOOTER);

export async function POST(request) {
  const denied = await requireAdmin();
  if (denied) return denied;

  const { message } = await request.json().catch(() => ({}));
  const text = toGsm(String(message || "").trim()).trim(); // emojis etc. are removed
  if (!text) return NextResponse.json({ error: "empty" }, { status: 400 });
  if (gsmLength(text) > MAX_LEN) return NextResponse.json({ error: "too_long" }, { status: 400 });

  const finalText = `${text}${MANUAL_FOOTER}`;

  // Only customers who gave consent and have NOT unsubscribed (GDPR).
  const recipients = [];
  const PAGE = 1000;
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await db()
      .from("customers")
      .select("phone")
      .eq("sms_consent", true)
      .is("unsubscribed_at", null)
      .order("created_at", { ascending: true })
      .range(from, from + PAGE - 1);
    if (error) {
      console.error("campaign select failed", error);
      return NextResponse.json({ error: "server" }, { status: 500 });
    }
    recipients.push(...data.map((r) => r.phone));
    if (data.length < PAGE) break;
  }

  // Send 5 at a time to stay friendly with the 46elks API.
  let ok = 0;
  let failed = 0;
  const BATCH = 5;
  for (let i = 0; i < recipients.length; i += BATCH) {
    const results = await Promise.all(recipients.slice(i, i + BATCH).map((to) => sendSms(to, finalText)));
    for (const r of results) r.ok ? ok++ : failed++;
  }

  await db().from("campaigns").insert({ message: finalText, recipients: recipients.length, sent_ok: ok, failed });

  return NextResponse.json({ recipients: recipients.length, sent: ok, failed });
}
```

## `app/api/admin/send-sms/route.js`

```js
import { NextResponse } from "next/server";
import { db } from "@/lib/supabase";
import { requireAdmin } from "@/lib/adminGuard";
import { sendSms } from "@/lib/sms";
import { toGsm, gsmLength, SMS_MAX } from "@/lib/gsm";
import { MANUAL_FOOTER } from "@/lib/smsText";

const MAX_LEN = SMS_MAX - gsmLength(MANUAL_FOOTER); // one SMS incl. "Avreg: STOP"

// Manual SMS to ONE customer (e.g. a reminder) from the admin search.
export async function POST(request) {
  const denied = await requireAdmin();
  if (denied) return denied;

  const { id, message } = await request.json().catch(() => ({}));
  const text = toGsm(String(message || "").trim()).trim();
  if (!id || !text) return NextResponse.json({ error: "bad_request" }, { status: 400 });
  if (gsmLength(text) > MAX_LEN) return NextResponse.json({ error: "too_long" }, { status: 400 });

  const { data: c } = await db().from("customers").select("phone, unsubscribed_at").eq("id", id).maybeSingle();
  if (!c) return NextResponse.json({ error: "not_found" }, { status: 404 });
  if (c.unsubscribed_at) return NextResponse.json({ error: "unsubscribed" }, { status: 409 });

  const res = await sendSms(c.phone, `${text}${MANUAL_FOOTER}`);
  if (!res.ok) return NextResponse.json({ error: "sms_failed" }, { status: 502 });
  return NextResponse.json({ ok: true });
}
```

## `app/api/bokadirekt/route.js`

```js
import { NextResponse } from "next/server";
import { db } from "@/lib/supabase";
import { bokadirektUrl } from "@/lib/sms";

// The "Boka i Bokadirekt" button posts here -> click is saved -> redirect to Bokadirekt.
// No SMS to the owner any more (saves SMS credit). Clicks are counted in the table bokadirekt_clicks.
export async function POST(request) {
  const target = bokadirektUrl();
  if (!target) return NextResponse.redirect(new URL("/", request.url), 303);

  try {
    await db().from("bokadirekt_clicks").insert({ sms_sent: false });
  } catch (err) {
    console.error("bokadirekt click log failed", err); // never stop the customer
  }

  return NextResponse.redirect(target, 303);
}
```

## `app/api/register/route.js`

```js
import { NextResponse } from "next/server";
import { db } from "@/lib/supabase";
import { sendSms, cardUrl } from "@/lib/sms";
import { normalizePhone } from "@/lib/phone";
import { pickLang } from "@/lib/i18n";
import { smsWelcome } from "@/lib/smsText";
import { sendCardLink } from "@/lib/cardLink";

export async function POST(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "bad_request" }, { status: 400 });
  }

  const firstName = String(body.firstName || "").trim().slice(0, 50);
  const phone = normalizePhone(String(body.phone || ""));
  const lang = pickLang(body.lang);

  if (!firstName) return NextResponse.json({ error: "name" }, { status: 400 });
  if (!phone) return NextResponse.json({ error: "phone" }, { status: 400 });
  if (body.consent !== true) return NextResponse.json({ error: "consent" }, { status: 400 });

  const { data, error } = await db()
    .from("customers")
    .insert({
      first_name: firstName,
      phone,
      lang,
      points: 1,
      total_visits: 1,
      sms_consent: true,
      consent_at: new Date().toISOString(),
    })
    .select("id, first_name")
    .single();

  if (error) {
    if (error.code === "23505") {
      // Phone already has a card (maybe created by an online booking).
      // They just ticked the SMS box, so save that consent, then text them their card link.
      await db()
        .from("customers")
        .update({ sms_consent: true, consent_at: new Date().toISOString(), unsubscribed_at: null })
        .eq("phone", phone)
        .eq("sms_consent", false);
      await sendCardLink(phone).catch(() => false);
      return NextResponse.json({ error: "exists" }, { status: 409 });
    }
    console.error("register insert failed", error);
    return NextResponse.json({ error: "server" }, { status: 500 });
  }

  const message = smsWelcome(lang, { name: data.first_name, url: cardUrl(data.id) });
  const sms = await sendSms(phone, message);

  return NextResponse.json({ id: data.id, smsSent: sms.ok });
}
```

## `app/api/cron/reminders/route.js`

```js
import { NextResponse } from "next/server";
import crypto from "crypto";
import { db } from "@/lib/supabase";
import { sendSms } from "@/lib/sms";
import { smsReminder } from "@/lib/smsText";
import { swishHousekeeping } from "@/lib/schedule";
import { stockholmNow, toHHMM, REMINDER_WINDOW_MINUTES } from "@/lib/booking";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

// Who may run this? Only someone who knows CRON_SECRET:
//  - Vercel Cron sends it automatically as "Authorization: Bearer <CRON_SECRET>"
//  - an outside service (cron-job.org) can use the same header, or ?secret=<CRON_SECRET>
function allowed(request) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  const header = request.headers.get("authorization") || "";
  const given = header.startsWith("Bearer ")
    ? header.slice(7)
    : new URL(request.url).searchParams.get("secret") || "";
  const a = Buffer.from(given);
  const b = Buffer.from(secret);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Runs every hour: sends an SMS reminder for today's bookings starting within the next 2 hours.
export async function GET(request) {
  if (!allowed(request)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  // Free expired Swish holds + cancel unpaid Swish bookings (texts those customers)
  const autoCancelled = await swishHousekeeping();

  const now = stockholmNow();
  const from = toHHMM(now.minutes);
  const to = toHHMM(Math.min(now.minutes + REMINDER_WINDOW_MINUTES, 24 * 60 - 1));

  // 1) "Claim" the bookings first (reminder_sent = true) so two runs can never send twice.
  const { data: due, error } = await db()
    .from("appointments")
    .update({ reminder_sent: true })
    .eq("appointment_date", now.date)
    .eq("status", "confirmed")
    .eq("reminder_sent", false)
    .gte("appointment_time", from)
    .lte("appointment_time", to)
    .select("id, customer_name, customer_phone, appointment_time, created_at, customer_id");
  if (error) {
    console.error("reminders select failed", error);
    return NextResponse.json({ error: "server" }, { status: 500 });
  }

  // Language + STOP status from the loyalty card
  const ids = [...new Set(due.map((a) => a.customer_id).filter(Boolean))];
  const customers = new Map();
  if (ids.length) {
    const { data } = await db().from("customers").select("id, lang, unsubscribed_at").in("id", ids);
    for (const c of data || []) customers.set(c.id, c);
  }

  let sent = 0;
  let skipped = 0;
  let failed = 0;

  for (const a of due) {
    const c = customers.get(a.customer_id);
    // Replied STOP after booking -> no reminder.
    if (c?.unsubscribed_at && new Date(c.unsubscribed_at) > new Date(a.created_at)) {
      skipped++;
      continue;
    }
    const text = smsReminder(c?.lang, { name: a.customer_name, time: a.appointment_time });
    const res = await sendSms(a.customer_phone, text);
    if (res.ok) {
      sent++;
    } else {
      failed++;
      // give it back so the next run tries again
      await db().from("appointments").update({ reminder_sent: false }).eq("id", a.id);
    }
  }

  return NextResponse.json({ date: now.date, window: `${from}-${to}`, found: due.length, sent, skipped, failed, autoCancelled });
}
```

## `vercel.json`

```json
{
  "crons": [
    { "path": "/api/cron/reminders", "schedule": "0 9 * * *" }
  ]
}
```

## `.env.example`

```bash
# ---- Supabase (Project Settings > API) ----
SUPABASE_URL=https://xxxxxxxx.supabase.co
SUPABASE_SERVICE_ROLE_KEY=paste-service-role-key-here

# ---- 46elks (https://46elks.com/account) ----
ELKS_API_USERNAME=uxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
ELKS_API_PASSWORD=xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
# Sender name: max 11 letters/digits, must start with a letter (e.g. SalongX)
ELKS_SENDER=TREHJARTAN
# "yes" = test mode, no real SMS is sent and nothing is charged. Set to "no" when going live.
ELKS_DRY_RUN=yes
# Optional: secret word used in the 46elks incoming-SMS URL (for STOP replies)
ELKS_WEBHOOK_SECRET=choose-a-random-word

# ---- Admin ----
ADMIN_PASSWORD=choose-a-strong-password

# ---- Site ----
# Keep it SHORT (max ~50 characters) – it goes into every SMS link. Best: your own domain.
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
# Password for the founder analytics page at /founder (different from ADMIN_PASSWORD!)
FOUNDER_PASSWORD=choose-another-strong-password
```

## `README.md`

```markdown
# Loyalty MVP (QR + SMS stamp card)

Next.js (App Router) + Tailwind CSS + Supabase + 46elks.

| Page | What it does |
|---|---|
| `/` | 30-min schedule 11:00–18:30 (closes 19:00) (white = free, green = Upptagen, 🔒 closed days), Swish or pay-at-salon, Bokadirekt button (SMS to owner). Two tabs: **Boka tid** (online booking, free times only, SMS confirmation) and **Mitt stämpelkort** (`/?tab=kort`, sign-up in the salon + "text me my card link"). Optional Bokadirekt button. |
| `/b/<token>` | Customer's own booking: pay with Swish, cancel or change time up to 24 h before. |
| `/founder` | Founder analytics (FOUNDER_PASSWORD): bookings today/month/all-time, salon revenue, no-shows + fees, customer growth (6 months). No commission. |
| `/card/<id>` | The customer's digital stamp card (5 stamps). |
| `/admin` | Barber dashboard: day schedule with names (Klar & +1 stämpel, Ej dykt upp → fixed 300 kr Swish fee SMS, Avboka, Swish mottagen), drop-in/block a time, 🔒 close a day, instant search by name/number, +1 visit, redeem, manual SMS, SMS campaign. |
| `/api/cron/reminders` | Cron job (vercel.json: daily 09:00 UTC; add hourly via cron-job.org): SMS reminder for bookings within 2 hours + Swish housekeeping (protected by `CRON_SECRET`). |
| `/b/<code>` | Customer's own booking via a 6-character code (old long links still work). Swish: 10-min hold, "Öppna Swish-appen", "Jag har betalat". |

Setup: run `supabase/schema.sql`, `supabase/upgrade-booking.sql` and `supabase/upgrade-v3.sql`, `upgrade-v4.sql` and `upgrade-v5.sql` in Supabase. All SMS texts: `lib/smsText.js` (1 SMS each, max 155 GSM-7 characters). Services, prices and opening hours: `lib/booking.js`. Then deploy on Vercel with the variables from `.env.example`.
Guides in Arabic: `GUIDE-AR.md` (first setup), `GUIDE-V3-AR.md` (version 3).
```
