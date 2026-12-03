"use client";

import { useState } from "react";
import { t } from "@/lib/i18n";
import { prettyDate, minutesUntil, CANCEL_LIMIT_HOURS } from "@/lib/booking";
import SlotPicker from "./SlotPicker";
import SwishBox from "./SwishBox";

// Customer page /b/<token>: see the booking, pay with Swish, cancel or change time (> 24 h before).
export default function ManageBooking({ lang, token, booking, swishNumber, salonPhone }) {
  const tx = t(lang);
  const locale = lang === "en" ? "en-GB" : "sv-SE";
  const [b, setB] = useState(booking);
  const [mode, setMode] = useState("view"); // view | move
  const [pick, setPick] = useState({ date: "", time: "" });
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);

  const active = b.status === "confirmed";
  const canChange = active && minutesUntil(b.appointment_date, b.appointment_time) > CANCEL_LIMIT_HOURS * 60;
  const errors = {
    taken: tx.errTaken,
    closed: tx.errClosed,
    too_late: tx.tooLate,
    not_active: tx.errNotActive,
  };

  async function call(payload) {
    setBusy(true);
    setError("");
    setMsg("");
    const res = await fetch("/api/manage", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token, ...payload }),
    }).catch(() => null);
    const data = res ? await res.json().catch(() => ({})) : {};
    setBusy(false);
    if (!res || !res.ok) {
      setError(errors[data.error] || tx.errGeneric);
      if (data.error === "taken") setReload((n) => n + 1);
      return null;
    }
    return data;
  }

  async function cancel() {
    if (!confirm(tx.confirmCancel)) return;
    if (await call({ action: "cancel" })) {
      setB((x) => ({ ...x, status: "cancelled" }));
      setMsg(tx.cancelledDone + (["awaiting_admin_swish", "paid"].includes(b.payment_status) ? " " + tx.refundNote : ""));
    }
  }

  async function move() {
    if (!pick.time) return setError(tx.errPickTime);
    const data = await call({ action: "reschedule", date: pick.date, time: pick.time });
    if (data) {
      setB((x) => ({ ...x, appointment_date: data.date, appointment_time: data.time }));
      setMode("view");
      setMsg(tx.movedDone);
    }
  }

  const statusColor = {
    confirmed: "bg-emerald-500/15 text-emerald-300",
    completed: "bg-white/10 text-white/70",
    cancelled: "bg-red-500/15 text-red-300",
    no_show: "bg-red-500/15 text-red-300",
  }[b.status];

  return (
    <section className="mt-6 flex flex-col gap-4">
      <div className="rounded-3xl bg-gradient-to-br from-ink-700 via-ink-800 to-black p-6 shadow-2xl ring-1 ring-gold-400/30">
        <div className="flex items-start justify-between gap-3">
          <div>
            <p className="text-sm text-white/60">{tx.manageTitle}</p>
            <h1 className="text-2xl font-extrabold">{b.customer_name}</h1>
          </div>
          <span className={`rounded-full px-3 py-1 text-xs font-semibold ${statusColor}`}>{tx[`status_${b.status}`]}</span>
        </div>
        <div className="mt-5 grid grid-cols-2 gap-3 text-sm">
          <div>
            <p className="text-white/50">{tx.stepService}</p>
            <p className="font-semibold">{b.service_name}</p>
          </div>
          <div>
            <p className="text-white/50">{tx.swishAmount}</p>
            <p className="font-semibold">{b.service_price} kr</p>
          </div>
          <div>
            <p className="text-white/50">{tx.stepDay}</p>
            <p className="text-lg font-bold text-gold-300">{prettyDate(b.appointment_date, locale)}</p>
          </div>
          <div>
            <p className="text-white/50">{tx.stepTime}</p>
            <p className="text-lg font-bold text-gold-300">kl {b.appointment_time}</p>
          </div>
          <div>
            <p className="text-white/50">{tx.stepPayment}</p>
            <p>{tx[`pay_${b.payment_status}`]}</p>
          </div>
          <div>
            <p className="text-white/50">{tx.bookingCode}</p>
            <p className="font-mono tracking-widest">{b.booking_code}</p>
          </div>
        </div>
      </div>

      {msg && <p className="rounded-xl bg-emerald-500/15 px-3 py-2 text-sm text-emerald-300">✓ {msg}</p>}
      {error && (
        <p role="alert" className="rounded-xl bg-red-500/15 px-3 py-2 text-sm text-red-300">
          {error}
        </p>
      )}

      {active && b.payment_method === "swish" && b.payment_status !== "paid" && swishNumber && mode === "view" && (
        <SwishBox
          lang={lang}
          token={token}
          initialStatus={b.payment_status}
          holdUntil={b.hold_until}
          onStatus={(s) => s !== "cancelled" && setB((x) => ({ ...x, payment_status: s }))}
          onCancelled={() => {
            setB((x) => ({ ...x, status: "cancelled", payment_status: "expired" }));
            setMsg(tx.swishCancelled);
          }}
          swish={{ number: swishNumber, amount: b.service_price, ref: b.booking_code }}
        />
      )}

      {active && !canChange && (
        <div className="glass rounded-2xl p-4 text-sm text-white/70">
          <p>{tx.tooLate}</p>
          {salonPhone && (
            <a href={`tel:${salonPhone.replace(/\s/g, "")}`} className="btn-gold mt-3 block text-center">
              📞 {tx.callSalon}
            </a>
          )}
        </div>
      )}

      {canChange && mode === "view" && (
        <div className="flex gap-2">
          <button type="button" onClick={() => setMode("move")} className="btn-gold flex-1">
            {tx.rescheduleBtn}
          </button>
          <button
            type="button"
            onClick={cancel}
            disabled={busy}
            className="rounded-xl border border-red-400/40 px-4 py-3 text-sm text-red-300"
          >
            {tx.cancelBtn}
          </button>
        </div>
      )}

      {canChange && mode === "move" && (
        <div className="glass flex flex-col gap-4 rounded-3xl p-5">
          <SlotPicker lang={lang} value={pick} onChange={setPick} reloadKey={reload} />
          <div className="flex gap-2">
            <button type="button" onClick={move} disabled={busy || !pick.time} className="btn-gold flex-1">
              {busy ? "…" : pick.time ? tx.moveTo(pick.time) : tx.errPickTime}
            </button>
            <button
              type="button"
              onClick={() => setMode("view")}
              className="rounded-xl border border-white/15 px-4 py-3 text-sm text-white/60"
            >
              ✕
            </button>
          </div>
        </div>
      )}

      <a href="/" className="mt-2 text-center text-sm text-white/50 underline underline-offset-4">
        {tx.backHome}
      </a>
    </section>
  );
}
