import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/adminGuard";
import { loadDay } from "@/lib/schedule";
import { isValidIsoDate, stockholmNow } from "@/lib/booking";

export const dynamic = "force-dynamic";

// GET /api/admin/appointments?date=2026-12-03  (default: today)
// -> the day's grid with full customer details (admin only)
export async function GET(request) {
  const denied = await requireAdmin();
  if (denied) return denied;

  let date = new URL(request.url).searchParams.get("date");
  if (!isValidIsoDate(date)) date = stockholmNow().date;

  try {
    const day = await loadDay(date, { withDetails: true });
    return NextResponse.json({ date, ...day });
  } catch (err) {
    console.error("admin day failed", err);
    return NextResponse.json({ error: "server" }, { status: 500 });
  }
}
