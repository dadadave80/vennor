export type Theme = "system" | "light" | "dark";
export const themeKey = "vennor.theme";

export function preference(value: string | null | undefined): Theme {
  return value === "light" || value === "dark" ? value : "system";
}

// Runs in the document head before first paint. With no override, CSS follows the OS.
export const initialThemeScript = `try { const t = localStorage.getItem('${themeKey}'); if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t; } catch {}`;
