/**
 * Palette-mode (Mono/Quad/Octal, codec v4) and FEC-level selectors, shared by the Benchmark, offline
 * send/receive, broadcast and Settings. The FEC level is persisted in device settings (`fecLevel`,
 * default FEC-1 — the historical parity-48 level, so existing streams are unchanged); sender and
 * receiver must agree on it for grid/palette streams, which the reverse-key negotiation enforces
 * for air-gap and the user must match by hand for broadcast/benchmark filming.
 */
import { FEC_LEVELS, FEC_PARITY, PALETTE_LABELS, parseFecLevel, type FecLevel, type PaletteTier, type Tier } from "@sealed/core";
import { session, useSession } from "../lib/session";

/** "Mono (1 bit/cell)" / "Quad (2 bits/cell)" / "Octal (3 bits/cell)". */
export const PALETTE_OPTIONS: readonly { tier: PaletteTier; label: string }[] = [
  { tier: 6, label: `${PALETTE_LABELS[6]} (1 bit/cell)` },
  { tier: 7, label: `${PALETTE_LABELS[7]} (2 bits/cell)` },
  { tier: 8, label: `${PALETTE_LABELS[8]} (3 bits/cell)` },
];

export function paletteLabel(tier: Tier): string | null {
  return PALETTE_OPTIONS.find((o) => o.tier === tier)?.label ?? null;
}

/** Plain stream description for captions: "Quad (2 bits/cell) · FEC-1 · parity 48", "T2 · FEC-0 · parity 32". */
export function streamLabel(tier: Tier, fecLevel: FecLevel): string {
  const base = paletteLabel(tier) ?? `T${tier}`;
  return tier === 1 || tier === 2 || tier === 3 || tier >= 6 ? `${base} · FEC-${fecLevel} · parity ${FEC_PARITY[fecLevel]}` : base;
}

/** The persisted FEC level (default FEC-1) and a setter that persists it. */
export function useFecLevel(): [FecLevel, (level: FecLevel) => void] {
  const s = useSession();
  const level = parseFecLevel(s.settings.fecLevel);
  return [level, (next: FecLevel) => void session.updateSettings({ fecLevel: next })];
}

export function FecSelect({
  value,
  onChange,
  label = "FEC level",
  hint,
  testId = "fec-level",
  disabled = false,
}: {
  value: FecLevel;
  onChange: (level: FecLevel) => void;
  label?: string;
  hint?: string;
  testId?: string;
  disabled?: boolean;
}) {
  return (
    <label className="field">
      {label}
      <select value={value} disabled={disabled} data-testid={testId} onChange={(e) => onChange(parseFecLevel(Number(e.target.value)))}>
        {FEC_LEVELS.map((level) => (
          <option key={level} value={level}>
            FEC-{level} · parity {FEC_PARITY[level]}
            {level === 1 ? " (default)" : ""}
          </option>
        ))}
      </select>
      {hint && <span className="subtle">{hint}</span>}
    </label>
  );
}

/** Requested palette mode for a sender: "auto" keeps the receiver's advertised tier (current behaviour). */
export type PaletteChoice = "auto" | "6" | "7" | "8";

export function PaletteSelect({
  value,
  onChange,
  testId = "palette-mode",
  disabled = false,
}: {
  value: PaletteChoice;
  onChange: (choice: PaletteChoice) => void;
  testId?: string;
  disabled?: boolean;
}) {
  return (
    <label className="field">
      Palette mode
      <select value={value} disabled={disabled} data-testid={testId} onChange={(e) => onChange(e.target.value as PaletteChoice)}>
        <option value="auto">Auto — receiver's tier (default)</option>
        {PALETTE_OPTIONS.map((o) => (
          <option key={o.tier} value={o.tier}>
            {o.label}
          </option>
        ))}
      </select>
      <span className="subtle">
        Colour-only streams (codec v4). Used only when the receiver advertised palette/FEC support; otherwise the stream falls back to the receiver's grid tier at FEC-1 and says so.
      </span>
    </label>
  );
}
