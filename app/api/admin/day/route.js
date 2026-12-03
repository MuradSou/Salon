import { NextResponse } from "next/server";
import { db } from "@/lib/supabase";
import { requireAdmin } from "@/lib/adminGuard";
import { isValidIsoDate } from "@/lib/booking";

// 🔒 Close / open a whole day.  POST { date, closed: true | false }
// Existing bookings that day are NOT cancelled automatically (the barber decides).
export async function POST(request) {
  const denied = await requireAdmin();
  if (denied) return denied;

  const { date, closed } = await request.json().catch(() => ({}));
  if (!isValidIsoDate(date)) return NextResponse.json({ error: "bad_request" }, { status: 400 });

  const { error } = closed
    ? await db().from("closed_days").upsert({ day: date }, { onConflict: "day" })
    : await db().from("closed_days").delete().eq("day", date);
  if (error) {
    console.error("closed day failed", error);
    return NextResponse.json({ error: "server" }, { status: 500 });
  }
  return NextResponse.json({ ok: true, date, closed: !!closed });
}
