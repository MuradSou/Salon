import Logo from "@/components/Logo";
import LanguageSwitch from "@/components/LanguageSwitch";
import HomeTabs from "@/components/HomeTabs";
import { getLang } from "@/lib/lang";
import { t } from "@/lib/i18n";
import { bokadirektUrl, swishNumber } from "@/lib/sms";

export const dynamic = "force-dynamic"; // free times + "today" must always be fresh

export default async function Home({ searchParams }) {
  const lang = await getLang();
  const tx = t(lang);
  const salon = process.env.NEXT_PUBLIC_SALON_NAME || "Salong";
  const params = await searchParams;
  const initialTab = params?.tab === "kort" ? "kort" : "boka";

  // Optional external booking link (Vercel variable BOKADIREKT_URL)
  const showBokadirekt = !!bokadirektUrl();

  return (
    <main className="relative mx-auto flex min-h-dvh max-w-md flex-col px-5 pb-10 pt-6">
      {/* soft gold glow in the background */}
      <div className="pointer-events-none absolute inset-x-0 top-0 -z-10 h-80 bg-[radial-gradient(ellipse_at_top,rgba(232,195,122,0.18),transparent_70%)]" />

      <header className="flex justify-end">
        <LanguageSwitch current={lang} />
      </header>

      <section className="mt-4 flex flex-col items-center text-center">
        <Logo size={72} />
        <p className="mt-3 text-sm uppercase tracking-[0.3em] text-gold-400">{salon}</p>
        <h1 className="mt-2 text-2xl font-extrabold leading-tight">{tx.offerTitle}</h1>
        <p className="mt-1 text-base text-gold-300">{tx.offerSub}</p>
      </section>

      <div className="mt-6">
        <HomeTabs lang={lang} initialTab={initialTab} swishEnabled={!!swishNumber()} />
      </div>

      {showBokadirekt && (
        // A small form (not a plain link) so bots that follow links don't trigger the owner SMS.
        <form action="/api/bokadirekt" method="post" target="_blank" className="mt-4">
          <button
            type="submit"
            className="flex w-full items-center justify-center gap-2 rounded-2xl border-2 border-gold-400/70 bg-gold-400/5 px-4 py-4 text-base font-bold text-gold-300 transition hover:bg-gold-400/15"
          >
            {tx.bokadirekt} <span aria-hidden>↗</span>
          </button>
        </form>
      )}

      <p className="mt-6 text-center text-xs text-white/40">{tx.privacy}</p>
    </main>
  );
}
