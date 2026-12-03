import { NextResponse } from "next/server";
import { db } from "@/lib/supabase";
import { requireAdmin } from "@/lib/adminGuard";
import { stockholmNow } from "@/lib/booking";

const FIELDS =
  "id, first_name, phone, lang, points, total_visits, rewards_redeemed, sms_consent, unsubscribed_at, last_visit_at";

// Instant search: type part of a NAME or a PHONE number (min 2 characters).
export async function GET(request) {
  const denied = await requireAdmin();
  if (denied) return denied;

  const q = (new URL(request.url).searchParams.get("q") || "").trim().slice(0, 40);
  // Keep only letters, digits, spaces and - ' (stops special characters breaking the search)
  const text = q.replace(/[^\p{L}\p{N}\s'-]/gu, "").trim();
  if (text.length < 2) return NextResponse.json({ results: [] });

  let digits = q.replace(/\D/g, "");
  if (digits.startsWith("0")) digits = digits.slice(1); // 0701.. -> 701.. (numbers are saved as +46701..)

  const filters = [`first_name.ilike.*${text}*`];
  if (digits.length >= 3) filters.push(`phone.ilike.*${digits}*`);

  const { data, error } = await db()
    .from("customers")
    .select(FIELDS)
    .or(filters.join(","))
    .order("last_visit_at", { ascending: false })
    .limit(8);
  if (error) {
    console.error("search failed", error);
    return NextResponse.json({ error: "server" }, { status: 500 });
  }

  // Next upcoming booking for each match (shown in the dashboard + used for manual reminders)
  const phones = data.map((c) => c.phone);
  const next = new Map();
  if (phones.length) {
    const { data: appts } = await db()
      .from("appointments")
      .select("customer_phone, appointment_date, appointment_time, service_name")
      .in("customer_phone", phones)
      .eq("status", "confirmed")
      .gte("appointment_date", stockholmNow().date)
      .order("appointment_date", { ascending: true })
      .order("appointment_time", { ascending: true });
    for (const a of appts || []) if (!next.has(a.customer_phone)) next.set(a.customer_phone, a);
  }

  return NextResponse.json({ results: data.map((c) => ({ ...c, next_booking: next.get(c.phone) || null })) });
}
