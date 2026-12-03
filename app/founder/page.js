import Link from "next/link";
import { isFounder } from "@/lib/founderAuth";
import { db } from "@/lib/supabase";
import { stockholmNow, addDays, dmy } from "@/lib/booking";
import FounderLogin from "@/components/FounderLogin";
import FounderLogout from "@/components/FounderLogout";

export const dynamic = "force-dynamic";
export const metadata = { title: "Founder", robots: { index: false, follow: false } };

const MONTHS = ["januari", "februari", "mars", "april", "maj", "juni", "juli", "augusti", "september", "oktober", "november", "december"];
const SHORT = ["jan", "feb", "mar", "apr", "maj", "jun", "jul", "aug", "sep", "okt", "nov", "dec"];

const kr = (n) => `${Math.round(n || 0).toLocaleString("sv-SE")} kr`;
const num = (n) => Math.round(n || 0).toLocaleString("sv-SE");
const pct = (part, whole) => (whole > 0 ? `${Math.round((part / whole) * 100)} %` : "–");

function lastDayOfMonth(y, m) {
  return new Date(Date.UTC(y, m, 0)).getUTCDate(); // m = 1..12
}

function Card({ label, value, sub, accent, small }) {
  return (
    <div className={`min-w-0 rounded-2xl p-4 ${accent ? "bg-gradient-to-br from-gold-300 to-gold-500 text-black" : "glass"}`}>
      <p className={`truncate text-xs uppercase tracking-wider ${accent ? "text-black/60" : "text-white/50"}`}>{label}</p>
      <p className={`mt-1 font-extrabold ${small ? "text-lg sm:text-2xl" : "text-2xl"}`}>{value}</p>
      {sub && <p className={`mt-0.5 text-xs ${accent ? "text-black/60" : "text-white/40"}`}>{sub}</p>}
    </div>
  );
}

function Section({ title, right, children }) {
  return (
    <section className="glass mt-6 rounded-3xl p-5">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-lg font-semibold">{title}</h2>
        {right}
      </div>
      {children}
    </section>
  );
}

