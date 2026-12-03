import { NextResponse } from "next/server";
import { db } from "@/lib/supabase";
import { requireAdmin } from "@/lib/adminGuard";
import { sendVisitSms } from "@/lib/visitSms";

// +1 stamp for a walk-in customer (found with the search box).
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

  // Visit SMS (with Google review link) – see lib/visitSms.js
  const smsSent = await sendVisitSms(c);
  return NextResponse.json({ customer: c, smsSent });
}
