import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/adminGuard";
import { db } from "@/lib/supabase";
import { sendSms, swishNumber } from "@/lib/sms";
import { smsNoShow, smsNoShowPaid } from "@/lib/smsText";
import { NO_SHOW_FEE_KR } from "@/lib/booking";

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
  const info = { name: a.customer_name, date: a.appointment_date, time: String(a.appointment_time).slice(0, 5) };
  const text =
    a.no_show_fee > 0
      ? smsNoShow(c?.lang, { ...info, fee: a.no_show_fee, swish: swishNumber(), code: `NS ${a.booking_code}` })
      : smsNoShowPaid(c?.lang, info);
  const sms = await sendSms(a.customer_phone, text);

  return NextResponse.json({ ok: true, fee: a.no_show_fee, smsSent: sms.ok, smsError: sms.ok ? null : sms.error });
}
