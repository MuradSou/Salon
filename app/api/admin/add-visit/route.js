import { NextResponse } from "next/server";
import { db } from "@/lib/supabase";
import { requireAdmin } from "@/lib/adminGuard";
import { sendSms, cardUrl } from "@/lib/sms";
import { t } from "@/lib/i18n";

export async function POST(request) {
  const denied = await requireAdmin();
  if (denied) return denied;

  const { id } = await request.json().catch(() => ({}));
  if (!id) return NextResponse.json({ error: "missing_id" }, { status: 400 });

  // Atomic +1 in the database (function add_visit in schema.sql). Never goes above 5.
  const { data: c, error } = await db().rpc("add_visit", { p_customer_id: id });
  if (error) {
    console.error("add_visit failed", error);
    return NextResponse.json({ error: "server" }, { status: 500 });
  }
  if (!c || !c.id) {
    return NextResponse.json({ error: "card_full_or_not_found" }, { status: 409 });
  }

  // Visit SMS is a service message (about their own card), so it goes out to every
  // registered customer who has not replied STOP.
  let smsSent = false;
  if (!c.unsubscribed_at) {
    const tx = t(c.lang);
    const url = cardUrl(c.id);
    const text = c.points >= 5 ? tx.smsFree(c.first_name, url) : tx.smsVisit(c.first_name, c.points, url);
    smsSent = (await sendSms(c.phone, `${text}\n${tx.stopFooter}`)).ok;
  }

  return NextResponse.json({ customer: c, smsSent });
}
