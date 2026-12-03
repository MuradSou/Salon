"use client";

import { useState } from "react";
import { t } from "@/lib/i18n";
import BookingForm from "./BookingForm";
import RegisterForm from "./RegisterForm";
import FindCard from "./FindCard";

// Two tabs on the start page: "Boka tid" and "Mitt stämpelkort".
// Open the card tab directly with /?tab=kort (use this link in the QR code in the salon).
export default function HomeTabs({ lang, initialTab = "boka", swishEnabled = false }) {
  const tx = t(lang);
  const [tab, setTab] = useState(initialTab);

  function choose(next) {
    setTab(next);
    const url = next === "kort" ? "/?tab=kort" : "/";
    window.history.replaceState(null, "", url);
  }

  const tabs = [
    { id: "boka", label: tx.tabBook, icon: "📅" },
    { id: "kort", label: tx.tabCard, icon: "✂" },
  ];

  return (
    <div>
      <div role="tablist" className="glass grid grid-cols-2 gap-1 rounded-2xl p-1">
        {tabs.map((x) => (
          <button
            key={x.id}
            role="tab"
            type="button"
            aria-selected={tab === x.id}
            onClick={() => choose(x.id)}
            className={`rounded-xl px-3 py-3 text-sm font-semibold transition ${
              tab === x.id
                ? "bg-gradient-to-br from-gold-300 to-gold-500 text-black shadow-[0_0_20px_rgba(232,195,122,0.25)]"
                : "text-white/60 hover:text-white"
            }`}
          >
            <span aria-hidden className="mr-1.5">
              {x.icon}
            </span>
            {x.label}
          </button>
        ))}
      </div>

      <section className="glass mt-4 rounded-3xl p-5" role="tabpanel">
        {tab === "boka" ? (
          <BookingForm lang={lang} swishEnabled={swishEnabled} />
        ) : (
          <div className="flex flex-col gap-6">
            <div>
              <p className="mb-4 text-sm text-white/70">{tx.cardIntro}</p>
              <RegisterForm lang={lang} />
            </div>
            <div className="border-t border-white/10 pt-5">
              <FindCard lang={lang} />
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
