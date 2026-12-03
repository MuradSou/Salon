# Loyalty MVP (QR + SMS stamp card)

Next.js (App Router) + Tailwind CSS + Supabase + 46elks.

| Page | What it does |
|---|---|
| `/` | 30-min schedule 11:00–18:30 (closes 19:00) (white = free, green = Upptagen, 🔒 closed days), Swish or pay-at-salon, Bokadirekt button (SMS to owner). Two tabs: **Boka tid** (online booking, free times only, SMS confirmation) and **Mitt stämpelkort** (`/?tab=kort`, sign-up in the salon + "text me my card link"). Optional Bokadirekt button. |
| `/b/<token>` | Customer's own booking: pay with Swish, cancel or change time up to 24 h before. |
| `/founder` | Founder analytics (FOUNDER_PASSWORD): bookings today/month/all-time, salon revenue, no-shows + fees, customer growth (6 months). No commission. |
| `/card/<id>` | The customer's digital stamp card (5 stamps). |
| `/admin` | Barber dashboard: day schedule with names (Klar & +1 stämpel, Ej dykt upp → fixed 300 kr Swish fee SMS, Avboka, Swish mottagen), drop-in/block a time, 🔒 close a day, instant search by name/number, +1 visit, redeem, manual SMS, SMS campaign. |
| `/api/cron/reminders` | Hourly job: SMS reminder for bookings starting within 2 hours (protected by `CRON_SECRET`). |

Setup: run `supabase/schema.sql`, `supabase/upgrade-booking.sql` and `supabase/upgrade-v3.sql` in Supabase. Services, prices and opening hours: `lib/booking.js`. Then deploy on Vercel with the variables from `.env.example`.
Guides in Arabic: `GUIDE-AR.md` (first setup), `GUIDE-V3-AR.md` (version 3).
