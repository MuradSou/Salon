import { NextResponse } from "next/server";
import { db } from "@/lib/supabase";
import { requireAdmin } from "@/lib/adminGuard";
import { sendSms } from "@/lib/sms";
import { toGsm, gsmLength, SMS_MAX } from "@/lib/gsm";
import { MANUAL_FOOTER } from "@/lib/smsText";

export const maxDuration = 300; // seconds; gives time for many SMS on Vercel

// Campaign = ONE SMS: your text + "Avreg: STOP" must fit in 155 GSM-7 characters.
const MAX_LEN = SMS_MAX - gsmLength(MANUAL_FOOTER);

export async function POST(request) {
  const denied = await requireAdmin();
  if (denied) return denied;

  const { message } = await request.json().catch(() => ({}));
  const text = toGsm(String(message || "").trim()).trim(); // emojis etc. are removed
  if (!text) return NextResponse.json({ error: "empty" }, { status: 400 });
  if (gsmLength(text) > MAX_LEN) return NextResponse.json({ error: "too_long" }, { status: 400 });

  const finalText = `${text}${MANUAL_FOOTER}`;

  // Only customers who gave consent and have NOT unsubscribed (GDPR).
  const recipients = [];
  const PAGE = 1000;
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await db()
      .from("customers")
      .select("phone")
      .eq("sms_consent", true)
      .is("unsubscribed_at", null)
      .order("created_at", { ascending: true })
      .range(from, from + PAGE - 1);
    if (error) {
      console.error("campaign select failed", error);
      return NextResponse.json({ error: "server" }, { status: 500 });
    }
    recipients.push(...data.map((r) => r.phone));
    if (data.length < PAGE) break;
  }

  // Send 5 at a time to stay friendly with the 46elks API.
  let ok = 0;
  let failed = 0;
  const BATCH = 5;
  for (let i = 0; i < recipients.length; i += BATCH) {
    const results = await Promise.all(recipients.slice(i, i + BATCH).map((to) => sendSms(to, finalText)));
    for (const r of results) r.ok ? ok++ : failed++;
  }

  await db().from("campaigns").insert({ message: finalText, recipients: recipients.length, sent_ok: ok, failed });

  return NextResponse.json({ recipients: recipients.length, sent: ok, failed });
}
