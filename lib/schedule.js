import "server-only";
import { db } from "./supabase";
import { slotStates, stockholmNow, weekday, addDays, OPENING_HOURS, DAYS_AHEAD } from "./booking";

// Everything needed to draw one day of the schedule.
// Returns { closed, locked, slots: [{ time, state }], appointments, blocks }
export async function loadDay(date, { withDetails = false } = {}) {
  const fields = withDetails
    ? "id, customer_id, customer_name, customer_phone, service_name, service_price, duration_min, appointment_date, appointment_time, status, reminder_sent, payment_method, payment_status, booking_code, no_show_fee, no_show_fee_paid, cancelled_by, customers(points, unsubscribed_at)"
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
