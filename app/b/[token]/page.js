import { notFound } from "next/navigation";
import Logo from "@/components/Logo";
import LanguageSwitch from "@/components/LanguageSwitch";
import ManageBooking from "@/components/ManageBooking";
import { findBookingByLink, swishHousekeeping } from "@/lib/schedule";
import { getLang } from "@/lib/lang";
import { swishNumber, salonName } from "@/lib/sms";

export const dynamic = "force-dynamic";
export const metadata = { title: "Min bokning", robots: { index: false, follow: false } };

// The customer's own booking page: /b/k3m9xq (short code from the SMS) – old long links still work.
export default async function BookingPage({ params }) {
  const { token } = await params;
  await swishHousekeeping(); // frees an expired Swish hold before we show it

  const { data: a } = await findBookingByLink(
    token,
    "short_code, customer_name, service_name, service_price, appointment_date, appointment_time, status, payment_method, payment_status, booking_code, hold_until, no_show_fee"
  );
  if (!a) notFound();

  const lang = await getLang();
  const phone = (process.env.SALON_PHONE || "").trim();

  return (
    <main className="relative mx-auto flex min-h-dvh max-w-md flex-col px-5 pb-10 pt-6">
      <div className="pointer-events-none absolute inset-x-0 top-0 -z-10 h-80 bg-[radial-gradient(ellipse_at_top,rgba(232,195,122,0.18),transparent_70%)]" />
      <header className="flex justify-end">
        <LanguageSwitch current={lang} />
      </header>
      <div className="mt-4 flex flex-col items-center text-center">
        <Logo size={56} />
        <p className="mt-3 text-xs uppercase tracking-[0.3em] text-gold-400">{salonName()}</p>
      </div>
      <ManageBooking
        lang={lang}
        token={a.short_code}
        booking={{ ...a, appointment_time: String(a.appointment_time).slice(0, 5) }}
        swishNumber={swishNumber()}
        salonPhone={phone}
      />
    </main>
  );
}
