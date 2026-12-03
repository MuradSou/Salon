import { NextResponse } from "next/server";
import { FOUNDER_COOKIE } from "@/lib/founderAuth";

export async function POST() {
  const res = NextResponse.json({ ok: true });
  res.cookies.set(FOUNDER_COOKIE, "", { path: "/", maxAge: 0 });
  return res;
}