// /founder?m=2026-12 – analytics & monitoring for the salon (no commission, fixed yearly subscription).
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
  const month = MONTHS[mo - 1];

  const { data, error } = await db().rpc("founder_stats", { p_from: from, p_to: to });
  if (error) console.error("founder_stats failed", error);
  const t = data?.totals || {};
  const c = data?.customers || {};
  const days = (data?.days || []).map((r) => ({ ...r, day: String(r.day).slice(0, 10) }));
  const months = data?.months || [];
  const maxRevenue = Math.max(1, ...months.map((x) => x.revenue));
  const startCustomers = months[0] ? months[0].customers_total - months[0].new_customers : 0;
  const growth = months.length ? months[months.length - 1].customers_total - startCustomers : 0;

  return (
    <main className="mx-auto max-w-2xl px-4 pb-16 pt-6 sm:px-5">
      <header className="flex items-center justify-between">
        <h1 className="text-2xl font-bold">
          Founder <span className="text-gold-400">◆</span>
        </h1>
        <FounderLogout />
      </header>
      <p className="mt-1 text-sm text-white/50">Statistik för salongen · bokningar via webbplatsen</p>

      {error && (
        <p className="mt-4 rounded-xl bg-red-500/15 px-3 py-2 text-sm text-red-300">
          Kunde inte läsa statistiken. Har du kört upgrade-v4.sql i Supabase?
        </p>
      )}

      {/* ---------- Bookings ---------- */}
      <h2 className="mt-6 text-xs uppercase tracking-[0.25em] text-gold-400">Bokningar</h2>
      <section className="mt-2 grid grid-cols-3 gap-2 sm:gap-3">
        <Card small label="Idag" value={num(t.today_bookings)} sub={`${num(t.today_completed)} klara`} />
        <Card small label={month} value={num(t.month_bookings)} sub={`${num(t.month_completed)} klara`} />
        <Card small label="Totalt" value={num(t.all_bookings)} sub={`${num(t.upcoming)} kommande`} />
      </section>

      {/* ---------- Revenue ---------- */}
      <h2 className="mt-6 text-xs uppercase tracking-[0.25em] text-gold-400">Omsättning för salongen</h2>
      <section className="mt-2 grid grid-cols-3 gap-2 sm:gap-3">
        <Card small label="Idag" value={kr(t.today_revenue)} />
        <Card small label={month} value={kr(t.month_revenue)} accent />
        <Card small label="Totalt" value={kr(t.all_revenue)} accent />
      </section>

      {/* ---------- No-shows + customers ---------- */}
      <section className="mt-6 grid grid-cols-2 gap-2 sm:gap-3">
        <Card
          label={`Ej dykt upp · ${month}`}
          value={num(t.month_no_shows)}
          sub={`${pct(t.month_no_shows, t.month_bookings)} av bokningarna · totalt ${num(t.all_no_shows)}`}
        />
        <Card label="No-show-avgifter" value={kr(t.all_fees_paid)} sub={`betalda totalt · ${kr(t.all_fees_unpaid)} obetalda`} />
        <Card label="Kunder totalt" value={num(c.total)} sub={`+${num(c.new_month)} nya i ${month}`} />
        <Card label="Aktiva kunder" value={num(c.active_90d)} sub={`besök/bokning senaste 90 dagarna · ${pct(c.active_90d, c.total)}`} />
      </section>

      {/* ---------- Growth, last 6 months ---------- */}
      <Section title="Utveckling, 6 månader" right={<span className="text-sm text-emerald-300">+{num(growth)} kunder</span>}>
        <table className="mt-4 w-full text-sm">
          <thead>
            <tr className="text-left text-xs uppercase tracking-wider text-white/40">
              <th className="pb-2 font-normal">Månad</th>
              <th className="pb-2 text-right font-normal">Bokn.</th>
              <th className="pb-2 text-right font-normal">Kunder</th>
              <th className="pb-2 pl-3 font-normal">Omsättning</th>
            </tr>
          </thead>
          <tbody>
            {months.map((x) => {
              const [yy, mm] = x.month.split("-").map(Number);
              return (
                <tr key={x.month} className="border-t border-white/5">
                  <td className="py-2 whitespace-nowrap">
                    {SHORT[mm - 1]} {String(yy).slice(2)}
                  </td>
                  <td className="py-2 text-right">{x.bookings}</td>
                  <td className="py-2 text-right whitespace-nowrap">
                    {x.customers_total} <span className="text-emerald-300/80">+{x.new_customers}</span>
                  </td>
                  <td className="py-2 pl-3">
                    <div className="flex items-center gap-2">
                      <div className="hidden h-2 flex-1 overflow-hidden rounded-full bg-white/5 sm:block">
                        <div
                          className="h-full rounded-full bg-gradient-to-r from-gold-300 to-gold-500"
                          style={{ width: `${(x.revenue / maxRevenue) * 100}%` }}
                        />
                      </div>
                      <span className="ml-auto whitespace-nowrap text-right text-xs text-white/70">{kr(x.revenue)}</span>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </Section>

      {/* ---------- Day by day ---------- */}
      <Section
        title={`${month[0].toUpperCase()}${month.slice(1)} ${y}`}
        right={
          <div className="flex gap-1 text-sm">
            <Link href={`/founder?m=${prev}`} className="rounded-lg border border-white/15 px-2.5 py-1 text-white/70">
              ◀
            </Link>
            <Link href={`/founder?m=${next}`} className="rounded-lg border border-white/15 px-2.5 py-1 text-white/70">
              ▶
            </Link>
          </div>
        }
      >
        {days.length === 0 ? (
          <p className="mt-4 text-sm text-white/50">Inga bokningar denna månad.</p>
        ) : (
          <table className="mt-4 w-full text-sm">
            <thead>
              <tr className="text-left text-xs uppercase tracking-wider text-white/40">
                <th className="pb-2 font-normal">Datum</th>
                <th className="pb-2 text-right font-normal">Bokn.</th>
                <th className="pb-2 text-right font-normal">Klara</th>
                <th className="pb-2 text-right font-normal">No-show</th>
                <th className="pb-2 text-right font-normal">Oms.</th>
              </tr>
            </thead>
            <tbody>
              {days.map((r) => (
                <tr key={r.day} className={`border-t border-white/5 ${r.day === now.date ? "text-gold-300" : ""}`}>
                  <td className="py-2">{dmy(r.day).slice(0, 5)}</td>
                  <td className="py-2 text-right">{r.bookings}</td>
                  <td className="py-2 text-right">{r.completed}</td>
                  <td className={`py-2 text-right ${r.no_shows ? "text-red-300" : "text-white/30"}`}>{r.no_shows}</td>
                  <td className="py-2 text-right font-semibold whitespace-nowrap">{kr(r.revenue)}</td>
                </tr>
              ))}
              <tr className="border-t border-gold-400/30 font-bold">
                <td className="py-2">Summa</td>
                <td className="py-2 text-right">{num(t.month_bookings)}</td>
                <td className="py-2 text-right">{num(t.month_completed)}</td>
                <td className="py-2 text-right">{num(t.month_no_shows)}</td>
                <td className="py-2 text-right whitespace-nowrap text-gold-300">{kr(t.month_revenue)}</td>
              </tr>
            </tbody>
          </table>
        )}
        <p className="mt-4 text-xs text-white/30">
          Bokningar = gjorda på webbplatsen och inte avbokade (kommande, klara och &quot;ej dykt upp&quot;). Omsättning = pris för bokningar som
          barberaren markerat &quot;Klar&quot;. Drop-ins räknas inte.
        </p>
      </Section>
    </main>
  );
}
