import Logo from "@/components/Logo";
import LanguageSwitch from "@/components/LanguageSwitch";
import RegisterForm from "@/components/RegisterForm";
import { getLang } from "@/lib/lang";
import { t } from "@/lib/i18n";

export default async function Home() {
  const lang = await getLang();
  const tx = t(lang);
  const salon = process.env.NEXT_PUBLIC_SALON_NAME || "Salong";

  return (
    <main className="relative mx-auto flex min-h-dvh max-w-md flex-col px-5 pb-10 pt-6">
      {/* soft gold glow in the background */}
      <div className="pointer-events-none absolute inset-x-0 top-0 -z-10 h-80 bg-[radial-gradient(ellipse_at_top,rgba(232,195,122,0.18),transparent_70%)]" />

      <header className="flex justify-end">
        <LanguageSwitch current={lang} />
      </header>

      <section className="mt-6 flex flex-col items-center text-center">
        <Logo />
        <p className="mt-4 text-sm uppercase tracking-[0.3em] text-gold-400">{salon}</p>
        <h1 className="mt-3 text-3xl font-extrabold leading-tight">
          {tx.offerTitle}
        </h1>
        <p className="mt-2 text-lg text-gold-300">{tx.offerSub}</p>

        {/* mini preview of the 5 stamps */}
        <div className="mt-5 flex gap-2" aria-hidden>
          {[0, 1, 2, 3, 4].map((i) => (
            <span
              key={i}
              className={`h-3 w-3 rounded-full ${i === 0 ? "bg-gold-400" : "bg-white/15"}`}
            />
          ))}
        </div>
      </section>

      <section className="glass mt-8 rounded-3xl p-5">
        <RegisterForm lang={lang} />
      </section>

      <p className="mt-6 text-center text-xs text-white/40">{tx.privacy}</p>
    </main>
  );
}
