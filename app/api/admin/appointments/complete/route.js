import { NextResponse } from "next/server";
import { db } from "@/lib/supabase";
import { requireAdmin } from "@/lib/adminGuard";
import { sendVisitSms } from "@/lib/visitSms";

// "Klar & +1 stämpel": booking -> completed, +1 stamp, SMS with new balance + Google review link.
export async function POST(request) {
  const denied = await requireAdmin();
  if (denied) return denied;

  const { id } = await request.json().catch(() => ({}));
  if (!id) return NextResponse.json({ error: "missing_id" }, { status: 400 });

  const { data, error } = await db().rpc("complete_appointment", { p_appointment_id: id });
  if (error) {
    console.error("complete_appointment failed", error);
    return NextResponse.json({ error: "server" }, { status: 500 });
  }
  if (!data) return NextResponse.json({ error: "not_confirmed" }, { status: 409 });

  // Only text them if a stamp was actually added (a full card 5/5 must be redeemed first).
  const smsSent = data.stamped ? await sendVisitSms(data.customer) : false;
  return NextResponse.json({ ...data, smsSent });
}
