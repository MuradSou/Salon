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
