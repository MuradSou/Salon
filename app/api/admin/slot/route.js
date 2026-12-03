import { NextResponse } from "next/server";
import { db } from "@/lib/supabase";
import { requireAdmin } from "@/lib/adminGuard";
import { isValidIsoDate, daySlots } from "@/lib/booking";

// One time in the grid.  POST { date, time, kind: "dropin" | "blocked" | null }
//  dropin  = walk-in in the chair (green "Upptagen" online)
//  blocked = time switched off
//  null    = make the time free again
export async function POST(request) {
  const denied = await requireAdmin();
  if (denied) return denied;

  const { date, time, kind } = await request.json().catch(() => ({}));
  if (!isValidIsoDate(date) || !daySlots(date).includes(time)) {
    return NextResponse.json({ error: "bad_request" }, { status: 400 });
  }

  if (!kind) {
    const { error } = await db().from("slot_blocks").delete().eq("day", date).eq("slot_time", time);
    if (error) return NextResponse.json({ error: "server" }, { status: 500 });
    return NextResponse.json({ ok: true });
  }
  if (!["dropin", "blocked"].includes(kind)) return NextResponse.json({ error: "bad_request" }, { status: 400 });

  const { error } = await db().rpc("set_slot_block", { p_date: date, p_time: time, p_kind: kind });
  if (error) {
    if (String(error.message).includes("slot_booked")) return NextResponse.json({ error: "slot_booked" }, { status: 409 });
    console.error("set_slot_block failed", error);
    return NextResponse.json({ error: "server" }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}
