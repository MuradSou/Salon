import { NextResponse } from "next/server";
import crypto from "crypto";
import { db } from "@/lib/supabase";
import { sendSms, siteUrl } from "@/lib/sms";
import { smsReminder, smsReengage } from "@/lib/smsText";
import { swishHousekeeping } from "@/lib/schedule";
import {
  stockholmNow, toHHMM, REMINDER_WINDOW_MINUTES,
  REENGAGE_ENABLED, REENGAGE_MIN_DAYS, REENGAGE_MAX_DAYS, REENGAGE_EVERY_DAYS, REENGAGE_REQUIRE_CONSENT,
} from "@/lib/booking";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

// Who may run this? Only someone who knows CRON_SECRET:
//  - Vercel Cron sends it automatically as "Authorization: Bearer <CRON_SECRET>"
//  - an outside service (cron-job.org) can use the same header, or ?secret=<CRON_SECRET>
function allowed(request) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  const header = request.headers.get("authorization") || "";
  const given = header.startsWith("Bearer ")
    ? header.slice(7)
    : new URL(request.url).searchParams.get("secret") || "";
  const a = Buffer.from(given);
  const b = Buffer.from(secret);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Runs from the cron (vercel.json: daily 09:00 UTC; can also run hourly from cron-job.org):
//  1) Swish housekeeping  2) reminder for bookings within 2 hours  3) "Dags för klippning?" SMS
export async function GET(request) {
  if (!allowed(request)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  // Free expired Swish holds + cancel unpaid Swish bookings (texts those customers)
  const autoCancelled = await swishHousekeeping();

  const now = stockholmNow();
  const from = toHHMM(now.minutes);
  const to = toHHMM(Math.min(now.minutes + REMINDER_WINDOW_MINUTES, 24 * 60 - 1));

  // 1) "Claim" the bookings first (reminder_sent = true) so two runs can never send twice.
  const { data: due, error } = await db()
    .from("appointments")
    .update({ reminder_sent: true })
    .eq("appointment_date", now.date)
    .eq("status", "confirmed")
    .eq("reminder_sent", false)
    .gte("appointment_time", from)
    .lte("appointment_time", to)
    .select("id, customer_name, customer_phone, appointment_time, created_at, customer_id");
  if (error) {
    console.error("reminders select failed", error);
    return NextResponse.json({ error: "server" }, { status: 500 });
  }

  // Language + STOP status from the loyalty card
  const ids = [...new Set(due.map((a) => a.customer_id).filter(Boolean))];
  const customers = new Map();
  if (ids.length) {
    const { data } = await db().from("customers").select("id, lang, unsubscribed_at").in("id", ids);
    for (const c of data || []) customers.set(c.id, c);
  }

  let sent = 0;
  let skipped = 0;
  let failed = 0;

  for (const a of due) {
    const c = customers.get(a.customer_id);
    // Replied STOP after booking -> no reminder.
    if (c?.unsubscribed_at && new Date(c.unsubscribed_at) > new Date(a.created_at)) {
      skipped++;
      continue;
    }
    const text = smsReminder(c?.lang, { name: a.customer_name, time: a.appointment_time });
    const res = await sendSms(a.customer_phone, text);
    if (res.ok) {
      sent++;
    } else {
      failed++;
      // give it back so the next run tries again
      await db().from("appointments").update({ reminder_sent: false }).eq("id", a.id);
    }
  }

    // Only in the daytime (09:00–20:00 Swedish time), even if the cron runs every hour
  const daytime = now.minutes >= 9 * 60 && now.minutes < 20 * 60;
  const reengage = daytime ? await sendReengagement() : { skipped: "night" };

  return NextResponse.json({ date: now.date, window: `${from}-${to}`, found: due.length, sent, skipped, failed, autoCancelled, reengage });
}

// "Dags för klippning?": customers whose last visit was 20–44 days ago, with no upcoming booking,
// not STOP, max one every 20 days. The database picks AND marks them in one step (no double SMS).
async function sendReengagement() {
  if (!REENGAGE_ENABLED) return { found: 0, sent: 0, failed: 0 };
  const { data, error } = await db().rpc("claim_reengagement", {
    p_min_days: REENGAGE_MIN_DAYS,
    p_max_days: REENGAGE_MAX_DAYS,
    p_every_days: REENGAGE_EVERY_DAYS,
    p_require_consent: REENGAGE_REQUIRE_CONSENT,
    p_limit: 200, // max per day (keeps the cron fast)
  });
  if (error) {
    console.error("claim_reengagement failed", error);
    return { error: "server" };
  }
  const url = `${siteUrl()}/`; // start page = booking
  let ok = 0;
  let failed = 0;
  const list = data || [];
  for (let i = 0; i < list.length; i += 5) {
    await Promise.all(
      list.slice(i, i + 5).map(async (c) => {
        const res = await sendSms(c.phone, smsReengage(c.lang, { name: c.first_name, days: c.days, url }));
        if (res.ok) return ok++;
        failed++;
        // give it back so tomorrow's run can try again
        await db().from("customers").update({ last_reengagement_sms_at: c.previous_sent_at }).eq("id", c.id);
      })
    );
  }
  return { found: list.length, sent: ok, failed };
}
