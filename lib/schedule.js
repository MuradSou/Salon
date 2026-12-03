import "server-only";
import { db } from "./supabase";
import { slotStates, stockholmNow, weekday, addDays, OPENING_HOURS, DAYS_AHEAD, UNPAID_CANCEL_MINUTES } from "./booking";
import { sendSms } from "./sms";
import { smsCancelled } from "./smsText";

// 1) Frees times whose 10-min Swish hold ran out (no "Jag har betalat").
// 2) Cancels Swish bookings that are still not approved UNPAID_CANCEL_MINUTES before
//    the time, and texts those customers. Runs every time a schedule is loaded + in the cron.
export async function swishHousekeeping() {
  const { data, error } = await db().rpc("swish_housekeeping", { p_cancel_minutes: UNPAID_CANCEL_MINUTES });
  if (error) {
    console.error("swish_housekeeping failed", error);
    return 0;
  }
  const rows = data || [];
  if (rows.length) {
    const ids = [...new Set(rows.map((a) => a.customer_id).filter(Boolean))];
    const langs = new Map();
    if (ids.length) {
      const { data: cs } = await db().from("customers").select("id, lang").in("id", ids);
      for (const c of cs || []) langs.set(c.id, c.lang);
    }
    await Promise.all(
      rows.map((a) =>
        sendSms(
          a.customer_phone,
          smsCancelled(langs.get(a.customer_id), {
            name: a.customer_name,
            date: a.appointment_date,
            time: a.appointment_time,
            reason: "unpaid",
          })
        )
      )
    );
  }
  return rows.length;
}

// Finds a booking from the link /b/<code>: the new 6-character code, or the old long id.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHORT = /^[a-z0-9]{5,8}$/;
export async function findBookingByLink(code, fields) {
  const value = String(code || "").trim();
  let q = db().from("appointments").select(fields);
  if (UUID.test(value)) q = q.eq("manage_token", value.toLowerCase());
  else if (SHORT.test(value.toLowerCase())) q = q.eq("short_code", value.toLowerCase());
  else return { data: null, error: null };
  return q.maybeSingle();
}

// Everything needed to draw one day of the schedule.
// Returns { closed, locked, slots: [{ time, state }], appointments, blocks }
export async function loadDay(date, { withDetails = false } = {}) {
  await swishHousekeeping();
  const fields = withDetails
    ? "id, customer_id, customer_name, customer_phone, service_name, service_price, duration_min, appointment_date, appointment_time, status, reminder_sent, payment_method, payment_status, booking_code, short_code, hold_until, payment_reminder_sent_at, no_show_fee, no_show_fee_paid, cancelled_by, customers(points, unsubscribed_at)"
    : "appointment_time, duration_min, status";

  const [appts, blocks, closed] = await Promise.all([
    db().from("appointments").select(fields).eq("appointment_date", date).order("appointment_time", { ascending: true }),
    db().from("slot_blocks").select("slot_time, kind").eq("day", date),
    db().from("closed_days").select("day").eq("day", date),
  ]);
  const error = appts.error || blocks.error || closed.error;
  if (error) throw error;

  const locked = closed.data.length > 0; // closed with 🔒 by the barber
  const weeklyClosed = !OPENING_HOURS[weekday(date)];
  const active = appts.data.filter((a) => a.status !== "cancelled");
  return {
    locked,
    closed: locked || weeklyClosed,
    slots: slotStates(date, active, blocks.data, stockholmNow()),
    appointments: appts.data,
    blocks: blocks.data,
  };
}

// The next DAYS_AHEAD days with open/closed info (for the day picker).
export async function loadDays() {
  const now = stockholmNow();
  const last = addDays(now.date, DAYS_AHEAD);
  const { data, error } = await db().from("closed_days").select("day").gte("day", now.date).lte("day", last);
  if (error) throw error;
  const locked = new Set(data.map((d) => String(d.day).slice(0, 10)));
  const days = [];
  for (let i = 0; i <= DAYS_AHEAD; i++) {
    const date = addDays(now.date, i);
    days.push({ date, closed: locked.has(date) || !OPENING_HOURS[weekday(date)] });
  }
  return days;
}

// Can this exact time be booked right now?  -> null if OK, otherwise "closed" or "taken"
export async function bookingProblem(date, time) {
  const day = await loadDay(date);
  if (day.closed) return "closed";
  return day.slots.some((s) => s.time === time && s.state === "free") ? null : "taken";
}
