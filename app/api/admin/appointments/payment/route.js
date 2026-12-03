import { NextResponse } from "next/server";
import { db } from "@/lib/supabase";
import { requireAdmin } from "@/lib/adminGuard";

// POST { id, action: "swish_ok" }  -> "Godkänn Swish": barber saw the payment in the Swish app (status "paid")
// POST { id, action: "fee_paid" }  -> no-show fee received
export async function POST(request) {
  const denied = await requireAdmin();
  if (denied) return denied;

  const { id, action } = await request.json().catch(() => ({}));
  if (!id) return NextResponse.json({ error: "missing_id" }, { status: 400 });

  let q;
  if (action === "swish_ok") {
    q = db()
      .from("appointments")
      .update({ payment_status: "paid", paid_at: new Date().toISOString() })
      .eq("id", id)
      .eq("status", "confirmed")
      .in("payment_status", ["pending_payment", "awaiting_admin_swish"]);
  } else if (action === "fee_paid") {
    q = db().from("appointments").update({ no_show_fee_paid: true }).eq("id", id).eq("status", "no_show");
  } else {
    return NextResponse.json({ error: "bad_request" }, { status: 400 });
  }

  const { data, error } = await q.select("id");
  if (error) {
    console.error("payment update failed", error);
    return NextResponse.json({ error: "server" }, { status: 500 });
  }
  if (!data.length) return NextResponse.json({ error: "not_changed" }, { status: 409 });
  return NextResponse.json({ ok: true });
}
