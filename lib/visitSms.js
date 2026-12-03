import "server-only";
import { sendSms, cardUrl } from "./sms";
import { t, pickLang } from "./i18n";

// Link to the salon's Google review page (set in Vercel as NEXT_PUBLIC_GOOGLE_REVIEW_URL).
// If it is empty or not a real link, the SMS falls back to the old text with the card link.
export function googleReviewUrl() {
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

// Sends the "thanks for your visit, you now have X/5 stamps (+ Google review)" SMS.
// Not sent to customers who replied STOP. Returns true if the SMS went out.
export async function sendVisitSms(c) {
  if (!c || c.unsubscribed_at) return false;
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
  return (await sendSms(c.phone, `${text}\n${tx.stopFooter}`)).ok;
}
