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
