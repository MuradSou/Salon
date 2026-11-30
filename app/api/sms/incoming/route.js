import { NextResponse } from "next/server";
import { db } from "@/lib/supabase";
import { normalizePhone } from "@/lib/phone";

// 46elks calls this URL when a customer replies to your 46elks NUMBER.
// Set it in 46elks: Numbers > your number > sms_url =
//   https://YOUR-SITE.vercel.app/api/sms/incoming?secret=YOUR_ELKS_WEBHOOK_SECRET
// Note: replies only work when you send from a 46elks phone number,
// not from a text sender name like "SalongX".
export async function POST(request) {
  const secret = process.env.ELKS_WEBHOOK_SECRET;
  const given = new URL(request.url).searchParams.get("secret");
  if (!secret || given !== secret) return new NextResponse("forbidden", { status: 403 });

  const form = await request.formData();
  const from = normalizePhone(String(form.get("from") || ""));
  const message = String(form.get("message") || "").trim().toUpperCase();

  if (from && /^(STOP|STOPP|AVSLUTA|AVREGISTRERA)\b/.test(message)) {
    await db()
      .from("customers")
      .update({ sms_consent: false, unsubscribed_at: new Date().toISOString() })
      .eq("phone", from);
  }

  // Empty 200 = 46elks sends no automatic reply.
  return new NextResponse("", { status: 200 });
}
