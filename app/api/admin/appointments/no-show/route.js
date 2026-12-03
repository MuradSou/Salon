import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/adminGuard";
import { db } from "@/lib/supabase";
import { sendSms, salonName, swishNumber } from "@/lib/sms";
import { t } from "@/lib/i18n";
import { dmy, NO_SHOW_FEE_KR } from "@/lib/booking";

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
  const tx = t(c?.lang);
  const first = a.customer_name.split(" ")[0];
  const day = dmy(a.appointment_date);
  const time = String(a.appointment_time).slice(0, 5);
  const swish = swishNumber();

  const text =
    a.no_show_fee > 0
      ? tx.smsNoShow(first, salonName(), day, time, a.no_show_fee, swish, `NS ${a.booking_code}`)
      : tx.smsNoShowPaid(first, salonName(), day, time);
  const sms = await sendSms(a.customer_phone, text);

  return NextResponse.json({ ok: true, fee: a.no_show_fee, smsSent: sms.ok, smsError: sms.ok ? null : sms.error });
}
