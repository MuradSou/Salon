import { NextResponse } from "next/server";
import { db } from "@/lib/supabase";
import { bokadirektUrl } from "@/lib/sms";

// The "Boka i Bokadirekt" button posts here -> click is saved -> redirect to Bokadirekt.
// No SMS to the owner any more (saves SMS credit). Clicks are counted in the table bokadirekt_clicks.
export async function POST(request) {
  const target = bokadirektUrl();
  if (!target) return NextResponse.redirect(new URL("/", request.url), 303);

  try {
    await db().from("bokadirekt_clicks").insert({ sms_sent: false });
  } catch (err) {
    console.error("bokadirekt click log failed", err); // never stop the customer
  }

  return NextResponse.redirect(target, 303);
}
