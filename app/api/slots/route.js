import { NextResponse } from "next/server";
import { loadDay } from "@/lib/schedule";
import { isValidIsoDate, stockholmNow, addDays, DAYS_AHEAD } from "@/lib/booking";

export const dynamic = "force-dynamic";

// GET /api/slots?date=2026-12-03
//  -> { closed: false, slots: [{ time: "11:00", state: "free" | "booked" | "blocked" | "past" }, ...] }
// GDPR: the public only sees the state ("Upptagen"), never names or numbers.
export async function GET(request) {
  const date = new URL(request.url).searchParams.get("date");
  const now = stockholmNow();
  if (!isValidIsoDate(date)) return NextResponse.json({ error: "bad_request" }, { status: 400 });
  if (date < now.date || date > addDays(now.date, DAYS_AHEAD)) return NextResponse.json({ closed: true, slots: [] });

  try {
    const day = await loadDay(date);
    // a closed day shows a 🔒 and no times at all
    return NextResponse.json(day.closed ? { closed: true, slots: [] } : { closed: false, slots: day.slots });
  } catch (err) {
    console.error("slots failed", err);
    return NextResponse.json({ error: "server" }, { status: 500 });
  }
}
