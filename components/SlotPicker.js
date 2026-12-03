"use client";

import { useEffect, useState } from "react";
import { t } from "@/lib/i18n";
import { prettyDate, stockholmNow, addDays } from "@/lib/booking";

// Day picker (🔒 on closed days) + 30-minute time grid.
// White = free · Green = "Upptagen" · Grey = not bookable / passed.
// value = { date, time }, onChange({ date, time })
export default function SlotPicker({ lang, value, onChange, reloadKey = 0 }) {
  const tx = t(lang);
  const locale = lang === "en" ? "en-GB" : "sv-SE";
  const [days, setDays] = useState(null);
  const [day, setDay] = useState(null); // { closed, slots }
  const date = value?.date;
  const today = stockholmNow().date;
  const tomorrow = addDays(today, 1);

  // load the list of days once
  useEffect(() => {
    let alive = true;
    fetch("/api/days")
      .then((r) => r.json())
      .then((d) => {
        if (!alive) return;
        const list = d.days || [];
        setDays(list);
        if (!date) {
          const first = list.find((x) => !x.closed) || list[0];
          if (first) onChange({ date: first.date, time: "" });
        }
      })
      .catch(() => alive && setDays([]));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reloadKey]);

  // load the times of the selected day
  useEffect(() => {
    if (!date) return;
    let alive = true;
    setDay(null);
    fetch(`/api/slots?date=${date}`, { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => alive && setDay(d))
      .catch(() => alive && setDay({ closed: false, slots: [] }));
    return () => {
      alive = false;
    };
  }, [date, reloadKey]);

  function label(d) {
    if (d === today) return tx.today;
    if (d === tomorrow) return tx.tomorrow;
    return prettyDate(d, locale);
  }

  const free = day?.slots?.filter((s) => s.state === "free").length ?? 0;

  return (
    <div className="flex flex-col gap-4">
      {/* Days */}
      <div className="-mx-1 flex gap-2 overflow-x-auto px-1 pb-2">
        {(days || []).map((d) => {
          const selected = d.date === date;
          return (
            <button
              type="button"
              key={d.date}
              disabled={d.closed}
              onClick={() => onChange({ date: d.date, time: "" })}
              aria-label={d.closed ? `${label(d.date)} – ${tx.dayLocked}` : label(d.date)}
              className={`relative shrink-0 rounded-2xl border px-3 py-2 text-sm transition ${
                selected
                  ? "border-gold-400 bg-gold-400 font-semibold text-black"
                  : d.closed
                  ? "cursor-not-allowed border-white/5 text-white/30"
                  : "border-white/10 bg-white/5 hover:border-white/25"
              }`}
            >
              {d.closed && <span aria-hidden className="mr-1">🔒</span>}
              {label(d.date)}
            </button>
          );
        })}
        {days === null && <span className="text-sm text-white/50">{tx.loadingTimes}</span>}
      </div>

      {/* Times */}
      {date &&
        (day === null ? (
          <p className="text-sm text-white/50">{tx.loadingTimes}</p>
        ) : day.closed ? (
          <p className="rounded-xl bg-white/5 px-3 py-3 text-center text-sm text-white/60">🔒 {tx.dayLocked}</p>
        ) : (
          <>
            <div className="grid grid-cols-3 gap-2 sm:grid-cols-4">
              {day.slots.map((s) => {
                const selected = value?.time === s.time && s.state === "free";
                const base = "flex h-14 flex-col items-center justify-center rounded-xl border text-sm transition";
                if (s.state === "booked") {
                  return (
                    <div key={s.time} className={`${base} border-emerald-600 bg-emerald-600/90 text-white`}>
                      <span className="font-semibold">{s.time}</span>
                      <span className="text-[11px] uppercase tracking-wide">{tx.slotBooked}</span>
                    </div>
                  );
                }
                if (s.state !== "free") {
                  return (
                    <div key={s.time} className={`${base} border-white/5 bg-white/5 text-white/25`}>
                      <span className="line-through">{s.time}</span>
                      {s.state === "blocked" && <span className="text-[11px]">{tx.slotBlocked}</span>}
                    </div>
                  );
                }
                return (
                  <button
                    type="button"
                    key={s.time}
                    onClick={() => onChange({ date, time: s.time })}
                    className={`${base} ${
                      selected
                        ? "border-gold-400 bg-gold-400 font-bold text-black ring-2 ring-gold-300"
                        : "border-white bg-white font-semibold text-black hover:bg-gold-300"
                    }`}
                  >
                    {s.time}
                  </button>
                );
              })}
            </div>
            {free === 0 && <p className="text-sm text-white/60">{tx.noTimes}</p>}
          </>
        ))}
    </div>
  );
}
