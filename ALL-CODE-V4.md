# Version 4 – all changed files (full code)
Copy each file to the same path in your repository. Run `supabase/upgrade-v4.sql` in Supabase first.

## `supabase/upgrade-v4.sql`

```sql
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
      `Hej ${name}! Din tid hos ${salon} ${day} kl ${time} avbokades eftersom du inte dök upp. Enligt våra villkor debiteras en fast avgift för uteblivet besök: ${fee} kr. ${swish ? `Swisha till ${swish}, märk: ${ref}.` : `Betala vid ditt nästa besök (ref ${ref}).`} Tack!`,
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
      `Hi ${name}! Your appointment at ${salon} ${day} at ${time} was cancelled because you did not show up. Per our terms, a fixed no-show fee is charged: ${fee} kr. ${swish ? `Swish to ${swish}, message: ${ref}.` : `Please pay at your next visit (ref ${ref}).`} Thanks!`,
    smsNoShowPaid: (name, salon, day, time) =>
      `Hi ${name}! You did not show up for your appointment at ${salon} ${day} at ${time}. Your prepayment is kept per our terms.`,
  },
};

export function t(lang) {
  return dict[pickLang(lang)];
}
```

## `app/api/admin/appointments/no-show/route.js`

```js
import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/adminGuard";
import { db } from "@/lib/supabase";
import { sendSms, salonName, swishNumber } from "@/lib/sms";
import { t } from "@/lib/i18n";
import { dmy, NO_SHOW_FEE_KR } from "@/lib/booking";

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

## `components/AdminDashboard.js`

```js
"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { addDays, prettyDate, minutesUntil, NO_SHOW_FEE_KR } from "@/lib/booking";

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

## `components/SlotPicker.js`

