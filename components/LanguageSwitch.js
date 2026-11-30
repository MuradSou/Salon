"use client";

import { useRouter } from "next/navigation";
import { LANGS, dict } from "@/lib/i18n";

export default function LanguageSwitch({ current }) {
  const router = useRouter();

  function choose(lang) {
    document.cookie = `lang=${lang}; path=/; max-age=31536000; samesite=lax`;
    router.refresh();
  }

  return (
    <div className="flex gap-1 rounded-full glass p-1 text-xs">
      {LANGS.map((l) => (
        <button
          key={l}
          type="button"
          onClick={() => choose(l)}
          className={`rounded-full px-3 py-1 transition ${
            l === current ? "bg-white text-black font-semibold" : "text-white/70 hover:text-white"
          }`}
        >
          {dict[l].langName}
        </button>
      ))}
    </div>
  );
}
