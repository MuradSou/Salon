"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

export default function FounderLogin() {
  const router = useRouter();
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  async function onSubmit(e) {
    e.preventDefault();
    setLoading(true);
    setError("");
    const res = await fetch("/api/founder/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password }),
    });
    setLoading(false);
    if (res.ok) router.refresh();
    else setError("Fel lösenord");
  }

  return (
    <main className="flex min-h-dvh items-center justify-center p-5">
      <form onSubmit={onSubmit} className="glass w-full max-w-sm rounded-3xl p-6">
        <h1 className="text-2xl font-bold">
          Founder <span className="text-gold-400">◆</span>
        </h1>
        <p className="mt-1 text-sm text-white/50">Ekonomisk rapport</p>
        <input
          type="password"
          className="input mt-5"
          placeholder="Lösenord"
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          autoFocus
        />
        {error && <p className="mt-3 text-sm text-red-300">{error}</p>}
        <button className="btn-gold mt-5 w-full" disabled={loading || !password}>
          {loading ? "…" : "Logga in"}
        </button>
      </form>
    </main>
  );
}
