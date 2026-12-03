import { NextResponse } from "next/server";
import { db } from "@/lib/supabase";
import { sendSms, notifyAdmin, manageUrl } from "@/lib/sms";
import { bookingProblem, findBookingByLink } from "@/lib/schedule";
import { smsConfirmation, smsMoved, smsCancelled, smsAdminNewBooking, smsAdminCancelled } from "@/lib/smsText";
import { isValidIsoDate, stockholmNow, addDays, minutesUntil, DAYS_AHEAD, REMINDER_WINDOW_MINUTES } from "@/lib/booking";

const hhmm = (x) => String(x).slice(0, 5);

// Customer's own booking (link /b/<code> from the SMS).
// POST { token, action: "paid" | "release" | "cancel" | "reschedule", date?, time? }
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

  // "Avbryt bokning" on the Swish screen: drop the 10-min hold right away.
  // The booking was never confirmed, so NO SMS to anyone.
  if (body.action === "release") {
    const { data: rows, error: e } = await db()
      .from("appointments")
      .update({ status: "cancelled", cancelled_at: new Date().toISOString(), cancelled_by: "customer", payment_status: "expired", hold_until: null })
      .eq("id", a.id)
      .eq("status", "confirmed")
      .eq("payment_status", "pending_payment")
      .select("id");
    if (e) {
      console.error("release hold failed", e);
      return NextResponse.json({ error: "server" }, { status: 500 });
    }
    if (!rows.length) return NextResponse.json({ error: "not_active" }, { status: 409 });
    return NextResponse.json({ ok: true, status: "cancelled" });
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
