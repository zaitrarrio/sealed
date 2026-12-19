import type { ReactNode } from "react";
import { BrandMark } from "./brand-mark";

const symbols = {
  receive: "M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5",
  send: "M12 16V3M7 8l5-5 5 5M4 15v5h16v-5",
  scan: "M3 8V3h5m8 0h5v5m0 8v5h-5m-8 0H3v-5M3 12h18M8 7v2m8 6v2",
  pair: "M10 14a4.5 4.5 0 0 0 6.4 0l3.2-3.2a4.5 4.5 0 0 0-6.4-6.4l-1.6 1.7M14 10a4.5 4.5 0 0 0-6.4 0l-3.2 3.2a4.5 4.5 0 0 0 6.4 6.4l1.6-1.7",
  arrow: "m9 5 7 7-7 7",
  settings: "M3 7h4m4 0h10M3 17h10m4 0h4M7 7a2 2 0 1 0 4 0 2 2 0 1 0-4 0m6 10a2 2 0 1 0 4 0 2 2 0 1 0-4 0",
  broadcast: "M5.6 5.6a9 9 0 0 0 0 12.8m12.8 0a9 9 0 0 0 0-12.8m-10 2.8a5 5 0 0 0 0 7.2m7.2 0a5 5 0 0 0 0-7.2M11 12a1 1 0 1 0 2 0 1 1 0 1 0-2 0",
};
export function Glyph({ name }: { name: keyof typeof symbols }) {
  return <svg aria-hidden="true" className="glyph" width="22" height="22" viewBox="0 0 24 24"
    fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d={symbols[name]} />
  </svg>;
}

export function Stage({ label, title, children }: { label: string; title: string; children: ReactNode }) {
  return <div className="transfer-stage">
    <div className="transfer-orbit"><BrandMark /></div>
    <div className="eyebrow">{label}</div>
    <h2>{title}</h2>
    <p>{children}</p>
  </div>;
}
