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
