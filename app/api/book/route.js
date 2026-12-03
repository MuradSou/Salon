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
