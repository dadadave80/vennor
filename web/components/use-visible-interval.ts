import { useEffect, useRef } from "react";

/** Calls fn every ms while the page is visible, on window focus and when the tab becomes visible again. Returns a stop function. */
export function startVisibleInterval(fn: () => void, ms: number) {
  if (typeof window === "undefined") return () => {};
  const whenVisible = () => {
    if (document.visibilityState === "visible") fn();
  };
  const timer = setInterval(whenVisible, ms);
  window.addEventListener("focus", whenVisible);
  document.addEventListener("visibilitychange", whenVisible);
  return () => {
    clearInterval(timer);
    window.removeEventListener("focus", whenVisible);
    document.removeEventListener("visibilitychange", whenVisible);
  };
}

export function useVisibleInterval(fn: () => void, ms: number) {
  const latest = useRef(fn);
  useEffect(() => {
    latest.current = fn;
  });
  useEffect(() => startVisibleInterval(() => latest.current(), ms), [ms]);
}
