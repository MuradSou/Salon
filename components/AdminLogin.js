"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

export default function AdminLogin() {
  const router = useRouter();
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  async function onSubmit(e) {
    e.preventDefault();
    setLoading(true);
    setError("");
    const res = await fetch("/api/admin/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password }),
    });
    setLoading(false);
    if (res.ok) router.refresh();
    else setError("Fel lösenord / Wrong password");
  }

  return (
    <main className="flex min-h-dvh items-center justify-center p-5">
      <form onSubmit={onSubmit} className="glass w-full max-w-sm rounded-3xl p-6">
        <h1 className="text-2xl font-bold">Admin</h1>
        <p className="mt-1 text-sm text-white/50">Logga in / Log in</p>
        <input
          type="password"
          className="input mt-5"
          placeholder="Lösenord / Password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          autoFocus
        />
        {error && <p className="mt-3 text-sm text-red-300">{error}</p>}
        <button className="btn-gold mt-5 w-full" disabled={loading || !password}>
          {loading ? "…" : "Logga in / Log in"}
        </button>
      </form>
    </main>
  );
}
