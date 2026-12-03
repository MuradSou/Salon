import "server-only";
import { normalizePhone } from "./phone";
import { toGsm, gsmLength, SMS_MAX } from "./gsm";

// Sends one SMS through 46elks. Never throws.
// Returns { ok: true } or { ok: false, error }.
// Docs: https://46elks.com/docs/send-sms
export async function sendSms(to, message) {
  const username = process.env.ELKS_API_USERNAME;
  const password = process.env.ELKS_API_PASSWORD;
  const from = process.env.ELKS_SENDER || "Salong";

  if (!username || !password) {
    console.error("[sms] 46elks credentials missing (ELKS_API_USERNAME / ELKS_API_PASSWORD)");
    return { ok: false, error: "SMS not configured" };
  }
  if (!to) return { ok: false, error: "No phone number" };

  // Only GSM-7 characters (no emojis) so the SMS stays 1 segment. Texts are in lib/smsText.js.
  message = toGsm(message);
  if (gsmLength(message) > SMS_MAX) console.warn(`[sms] ${gsmLength(message)} characters (> ${SMS_MAX}) to ${to}`);

  const body = new URLSearchParams({ from, to, message });
  // ELKS_DRY_RUN=yes -> 46elks checks the request but sends nothing and charges nothing.
  if ((process.env.ELKS_DRY_RUN || "").toLowerCase() === "yes") body.set("dryrun", "yes");

  // Up to 2 tries: a second try only for network problems / 46elks server errors (5xx).
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetch("https://api.46elks.com/a1/sms", {
        method: "POST",
        headers: {
          Authorization: "Basic " + Buffer.from(`${username}:${password}`).toString("base64"),
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body,
        cache: "no-store",
        signal: AbortSignal.timeout(10_000), // give up after 10 seconds
      });
      if (res.ok) return { ok: true };
      const text = await res.text().catch(() => "");
      console.error(`[sms] 46elks error ${res.status} to ${to}: ${text}`);
      if (res.status < 500) return { ok: false, error: text || `HTTP ${res.status}` }; // wrong number, no credit...
    } catch (err) {
      console.error(`[sms] 46elks request failed (try ${attempt})`, err?.name || err);
    }
    if (attempt === 1) await new Promise((r) => setTimeout(r, 800));
  }
  return { ok: false, error: "46elks not reachable" };
}

// SMS to the salon owner (Vercel variable ADMIN_PHONE_NUMBER). Never throws.
export async function notifyAdmin(message) {
  const to = normalizePhone(process.env.ADMIN_PHONE_NUMBER || "");
  if (!to) {
    console.warn("[sms] ADMIN_PHONE_NUMBER missing – admin SMS skipped");
    return { ok: false, error: "ADMIN_PHONE_NUMBER missing" };
  }
  return sendSms(to, message);
}

export function siteUrl() {
  return (process.env.NEXT_PUBLIC_SITE_URL || "http://localhost:3000").replace(/\/+$/, "");
}

export function cardUrl(id) {
  return `${siteUrl()}/card/${id}`;
}

// Short link to the customer's own booking, e.g. https://site.se/b/k3m9xq
export function manageUrl(shortCode) {
  return `${siteUrl()}/b/${shortCode}`;
}

export function salonName() {
  return process.env.NEXT_PUBLIC_SALON_NAME || "Salong";
}

// Swish number shown to customers, e.g. "123 456 78 90"
export function swishNumber() {
  return (process.env.SALON_SWISH_NUMBER || "").trim();
}

// Bokadirekt page of the salon (Vercel variable BOKADIREKT_URL). "" if not set.
export function bokadirektUrl() {
  const url = (process.env.BOKADIREKT_URL || process.env.NEXT_PUBLIC_BOKADIREKT_URL || "").trim();
  return /^https?:\/\//i.test(url) ? url : "";
}
