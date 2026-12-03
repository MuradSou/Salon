import { NextResponse } from "next/server";
import { loadDays } from "@/lib/schedule";

export const dynamic = "force-dynamic";

// GET /api/days -> { days: [{ date: "2026-12-03", closed: false }, ...] }
export async function GET() {
  try {
    return NextResponse.json({ days: await loadDays() });
  } catch (err) {
    console.error("days failed", err);
    return NextResponse.json({ error: "server" }, { status: 500 });
  }
}
