import { NextResponse } from "next/server";
import { db } from "@/lib/supabase";
import { notifyAdmin, bokadirektUrl } from "@/lib/sms";

// Max one alert SMS every 2 minutes (protects your SMS credit against bots / double clicks).
// Every click is still saved in the table bokadirekt_clicks.
const SMS_EVERY_MINUTES = 2;

// The "Boka i Bokadirekt" button posts here -> log + SMS to the owner -> redirect to Bokadirekt.
export async function POST(request) {
  const target = bokadirektUrl();
  if (!target) return NextResponse.redirect(new URL("/", request.url), 303);

  try {
    const since = new Date(Date.now() - SMS_EVERY_MINUTES * 60_000).toISOString();
    const { data: recent } = await db()
      .from("bokadirekt_clicks")
      .select("id")
      .eq("sms_sent", true)
      .gte("created_at", since)
      .limit(1);
    let smsSent = false;
    if (!recent?.length) {
      smsSent = (await notifyAdmin("En kund har klickat vidare till Bokadirekt för att boka tid")).ok;
    }
    await db().from("bokadirekt_clicks").insert({ sms_sent: smsSent });
  } catch (err) {
    console.error("bokadirekt click log failed", err); // never stop the customer
  }

  return NextResponse.redirect(target, 303);
}
