"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

const STOP = "Avregistrera: STOP";

function Stat({ label, value, accent }) {
  return (
    <div className="glass rounded-2xl p-4">
      <p className="text-xs uppercase tracking-wider text-white/50">{label}</p>
      <p className={`mt-1 text-3xl font-extrabold ${accent ? "text-gold-300" : ""}`}>{value}</p>
    </div>
  );
}

function Stamps({ points }) {
  return (
    <div className="flex gap-1.5">
      {[0, 1, 2, 3, 4].map((i) => (
        <span
          key={i}
          className={`h-4 w-4 rounded-full ${i < points ? "bg-gold-400" : "border border-white/20"}`}
        />
      ))}
    </div>
  );
}

export default function AdminDashboard({ stats }) {
  const router = useRouter();

  // --- search & visits ---
  const [q, setQ] = useState("");
  const [results, setResults] = useState([]);
  const [searching, setSearching] = useState(false);
  const [searched, setSearched] = useState(false);
  const [busyId, setBusyId] = useState(null);
  const [notice, setNotice] = useState("");

  // --- campaign ---
  const [campaign, setCampaign] = useState("");
  const [sending, setSending] = useState(false);
  const [campaignResult, setCampaignResult] = useState("");

  async function search(e) {
    e?.preventDefault();
    if (q.trim().length < 3) return;
    setSearching(true);
    setNotice("");
    const res = await fetch(`/api/admin/search?q=${encodeURIComponent(q)}`);
    if (res.status === 401) return router.refresh();
    const data = await res.json();
    setResults(data.results || []);
    setSearched(true);
    setSearching(false);
  }

  function replace(updated) {
    setResults((rs) => rs.map((r) => (r.id === updated.id ? { ...r, ...updated } : r)));
  }

  async function addVisit(c) {
    setBusyId(c.id);
    setNotice("");
    const res = await fetch("/api/admin/add-visit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: c.id }),
    });
    const data = await res.json().catch(() => ({}));
    setBusyId(null);
    if (res.status === 401) return router.refresh();
    if (!res.ok) {
      setNotice(data.error === "card_full_or_not_found" ? "Kortet är fullt – lös in gratis klippning först." : "Fel – försök igen.");
      return;
    }
    replace(data.customer);
    setNotice(
      `✓ ${data.customer.first_name}: ${data.customer.points}/5` +
        (data.customer.points >= 5 ? " 🎉 GRATIS klippning!" : "") +
        (data.smsSent ? " · SMS skickat" : " · SMS ej skickat")
    );
    router.refresh(); // update stats
  }

  async function redeem(c) {
    if (!confirm(`Lös in gratis klippning för ${c.first_name}? Kortet nollställs.`)) return;
    setBusyId(c.id);
    const res = await fetch("/api/admin/redeem", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: c.id }),
    });
    const data = await res.json().catch(() => ({}));
    setBusyId(null);
    if (!res.ok) return setNotice("Fel – försök igen.");
    replace(data.customer);
    setNotice(`✓ Gratis klippning inlöst för ${data.customer.first_name}. Nytt kort: 0/5`);
    router.refresh();
  }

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
    if (res.status === 401) return router.refresh();
    if (!res.ok) return setCampaignResult("Fel – kampanjen skickades inte.");
    setCampaignResult(`✓ Skickat: ${data.sent} av ${data.recipients}` + (data.failed ? ` · Misslyckades: ${data.failed}` : ""));
    setCampaign("");
  }

  async function logout() {
    await fetch("/api/admin/logout", { method: "POST" });
    router.refresh();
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
        <Stat label="Kunder totalt" value={stats.total} accent />
        <Stat label="Nya (7 dagar)" value={stats.newThisWeek} />
        <Stat label="SMS-prenumeranter" value={stats.subscribed} />
        <Stat label="Gratis klipp redo" value={stats.rewardsReady} />
      </section>

      {/* Search */}
      <section className="glass mt-8 rounded-3xl p-5">
        <h2 className="text-lg font-semibold">Registrera besök</h2>
        <form onSubmit={search} className="mt-3 flex gap-2">
          <input
            className="input"
            type="tel"
            inputMode="tel"
            placeholder="Telefonnummer, t.ex. 0701234567"
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
          <button className="btn-gold shrink-0 px-5" disabled={searching}>
            {searching ? "…" : "Sök"}
          </button>
        </form>

        {notice && <p className="mt-4 rounded-xl bg-white/5 px-3 py-2 text-sm">{notice}</p>}

        <ul className="mt-4 flex flex-col gap-3">
          {results.map((c) => (
            <li key={c.id} className="rounded-2xl bg-white/5 p-4">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <p className="text-lg font-semibold">{c.first_name}</p>
                  <p className="text-sm text-white/50" dir="ltr">
                    {c.phone}
                  </p>
                  <p className="mt-1 text-xs text-white/40">
                    Besök totalt: {c.total_visits} · Gratis klipp: {c.rewards_redeemed}
                    {c.unsubscribed_at ? " · avregistrerad SMS" : ""}
                  </p>
                </div>
                <Stamps points={c.points} />
              </div>
              <div className="mt-4 flex gap-2">
                {c.points >= 5 ? (
                  <button
                    onClick={() => redeem(c)}
                    disabled={busyId === c.id}
                    className="btn-gold flex-1"
                  >
                    🎁 Lös in gratis klippning
                  </button>
                ) : (
                  <button
                    onClick={() => addVisit(c)}
                    disabled={busyId === c.id}
                    className="btn-gold flex-1 text-lg"
                  >
                    {busyId === c.id ? "…" : "+1 besök"}
                  </button>
                )}
                <a
                  href={`/card/${c.id}`}
                  target="_blank"
                  rel="noreferrer"
                  className="rounded-xl border border-white/15 px-4 py-3 text-sm text-white/70"
                >
                  Kort
                </a>
              </div>
            </li>
          ))}
          {searched && !results.length && <p className="text-sm text-white/50">Ingen kund hittades.</p>}
        </ul>
      </section>

      {/* Campaign */}
      <section className="glass mt-8 rounded-3xl p-5">
        <h2 className="text-lg font-semibold">Skicka kampanj</h2>
        <p className="mt-1 text-sm text-white/50">
          Går endast till kunder som godkänt SMS ({stats.subscribed} st). &quot;{STOP}&quot; läggs till automatiskt.
        </p>
        <textarea
          className="input mt-3 min-h-32"
          maxLength={600}
          placeholder="t.ex. Helgerbjudande! 15% på skäggtrim lör–sön."
          value={campaign}
          onChange={(e) => setCampaign(e.target.value)}
        />
        <div className="mt-2 rounded-xl bg-black/30 p-3 text-sm text-white/60 whitespace-pre-wrap">
          <span className="text-xs uppercase tracking-wider text-white/30">Förhandsvisning</span>
          {"\n"}
          {campaign.trim() || "…"}
          {"\n"}
          {STOP}
        </div>
        <div className="mt-3 flex items-center justify-between">
          <span className="text-xs text-white/40">{campaign.length}/600</span>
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
