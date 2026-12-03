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

// "Dags för klippning?" – sent by the daily cron ~20 days after the last visit
export function smsReengage(lang, { name, days, url }) {
  if (en(lang))
    return fitSms([
      ...variants((n, u) => `Hi ${n}! Time for a haircut? It's been ${days} days since your last visit.\nBook here:\n${u}\n\n${STOP_EN}`, name, url),
      ...variants((n, u) => `Hi ${n}! Time for a haircut?\nBook here:\n${u}\n${STOP_EN}`, name, url),
    ]);
  return fitSms([
    ...variants((n, u) => `Hej ${n}! Dags för klippning? Det har gått ${days} dagar sedan ditt senaste besök.\nBoka enkelt här:\n${u}\n\n${STOP}`, name, url),
    ...variants((n, u) => `Hej ${n}! Dags för klippning?\nBoka här:\n${u}\n${STOP}`, name, url),
  ]);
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
