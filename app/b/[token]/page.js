import { notFound } from "next/navigation";
import Logo from "@/components/Logo";
import LanguageSwitch from "@/components/LanguageSwitch";
import ManageBooking from "@/components/ManageBooking";
import { db } from "@/lib/supabase";
import { getLang } from "@/lib/lang";
import { swishNumber, salonName } from "@/lib/sms";

export const dynamic = "force-dynamic";
export const metadata = { title: "Min bokning", robots: { index: false, follow: false } };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The customer's own booking page (link in the confirmation SMS).
export default async function BookingPage({ params }) {
  const { token } = await params;
  if (!UUID.test(token)) notFound();

  const { data: a } = await db()
    .from("appointments")
    .select("customer_name, service_name, service_price, appointment_date, appointment_time, status, payment_method, payment_status, booking_code, no_show_fee")
    .eq("manage_token", token)
    .maybeSingle();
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
        token={token}
        booking={{ ...a, appointment_time: String(a.appointment_time).slice(0, 5) }}
        swishNumber={swishNumber()}
        salonPhone={phone}
      />
    </main>
  );
}
