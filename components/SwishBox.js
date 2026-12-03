"use client";

import { useEffect, useState } from "react";
import { t } from "@/lib/i18n";
import { swishAppUrl } from "@/lib/swish";

function CopyRow({ label, value, copyValue, tx }) {
  const [done, setDone] = useState(false);
  return (
    <div className="flex items-center justify-between gap-3 py-1.5">
      <span className="shrink-0 text-sm text-white/60">{label}</span>
      <span className="flex items-center gap-2">
        <span className="whitespace-nowrap font-mono text-base font-bold text-white">{value}</span>
        <button
          type="button"
          onClick={() => {
            navigator.clipboard?.writeText(String(copyValue ?? value)).catch(() => {});
            setDone(true);
            setTimeout(() => setDone(false), 1500);
          }}
          className="rounded-lg border border-white/15 px-2 py-0.5 text-xs text-white/60"
        >
          {done ? tx.copied : tx.copy}
        </button>
      </span>
    </div>
  );
}

function secondsLeft(until) {
  return until ? Math.max(0, Math.floor((new Date(until).getTime() - Date.now()) / 1000)) : null;
}

const mmss = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;

// Swish payment: "Öppna Swish-appen" + copy rows + 10-min countdown + "Jag har betalat".
export default function SwishBox({ lang, token, swish, holdUntil, initialStatus = "pending_payment", onStatus, onCancelled }) {
  const tx = t(lang);
  const [status, setStatus] = useState(initialStatus);
  const [busy, setBusy] = useState(false);
  const [left, setLeft] = useState(() => secondsLeft(holdUntil));

  useEffect(() => {
    if (status !== "pending_payment" || !holdUntil) return;
    setLeft(secondsLeft(holdUntil));
    const timer = setInterval(() => setLeft(secondsLeft(holdUntil)), 1000);
    return () => clearInterval(timer);
  }, [status, holdUntil]);

  const expired = status === "expired" || (status === "pending_payment" && left === 0);

  function change(s) {
    setStatus(s);
    onStatus?.(s);
  }

  async function release() {
    setBusy(true);
    const res = await fetch("/api/manage", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token, action: "release" }),
    }).catch(() => null);
    setBusy(false);
    if (res?.ok) {
      change("cancelled");
      onCancelled?.();
    }
  }

  async function paid() {
    setBusy(true);
    const res = await fetch("/api/manage", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token, action: "paid" }),
    }).catch(() => null);
    const data = res ? await res.json().catch(() => ({})) : {};
    setBusy(false);
    if (res?.ok) change(data.payment_status || "awaiting_admin_swish");
    else if (data.error === "expired") change("expired");
  }

  if (expired) {
    return (
      <div className="w-full rounded-2xl border border-red-400/40 bg-red-500/10 p-4 text-center text-sm text-red-200">
        ⏱ {tx.swishExpired}
      </div>
    );
  }

  return (
    <div className="w-full rounded-2xl border border-gold-400/40 bg-black/30 p-4 text-left">
      <p className="mb-3 text-center font-semibold text-gold-300">{tx.swishTitle}</p>

      {status === "pending_payment" && (
        <a
          href={swishAppUrl(swish.number, swish.amount, swish.ref)}
          className="btn-gold mb-3 block w-full whitespace-nowrap text-center text-base"
        >
          {tx.swishOpen(swish.amount)}
        </a>
      )}

      <CopyRow label={tx.swishTo} value={swish.number} copyValue={swish.number.replace(/\s/g, "")} tx={tx} />
      <CopyRow label={tx.swishAmount} value={`${swish.amount} kr`} copyValue={swish.amount} tx={tx} />
      <CopyRow label={tx.swishRef} value={swish.ref} tx={tx} />

      {status === "pending_payment" ? (
        <>
          {left !== null && (
            <p className="mt-3 rounded-xl bg-amber-500/10 px-3 py-2 text-center text-sm text-amber-200">
              ⏱ {tx.swishHold(mmss(left))}
            </p>
          )}
          <button
            type="button"
            onClick={paid}
            disabled={busy}
            className="mt-3 w-full rounded-xl border-2 border-emerald-400 bg-emerald-500/15 px-4 py-3 font-bold text-emerald-200"
          >
            {busy ? "…" : `✓ ${tx.swishPaidBtn}`}
          </button>
          <button
            type="button"
            onClick={release}
            disabled={busy}
            className="mt-2 w-full rounded-xl px-4 py-2 text-sm text-white/50 underline-offset-4 hover:text-white/80 hover:underline"
          >
            {tx.swishCancel}
          </button>
          <p className="mt-1 text-center text-xs text-white/40">{tx.swishRule}</p>
        </>
      ) : (
        <p className="mt-3 rounded-xl bg-emerald-500/15 px-3 py-2 text-center text-sm text-emerald-300">
          ✓ {status === "paid" ? tx.pay_paid : tx.swishThanks}
        </p>
      )}
    </div>
  );
}
