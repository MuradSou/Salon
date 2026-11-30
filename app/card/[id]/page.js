import { notFound } from "next/navigation";
import Logo from "@/components/Logo";
import { db } from "@/lib/supabase";
import { t } from "@/lib/i18n";
import { getLang } from "@/lib/lang";
import LanguageSwitch from "@/components/LanguageSwitch";

export const dynamic = "force-dynamic"; // always show fresh points

export const metadata = { robots: { index: false, follow: false } };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function CardPage({ params }) {
  const { id } = await params;
  if (!UUID.test(id)) notFound();

  const { data: c } = await db()
    .from("customers")
    .select("first_name, points")
    .eq("id", id)
    .maybeSingle();
  if (!c) notFound();

  const lang = await getLang();
  const tx = t(lang);
  const salon = process.env.NEXT_PUBLIC_SALON_NAME || "Salong";
  const points = Math.max(0, Math.min(5, c.points));
  const full = points >= 5;

  return (
    <main className="relative mx-auto flex min-h-dvh max-w-md flex-col px-5 pb-10 pt-6">
      <div className="pointer-events-none absolute inset-x-0 top-0 -z-10 h-80 bg-[radial-gradient(ellipse_at_top,rgba(232,195,122,0.18),transparent_70%)]" />
      <header className="flex justify-end">
        <LanguageSwitch current={lang} />
      </header>

      <div className="mt-6 flex flex-col items-center text-center">
        <Logo size={64} />
        <p className="mt-3 text-xs uppercase tracking-[0.3em] text-gold-400">{salon}</p>
      </div>

      {/* The card */}
      <section className="mt-6 overflow-hidden rounded-3xl bg-gradient-to-br from-ink-700 via-ink-800 to-black p-6 shadow-2xl ring-1 ring-gold-400/30">
        <p className="text-white/60">{tx.cardHello},</p>
        <h1 className="text-3xl font-extrabold">{c.first_name}</h1>

        <div className="mt-6 grid grid-cols-5 gap-3">
          {[0, 1, 2, 3, 4].map((i) => {
            const filled = i < points;
            const isLast = i === 4;
            return (
              <div
                key={i}
                className={`flex aspect-square items-center justify-center rounded-full border-2 text-xl transition ${
                  filled
                    ? "border-gold-400 bg-gradient-to-br from-gold-300 to-gold-500 text-black shadow-[0_0_20px_rgba(232,195,122,0.45)]"
                    : "border-dashed border-white/20 text-white/25"
                }`}
                aria-label={filled ? "stamp" : "empty"}
              >
                {filled ? "✂" : isLast ? "★" : "🔒"}
              </div>
            );
          })}
        </div>

        <p className="mt-5 text-center text-sm">
          <span className="text-2xl font-bold text-gold-300">{points}</span>
          <span className="text-white/60">
            {" "}
            {tx.cardOf} 5 {tx.cardStamps}
          </span>
        </p>

        <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-white/10">
          <div
            className="h-full rounded-full bg-gradient-to-r from-gold-300 to-gold-500"
            style={{ width: `${(points / 5) * 100}%` }}
          />
        </div>

        <p className={`mt-5 text-center ${full ? "text-lg font-semibold text-gold-300" : "text-white/80"}`}>
          {full ? tx.cardFree : tx.cardLeft(5 - points)}
        </p>
      </section>

      <section className="glass mt-6 rounded-2xl p-4 text-center">
        <p className="text-xs uppercase tracking-widest text-white/50">{tx.cardCode}</p>
        <p className="mt-1 font-mono text-2xl font-bold tracking-[0.3em] text-gold-300">VIP20</p>
      </section>
    </main>
  );
}
