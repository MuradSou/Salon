import "server-only";
import { NextResponse } from "next/server";
import { isAdmin } from "./auth";

// Use at the top of every admin API route:
//   const denied = await requireAdmin(); if (denied) return denied;
export async function requireAdmin() {
  if (await isAdmin()) return null;
  return NextResponse.json({ error: "unauthorized" }, { status: 401 });
}
