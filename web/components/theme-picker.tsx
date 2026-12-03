"use client";

import { useEffect, useState } from "react";
import { preference, themeKey, type Theme } from "@/lib/theme";

function apply(theme: Theme) {
  const root = document.documentElement;
  if (theme === "system") delete root.dataset.theme;
  else root.dataset.theme = theme;
}

export function ThemePicker() {
  const [dark, setDark] = useState<boolean | null>(null);

  useEffect(() => {
    const system = window.matchMedia("(prefers-color-scheme: dark)");
    function syncAppearance() {
      const theme = preference(document.documentElement.dataset.theme);
      setDark(theme === "dark" || (theme === "system" && system.matches));
    }
    syncAppearance();
    system.addEventListener("change", syncAppearance);
    function sync(event: StorageEvent) {
      if (event.key !== themeKey && event.key !== null) return;
      if (event.storageArea !== window.localStorage) return;
      apply(preference(event.newValue));
      syncAppearance();
    }
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener("storage", sync);
      system.removeEventListener("change", syncAppearance);
    };
  }, []);

  function toggle() {
    const next = dark ? "light" : "dark";
    apply(next);
    setDark(next === "dark");
    try {
      localStorage.setItem(themeKey, next);
    } catch { /* The choice still applies to this page when storage is unavailable. */ }
  }

  const label = `Switch to ${dark ? "light" : "dark"} mode`;
  return (
    <button type="button" className="theme-picker" aria-label={label} title={label} disabled={dark === null} onClick={toggle}>
      <svg viewBox="0 0 24 24" width="18" height="18" fill="none" aria-hidden="true">
        <circle cx="12" cy="12" r="8.5" stroke="currentColor" strokeWidth="1.5" />
        <path d="M12 3.5a8.5 8.5 0 0 1 0 17z" fill="currentColor" />
      </svg>
    </button>
  );
}
