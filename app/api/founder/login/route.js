import { NextResponse } from "next/server";
import { FOUNDER_COOKIE, checkFounderPassword, founderSessionValue } from "@/lib/founderAuth";

export async function POST(request) {
  const { password } = await request.json().catch(() => ({}));
  if (!checkFounderPassword(password)) {
    await new Promise((r) => setTimeout(r, 800));
    return NextResponse.json({ error: "wrong_password" }, { status: 401 });
  }
  const res = NextResponse.json({ ok: true });
  res.cookies.set(FOUNDER_COOKIE, founderSessionValue(), {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: 60 * 60 * 24 * 30,
  });
  return res;
}
