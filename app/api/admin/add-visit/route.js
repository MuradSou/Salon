import { NextResponse } from "next/server";
import { db } from "@/lib/supabase";
import { requireAdmin } from "@/lib/adminGuard";
import { sendSms, cardUrl } from "@/lib/sms";
import { t, pickLang } from "@/lib/i18n";

// Link to the salon's Google review page (set in Vercel as NEXT_PUBLIC_GOOGLE_REVIEW_URL).
// If it is empty or not a real link, the SMS falls back to the old text with the card link.
function googleReviewUrl() {
  const url = (process.env.NEXT_PUBLIC_GOOGLE_REVIEW_URL || "").trim();
  return /^https?:\/\//i.test(url) ? url : "";
}

// Short visit SMS that ends with a friendly request for a Google review.
function reviewText(lang, name, salon, points, review) {
  if (pickLang(lang) === "en") {
    const start =
      points >= 5
        ? `Congrats ${name}! You have 5/5 stamps, your next haircut at ${salon} is FREE.`
        : `Thanks for visiting ${salon}! You now have ${points}/5 stamps.`;
    return `${start} Please rate us on Google (takes 10 sec): ${review}`;
  }
  const start =
    points >= 5
      ? `Grattis ${name}! Du har 5/5 stämplar, din nästa klippning hos ${salon} är GRATIS.`
      : `Tack för ditt besök hos ${salon}! Du har nu ${points}/5 stämplar.`;
  return `${start} Betygsätt oss gärna på Google (tar 10 sek): ${review}`;
}

export async function POST(request) {
  const denied = await requireAdmin();
  if (denied) return denied;

  const { id } = await request.json().catch(() => ({}));
  if (!id) return NextResponse.json({ error: "missing_id" }, { status: 400 });

  // Atomic +1 in the database (function add_visit in schema.sql). Never goes above 5.
  const { data: c, error } = await db().rpc("add_visit", { p_customer_id: id });
  if (error) {
    console.error("add_visit failed", error);
    return NextResponse.json({ error: "server" }, { status: 500 });
  }
  if (!c || !c.id) {
    return NextResponse.json({ error: "card_full_or_not_found" }, { status: 409 });
  }

  // Visit SMS is a service message (about their own card), so it goes out to every
  // registered customer who has not replied STOP.
  let smsSent = false;
  if (!c.unsubscribed_at) {
    const tx = t(c.lang);
    const review = googleReviewUrl();
    let text;
    if (review) {
      const salon = process.env.NEXT_PUBLIC_SALON_NAME || "Salong";
      text = reviewText(c.lang, c.first_name, salon, c.points, review);
    } else {
      const url = cardUrl(c.id);
      text = c.points >= 5 ? tx.smsFree(c.first_name, url) : tx.smsVisit(c.first_name, c.points, url);
    }
    smsSent = (await sendSms(c.phone, `${text}\n${tx.stopFooter}`)).ok;
  }

  return NextResponse.json({ customer: c, smsSent });
}
