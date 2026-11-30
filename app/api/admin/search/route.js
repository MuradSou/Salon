import { NextResponse } from "next/server";
import { db } from "@/lib/supabase";
import { requireAdmin } from "@/lib/adminGuard";
import { normalizePhone } from "@/lib/phone";

const FIELDS = "id, first_name, phone, points, total_visits, rewards_redeemed, sms_consent, unsubscribed_at, last_visit_at";

export async function GET(request) {
  const denied = await requireAdmin();
  if (denied) return denied;

  const q = (new URL(request.url).searchParams.get("q") || "").trim();
  if (q.length < 3) return NextResponse.json({ results: [] });

  // 1) exact match on the full number
  const exact = normalizePhone(q);
  if (exact) {
    const { data, error } = await db().from("customers").select(FIELDS).eq("phone", exact).limit(1);
    if (error) return NextResponse.json({ error: "server" }, { status: 500 });
    if (data.length) return NextResponse.json({ results: data });
  }

  // 2) otherwise match on the digits (e.g. the last 4 digits)
  const digits = q.replace(/\D/g, "");
  if (digits.length < 3) return NextResponse.json({ results: [] });
  const { data, error } = await db()
    .from("customers")
    .select(FIELDS)
    .ilike("phone", `%${digits}%`)
    .order("last_visit_at", { ascending: false })
    .limit(10);
  if (error) return NextResponse.json({ error: "server" }, { status: 500 });
  return NextResponse.json({ results: data });
}
