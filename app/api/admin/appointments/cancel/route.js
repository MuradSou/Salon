import { NextResponse } from "next/server";
import { db } from "@/lib/supabase";
import { requireAdmin } from "@/lib/adminGuard";
import { sendSms } from "@/lib/sms";
import { t } from "@/lib/i18n";
import { dmy } from "@/lib/booking";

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
  if (notify) {
    const lang = a.customers?.lang;
    const tx = t(lang);
    const salon = process.env.NEXT_PUBLIC_SALON_NAME || "Salong";
    const day = dmy(a.appointment_date);
    const text = tx.smsCancelled(a.customer_name.split(" ")[0], salon, day, String(a.appointment_time).slice(0, 5));
    smsSent = (await sendSms(a.customer_phone, `${text}\n${tx.stopFooter}`)).ok;
  }
  // paid with Swish -> remind the barber to refund
  const refund = ["swish_pending", "paid"].includes(a.payment_status) ? a.service_price : 0;
  return NextResponse.json({ ok: true, smsSent, refund });
}
