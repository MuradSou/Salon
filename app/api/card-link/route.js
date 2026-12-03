import { NextResponse } from "next/server";
import { normalizePhone } from "@/lib/phone";
import { sendCardLink } from "@/lib/cardLink";

// "Skicka min kortlänk via SMS" on the start page.
// Always answers OK so nobody can test which numbers are customers.
export async function POST(request) {
  const { phone } = await request.json().catch(() => ({}));
  const p = normalizePhone(String(phone || ""));
  if (!p) return NextResponse.json({ error: "phone" }, { status: 400 });
  try {
    await sendCardLink(p);
  } catch (err) {
    console.error("card-link failed", err);
  }
  return NextResponse.json({ ok: true });
}
