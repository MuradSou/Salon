"use client";

import { useState } from "react";
import { t } from "@/lib/i18n";

function CopyRow({ label, value, copyValue, tx }) {
  const [done, setDone] = useState(false);
  return (
    <div className="flex items-center justify-between gap-3 py-1.5">
      <span className="text-sm text-white/60">{label}</span>
      <span className="flex items-center gap-2">
        <span className="font-mono text-lg font-bold text-white">{value}</span>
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

// Swish details + "Jag har betalat" button.
export default function SwishBox({ lang, token, swish, initialStatus = "swish_awaiting" }) {
  const tx = t(lang);
  const [status, setStatus] = useState(initialStatus);
  const [busy, setBusy] = useState(false);

  async function paid() {
    setBusy(true);
    const res = await fetch("/api/manage", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token, action: "paid" }),
    }).catch(() => null);
    const data = res ? await res.json().catch(() => ({})) : {};
    setBusy(false);
    if (res?.ok) setStatus(data.payment_status || "swish_pending");
  }

  return (
    <div className="w-full rounded-2xl border border-gold-400/40 bg-black/30 p-4 text-left">
      <p className="mb-2 text-center font-semibold text-gold-300">📱 {tx.swishTitle}</p>
      <CopyRow label={tx.swishTo} value={swish.number} copyValue={swish.number.replace(/\s/g, "")} tx={tx} />
      <CopyRow label={tx.swishAmount} value={`${swish.amount} kr`} copyValue={swish.amount} tx={tx} />
      <CopyRow label={tx.swishRef} value={swish.ref} tx={tx} />
      {status === "swish_awaiting" ? (
        <button type="button" onClick={paid} disabled={busy} className="btn-gold mt-3 w-full">
          {busy ? "…" : `✓ ${tx.swishPaidBtn}`}
        </button>
      ) : (
        <p className="mt-3 rounded-xl bg-emerald-500/15 px-3 py-2 text-center text-sm text-emerald-300">
          ✓ {status === "paid" ? tx.pay_paid : tx.swishThanks}
        </p>
      )}
    </div>
  );
}
