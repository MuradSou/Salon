"use client";

import { useRouter } from "next/navigation";

export default function FounderLogout() {
  const router = useRouter();
  return (
    <button
      onClick={async () => {
        await fetch("/api/founder/logout", { method: "POST" });
        router.refresh();
      }}
      className="text-sm text-white/50 hover:text-white"
    >
      Logga ut
    </button>
  );
}
