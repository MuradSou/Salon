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
