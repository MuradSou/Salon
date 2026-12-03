"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { addDays, prettyDate, minutesUntil, NO_SHOW_FEE_KR, UNPAID_CANCEL_MINUTES } from "@/lib/booking";
import { gsmLength, isGsm, SMS_MAX } from "@/lib/gsm";

const STOP = "Avreg: STOP";
const MAX_TEXT = SMS_MAX - gsmLength(`\n${STOP}`); // the barber's own text (STOP line is added)

function Stat({ label, value, accent }) {
  return (
    <div className="glass rounded-2xl p-4">
      <p className="text-xs uppercase tracking-wider text-white/50">{label}</p>
      <p className={`mt-1 text-3xl font-extrabold ${accent ? "text-gold-300" : ""}`}>{value}</p>
    </div>
  );
}

function Stamps({ points = 0, small }) {
  const size = small ? "h-3 w-3" : "h-4 w-4";
  return (
    <div className="flex gap-1.5" title={`${points}/5`}>
      {[0, 1, 2, 3, 4].map((i) => (
        <span key={i} className={`${size} rounded-full ${i < points ? "bg-gold-400" : "border border-white/20"}`} />
      ))}
    </div>
  );
}

const hhmm = (t) => String(t || "").slice(0, 5);

const PAY = {
  pay_at_salon: { label: "Betalar på salongen", cls: "bg-white/10 text-white/70" },
  pending_payment: { label: "Swish – reserverad 10 min", cls: "bg-amber-500/20 text-amber-300" },
  awaiting_admin_swish: { label: "Swish – kontrollera appen & godkänn", cls: "bg-sky-500/20 text-sky-300" },
  expired: { label: "Swish – tiden släpptes", cls: "bg-white/10 text-white/50" },
  paid: { label: "Betald ✓", cls: "bg-emerald-500/20 text-emerald-300" },
};

