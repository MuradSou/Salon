# Loyalty MVP (QR + SMS stamp card)

Next.js (App Router) + Tailwind CSS + Supabase + 46elks.

| Page | What it does |
|---|---|
| `/` | Customer sign-up (first name, phone, SMS consent). Saves with 1/5 stamps and sends a welcome SMS with code VIP20 + card link. |
| `/card/<id>` | The customer's digital stamp card (5 stamps). |
| `/admin` | Password-protected barber dashboard: stats, search by phone, +1 visit, redeem free cut, SMS campaign. |

Setup: run `supabase/schema.sql` in Supabase, then deploy on Vercel with the variables from `.env.example`.
Full step-by-step guide in Arabic: `GUIDE-AR.md`.
