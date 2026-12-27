import { useRef, useState, type ReactNode } from "react";

/** Stable IDs keep the current request visible when the inbox changes. */
export function Carousel({ label, slides }: { label: string; slides: { id: string; label: string; content: ReactNode }[] }) {
  const [selected, select] = useState(slides[0]?.id);
  const start = useRef<{ x: number; y: number } | null>(null);
  const index = Math.max(0, slides.findIndex(s => s.id === selected));
  const current = slides[index];
  const step = (n: number) => select(slides[(index + n + slides.length) % slides.length]?.id);
  if (!current) return null;
  return <section className="signal-deck" aria-label={label} aria-roledescription="carousel"
    onKeyDown={event => {
      if (event.altKey || event.metaKey || event.ctrlKey) return;
      if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        event.preventDefault();
        step(event.key === "ArrowLeft" ? -1 : 1);
      }
    }}
    onTouchStart={({ touches }) => {
      const t = touches[0];
      start.current = touches.length === 1 && t ? { x: t.clientX, y: t.clientY } : null;
    }}
    onTouchCancel={() => { start.current = null; }}
    onTouchEnd={({ changedTouches }) => {
      const t = changedTouches[0], from = start.current;
      start.current = null;
      if (!from || !t) return;
      const dx = t.clientX - from.x;
      if (Math.abs(dx) > Math.max(42, Math.abs(t.clientY - from.y) * 1.5)) step(dx < 0 ? 1 : -1);
    }}>
    <div aria-live="polite" aria-atomic="true"><div role="group" aria-roledescription="slide" aria-label={current.label}>{current.content}</div></div>
    {slides.length > 1 && <div className="signal-dots">
      <button type="button" aria-label="Previous slide" onClick={() => step(-1)}>‹</button>
      <div>{slides.map((slide, n) => <button key={slide.id} type="button" aria-label={`Show ${slide.label}`} aria-pressed={n === index}
        onClick={() => select(slide.id)}><span /></button>)}</div>
      <small>{index + 1} / {slides.length}</small>
      <button type="button" aria-label="Next slide" onClick={() => step(1)}>›</button>
    </div>}
  </section>;
}
