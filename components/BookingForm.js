"use client";

import { useEffect, useState } from "react";
import { t } from "@/lib/i18n";
import { SERVICES, prettyDate, findService, minutesUntil, SWISH_MIN_NOTICE_MINUTES } from "@/lib/booking";
import SlotPicker from "./SlotPicker";
import SwishBox from "./SwishBox";

function Step({ n, title, children }) {
  return (
    <div>
      <p className="mb-2 flex items-center gap-2 text-sm text-white/70">
        <span className="flex h-6 w-6 items-center justify-center rounded-full bg-gold-400/15 text-xs font-bold text-gold-300">
          {n}
        </span>
        {title}
      </p>
      {children}
    </div>
  );
}

function Choice({ active, onClick, title, sub, icon }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`flex items-start gap-3 rounded-2xl border px-4 py-3 text-left transition ${
        active ? "border-gold-400 bg-gold-400/10" : "border-white/10 bg-white/5 hover:border-white/25"
      }`}
    >
      <span
        className={`mt-1 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border ${
          active ? "border-gold-400" : "border-white/30"
        }`}
      >
        {active && <span className="h-2 w-2 rounded-full bg-gold-400" />}
      </span>
      <span>
        <span className="font-semibold">
          {icon} {title}
        </span>
        <span className="block text-xs text-white/50">{sub}</span>
      </span>
    </button>
  );
}

