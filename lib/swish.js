// Link that opens the Swish app with number, amount and message already filled in.
// Uses Swish's own https link (app.swish.nu). On a phone with Swish it opens the app;
// without Swish it shows "Download Swish". NOTE: this link format is not officially
// documented by Swish for private/123 numbers – test it once on your own phone.
// The copy buttons (number, amount, message) always work as a backup.
export function swishPayee(number) {
  let digits = String(number || "").replace(/\D/g, "");
  if (/^07\d{8}$/.test(digits)) digits = "46" + digits.slice(1); // private mobile number -> 4670...
  return digits;
}

export function swishAppUrl(number, amount, message) {
  const params = new URLSearchParams({
    sw: swishPayee(number),
    amt: String(Number(amount) || 0),
    cur: "SEK",
    msg: String(message || "").slice(0, 50),
    src: "qr",
  });
  return `https://app.swish.nu/1/p/sw/?${params.toString()}`;
}
