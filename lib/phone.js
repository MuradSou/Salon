// Turns what people type into international format (E.164).
// "070-123 45 67" -> "+46701234567", "0046701234567" -> "+46701234567"
// Numbers starting with 0 are treated as Swedish.
export function normalizePhone(input) {
  if (typeof input !== "string") return null;
  let p = input.replace(/[\s\-().]/g, "");
  if (p.startsWith("00")) p = "+" + p.slice(2);
  else if (p.startsWith("0")) p = "+46" + p.slice(1);
  else if (!p.startsWith("+") && p.startsWith("46")) p = "+" + p;
  if (p.startsWith("+460")) p = "+46" + p.slice(4); // "+46 070..." typo
  return /^\+[1-9]\d{7,14}$/.test(p) ? p : null;
}

// Swedish mobile numbers only (+467XXXXXXXX), used by online booking.
export function normalizeSwedishMobile(input) {
  const p = normalizePhone(input);
  return p && /^\+467\d{8}$/.test(p) ? p : null;
}
