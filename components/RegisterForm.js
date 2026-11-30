"use client";

import { useState } from "react";
import { t } from "@/lib/i18n";

export default function RegisterForm({ lang }) {
  const tx = t(lang);
  const [firstName, setFirstName] = useState("");
  const [phone, setPhone] = useState("");
  const [consent, setConsent] = useState(false);
  const [status, setStatus] = useState("idle"); // idle | sending | done
  const [error, setError] = useState("");
  const [cardId, setCardId] = useState(null);

  async function onSubmit(e) {
    e.preventDefault();
    setError("");
    if (!firstName.trim()) return setError(tx.errName);
    if (!consent) return setError(tx.errConsent);

    setStatus("sending");
    try {
      const res = await fetch("/api/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ firstName, phone, consent, lang }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const map = { name: tx.errName, phone: tx.errPhone, consent: tx.errConsent, exists: tx.errExists };
        setError(map[data.error] || tx.errGeneric);
        setStatus("idle");
        return;
      }
      setCardId(data.id);
      setStatus("done");
    } catch {
      setError(tx.errGeneric);
      setStatus("idle");
    }
  }

  if (status === "done") {
    return (
      <div className="flex flex-col items-center gap-4 py-4 text-center">
        <div className="flex h-14 w-14 items-center justify-center rounded-full bg-gold-400 text-2xl text-black">✓</div>
        <p className="text-base">{tx.success}</p>
        {cardId && (
          <a href={`/card/${cardId}`} className="btn-gold w-full text-center">
            {tx.openCard}
          </a>
        )}
      </div>
    );
  }

  return (
    <form onSubmit={onSubmit} className="flex flex-col gap-4" noValidate>
      <label className="flex flex-col gap-1.5">
        <span className="text-sm text-white/70">{tx.firstName}</span>
        <input
          className="input"
          type="text"
          name="firstName"
          autoComplete="given-name"
          placeholder={tx.firstNamePh}
          maxLength={50}
          value={firstName}
          onChange={(e) => setFirstName(e.target.value)}
          required
        />
      </label>

      <label className="flex flex-col gap-1.5">
        <span className="text-sm text-white/70">{tx.phone}</span>
        <input
          className="input"
          type="tel"
          name="phone"
          inputMode="tel"
          autoComplete="tel"
          placeholder={tx.phonePh}
          value={phone}
          onChange={(e) => setPhone(e.target.value)}
          dir="ltr"
          required
        />
      </label>

      <label className="flex cursor-pointer items-start gap-3 rounded-2xl bg-white/5 p-3">
        <input
          type="checkbox"
          className="mt-1 h-5 w-5 shrink-0 accent-[#d4a64f]"
          checked={consent}
          onChange={(e) => setConsent(e.target.checked)}
          required
        />
        <span className="text-sm leading-snug text-white/80">{tx.consent}</span>
      </label>

      {error && (
        <p role="alert" className="rounded-xl bg-red-500/15 px-3 py-2 text-sm text-red-300">
          {error}
        </p>
      )}

      <button type="submit" className="btn-gold mt-1 text-lg" disabled={status === "sending"}>
        {status === "sending" ? tx.sending : tx.submit}
      </button>
    </form>
  );
}