export default function AdminDashboard({ stats, today, salon }) {
  const router = useRouter();
  const unauthorized = useCallback(() => router.refresh(), [router]);

  // ---------- Schema (day grid) ----------
  const [day, setDay] = useState(today);
  const [dayData, setDayData] = useState(null); // { locked, closed, slots, appointments, blocks }
  const [apptBusy, setApptBusy] = useState(null);
  const [apptNotice, setApptNotice] = useState("");
  const [fullCards, setFullCards] = useState({}); // appointment id -> customer (card was already 5/5)

  const loadAppts = useCallback(
    async (d = day) => {
      const res = await fetch(`/api/admin/appointments?date=${d}`, { cache: "no-store" });
      if (res.status === 401) return unauthorized();
      const data = await res.json().catch(() => ({}));
      if (data.date === d || !data.date) setDayData(data.error ? { error: true, slots: [], appointments: [], blocks: [] } : data);
    },
    [day, unauthorized]
  );

  useEffect(() => {
    setDayData(null);
    setApptNotice("");
    loadAppts(day);
    const timer = setInterval(() => loadAppts(day), 60_000); // refresh every minute
    return () => clearInterval(timer);
  }, [day, loadAppts]);

  async function post(url, body) {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) unauthorized();
    return { ok: res.ok, data };
  }

  async function complete(a) {
    setApptBusy(a.id);
    setApptNotice("");
    const { ok, data } = await post("/api/admin/appointments/complete", { id: a.id });
    setApptBusy(null);
    if (!ok) {
      setApptNotice("Fel – bokningen är redan klar, avbokad eller i framtiden.");
      return loadAppts();
    }
    const c = data.customer;
    if (!c) setApptNotice(`✓ ${a.customer_name}: klar (inget stämpelkort hittades).`);
    else if (!data.stamped) {
      setFullCards((m) => ({ ...m, [a.id]: c }));
      setApptNotice(`✓ ${a.customer_name}: klar. Kortet är redan fullt (5/5) – lös in gratis klippning.`);
    } else {
      setApptNotice(
        `✓ ${a.customer_name}: ${c.points}/5 stämplar` +
          (c.points >= 5 ? " 🎉 nästa klippning GRATIS" : "") +
          (data.smsSent ? " · SMS skickat" : " · SMS ej skickat")
      );
    }
    loadAppts();
    router.refresh();
  }

  async function cancel(a) {
    if (!confirm(`Avboka ${a.customer_name} kl ${hhmm(a.appointment_time)}?\nKunden får ett SMS om avbokningen.`)) return;
    setApptBusy(a.id);
    const { ok, data } = await post("/api/admin/appointments/cancel", { id: a.id });
    setApptBusy(null);
    setApptNotice(
      ok
        ? `✓ Avbokad: ${a.customer_name}${data.smsSent ? " · SMS skickat" : ""}` +
            (data.refund ? ` · OBS: kunden har Swishat ${data.refund} kr – återbetala.` : "")
        : "Fel – försök igen."
    );
    loadAppts();
    router.refresh();
  }

  async function noShow(a) {
    const fee = a.payment_status === "paid" ? 0 : NO_SHOW_FEE_KR;
    const text = fee
      ? `Markera ${a.customer_name} som "Ej dykt upp"?\nKunden får ett SMS med en fast avgift på ${fee} kr att Swisha.`
      : `Markera ${a.customer_name} som "Ej dykt upp"? (Redan betald – ingen extra avgift.)`;
    if (!confirm(text)) return;
    setApptBusy(a.id);
    const { ok, data } = await post("/api/admin/appointments/no-show", { id: a.id });
    setApptBusy(null);
    setApptNotice(
      ok
        ? `✓ ${a.customer_name}: ej dykt upp · avgift ${data.fee} kr` + (data.smsSent ? " · SMS skickat" : " · SMS ej skickat")
        : "Går inte – tiden har inte börjat än, eller bokningen är redan ändrad."
    );
    loadAppts();
  }

  async function payment(a, action) {
    setApptBusy(a.id);
    const { ok } = await post("/api/admin/appointments/payment", { id: a.id, action });
    setApptBusy(null);
    setApptNotice(ok ? `✓ Betalning registrerad för ${a.customer_name}` : "Fel – försök igen.");
    loadAppts();
  }

  async function remindPayment(a) {
    if (!confirm(`Skicka betalningspåminnelse (SMS) till ${a.customer_name}?`)) return;
    setApptBusy(a.id);
    const { ok, data } = await post("/api/admin/appointments/remind", { id: a.id });
    setApptBusy(null);
    setApptNotice(
      ok
        ? `✓ Påminnelse skickad till ${a.customer_name}`
        : data.error === "sms_failed"
          ? "SMS kunde inte skickas."
          : "Går inte – betalningen är redan godkänd eller bokningen ändrad."
    );
    loadAppts();
  }

  async function setSlot(time, kind) {
    setApptBusy(time);
    const { ok, data } = await post("/api/admin/slot", { date: day, time, kind });
    setApptBusy(null);
    if (!ok) setApptNotice(data.error === "slot_booked" ? "Tiden är redan bokad." : "Fel – försök igen.");
    loadAppts();
  }

  async function toggleDay() {
    const closing = !dayData?.locked;
    const active = (dayData?.appointments || []).filter((a) => a.status === "confirmed").length;
    const q = closing
      ? `Stäng ${prettyDate(day)}? Kunderna ser 🔒 och kan inte boka.` +
        (active ? `\n\nOBS: ${active} bokning(ar) finns redan – avboka dem själv om de inte ska komma.` : "")
      : `Öppna ${prettyDate(day)} för bokning igen?`;
    if (!confirm(q)) return;
    const { ok } = await post("/api/admin/day", { date: day, closed: closing });
    setApptNotice(ok ? (closing ? "🔒 Dagen är stängd för bokning." : "🔓 Dagen är öppen igen.") : "Fel – försök igen.");
    loadAppts();
  }

  async function redeemFromAppt(a) {
    const c = fullCards[a.id];
    if (!c || !(await redeem(c))) return;
    setFullCards((m) => {
      const n = { ...m };
      delete n[a.id];
      return n;
    });
    loadAppts();
  }

  // ---------- Instant search ----------
  const [q, setQ] = useState("");
  const [results, setResults] = useState([]);
  const [searching, setSearching] = useState(false);
  const [selected, setSelected] = useState(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [smsText, setSmsText] = useState("");
  const [smsState, setSmsState] = useState("");
  const lastQuery = useRef("");

  useEffect(() => {
    const term = q.trim();
    lastQuery.current = term;
    if (term.length < 2) {
      setResults([]);
      setSearching(false);
      return;
    }
    setSearching(true);
    const timer = setTimeout(async () => {
      const res = await fetch(`/api/admin/search?q=${encodeURIComponent(term)}`);
      if (res.status === 401) return unauthorized();
      const data = await res.json().catch(() => ({}));
      if (lastQuery.current !== term) return; // user kept typing
      setResults(data.results || []);
      setSearching(false);
    }, 250);
    return () => clearTimeout(timer);
  }, [q, unauthorized]);

  function reminderTemplate(c) {
    const b = c.next_booking;
    if (b) {
      const when = b.appointment_date === today ? "idag" : prettyDate(b.appointment_date);
      return `Hej ${c.first_name}! Påminnelse om din tid hos ${salon} ${when} kl ${hhmm(b.appointment_time)}. Välkommen!`;
    }
    return `Hej ${c.first_name}! Det var ett tag sedan – välkommen tillbaka till ${salon}. Boka enkelt: ${window.location.origin}`;
  }

  function pick(c) {
    setSelected(c);
    setResults([]);
    setQ("");
    setNotice("");
    setSmsState("");
    setSmsText(reminderTemplate(c));
  }

  async function addVisit(c) {
    setBusy(true);
    setNotice("");
    const res = await fetch("/api/admin/add-visit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: c.id }),
    });
    const data = await res.json().catch(() => ({}));
    setBusy(false);
    if (res.status === 401) return unauthorized();
    if (!res.ok) {
      setNotice(data.error === "card_full_or_not_found" ? "Kortet är fullt – lös in gratis klippning först." : "Fel – försök igen.");
      return;
    }
    setSelected((s) => ({ ...s, ...data.customer }));
    setNotice(
      `✓ ${data.customer.first_name}: ${data.customer.points}/5` +
        (data.customer.points >= 5 ? " 🎉 GRATIS klippning!" : "") +
        (data.smsSent ? " · SMS skickat" : " · SMS ej skickat")
    );
    router.refresh();
  }

  // returns true when done
  async function redeem(c) {
    if (!confirm(`Lös in gratis klippning för ${c.first_name}? Kortet nollställs.`)) return false;
    setBusy(true);
    const res = await fetch("/api/admin/redeem", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: c.id }),
    });
    const data = await res.json().catch(() => ({}));
    setBusy(false);
    if (res.status === 401) {
      unauthorized();
      return false;
    }
    if (!res.ok) {
      setNotice("Fel – försök igen.");
      return false;
    }
    if (selected?.id === c.id) setSelected((s) => ({ ...s, ...data.customer }));
    const msg = `✓ Gratis klippning inlöst för ${data.customer.first_name}. Nytt kort: 0/5`;
    setNotice(msg);
    setApptNotice(msg);
    router.refresh();
    return true;
  }

  async function sendOne() {
    const text = smsText.trim();
    if (!text || !selected) return;
    setSmsState("sending");
    const res = await fetch("/api/admin/send-sms", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: selected.id, message: text }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) return unauthorized();
    if (res.ok) setSmsState("✓ SMS skickat");
    else if (data.error === "unsubscribed") setSmsState("Kunden har avregistrerat sig (STOP) – inget SMS skickat.");
    else setSmsState("Fel – SMS skickades inte.");
  }

  // ---------- Campaign (unchanged) ----------
  const [campaign, setCampaign] = useState("");
  const [sending, setSending] = useState(false);
  const [campaignResult, setCampaignResult] = useState("");

  async function sendCampaign() {
    const text = campaign.trim();
    if (!text) return;
    if (!confirm(`Skicka till ${stats.subscribed} kunder?\n\n${text}\n${STOP}`)) return;
    setSending(true);
    setCampaignResult("");
    const res = await fetch("/api/admin/campaign", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: text }),
    });
    const data = await res.json().catch(() => ({}));
    setSending(false);
    if (res.status === 401) return unauthorized();
    if (!res.ok) return setCampaignResult("Fel – kampanjen skickades inte.");
    setCampaignResult(`✓ Skickat: ${data.sent} av ${data.recipients}` + (data.failed ? ` · Misslyckades: ${data.failed}` : ""));
    setCampaign("");
  }

  async function logout() {
    await fetch("/api/admin/logout", { method: "POST" });
    router.refresh();
  }

  const appts = dayData?.appointments || [];
  const active = appts.filter((a) => a.status !== "cancelled");
  const cancelled = appts.filter((a) => a.status === "cancelled");
  const dayTitle = day === today ? "Dagens schema" : `Schema ${prettyDate(day)}`;
  const dayTotal = active.filter((a) => a.status !== "no_show").reduce((s, a) => s + (a.service_price || 0), 0);
  const weeklyClosed = dayData && !dayData.error && dayData.closed && !dayData.locked;

  // One row per 30-min slot (+ any booking at an odd time, e.g. from the old system)
  const rows = [];
  if (dayData && !dayData.error) {
    const times = new Set([...(dayData.slots || []).map((s) => s.time), ...active.map((a) => hhmm(a.appointment_time))]);
    for (const time of [...times].sort()) {
      const slot = (dayData.slots || []).find((s) => s.time === time);
      const appt = active.find((a) => hhmm(a.appointment_time) === time);
      const block = (dayData.blocks || []).find((b) => hhmm(b.slot_time) === time);
      if (appt || block || slot) rows.push({ time, appt, block, state: slot?.state });
    }
  }

  return (
    <main className="mx-auto max-w-2xl px-5 pb-16 pt-6">
      <header className="flex items-center justify-between">
        <h1 className="text-2xl font-bold">
          Admin <span className="text-gold-400">✂</span>
        </h1>
        <button onClick={logout} className="text-sm text-white/50 hover:text-white">
          Logga ut
        </button>
      </header>

      {/* Stats */}
      <section className="mt-6 grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Stat label="Bokningar idag" value={stats.bookingsToday} accent />
        <Stat label="Kunder totalt" value={stats.total} />
        <Stat label="Nya (7 dagar)" value={stats.newThisWeek} />
        <Stat label="Gratis klipp redo" value={stats.rewardsReady} />
      </section>

      {/* Schema */}
      <section className="glass mt-8 rounded-3xl p-5">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-lg font-semibold">{dayTitle}</h2>
          <div className="flex items-center gap-1 text-sm">
            <button
              onClick={() => setDay((d) => addDays(d, -1))}
              className="rounded-lg border border-white/15 px-2.5 py-1 text-white/70"
              aria-label="Föregående dag"
            >
              ◀
            </button>
            {day !== today && (
              <button onClick={() => setDay(today)} className="rounded-lg border border-white/15 px-2.5 py-1 text-white/70">
                Idag
              </button>
            )}
            <button
              onClick={() => setDay((d) => addDays(d, 1))}
              className="rounded-lg border border-white/15 px-2.5 py-1 text-white/70"
              aria-label="Nästa dag"
            >
              ▶
            </button>
          </div>
        </div>

        <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-white/40">
            {dayData && !dayData.error ? `${active.length} bokningar · ${dayTotal} kr` : ""}
          </p>
          {dayData && !dayData.error && (weeklyClosed && !dayData.locked ? (
            <span className="text-xs text-white/40">🔒 Stängt varje vecka (ändras i lib/booking.js)</span>
          ) : (
            <button
              onClick={toggleDay}
              className={`rounded-lg px-3 py-1.5 text-xs font-semibold ${
                dayData.locked ? "bg-gold-400 text-black" : "border border-white/20 text-white/70"
              }`}
            >
              {dayData.locked ? "🔓 Öppna dagen" : "🔒 Stäng dagen"}
            </button>
          ))}
        </div>

        {dayData?.locked && (
          <p className="mt-3 rounded-xl bg-gold-400/10 px-3 py-2 text-sm text-gold-300">🔒 Dagen är stängd – kunder kan inte boka.</p>
        )}
        {apptNotice && <p className="mt-3 rounded-xl bg-white/5 px-3 py-2 text-sm">{apptNotice}</p>}

        <ul className="mt-4 flex flex-col gap-2">
          {dayData === null && <p className="text-sm text-white/50">Laddar…</p>}
          {dayData?.error && <p className="text-sm text-red-300">Kunde inte läsa schemat. Försök igen.</p>}
          {dayData && !dayData.error && rows.length === 0 && <p className="text-sm text-white/50">Inga tider denna dag.</p>}
          {rows.map((row) => {
            const a = row.appt;
            const busyRow = apptBusy === (a?.id || row.time);

            // ---- booked by a customer ----
            if (a) {
              const done = a.status === "completed";
              const ns = a.status === "no_show";
              const full = fullCards[a.id];
              return (
                <li
                  key={a.id}
                  className={`rounded-2xl border-l-4 p-4 ${
                    ns ? "border-red-400 bg-red-500/5" : done ? "border-white/20 bg-white/[0.03]" : "border-emerald-500 bg-emerald-500/10"
                  }`}
                >
                  <div className="flex items-start gap-3">
                    <p className="w-14 shrink-0 text-lg font-bold text-gold-300">{row.time}</p>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-lg font-semibold">{a.customer_name}</p>
                      <p className="text-sm text-white/70">
                        {a.service_name} · {a.service_price} kr
                      </p>
                      <a href={`tel:${a.customer_phone}`} className="text-sm text-white/50" dir="ltr">
                        {a.customer_phone}
                      </a>
                      <p className="mt-1 flex flex-wrap gap-1.5 text-[11px]">
                        <span className={`rounded-full px-2 py-0.5 ${PAY[a.payment_status]?.cls}`}>{PAY[a.payment_status]?.label}</span>
                        <span className="rounded-full bg-white/5 px-2 py-0.5 text-white/40">#{a.booking_code}</span>
                        {a.reminder_sent && a.status === "confirmed" && (
                          <span className="rounded-full bg-white/5 px-2 py-0.5 text-white/40">påminnelse skickad</span>
                        )}
                      </p>
                    </div>
                    <Stamps points={a.customers?.points ?? 0} small />
                  </div>

                  {a.status === "confirmed" && (
                    <div className="mt-3 flex flex-wrap gap-2">
                      {day <= today ? (
                        <>
                          <button
                            onClick={() => complete(a)}
                            disabled={busyRow}
                            className="flex-1 rounded-xl bg-emerald-500 px-4 py-3 font-bold text-black transition active:scale-[0.98] disabled:opacity-60"
                          >
                            {busyRow ? "…" : "✓ Klar & +1 stämpel"}
                          </button>
                          {minutesUntil(day, row.time) <= 0 && (
                            <button
                              onClick={() => noShow(a)}
                              disabled={busyRow}
                              className="rounded-xl border border-red-400/50 px-3 py-3 text-sm text-red-300"
                            >
                              Ej dykt upp
                            </button>
                          )}
                        </>
                      ) : (
                        <span className="flex-1 self-center text-xs text-white/40">Kommande</span>
                      )}
                      <button
                        onClick={() => cancel(a)}
                        disabled={busyRow}
                        className="rounded-xl border border-white/15 px-3 py-3 text-sm text-white/60"
                      >
                        Avboka
                      </button>
                    </div>
                  )}
                  {a.status === "confirmed" && a.payment_status === "awaiting_admin_swish" && (
                    <div className="mt-2 flex flex-col gap-2">
                      <p className="text-xs text-sky-200/80">
                        Kontrollera i Swish-appen: {a.service_price} kr, märkt {a.booking_code}.
                        {UNPAID_CANCEL_MINUTES > 0 && ` Avbokas automatiskt ${UNPAID_CANCEL_MINUTES} min före om den inte godkänns.`}
                      </p>
                      <div className="flex gap-2">
                        <button
                          onClick={() => payment(a, "swish_ok")}
                          disabled={busyRow}
                          className="flex-1 rounded-xl bg-sky-400 px-3 py-3 font-bold text-black"
                        >
                          ✓ Godkänn Swish
                        </button>
                        <button
                          onClick={() => remindPayment(a)}
                          disabled={busyRow}
                          className="rounded-xl border border-amber-400/50 px-3 py-3 text-sm text-amber-200"
                        >
                          Påminn om betalning
                        </button>
                      </div>
                      {a.payment_reminder_sent_at && (
                        <p className="text-[11px] text-white/40">
                          Påminnelse skickad{" "}
                          {new Date(a.payment_reminder_sent_at).toLocaleString("sv-SE", {
                            timeZone: "Europe/Stockholm",
                            day: "numeric",
                            month: "short",
                            hour: "2-digit",
                            minute: "2-digit",
                          })}
                        </p>
                      )}
                    </div>
                  )}
                  {a.status === "confirmed" && a.payment_status === "pending_payment" && (
                    <p className="mt-2 text-xs text-amber-200/80">
                      Kunden swishar nu – tiden hålls till kl{" "}
                      {a.hold_until
                        ? new Date(a.hold_until).toLocaleTimeString("sv-SE", { timeZone: "Europe/Stockholm", hour: "2-digit", minute: "2-digit" })
                        : "?"}
                      . Trycker kunden inte &quot;Jag har betalat&quot; släpps tiden automatiskt.
                    </p>
                  )}
                  {done && <p className="mt-3 text-sm text-emerald-300">✓ Klar</p>}
                  {ns && (
                    <div className="mt-3 flex items-center justify-between gap-2 text-sm">
                      <span className="text-red-300">
                        Ej dykt upp · avgift {a.no_show_fee} kr {a.no_show_fee_paid ? "· betald ✓" : ""}
                      </span>
                      {a.no_show_fee > 0 && !a.no_show_fee_paid && (
                        <button
                          onClick={() => payment(a, "fee_paid")}
                          disabled={busyRow}
                          className="rounded-lg border border-white/20 px-3 py-1.5 text-xs text-white/70"
                        >
                          Avgift betald
                        </button>
                      )}
                    </div>
                  )}
                  {full && (
                    <button onClick={() => redeemFromAppt(a)} disabled={busy} className="btn-gold mt-3 w-full">
                      🎁 Lös in gratis klippning för {full.first_name}
                    </button>
                  )}
                </li>
              );
            }

            // ---- drop-in / blocked ----
            if (row.block) {
              const dropin = row.block.kind === "dropin";
              return (
                <li
                  key={row.time}
                  className={`flex items-center gap-3 rounded-2xl p-3 ${dropin ? "bg-emerald-600/80" : "bg-white/5"}`}
                >
                  <p className={`w-14 shrink-0 text-lg font-bold ${dropin ? "text-white" : "text-white/40"}`}>{row.time}</p>
                  <p className={`flex-1 text-sm font-semibold ${dropin ? "text-white" : "text-white/40"}`}>
                    {dropin ? "Drop-in · Upptagen" : "Blockerad"}
                  </p>
                  <button
                    onClick={() => setSlot(row.time, null)}
                    disabled={busyRow}
                    className="rounded-lg border border-white/30 px-3 py-1.5 text-xs text-white/80"
                  >
                    {busyRow ? "…" : "Gör ledig"}
                  </button>
                </li>
              );
            }

            // ---- free time ----
            return (
              <li key={row.time} className="flex items-center gap-2 rounded-2xl bg-white/[0.06] p-3">
                <p className="w-14 shrink-0 text-lg font-bold text-white/80">{row.time}</p>
                <p className="flex-1 text-sm text-white/40">{row.state === "past" ? "Passerad" : "Ledig"}</p>
                <button
                  onClick={() => setSlot(row.time, "dropin")}
                  disabled={busyRow}
                  className="rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-bold text-black"
                >
                  {busyRow ? "…" : "+ Drop-in"}
                </button>
                <button
                  onClick={() => setSlot(row.time, "blocked")}
                  disabled={busyRow}
                  className="rounded-lg border border-white/20 px-3 py-1.5 text-xs text-white/60"
                >
                  Blockera
                </button>
              </li>
            );
          })}
        </ul>
        {cancelled.length > 0 && (
          <p className="mt-3 text-xs text-white/30">
            Avbokade:{" "}
            {cancelled
              .map((a) => `${hhmm(a.appointment_time)} ${a.customer_name}${a.cancelled_by === "customer" ? " (av kunden)" : ""}`)
              .join(" · ")}
          </p>
        )}
      </section>

      {/* Instant search */}
      <section className="glass mt-8 rounded-3xl p-5">
        <h2 className="text-lg font-semibold">Sök kund</h2>
        <p className="mt-1 text-sm text-white/50">Skriv en del av namnet eller numret – välj kunden i listan.</p>
        <div className="relative mt-3">
          <input
            className="input"
            type="search"
            placeholder="t.ex. Ali eller 4567"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            autoComplete="off"
          />
          {q.trim().length >= 2 && (
            <ul className="absolute inset-x-0 top-full z-10 mt-1 max-h-80 overflow-y-auto rounded-2xl border border-white/10 bg-ink-800 p-1 shadow-2xl">
              {searching && results.length === 0 && <li className="px-3 py-2 text-sm text-white/50">Söker…</li>}
              {!searching && results.length === 0 && (
                <li className="px-3 py-2 text-sm text-white/50">Ingen kund hittades.</li>
              )}
              {results.map((c) => (
                <li key={c.id}>
                  <button
                    onClick={() => pick(c)}
                    className="flex w-full items-center justify-between gap-3 rounded-xl px-3 py-2.5 text-left hover:bg-white/10"
                  >
                    <span>
                      <span className="font-semibold">{c.first_name}</span>
                      <span className="ml-2 text-sm text-white/50" dir="ltr">
                        {c.phone}
                      </span>
                    </span>
                    <Stamps points={c.points} small />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>

        {notice && <p className="mt-4 rounded-xl bg-white/5 px-3 py-2 text-sm">{notice}</p>}

        {selected && (
          <div className="mt-4 rounded-2xl bg-white/5 p-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-lg font-semibold">{selected.first_name}</p>
                <a href={`tel:${selected.phone}`} className="text-sm text-white/50" dir="ltr">
                  {selected.phone}
                </a>
                <p className="mt-1 text-xs text-white/40">
                  Besök totalt: {selected.total_visits} · Gratis klipp: {selected.rewards_redeemed}
                  {selected.unsubscribed_at ? " · avregistrerad SMS" : ""}
                </p>
                {selected.next_booking && (
                  <p className="mt-1 text-xs text-gold-300">
                    Nästa bokning: {prettyDate(selected.next_booking.appointment_date)} kl{" "}
                    {hhmm(selected.next_booking.appointment_time)} · {selected.next_booking.service_name}
                  </p>
                )}
              </div>
              <Stamps points={selected.points} />
            </div>

            <div className="mt-4 flex gap-2">
              {selected.points >= 5 ? (
                <button onClick={() => redeem(selected)} disabled={busy} className="btn-gold flex-1">
                  🎁 Lös in gratis klippning
                </button>
              ) : (
                <button onClick={() => addVisit(selected)} disabled={busy} className="btn-gold flex-1 text-lg">
                  {busy ? "…" : "+1 besök"}
                </button>
              )}
              <a
                href={`/card/${selected.id}`}
                target="_blank"
                rel="noreferrer"
                className="rounded-xl border border-white/15 px-4 py-3 text-sm text-white/70"
              >
                Kort
              </a>
            </div>

            <div className="mt-4 border-t border-white/10 pt-4">
              <p className="text-sm font-semibold">Skicka SMS / påminnelse</p>
              {selected.unsubscribed_at ? (
                <p className="mt-2 text-sm text-white/50">Kunden har svarat STOP – inga SMS.</p>
              ) : (
                <>
                  <textarea
                    className="input mt-2 min-h-24 text-sm"
                    maxLength={MAX_TEXT}
                    value={smsText}
                    onChange={(e) => {
                      setSmsText(e.target.value);
                      setSmsState("");
                    }}
                  />
                  <div className="mt-2 flex items-center justify-between gap-3">
                    <span className={`text-xs ${gsmLength(smsText) > MAX_TEXT || !isGsm(smsText) ? "text-red-300" : "text-white/40"}`}>
                      {gsmLength(smsText)}/{MAX_TEXT} · &quot;{STOP}&quot; läggs till
                      {!isGsm(smsText) && " · emojis/specialtecken tas bort"}
                    </span>
                    <button
                      onClick={sendOne}
                      disabled={smsState === "sending" || !smsText.trim()}
                      className="btn-gold shrink-0 px-4 py-2 text-sm"
                    >
                      {smsState === "sending" ? "Skickar…" : "Skicka SMS"}
                    </button>
                  </div>
                  {smsState && smsState !== "sending" && <p className="mt-2 text-sm">{smsState}</p>}
                </>
              )}
            </div>
          </div>
        )}
      </section>

      {/* Campaign */}
      <section className="glass mt-8 rounded-3xl p-5">
        <h2 className="text-lg font-semibold">Skicka kampanj</h2>
        <p className="mt-1 text-sm text-white/50">
          Går endast till kunder som godkänt SMS ({stats.subscribed} st). &quot;{STOP}&quot; läggs till automatiskt.
        </p>
        <textarea
          className="input mt-3 min-h-32"
          maxLength={MAX_TEXT}
          placeholder="t.ex. Helgerbjudande! 15% på skäggtrim lör-sön."
          value={campaign}
          onChange={(e) => setCampaign(e.target.value)}
        />
        <div className="mt-2 whitespace-pre-wrap rounded-xl bg-black/30 p-3 text-sm text-white/60">
          <span className="text-xs uppercase tracking-wider text-white/30">Förhandsvisning</span>
          {"\n"}
          {campaign.trim() || "…"}
          {"\n"}
          {STOP}
        </div>
        <div className="mt-3 flex items-center justify-between">
          <span className={`text-xs ${gsmLength(campaign) > MAX_TEXT || !isGsm(campaign) ? "text-red-300" : "text-white/40"}`}>
            {gsmLength(campaign)}/{MAX_TEXT} tecken · 1 SMS{!isGsm(campaign) && " · emojis/specialtecken tas bort"}
          </span>
          <button
            onClick={sendCampaign}
            disabled={sending || !campaign.trim() || stats.subscribed === 0}
            className="btn-gold"
          >
            {sending ? "Skickar…" : "Skicka till alla"}
          </button>
        </div>
        {campaignResult && <p className="mt-3 text-sm">{campaignResult}</p>}
      </section>
    </main>
  );
}
