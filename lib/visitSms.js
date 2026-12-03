import "server-only";
import { sendSms, cardUrl } from "./sms";
import { smsVisit } from "./smsText";

// Link to the salon's Google review page (set in Vercel as NEXT_PUBLIC_GOOGLE_REVIEW_URL).
// If it is empty or not a real link, the SMS links to the stamp card instead.
export function googleReviewUrl() {
  const url = (process.env.NEXT_PUBLIC_GOOGLE_REVIEW_URL || "").trim();
  return /^https?:\/\//i.test(url) ? url : "";
}

// Sends the "thanks for your visit, you now have X/5 stamps (+ Google review)" SMS – one SMS.
// Not sent to customers who replied STOP. Returns true if the SMS went out.
export async function sendVisitSms(c) {
  if (!c || c.unsubscribed_at) return false;
  const text = smsVisit(c.lang, {
    name: c.first_name,
    points: c.points,
    review: googleReviewUrl(),
    cardUrl: cardUrl(c.id),
  });
  return (await sendSms(c.phone, text)).ok;
}
