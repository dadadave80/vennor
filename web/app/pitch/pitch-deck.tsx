"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import s from "./pitch.module.css";

export type PitchSlide = {
  id: string;
  label: string;
  title: string;
  text: string;
  visual: ReactNode;
  link?: { href: string; label: string };
};

export function PitchDeck({ slides }: { slides: PitchSlide[] }) {
  const [index, setIndex] = useState(0);
  const content = useRef<HTMLElement>(null);
  const slide = slides[index];

  useEffect(() => {
    function fromHash() {
      const position = slides.findIndex(item => item.id === window.location.hash.slice(1));
      return Math.max(0, position);
    }
    function showSlide() {
      setIndex(fromHash());
      window.scrollTo({ top: 0, behavior: "instant" });
    }
    function onKey(event: KeyboardEvent) {
      if (event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
      if (event.target instanceof HTMLElement && event.target.closest("input, textarea, select, [contenteditable=true]")) return;
      const current = fromHash();
      let next: number;
      switch (event.key) {
        case "ArrowRight": case "PageDown": next = Math.min(current + 1, slides.length - 1); break;
        case "ArrowLeft": case "PageUp": next = Math.max(current - 1, 0); break;
        case "Home": next = 0; break;
        case "End": next = slides.length - 1; break;
        default: return;
      }
      event.preventDefault();
      if (next === current) return;
      if (content.current?.contains(document.activeElement)) content.current.focus({ preventScroll: true });
      window.location.hash = slides[next].id;
    }
    showSlide();
    window.addEventListener("hashchange", showSlide);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("hashchange", showSlide);
      window.removeEventListener("keydown", onKey);
    };
  }, [slides]);

  return <main className={s.deck}>
    <header className={s.header}><a className={s.wordmark} href="/" aria-label="Vennor home" /><span>Hookathon pitch deck</span></header>
    <section className={s.stage} ref={content} tabIndex={-1} aria-labelledby="pitch-title">
      <div className={s.copy}><p className={s.eyebrow}>{slide.label}</p><h1 id="pitch-title">{slide.title}</h1><p className={s.body}>{slide.text}</p>
        {slide.link && <a className={s.source} href={slide.link.href}>{slide.link.label} <span aria-hidden="true">↗</span></a>}
      </div>
      <div className={s.visual}>{slide.visual}</div>
    </section>
    <nav className={s.nav} aria-label="Slide navigation">
      <select aria-label="Jump to slide" value={slide.id} onChange={event => { window.location.hash = event.target.value; }}>
        {slides.map((item, i) => <option key={item.id} value={item.id}>{i + 1} / {slides.length} · {item.label}</option>)}
      </select>
      <span className={s.hint}>Use ← and → to change slides</span>
      <div className={s.buttons}>
        <button type="button" aria-label="Previous slide" disabled={index === 0} onClick={() => { window.location.hash = slides[index - 1].id; }}><span aria-hidden="true">←</span></button>
        <button type="button" aria-label="Next slide" disabled={index === slides.length - 1} onClick={() => { window.location.hash = slides[index + 1].id; }}><span aria-hidden="true">→</span></button>
      </div>
    </nav>
    <span className="sr-only" role="status" aria-atomic="true">Slide {index + 1} of {slides.length}. {slide.title}</span>
  </main>;
}
