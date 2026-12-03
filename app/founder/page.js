import Link from "next/link";
import { isFounder } from "@/lib/founderAuth";
import { db } from "@/lib/supabase";
import { stockholmNow, addDays, dmy } from "@/lib/booking";
import FounderLogin from "@/components/FounderLogin";
import FounderLogout from "@/components/FounderLogout";

export const dynamic = "force-dynamic";
export const metadata = { title: "Founder", robots: { index: false, follow: false } };

const MONTHS = ["januari", "februari", "mars", "april", "maj", "juni", "juli", "augusti", "september", "oktober", "november", "december"];

// Founder's share in percent (Vercel variable FOUNDER_SHARE_PERCENT, default 10)
function sharePercent() {
  const n = Number(process.env.FOUNDER_SHARE_PERCENT || 10);
  return Number.isFinite(n) && n >= 0 && n <= 100 ? n : 10;
}

const kr = (n) => `${Math.round(n).toLocaleString("sv-SE")} kr`;

function lastDayOfMonth(y, m) {
  return new Date(Date.UTC(y, m, 0)).getUTCDate(); // m = 1..12
}

function Card({ label, value, sub, accent }) {
  return (
    <div className={`rounded-2xl p-4 ${accent ? "bg-gradient-to-br from-gold-300 to-gold-500 text-black" : "glass"}`}>
      <p className={`text-xs uppercase tracking-wider ${accent ? "text-black/60" : "text-white/50"}`}>{label}</p>
      <p className="mt-1 text-2xl font-extrabold">{value}</p>
      {sub && <p className={`text-xs ${accent ? "text-black/60" : "text-white/40"}`}>{sub}</p>}
    </div>
  );
}

// /founder?m=2026-12  – daily + monthly report of COMPLETED website bookings and the founder's 10 %.
export default async function FounderPage({ searchParams }) {
  if (!(await isFounder())) return <FounderLogin />;

  const now = stockholmNow();
  const params = await searchParams;
  const m = /^\d{4}-\d{2}$/.test(params?.m || "") ? params.m : now.date.slice(0, 7);
  const [y, mo] = m.split("-").map(Number);
  const from = `${m}-01`;
  const to = `${m}-${String(lastDayOfMonth(y, mo)).padStart(2, "0")}`;
  const prev = addDays(from, -1).slice(0, 7);
  const next = addDays(to, 1).slice(0, 7);
  const pct = sharePercent();

  const [{ data: rows, error }, { data: all }, upcoming] = await Promise.all([
    db().rpc("founder_report", { p_from: from, p_to: to }),
    db().rpc("founder_report", { p_from: "2000-01-01", p_to: now.date }),
    db()
      .from("appointments")
      .select("id", { count: "exact", head: true })
      .eq("status", "confirmed")
      .gte("appointment_date", now.date),
  ]);

  const days = (rows || []).map((r) => ({ ...r, day: String(r.day).slice(0, 10) }));
  const monthBookings = days.reduce((s, r) => s + r.bookings, 0);
  const monthRevenue = days.reduce((s, r) => s + r.revenue, 0);
  const todayRow = days.find((r) => r.day === now.date) || { bookings: 0, revenue: 0 };
  const allRevenue = (all || []).reduce((s, r) => s + r.revenue, 0);
  const allBookings = (all || []).reduce((s, r) => s + r.bookings, 0);

  return (
    <main className="mx-auto max-w-2xl px-5 pb-16 pt-6">
      <header className="flex items-center justify-between">
        <h1 className="text-2xl font-bold">
          Founder <span className="text-gold-400">◆</span>
        </h1>
        <FounderLogout />
      </header>
      <p className="mt-1 text-sm text-white/50">
        Genomförda bokningar via webbplatsen · din andel {pct} %
      </p>

      {error && <p className="mt-4 rounded-xl bg-red-500/15 px-3 py-2 text-sm text-red-300">Kunde inte läsa rapporten.</p>}

      <section className="mt-6 grid grid-cols-2 gap-3">
        <Card label="Idag" value={kr(todayRow.revenue)} sub={`${todayRow.bookings} bokningar`} />
        <Card label={`Din vinst idag (${pct} %)`} value={kr((todayRow.revenue * pct) / 100)} accent />
        <Card label={`${MONTHS[mo - 1]} ${y}`} value={kr(monthRevenue)} sub={`${monthBookings} bokningar`} />
        <Card label={`Din vinst ${MONTHS[mo - 1]}`} value={kr((monthRevenue * pct) / 100)} accent />
        <Card label="Totalt sedan start" value={kr(allRevenue)} sub={`${allBookings} bokningar`} />
        <Card label="Din vinst totalt" value={kr((allRevenue * pct) / 100)} sub={`${upcoming.count ?? 0} kommande bokningar`} accent />
      </section>

      <section className="glass mt-8 rounded-3xl p-5">
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-semibold capitalize">
            {MONTHS[mo - 1]} {y}
          </h2>
          <div className="flex gap-1 text-sm">
            <Link href={`/founder?m=${prev}`} className="rounded-lg border border-white/15 px-2.5 py-1 text-white/70">
              ◀
            </Link>
            <Link href={`/founder?m=${next}`} className="rounded-lg border border-white/15 px-2.5 py-1 text-white/70">
              ▶
            </Link>
          </div>
        </div>

        {days.length === 0 ? (
          <p className="mt-4 text-sm text-white/50">Inga genomförda bokningar denna månad.</p>
        ) : (
          <table className="mt-4 w-full text-sm">
            <thead>
              <tr className="text-left text-xs uppercase tracking-wider text-white/40">
                <th className="pb-2 font-normal">Datum</th>
                <th className="pb-2 text-right font-normal">Bokn.</th>
                <th className="pb-2 text-right font-normal">Omsättning</th>
                <th className="pb-2 text-right font-normal">{pct} %</th>
              </tr>
            </thead>
            <tbody>
              {days.map((r) => (
                <tr key={r.day} className="border-t border-white/5">
                  <td className="py-2">{dmy(r.day)}</td>
                  <td className="py-2 text-right">{r.bookings}</td>
                  <td className="py-2 text-right">{kr(r.revenue)}</td>
                  <td className="py-2 text-right font-semibold text-gold-300">{kr((r.revenue * pct) / 100)}</td>
                </tr>
              ))}
              <tr className="border-t border-gold-400/30 font-bold">
                <td className="py-2">Summa</td>
                <td className="py-2 text-right">{monthBookings}</td>
                <td className="py-2 text-right">{kr(monthRevenue)}</td>
                <td className="py-2 text-right text-gold-300">{kr((monthRevenue * pct) / 100)}</td>
              </tr>
            </tbody>
          </table>
        )}
        <p className="mt-4 text-xs text-white/30">
          Räknas: bokningar gjorda på webbplatsen som barberaren markerat &quot;Klar&quot;. Drop-ins, avbokade och &quot;ej dykt upp&quot; räknas inte.
        </p>
      </section>
    </main>
  );
}
