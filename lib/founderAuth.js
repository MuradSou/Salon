import "server-only";
import crypto from "crypto";
import { cookies } from "next/headers";

// Separate login for the founder (/founder), password = FOUNDER_PASSWORD.
// The salon's ADMIN_PASSWORD does NOT open this page.
export const FOUNDER_COOKIE = "founder_session";

function token() {
  const pw = process.env.FOUNDER_PASSWORD;
  if (!pw) return null;
  return crypto.createHmac("sha256", pw).update("loyalty-founder-v1").digest("hex");
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

export function checkFounderPassword(input) {
  const pw = process.env.FOUNDER_PASSWORD;
  return !!pw && typeof input === "string" && safeEqual(input, pw);
}

export function founderSessionValue() {
  return token();
}

export async function isFounder() {
  const t = token();
  if (!t) return false;
  const value = (await cookies()).get(FOUNDER_COOKIE)?.value;
  return !!value && safeEqual(value, t);
}
