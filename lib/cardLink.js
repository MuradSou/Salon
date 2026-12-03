import "server-only";
import { db } from "./supabase";
import { sendSms, cardUrl } from "./sms";
import { t } from "./i18n";

const WAIT_MINUTES = 10; // max one card-link SMS per number every 10 minutes

// Texts the customer the link to their stamp card (if the number exists).
// Never tells the caller whether the number exists (privacy).
export async function sendCardLink(phone) {
  const { data: c } = await db()
    .from("customers")
    .select("id, first_name, lang, card_link_sent_at, unsubscribed_at")
    .eq("phone", phone)
    .maybeSingle();
  if (!c) return false;

  const last = c.card_link_sent_at ? new Date(c.card_link_sent_at).getTime() : 0;
  if (Date.now() - last < WAIT_MINUTES * 60 * 1000) return false;

  await db().from("customers").update({ card_link_sent_at: new Date().toISOString() }).eq("id", c.id);
  const tx = t(c.lang);
  return (await sendSms(phone, `${tx.smsCardLink(c.first_name, cardUrl(c.id))}\n${tx.stopFooter}`)).ok;
}
