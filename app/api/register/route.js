import { NextResponse } from "next/server";
import { db } from "@/lib/supabase";
import { sendSms, cardUrl } from "@/lib/sms";
import { normalizePhone } from "@/lib/phone";
import { t, pickLang } from "@/lib/i18n";
import { sendCardLink } from "@/lib/cardLink";

export async function POST(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "bad_request" }, { status: 400 });
  }

  const firstName = String(body.firstName || "").trim().slice(0, 50);
  const phone = normalizePhone(String(body.phone || ""));
  const lang = pickLang(body.lang);

  if (!firstName) return NextResponse.json({ error: "name" }, { status: 400 });
  if (!phone) return NextResponse.json({ error: "phone" }, { status: 400 });
  if (body.consent !== true) return NextResponse.json({ error: "consent" }, { status: 400 });

  const { data, error } = await db()
    .from("customers")
    .insert({
      first_name: firstName,
      phone,
      lang,
      points: 1,
      total_visits: 1,
      sms_consent: true,
      consent_at: new Date().toISOString(),
    })
    .select("id, first_name")
    .single();

  if (error) {
    if (error.code === "23505") {
      // Phone already has a card (maybe created by an online booking).
      // They just ticked the SMS box, so save that consent, then text them their card link.
      await db()
        .from("customers")
        .update({ sms_consent: true, consent_at: new Date().toISOString(), unsubscribed_at: null })
        .eq("phone", phone)
        .eq("sms_consent", false);
      await sendCardLink(phone).catch(() => false);
      return NextResponse.json({ error: "exists" }, { status: 409 });
    }
    console.error("register insert failed", error);
    return NextResponse.json({ error: "server" }, { status: 500 });
  }

  const salon = process.env.NEXT_PUBLIC_SALON_NAME || "Salong";
  const tx = t(lang);
  const message = `${tx.smsWelcome(data.first_name, salon, cardUrl(data.id))}\n${tx.stopFooter}`;
  const sms = await sendSms(phone, message);

  return NextResponse.json({ id: data.id, smsSent: sms.ok });
}
