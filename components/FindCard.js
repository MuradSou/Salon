"use client";

import { useState } from "react";
import { t } from "@/lib/i18n";

// "Already have a card?" -> we text the card link to that number.
export default function FindCard({ lang }) {
  const tx = t(lang);
  const [phone, setPhone] = useState("");
  const [state, setState] = useState("idle"); // idle | sending | done
  const [error, setError] = useState("");

  async function onSubmit(e) {
    e.preventDefault();
    setError("");
    setState("sending");
    const res = await fetch("/api/card-link", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phone }),
    }).catch(() => null);
    if (!res || !res.ok) {
      setError(res?.status === 400 ? tx.errPhone : tx.errGeneric);
      setState("idle");
      return;
    }
    setState("done");
  }

  return (
    <div>
      <p className="text-sm font-semibold">{tx.findCardTitle}</p>
      {state === "done" ? (
        <p className="mt-2 rounded-xl bg-white/5 px-3 py-2 text-sm text-white/80">✓ {tx.findCardDone}</p>
      ) : (
        <form onSubmit={onSubmit} className="mt-2 flex gap-2">
          <input
            className="input"
            type="tel"
            inputMode="tel"
            autoComplete="tel"
            dir="ltr"
            placeholder={tx.phonePh}
            aria-label={tx.phone}
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
          />
          <button
            className="shrink-0 rounded-xl border border-gold-400/50 px-4 text-sm text-gold-300 disabled:opacity-50"
            disabled={state === "sending" || phone.trim().length < 6}
          >
            SMS
          </button>
        </form>
      )}
      {state !== "done" && <p className="mt-1 text-xs text-white/40">{tx.findCardBtn}</p>}
      {error && <p className="mt-2 text-sm text-red-300">{error}</p>}
    </div>
  );
}