export default function BookingForm({ lang, swishEnabled }) {
  const tx = t(lang);
  const locale = lang === "en" ? "en-GB" : "sv-SE";

  const [serviceId, setServiceId] = useState(SERVICES[0].id);
  const [pick, setPick] = useState({ date: "", time: "" });
  const [payment, setPayment] = useState("salon");
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [terms, setTerms] = useState(false);
  const [marketing, setMarketing] = useState(false);
  const [status, setStatus] = useState("idle"); // idle | sending | done
  const [error, setError] = useState("");
  const [result, setResult] = useState(null);
  const [reload, setReload] = useState(0);
  const [notice, setNotice] = useState("");

  const service = findService(serviceId);
  // Swish needs at least 60 min (10-min hold + the barber's approval)
  const swishTooSoon = !!pick.time && minutesUntil(pick.date, pick.time) < SWISH_MIN_NOTICE_MINUTES;
  useEffect(() => {
    if (swishTooSoon && payment === "swish") setPayment("salon");
  }, [swishTooSoon, payment]);

  async function onSubmit(e) {
    e.preventDefault();
    setError("");
    setNotice("");
    if (!pick.time) return setError(tx.errPickTime);
    if (!name.trim()) return setError(tx.errName);
    if (!terms) return setError(tx.errTerms);

    setStatus("sending");
    try {
      const res = await fetch("/api/book", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, phone, service: serviceId, ...pick, payment, terms, marketing, lang }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const map = {
          name: tx.errName,
          phone: tx.errMobile,
          terms: tx.errTerms,
          taken: tx.errTaken,
          closed: tx.errClosed,
          too_many: tx.errTooMany,
          swish_too_soon: tx.swishTooSoon,
        };
        setError(map[data.error] || tx.errGeneric);
        if (data.error === "taken" || data.error === "closed") {
          setPick((p) => ({ ...p, time: "" }));
          setReload((n) => n + 1);
        }
        setStatus("idle");
        return;
      }
      setResult({ ...data, ...pick, service });
      setStatus("done");
      window.scrollTo({ top: 0, behavior: "smooth" });
    } catch {
      setError(tx.errGeneric);
      setStatus("idle");
    }
  }

  if (status === "done" && result) {
    return (
      <div className="flex flex-col items-center gap-3 py-2 text-center">
        <div className="flex h-14 w-14 items-center justify-center rounded-full bg-gold-400 text-2xl text-black">✓</div>
        <h2 className="text-xl font-bold">{result.swish ? tx.heldTitle : tx.bookedTitle}</h2>
        <p className="w-full rounded-2xl bg-white/5 px-4 py-3 text-base">
          <span className="font-semibold text-gold-300">{result.service.name}</span>
          <br />
          {prettyDate(result.date, locale)} · kl {result.time} · {result.service.price} kr
          <br />
          <span className="text-xs text-white/50">
            {tx.bookingCode}: <span className="font-mono tracking-widest text-white/80">{result.code}</span>
          </span>
        </p>

        {result.swish && (
          <SwishBox
            lang={lang}
            token={result.token}
            swish={result.swish}
            holdUntil={result.holdUntil}
            onCancelled={() => {
              // "Avbryt bokning": back to the booking form, time free again
              setStatus("idle");
              setResult(null);
              setPick({ date: pick.date, time: "" });
              setReload((n) => n + 1);
              setNotice(tx.swishCancelled);
              window.scrollTo({ top: 0, behavior: "smooth" });
            }}
          />
        )}

        <p className="text-sm text-white/70">{result.swish ? tx.bookedSwishSms : tx.bookedSms}</p>

        <div className="w-full rounded-2xl border border-gold-400/30 p-4">
          <p className="font-semibold text-gold-300">{tx.bookedPoints(result.points)}</p>
          <div className="mt-2 flex justify-center gap-2" aria-hidden>
            {[0, 1, 2, 3, 4].map((i) => (
              <span key={i} className={`h-4 w-4 rounded-full ${i < result.points ? "bg-gold-400" : "border border-white/20"}`} />
            ))}
          </div>
          {result.isNew && <p className="mt-2 text-xs text-white/60">{tx.bookedNewCard}</p>}
        </div>

        <a href={`/b/${result.token}`} className="text-sm text-gold-300 underline underline-offset-4">
          {tx.manageLink}
        </a>
        <button
          type="button"
          className="text-sm text-white/50 underline underline-offset-4"
          onClick={() => {
            setStatus("idle");
            setResult(null);
            setPick({ date: pick.date, time: "" });
            setReload((n) => n + 1);
          }}
        >
          {tx.bookAgain}
        </button>
      </div>
    );
  }

  return (
    <form onSubmit={onSubmit} className="flex flex-col gap-6" noValidate>
      {notice && <p className="rounded-xl bg-white/5 px-3 py-2 text-center text-sm text-white/70">{notice}</p>}
      <Step n={1} title={tx.stepService}>
        <div className="flex flex-col gap-2">
          {SERVICES.map((s) => (
            <button
              type="button"
              key={s.id}
              onClick={() => setServiceId(s.id)}
              className={`flex items-center justify-between rounded-2xl border px-4 py-3 text-left transition ${
                s.id === serviceId ? "border-gold-400 bg-gold-400/10" : "border-white/10 bg-white/5 hover:border-white/25"
              }`}
            >
              <span className="font-semibold">{s.name}</span>
              <span className={s.id === serviceId ? "font-bold text-gold-300" : "text-white/80"}>{s.price} kr</span>
            </button>
          ))}
        </div>
      </Step>

      <Step n={2} title={`${tx.stepDay} & ${tx.stepTime.toLowerCase()}`}>
        <SlotPicker lang={lang} value={pick} onChange={setPick} reloadKey={reload} />
      </Step>

      <Step n={3} title={tx.stepDetails}>
        <div className="flex flex-col gap-3">
          <input
            className="input"
            type="text"
            autoComplete="name"
            placeholder={`${tx.name} – ${tx.namePh}`}
            aria-label={tx.name}
            maxLength={80}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <input
            className="input"
            type="tel"
            inputMode="tel"
            autoComplete="tel"
            placeholder={tx.phonePh}
            aria-label={tx.phone}
            dir="ltr"
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
          />
        </div>
      </Step>

      <Step n={4} title={tx.stepPayment}>
        <div className="flex flex-col gap-2">
          {swishEnabled && !swishTooSoon && (
            <Choice
              active={payment === "swish"}
              onClick={() => setPayment("swish")}
              icon="📱"
              title={tx.payNow}
              sub={`${tx.payNowSub} · ${service.price} kr`}
            />
          )}
          {swishEnabled && swishTooSoon && <p className="px-1 text-xs text-white/50">{tx.swishTooSoon}</p>}
          <Choice
            active={payment === "salon"}
            onClick={() => setPayment("salon")}
            icon="💈"
            title={tx.paySalon}
            sub={tx.paySalonSub}
          />
        </div>
      </Step>

      <div className="flex flex-col gap-3">
        <label className="flex cursor-pointer items-start gap-3 rounded-2xl bg-white/5 p-3">
          <input
            type="checkbox"
            className="mt-1 h-5 w-5 shrink-0 accent-[#d4a64f]"
            checked={terms}
            onChange={(e) => setTerms(e.target.checked)}
          />
          <span className="text-sm leading-snug text-white/80">{tx.terms}</span>
        </label>
        <label className="flex cursor-pointer items-start gap-3 px-3">
          <input
            type="checkbox"
            className="mt-1 h-4 w-4 shrink-0 accent-[#d4a64f]"
            checked={marketing}
            onChange={(e) => setMarketing(e.target.checked)}
          />
          <span className="text-xs leading-snug text-white/60">{tx.marketing}</span>
        </label>
      </div>

      {error && (
        <p role="alert" className="rounded-xl bg-red-500/15 px-3 py-2 text-sm text-red-300">
          {error}
        </p>
      )}

      <button type="submit" className="btn-gold text-lg" disabled={status === "sending"}>
        {status === "sending" ? tx.booking : pick.time ? `${tx.book(pick.time)} · ${service.price} kr` : tx.book("…")}
      </button>
    </form>
  );
}
