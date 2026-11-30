import "server-only";

// Sends one SMS through 46elks. Returns { ok: true } or { ok: false, error }.
// Docs: https://46elks.com/docs/send-sms
export async function sendSms(to, message) {
  const username = process.env.ELKS_API_USERNAME;
  const password = process.env.ELKS_API_PASSWORD;
  const from = process.env.ELKS_SENDER || "Salong";

  if (!username || !password) {
    console.error("46elks credentials missing");
    return { ok: false, error: "SMS not configured" };
  }

  const body = new URLSearchParams({ from, to, message });
  // ELKS_DRY_RUN=yes -> 46elks checks the request but sends nothing and charges nothing.
  if ((process.env.ELKS_DRY_RUN || "").toLowerCase() === "yes") body.set("dryrun", "yes");

  try {
    const res = await fetch("https://api.46elks.com/a1/sms", {
      method: "POST",
      headers: {
        Authorization: "Basic " + Buffer.from(`${username}:${password}`).toString("base64"),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body,
      cache: "no-store",
    });
    if (!res.ok) {
      const text = await res.text();
      console.error("46elks error", res.status, text);
      return { ok: false, error: text || `HTTP ${res.status}` };
    }
    return { ok: true };
  } catch (err) {
    console.error("46elks request failed", err);
    return { ok: false, error: "Network error" };
  }
}

export function siteUrl() {
  return (process.env.NEXT_PUBLIC_SITE_URL || "http://localhost:3000").replace(/\/+$/, "");
}

export function cardUrl(id) {
  return `${siteUrl()}/card/${id}`;
}
