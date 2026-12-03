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

// "Dags för klippning?" SMS (sent by the daily cron)
export const REENGAGE_ENABLED = true; // false = never send it
export const REENGAGE_MIN_DAYS = 20; // send when the last visit was at least 20 days ago...
export const REENGAGE_MAX_DAYS = 45; // ...but less than 45 days ago
export const REENGAGE_EVERY_DAYS = 20; // max one per customer every 20 days
// true = only customers who ticked "Ja tack, skicka mig erbjudanden via SMS" (safest under Swedish marketing law)
// false = all customers who have not replied STOP
export const REENGAGE_REQUIRE_CONSENT = true;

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