```js
"use client";

import { useEffect, useState } from "react";
import { t } from "@/lib/i18n";
import { prettyDate, stockholmNow, addDays } from "@/lib/booking";

// Day picker (🔒 on closed days) + 30-minute time grid.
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
const SHORT = ["jan", "feb", "mar", "apr", "maj", "jun", "jul", "aug", "sep", "okt", "nov", "dec"];

const kr = (n) => `${Math.round(n || 0).toLocaleString("sv-SE")} kr`;
const num = (n) => Math.round(n || 0).toLocaleString("sv-SE");
const pct = (part, whole) => (whole > 0 ? `${Math.round((part / whole) * 100)} %` : "–");

function lastDayOfMonth(y, m) {
  return new Date(Date.UTC(y, m, 0)).getUTCDate(); // m = 1..12
}

function Card({ label, value, sub, accent, small }) {
  return (
    <div className={`min-w-0 rounded-2xl p-4 ${accent ? "bg-gradient-to-br from-gold-300 to-gold-500 text-black" : "glass"}`}>
      <p className={`truncate text-xs uppercase tracking-wider ${accent ? "text-black/60" : "text-white/50"}`}>{label}</p>
      <p className={`mt-1 font-extrabold ${small ? "text-lg sm:text-2xl" : "text-2xl"}`}>{value}</p>
      {sub && <p className={`mt-0.5 text-xs ${accent ? "text-black/60" : "text-white/40"}`}>{sub}</p>}
    </div>
  );
}

function Section({ title, right, children }) {
  return (
    <section className="glass mt-6 rounded-3xl p-5">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-lg font-semibold">{title}</h2>
        {right}
      </div>
      {children}
    </section>
  );
}

// /founder?m=2026-12 – analytics & monitoring for the salon (no commission, fixed yearly subscription).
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
  const month = MONTHS[mo - 1];

  const { data, error } = await db().rpc("founder_stats", { p_from: from, p_to: to });
  if (error) console.error("founder_stats failed", error);
  const t = data?.totals || {};
  const c = data?.customers || {};
  const days = (data?.days || []).map((r) => ({ ...r, day: String(r.day).slice(0, 10) }));
  const months = data?.months || [];
  const maxRevenue = Math.max(1, ...months.map((x) => x.revenue));
  const startCustomers = months[0] ? months[0].customers_total - months[0].new_customers : 0;
  const growth = months.length ? months[months.length - 1].customers_total - startCustomers : 0;

  return (
    <main className="mx-auto max-w-2xl px-4 pb-16 pt-6 sm:px-5">
      <header className="flex items-center justify-between">
        <h1 className="text-2xl font-bold">
          Founder <span className="text-gold-400">◆</span>
        </h1>
        <FounderLogout />
      </header>
      <p className="mt-1 text-sm text-white/50">Statistik för salongen · bokningar via webbplatsen</p>

      {error && (
        <p className="mt-4 rounded-xl bg-red-500/15 px-3 py-2 text-sm text-red-300">
          Kunde inte läsa statistiken. Har du kört upgrade-v4.sql i Supabase?
        </p>
      )}

      {/* ---------- Bookings ---------- */}
      <h2 className="mt-6 text-xs uppercase tracking-[0.25em] text-gold-400">Bokningar</h2>
      <section className="mt-2 grid grid-cols-3 gap-2 sm:gap-3">
        <Card small label="Idag" value={num(t.today_bookings)} sub={`${num(t.today_completed)} klara`} />
        <Card small label={month} value={num(t.month_bookings)} sub={`${num(t.month_completed)} klara`} />
        <Card small label="Totalt" value={num(t.all_bookings)} sub={`${num(t.upcoming)} kommande`} />
      </section>

      {/* ---------- Revenue ---------- */}
      <h2 className="mt-6 text-xs uppercase tracking-[0.25em] text-gold-400">Omsättning för salongen</h2>
      <section className="mt-2 grid grid-cols-3 gap-2 sm:gap-3">
        <Card small label="Idag" value={kr(t.today_revenue)} />
        <Card small label={month} value={kr(t.month_revenue)} accent />
        <Card small label="Totalt" value={kr(t.all_revenue)} accent />
      </section>

      {/* ---------- No-shows + customers ---------- */}
      <section className="mt-6 grid grid-cols-2 gap-2 sm:gap-3">
        <Card
          label={`Ej dykt upp · ${month}`}
          value={num(t.month_no_shows)}
          sub={`${pct(t.month_no_shows, t.month_bookings)} av bokningarna · totalt ${num(t.all_no_shows)}`}
        />
        <Card label="No-show-avgifter" value={kr(t.all_fees_paid)} sub={`betalda totalt · ${kr(t.all_fees_unpaid)} obetalda`} />
        <Card label="Kunder totalt" value={num(c.total)} sub={`+${num(c.new_month)} nya i ${month}`} />
        <Card label="Aktiva kunder" value={num(c.active_90d)} sub={`besök/bokning senaste 90 dagarna · ${pct(c.active_90d, c.total)}`} />
      </section>

      {/* ---------- Growth, last 6 months ---------- */}
      <Section title="Utveckling, 6 månader" right={<span className="text-sm text-emerald-300">+{num(growth)} kunder</span>}>
        <table className="mt-4 w-full text-sm">
          <thead>
            <tr className="text-left text-xs uppercase tracking-wider text-white/40">
              <th className="pb-2 font-normal">Månad</th>
              <th className="pb-2 text-right font-normal">Bokn.</th>
              <th className="pb-2 text-right font-normal">Kunder</th>
              <th className="pb-2 pl-3 font-normal">Omsättning</th>
            </tr>
          </thead>
          <tbody>
            {months.map((x) => {
              const [yy, mm] = x.month.split("-").map(Number);
              return (
                <tr key={x.month} className="border-t border-white/5">
                  <td className="py-2 whitespace-nowrap">
                    {SHORT[mm - 1]} {String(yy).slice(2)}
                  </td>
                  <td className="py-2 text-right">{x.bookings}</td>
                  <td className="py-2 text-right whitespace-nowrap">
                    {x.customers_total} <span className="text-emerald-300/80">+{x.new_customers}</span>
                  </td>
                  <td className="py-2 pl-3">
                    <div className="flex items-center gap-2">
                      <div className="hidden h-2 flex-1 overflow-hidden rounded-full bg-white/5 sm:block">
                        <div
                          className="h-full rounded-full bg-gradient-to-r from-gold-300 to-gold-500"
                          style={{ width: `${(x.revenue / maxRevenue) * 100}%` }}
                        />
                      </div>
                      <span className="ml-auto whitespace-nowrap text-right text-xs text-white/70">{kr(x.revenue)}</span>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </Section>

      {/* ---------- Day by day ---------- */}
      <Section
        title={`${month[0].toUpperCase()}${month.slice(1)} ${y}`}
        right={
          <div className="flex gap-1 text-sm">
            <Link href={`/founder?m=${prev}`} className="rounded-lg border border-white/15 px-2.5 py-1 text-white/70">
              ◀
            </Link>
            <Link href={`/founder?m=${next}`} className="rounded-lg border border-white/15 px-2.5 py-1 text-white/70">
              ▶
            </Link>
          </div>
        }
      >
        {days.length === 0 ? (
          <p className="mt-4 text-sm text-white/50">Inga bokningar denna månad.</p>
        ) : (
          <table className="mt-4 w-full text-sm">
            <thead>
              <tr className="text-left text-xs uppercase tracking-wider text-white/40">
                <th className="pb-2 font-normal">Datum</th>
                <th className="pb-2 text-right font-normal">Bokn.</th>
                <th className="pb-2 text-right font-normal">Klara</th>
                <th className="pb-2 text-right font-normal">No-show</th>
                <th className="pb-2 text-right font-normal">Oms.</th>
              </tr>
            </thead>
            <tbody>
              {days.map((r) => (
                <tr key={r.day} className={`border-t border-white/5 ${r.day === now.date ? "text-gold-300" : ""}`}>
                  <td className="py-2">{dmy(r.day).slice(0, 5)}</td>
                  <td className="py-2 text-right">{r.bookings}</td>
                  <td className="py-2 text-right">{r.completed}</td>
                  <td className={`py-2 text-right ${r.no_shows ? "text-red-300" : "text-white/30"}`}>{r.no_shows}</td>
                  <td className="py-2 text-right font-semibold whitespace-nowrap">{kr(r.revenue)}</td>
                </tr>
              ))}
              <tr className="border-t border-gold-400/30 font-bold">
                <td className="py-2">Summa</td>
                <td className="py-2 text-right">{num(t.month_bookings)}</td>
                <td className="py-2 text-right">{num(t.month_completed)}</td>
                <td className="py-2 text-right">{num(t.month_no_shows)}</td>
                <td className="py-2 text-right whitespace-nowrap text-gold-300">{kr(t.month_revenue)}</td>
              </tr>
            </tbody>
          </table>
        )}
        <p className="mt-4 text-xs text-white/30">
          Bokningar = gjorda på webbplatsen och inte avbokade (kommande, klara och &quot;ej dykt upp&quot;). Omsättning = pris för bokningar som
          barberaren markerat &quot;Klar&quot;. Drop-ins räknas inte.
        </p>
      </Section>
    </main>
  );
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
| `/api/cron/reminders` | Hourly job: SMS reminder for bookings starting within 2 hours (protected by `CRON_SECRET`). |

Setup: run `supabase/schema.sql`, `supabase/upgrade-booking.sql` and `supabase/upgrade-v3.sql` in Supabase. Services, prices and opening hours: `lib/booking.js`. Then deploy on Vercel with the variables from `.env.example`.
Guides in Arabic: `GUIDE-AR.md` (first setup), `GUIDE-V3-AR.md` (version 3).
```
