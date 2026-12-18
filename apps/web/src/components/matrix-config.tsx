/** Shared matrix rows for the self-test and the benchmark. Each run keeps its own config. */
import { FEC_LEVELS, FEC_PARITY, SELFTEST_PAYLOADS, expandSelfTestMatrix, type FecLevel, type SelfTestConfig, type Tier } from "@sealed/core";
import { PALETTE_OPTIONS } from "./fec-select";
import { formatBytes } from "../lib/bytes";

const TIER_OPTIONS: readonly { tier: Tier; label: string }[] = [
  { tier: 0, label: "T0 QR" },
  { tier: 1, label: "T1 grid" },
  { tier: 2, label: "T2 grid" },
  { tier: 3, label: "T3 grid" },
  { tier: 4, label: "T4 patch" },
  { tier: 5, label: "T5 learned" },
  ...PALETTE_OPTIONS,
];

export function MatrixFields({
  config,
  onChange,
  disabled = false,
  idPrefix,
  showLda = false,
}: {
  config: SelfTestConfig;
  onChange: (config: SelfTestConfig) => void;
  disabled?: boolean;
  idPrefix: string;
  showLda?: boolean;
}) {
  const tiers = config.tiers;
  const fecLevels = config.fecLevels ?? [1];
  const matrix = expandSelfTestMatrix(config);
  const toggleTier = (tier: Tier, on: boolean) => onChange({ ...config, tiers: on ? [...config.tiers, tier] : config.tiers.filter((t) => t !== tier) });
  const toggleFec = (level: FecLevel, on: boolean) => {
    const next = on ? [...fecLevels, level] : fecLevels.filter((l) => l !== level);
    onChange({ ...config, fecLevels: next });
  };

  return (
    <div className="stack">
      <fieldset className="stack" disabled={disabled}>
        <legend>Tiers</legend>
        <div className="row">
          {TIER_OPTIONS.map(({ tier, label }) => (
            <label key={tier} className="toggle">
              <input type="checkbox" checked={tiers.includes(tier)} onChange={(e) => toggleTier(tier, e.target.checked)} data-testid={`${idPrefix}-tier-${tier}`} />
              <span>{label}</span>
            </label>
          ))}
        </div>
      </fieldset>

      <fieldset className="stack" disabled={disabled}>
        <legend>FEC levels (grid and palette tiers)</legend>
        <div className="row">
          {FEC_LEVELS.map((level) => (
            <label key={level} className="toggle">
              <input type="checkbox" checked={fecLevels.includes(level)} onChange={(e) => toggleFec(level, e.target.checked)} data-testid={`${idPrefix}-fec-${level}`} />
              <span>
                FEC-{level} · parity {FEC_PARITY[level]}
                {level === 1 ? " (default)" : ""}
              </span>
            </label>
          ))}
        </div>
        <span className="subtle">Each selected level adds a row per grid and palette tier. At least one level stays selected for those tiers to run.</span>
      </fieldset>

      <label className="field">
        Payload size
        <select value={config.payloadBytes} onChange={(e) => onChange({ ...config, payloadBytes: Number(e.target.value) })} disabled={disabled} data-testid={`${idPrefix}-payload`}>
          {SELFTEST_PAYLOADS.map((b) => (
            <option key={b} value={b}>
              {formatBytes(b)}
            </option>
          ))}
        </select>
        <span className="hint">Grid tiers use the full payload. T0 is capped at 32 KB, T4 and T5 at 16 KB, and Mono at 64 KB.</span>
      </label>

      <label className="toggle">
        <input type="checkbox" checked={config.dual} onChange={(e) => onChange({ ...config, dual: e.target.checked })} disabled={disabled} data-testid={`${idPrefix}-dual`} />
        <span>
          Dual-code rows <span className="subtle">— adds a row per selected grid and palette tier with two codes side by side.</span>
        </span>
      </label>
      <label className="toggle">
        <input type="checkbox" checked={config.apriltag} onChange={(e) => onChange({ ...config, apriltag: e.target.checked })} disabled={disabled} data-testid={`${idPrefix}-apriltag`} />
        <span>
          AprilTag v3 rows <span className="subtle">— adds a row per selected grid tier (T1–T3). AprilTag v3 stays on FEC-1.</span>
        </span>
      </label>
      {showLda && (
        <label className="toggle">
          <input type="checkbox" checked={config.lda} onChange={(e) => onChange({ ...config, lda: e.target.checked })} disabled={disabled} data-testid={`${idPrefix}-lda`} />
          <span>
            LDA demod rows <span className="subtle">— adds a row per selected grid and palette tier, decoded with LDA.</span>
          </span>
        </label>
      )}

      <div className="card stack" data-testid={`${idPrefix}-matrix`}>
        <p style={{ margin: 0 }}>
          <strong>
            {matrix.length} test{matrix.length === 1 ? "" : "s"}
          </strong>
        </p>
        {matrix.length > 0 && (
          <ul className="muted" style={{ margin: 0, paddingLeft: 20 }}>
            {matrix.map((c) => (
              <li key={c.id}>
                {c.label}
                {c.cappedFrom !== null && <span className="subtle"> (capped from {formatBytes(c.cappedFrom)})</span>}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
