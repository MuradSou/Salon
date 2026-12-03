import { NextResponse } from "next/server";
import { db } from "@/lib/supabase";
import { requireAdmin } from "@/lib/adminGuard";
import { sendSms } from "@/lib/sms";

const STOP = "Avregistrera: STOP";

// Manual SMS to ONE customer (e.g. a reminder) from the admin search.
export async function POST(request) {
  const denied = await requireAdmin();
  if (denied) return denied;

  const { id, message } = await request.json().catch(() => ({}));
  const text = String(message || "").trim();
  if (!id || !text) return NextResponse.json({ error: "bad_request" }, { status: 400 });
  if (text.length > 400) return NextResponse.json({ error: "too_long" }, { status: 400 });

  const { data: c } = await db().from("customers").select("phone, unsubscribed_at").eq("id", id).maybeSingle();
  if (!c) return NextResponse.json({ error: "not_found" }, { status: 404 });
  if (c.unsubscribed_at) return NextResponse.json({ error: "unsubscribed" }, { status: 409 });

  const res = await sendSms(c.phone, `${text}\n${STOP}`);
  if (!res.ok) return NextResponse.json({ error: "sms_failed" }, { status: 502 });
  return NextResponse.json({ ok: true });
}
