// =========================================================
// GSM-7 helpers: keep every SMS to ONE segment (max 155 characters).
// GSM-7 is the normal SMS alphabet. Swedish å ä ö Å Ä Ö and é are part of it.
// Emojis, Arabic letters, “smart quotes”, – dashes etc. are NOT: one such
// character switches the whole SMS to UCS-2, where one segment is only 70 characters.
// Safe to use both on the server and in the browser.
// =========================================================

export const SMS_MAX = 155; // our own limit (one SMS segment is 160)

const BASIC =
  "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡" +
  "ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà";
const EXTENDED = "^{}\\[~]|€"; // allowed, but each counts as 2
const BASIC_SET = new Set(BASIC);
const EXT_SET = new Set(EXTENDED);

const REPLACE = {
  "–": "-", "—": "-", "‐": "-", "−": "-",
  "‘": "'", "’": "'", "´": "'", "`": "'",
  "“": '"', "”": '"', "„": '"', "«": '"', "»": '"',
  "…": "...", "•": "-", "·": "-", "×": "x",
  " ": " ", " ": " ", " ": " ", "\t": " ",
};

// Turns any text into GSM-7 only: fixes dashes/quotes, removes accents that
// GSM-7 does not have (á -> a), and drops everything else (emojis etc.).
export function toGsm(text) {
  let out = "";
  for (const ch of String(text ?? "")) {
    if (BASIC_SET.has(ch) || EXT_SET.has(ch)) { out += ch; continue; }
    if (REPLACE[ch] !== undefined) { out += REPLACE[ch]; continue; }
    const plain = ch.normalize("NFD").replace(/[̀-ͯ]/g, "");
    if (plain && [...plain].every((c) => BASIC_SET.has(c))) out += plain;
    // anything else is dropped
  }
  return out.replace(/ {2,}/g, " ");
}

export function isGsm(text) {
  return [...String(text ?? "")].every((ch) => BASIC_SET.has(ch) || EXT_SET.has(ch));
}

// Length the way the phone network counts it (€ [ ] { } etc. count as 2).
export function gsmLength(text) {
  let n = 0;
  for (const ch of String(text ?? "")) n += EXT_SET.has(ch) ? 2 : 1;
  return n;
}

// Picks the first text that fits (they are ordered from nicest to shortest).
export function fitSms(variants, max = SMS_MAX) {
  const list = variants.filter(Boolean).map(toGsm);
  const fit = list.find((v) => gsmLength(v) <= max);
  if (fit) return fit;
  const last = list[list.length - 1] || "";
  console.warn(`[sms] text is ${gsmLength(last)} characters (max ${max}) – use a shorter NEXT_PUBLIC_SITE_URL`);
  return last;
}

// Customer first name for SMS: GSM-7 only, max `max` characters.
export function smsName(fullName, max = 12) {
  let first = toGsm(String(fullName || "").trim().split(/\s+/)[0] || "");
  if (first.length > max && first.includes("-")) first = first.split("-")[0]; // Anna-Karin -> Anna
  return first.slice(0, max).replace(/[-.]+$/, "").trim() || "du";
}
