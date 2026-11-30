import "server-only";
import { cookies } from "next/headers";
import { pickLang } from "./i18n";

export async function getLang() {
  const store = await cookies();
  return pickLang(store.get("lang")?.value);
}
