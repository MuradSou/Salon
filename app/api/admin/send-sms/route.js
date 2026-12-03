import { NextResponse } from "next/server";
import { db } from "@/lib/supabase";
import { requireAdmin } from "@/lib/adminGuard";
import { sendSms } from "@/lib/sms";
import { toGsm, gsmLength, SMS_MAX } from "@/lib/gsm";
import { MANUAL_FOOTER } from "@/lib/smsText";

const MAX_LEN = SMS_MAX - gsmLength(MANUAL_FOOTER); // one SMS incl. "Avreg: STOP"

// Manual SMS to ONE customer (e.g. a reminder) from the admin search.
export async function POST(request) {
  const denied = await requireAdmin();
  if (denied) return denied;

  const { id, message } = await request.json().catch(() => ({}));
  const text = toGsm(String(message || "").trim()).trim();
  if (!id || !text) return NextResponse.json({ error: "bad_request" }, { status: 400 });
  if (gsmLength(text) > MAX_LEN) return NextResponse.json({ error: "too_long" }, { status: 400 });

  const { data: c } = await db().from("customers").select("phone, unsubscribed_at").eq("id", id).maybeSingle();
  if (!c) return NextResponse.json({ error: "not_found" }, { status: 404 });
  if (c.unsubscribed_at) return NextResponse.json({ error: "unsubscribed" }, { status: 409 });

  const res = await sendSms(c.phone, `${text}${MANUAL_FOOTER}`);
  if (!res.ok) return NextResponse.json({ error: "sms_failed" }, { status: 502 });
  return NextResponse.json({ ok: true });
}
