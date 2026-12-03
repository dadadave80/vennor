"use client";

import { useEffect, useState } from "react";
import { preference, themeKey, type Theme } from "@/lib/theme";

function apply(theme: Theme) {
  const root = document.documentElement;
  if (theme === "system") delete root.dataset.theme;
  else root.dataset.theme = theme;
}

export function ThemePicker() {
  const [theme, setTheme] = useState<Theme | null>(null);

  useEffect(() => {
    setTheme(preference(document.documentElement.dataset.theme));
    function sync(event: StorageEvent) {
      if (event.key !== themeKey && event.key !== null) return;
      if (event.storageArea !== window.localStorage) return;
      const next = preference(event.newValue);
      apply(next);
      setTheme(next);
    }
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, []);

  function choose(next: Theme) {
    apply(next);
    setTheme(next);
    try {
      if (next === "system") localStorage.removeItem(themeKey);
      else localStorage.setItem(themeKey, next);
    } catch { /* The choice still applies to this page when storage is unavailable. */ }
  }

  return (
    <label className="theme-picker" title="Color theme">
      <svg viewBox="0 0 24 24" width="18" height="18" fill="none" aria-hidden="true">
        <circle cx="12" cy="12" r="8.5" stroke="currentColor" strokeWidth="1.5" />
        <path d="M12 3.5a8.5 8.5 0 0 1 0 17z" fill="currentColor" />
      </svg>
      <select aria-label="Color theme" disabled={theme === null} value={theme ?? "system"} onChange={e => choose(preference(e.target.value))}>
        <option value="system">System</option>
        <option value="light">Light</option>
        <option value="dark">Dark</option>
      </select>
    </label>
  );
}
