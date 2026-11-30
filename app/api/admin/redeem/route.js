import { NextResponse } from "next/server";
import { db } from "@/lib/supabase";
import { requireAdmin } from "@/lib/adminGuard";

// Customer used the free haircut -> card goes back to 0 stamps.
export async function POST(request) {
  const denied = await requireAdmin();
  if (denied) return denied;

  const { id } = await request.json().catch(() => ({}));
  if (!id) return NextResponse.json({ error: "missing_id" }, { status: 400 });

  const { data: c, error } = await db().rpc("redeem_reward", { p_customer_id: id });
  if (error) {
    console.error("redeem failed", error);
    return NextResponse.json({ error: "server" }, { status: 500 });
  }
  if (!c || !c.id) return NextResponse.json({ error: "not_ready" }, { status: 409 });
  return NextResponse.json({ customer: c });
}
