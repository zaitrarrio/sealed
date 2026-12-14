/**
 * Self-test benchmark panel (web): this device measures itself. The configured matrix runs on-device —
 * each test's generated video frames are recorded, the recording is decoded with the native WASM decoder
 * (the same Rust crate as the phone build; JavaScript fallback when the module is unavailable), and the
 * payload is verified byte for byte. No second device, no camera.
 *
 * Honest scope: decoding clean recorded frames is a ceiling measurement (codec + native decoder + this
 * device's compute), not a camera measurement. The engine runs on the main thread and yields between
 * frames, so progress paints and Stop stays responsive without a worker.
 */
import {
  DEFAULT_SELFTEST_CONFIG,
  FEC_LEVELS,
  FEC_PARITY,
  RECORD_CAP_BYTES_WEB,
  SELFTEST_NOTE,
  SELFTEST_PAYLOADS,
  expandSelfTestMatrix,
  formatSelfTestReport,
  loadNativeDecoder,
  runSelfTest,
  type NativeDecoderFactory,
  type RgbaImage,
  type SelfTestConfig,
  type SelfTestProgress,
  type SelfTestReport,
  type FecLevel,
  type SelfTestResult,
  type Tier,
} from "@sealed/core";
import { PALETTE_OPTIONS } from "./fec-select";
import { useEffect, useMemo, useRef, useState } from "react";
import { formatBytes, percent } from "../lib/bytes";
import { nativeWasmUrl } from "../lib/native-wasm";
import { Notice, Progress, errorMessage } from "./ui";

const TIER_OPTIONS: readonly { tier: Tier; label: string }[] = [
  { tier: 0, label: "T0 QR" },
  { tier: 1, label: "T1 grid" },
  { tier: 2, label: "T2 grid" },
  { tier: 3, label: "T3 grid" },
  { tier: 4, label: "T4 patch" },
  { tier: 5, label: "T5 learned" },
  ...PALETTE_OPTIONS,
];

/** The WASM decoder factory, loaded once per page; null when unavailable so the engine reports the fallback. */
let nativeFactory: Promise<NativeDecoderFactory | null> | null = null;
function loadNativeFactory(): Promise<NativeDecoderFactory | null> {
  nativeFactory ??= loadNativeDecoder(fetch(nativeWasmUrl)).catch((e: unknown) => {
    console.warn("native grid decoder unavailable; using the JavaScript decoder", e);
    return null;
  });
  return nativeFactory;
}

/** Draws a generated frame straight to the canvas, without going through React state. */
function drawPreview(canvas: HTMLCanvasElement | null, image: RgbaImage): void {
  if (!canvas || image.width <= 0 || image.height <= 0) return;
  if (image.data.length < image.width * image.height * 4) return;
  if (canvas.width !== image.width) canvas.width = image.width;
  if (canvas.height !== image.height) canvas.height = image.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const data: Uint8ClampedArray<ArrayBuffer> =
    image.data instanceof Uint8ClampedArray && image.data.buffer instanceof ArrayBuffer && image.data.byteOffset === 0
      ? (image.data as Uint8ClampedArray<ArrayBuffer>)
      : new Uint8ClampedArray(image.data.subarray(0, image.width * image.height * 4));
  ctx.putImageData(new ImageData(data, image.width, image.height), 0, 0);
}

function progressLine(p: SelfTestProgress): string {
  const head = `Test ${p.testIndex + 1}/${p.totalTests} · ${p.test.label} · ${p.phase}`;
  const recording = `recording ${formatBytes(p.recordingBytes)} / ${formatBytes(p.capBytes)} cap`;
  if (p.phase === "recording") return `${head} · frame ${p.framesRecorded}/${p.framesPlanned} · ${recording}`;
  if (p.phase === "decoding")
    return `${head} · frame ${p.framesDecoded}/${p.framesRecorded} · ${p.symbolsReceived}/${p.symbolsNeeded || "?"} symbols · ${recording}`;
  return head;
}

function progressFraction(p: SelfTestProgress): number {
  if (p.totalTests <= 0) return 0;
  const within =
    p.phase === "recording"
      ? (p.framesPlanned > 0 ? p.framesRecorded / p.framesPlanned : 0) * 0.5
      : p.phase === "decoding"
        ? 0.5 + (p.framesRecorded > 0 ? p.framesDecoded / p.framesRecorded : 0) * 0.5
        : 1;
  return (p.testIndex + within) / p.totalTests;
}

/** One line per finished test: headline metrics when it passed, the reason when it did not. */
function resultLine(r: SelfTestResult): string {
  if (r.outcome !== "passed") return r.failureReason ?? r.outcome;
  const decodeMs = r.nativeDecodeMsMean ?? r.pushMsMean;
  return [
    `${(r.goodputComputeBound / 1024).toFixed(1)} KB/s compute-bound`,
    `lock ${r.lockRate !== null ? percent(r.lockRate) : "n/a"}`,
    `decode ${decodeMs !== null ? `${decodeMs} ms/frame` : "n/a"}`,
    r.decoder ?? "no decoder",
  ].join(" · ");
}

export function SelfTestPanel() {
  const [tiers, setTiers] = useState<Tier[]>([...DEFAULT_SELFTEST_CONFIG.tiers]);
  const [payloadBytes, setPayloadBytes] = useState<number>(DEFAULT_SELFTEST_CONFIG.payloadBytes);
  const [dual, setDual] = useState(DEFAULT_SELFTEST_CONFIG.dual);
  const [apriltag, setApriltag] = useState(DEFAULT_SELFTEST_CONFIG.apriltag);
  const [lda, setLda] = useState(DEFAULT_SELFTEST_CONFIG.lda);
  const [fecLevels, setFecLevels] = useState<FecLevel[]>([...(DEFAULT_SELFTEST_CONFIG.fecLevels ?? [1])]);
  const [running, setRunning] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [progress, setProgress] = useState<SelfTestProgress | null>(null);
  const [results, setResults] = useState<SelfTestResult[]>([]);
  const [report, setReport] = useState<SelfTestReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const cancelled = useRef(false);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const lastProgressAt = useRef(0);

  // Leaving the panel (switching role) stops the run instead of leaving it burning CPU off-screen.
  useEffect(
    () => () => {
      cancelled.current = true;
    },
    [],
  );

  const config: SelfTestConfig = useMemo(
    () => ({ tiers: [...tiers].sort((a, b) => a - b), payloadBytes, dual, apriltag, lda, fecLevels: [...fecLevels].sort((a, b) => a - b), seed: DEFAULT_SELFTEST_CONFIG.seed }),
    [tiers, payloadBytes, dual, apriltag, lda, fecLevels],
  );
  const matrix = useMemo(() => expandSelfTestMatrix(config), [config]);

  const toggleTier = (tier: Tier, on: boolean) => setTiers((prev) => (on ? [...prev, tier] : prev.filter((t) => t !== tier)));
  const toggleFec = (level: FecLevel, on: boolean) => setFecLevels((prev) => (on ? [...prev, level] : prev.filter((l) => l !== level)));

  const run = async () => {
    if (running || matrix.length === 0) return;
    cancelled.current = false;
    lastProgressAt.current = 0;
    setRunning(true);
    setStopping(false);
    setProgress(null);
    setResults([]);
    setReport(null);
    setError(null);
    setCopied(false);
    const canvas = canvasRef.current;
    canvas?.getContext("2d")?.clearRect(0, 0, canvas.width, canvas.height);
    try {
      const factory = await loadNativeFactory();
      const rep = await runSelfTest(config, {
        recordCapBytes: RECORD_CAP_BYTES_WEB,
        makeNative: () => factory?.create([1, 2, 3, 4, 6, 7, 8]) ?? null,
        device: navigator.userAgent,
        isCancelled: () => cancelled.current,
        onProgress: (p) => {
          if (p.preview) drawPreview(canvasRef.current, p.preview);
          if (p.phase === "done" && p.result) {
            const result = p.result;
            setResults((prev) => [...prev.filter((r) => r.id !== result.id), result]);
            setProgress({ ...p, preview: undefined });
            lastProgressAt.current = performance.now();
            return;
          }
          // The engine reports every frame; repaint the progress line at most ~10 times a second.
          const now = performance.now();
          if (now - lastProgressAt.current < 100) return;
          lastProgressAt.current = now;
          setProgress({ ...p, preview: undefined });
        },
      });
      setReport(rep);
      setResults(rep.tests);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setRunning(false);
      setStopping(false);
      setProgress(null);
    }
  };

  const text = report ? formatSelfTestReport(report) : "";
  const showCanvas = running || results.length > 0;
  const runLabel = report || results.length > 0 ? "Run full benchmark again" : "Run full benchmark";
  const runControls = (place: "top" | "end") => {
    const testId = running ? (place === "top" ? "selftest-stop" : "selftest-stop-end") : place === "top" ? "selftest-run" : "selftest-run-end";
    return running ? (
      <button
        type="button"
        className="btn ghost block"
        disabled={stopping}
        data-testid={testId}
        onClick={() => {
          cancelled.current = true;
          setStopping(true);
        }}
      >
        {stopping ? "Stopping…" : "Stop full benchmark"}
      </button>
    ) : (
      <button type="button" className="btn primary block" disabled={matrix.length === 0} data-testid={testId} onClick={() => void run()}>
        {runLabel}
      </button>
    );
  };

  return (
    <div className="stack">
      <p className="muted" style={{ margin: 0 }}>
        No second device and no camera: this device generates each test stream, records the frames, decodes the recording with the native WASM decoder (JavaScript
        fallback if it is unavailable), and verifies the payload byte for byte.
      </p>
      <Notice>{SELFTEST_NOTE}</Notice>
      {runControls("top")}
      {matrix.length === 0 && !running && <p className="subtle" style={{ margin: 0 }}>Select at least one tier in the configuration to run the full benchmark.</p>}

      <h2>Configuration</h2>
      <fieldset className="stack" disabled={running}>
        <legend>Tiers</legend>
        <div className="row">
          {TIER_OPTIONS.map(({ tier, label }) => (
            <label key={tier} className="toggle">
              <input
                type="checkbox"
                checked={tiers.includes(tier)}
                onChange={(e) => toggleTier(tier, e.target.checked)}
                data-testid={`selftest-tier-${tier}`}
              />
              <span>{label}</span>
            </label>
          ))}
        </div>
      </fieldset>

      <fieldset className="stack" disabled={running}>
        <legend>FEC levels (grid and palette tiers)</legend>
        <div className="row">
          {FEC_LEVELS.map((level) => (
            <label key={level} className="toggle">
              <input type="checkbox" checked={fecLevels.includes(level)} onChange={(e) => toggleFec(level, e.target.checked)} data-testid={`selftest-fec-${level}`} />
              <span>
                FEC-{level} · parity {FEC_PARITY[level]}
                {level === 1 ? " (default)" : ""}
              </span>
            </label>
          ))}
        </div>
        <span className="subtle">Each selected level adds a row per grid/palette tier (T1–T3, Mono/Quad/Octal). At least one level must stay selected for those tiers to run.</span>
      </fieldset>

      <label className="field">
        Payload size
        <select value={payloadBytes} onChange={(e) => setPayloadBytes(Number(e.target.value))} disabled={running} data-testid="selftest-payload">
          {SELFTEST_PAYLOADS.map((b) => (
            <option key={b} value={b}>
              {formatBytes(b)}
            </option>
          ))}
        </select>
        <span className="hint">Grid tiers use the full payload; T0 is capped at 32 KB, T4/T5 at 16 KB and Mono at 64 KB — the preview below shows the effective sizes.</span>
      </label>

      <div className="stack">
        <label className="toggle">
          <input type="checkbox" checked={dual} onChange={(e) => setDual(e.target.checked)} disabled={running} data-testid="selftest-dual" />
          <span>
            Dual-code rows <span className="subtle">— adds a row per selected grid/palette tier with two codes side by side in one recorded frame.</span>
          </span>
        </label>
        <label className="toggle">
          <input type="checkbox" checked={apriltag} onChange={(e) => setApriltag(e.target.checked)} disabled={running} data-testid="selftest-apriltag" />
          <span>
            AprilTag v3 rows (experimental){" "}
            <span className="subtle">— adds a row per selected grid tier (T1–T3 only; AprilTag v3 cannot combine with palette/FEC v4) with tag36h11 corners and the AprilTag tracker instead of the sealed anchors.</span>
          </span>
        </label>
        <label className="toggle">
          <input type="checkbox" checked={lda} onChange={(e) => setLda(e.target.checked)} disabled={running} data-testid="selftest-lda" />
          <span>
            LDA demod rows <span className="subtle">— adds a row per selected grid/palette tier decoded with LDA demodulation instead of the sealed demodulator.</span>
          </span>
        </label>
      </div>

      <div className="card stack" data-testid="selftest-matrix">
        <p style={{ margin: 0 }}>
          <strong>
            {matrix.length} test{matrix.length === 1 ? "" : "s"}
          </strong>{" "}
          <span className="subtle">will run, in this order:</span>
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

      {error && <Notice tone="danger">{error}</Notice>}
      {runControls("end")}

      {running && progress && progress.phase !== "done" && (
        <div data-testid="selftest-progress">
          <Progress fraction={progressFraction(progress)} label={progressLine(progress)} />
        </div>
      )}

      <div className="stack" style={{ gap: 6, display: showCanvas ? undefined : "none", marginTop: showCanvas ? undefined : 0 }}>
        <canvas
          ref={canvasRef}
          aria-label="Latest generated self-test frame"
          data-testid="selftest-preview"
          style={{ width: "100%", maxWidth: 480, height: "auto", border: "1px solid var(--line)", borderRadius: "var(--r-md)", background: "var(--bg-sunken)" }}
        />
        <p className="subtle" style={{ margin: 0 }}>
          Latest generated frame — the recording being decoded.
        </p>
      </div>

      {results.length > 0 && (
        <div className="stack" style={{ gap: 8 }} data-testid="selftest-results">
          {results.map((r) => (
            <p key={r.id} className="subtle" style={{ margin: 0 }} data-testid={`selftest-result-${r.id}`}>
              <strong style={{ color: r.outcome === "passed" ? "var(--success)" : r.outcome === "failed" ? "var(--crimson-text)" : undefined }}>
                {r.outcome.toUpperCase()}
              </strong>{" "}
              {r.label} — {resultLine(r)}
            </p>
          ))}
        </div>
      )}

      {report && (
        <div className="card stack" data-testid="selftest-report">
          <p style={{ margin: 0 }}>
            {report.summary.passed}/{report.summary.total} passed
            {report.summary.failed > 0 && `, ${report.summary.failed} failed`}
            {report.summary.skipped > 0 && `, ${report.summary.skipped} skipped`}
            {report.summary.cancelled > 0 && `, ${report.summary.cancelled} cancelled`} · {(report.durationMs / 1000).toFixed(1)} s ·{" "}
            {report.nativeAvailable ? "native WASM decoder" : "native decoder unavailable — JavaScript fallback"}
          </p>
          {!report.nativeAvailable && (
            <Notice>
              The native WASM decoder was unavailable in this browser, so grid and T4 rows decoded in JavaScript — goodput and decode times are the fallback's, not
              the native decoder's.
            </Notice>
          )}
          <pre className="mono" style={{ whiteSpace: "pre-wrap", margin: 0, fontSize: 12 }} data-testid="selftest-report-text">
            {text}
          </pre>
          <div className="row">
            <button
              type="button"
              className="btn small"
              data-testid="selftest-copy"
              onClick={() =>
                void navigator.clipboard
                  .writeText(`${text}\n\n${JSON.stringify(report)}`)
                  .then(() => setCopied(true))
                  .catch((e: unknown) => setError(errorMessage(e)))
              }
            >
              {copied ? "Copied" : "Copy report"}
            </button>
            <button
              type="button"
              className="btn small"
              data-testid="selftest-download"
              onClick={() => {
                const blob = new Blob([JSON.stringify(report, null, 2)], { type: "application/json" });
                const url = URL.createObjectURL(blob);
                const a = document.createElement("a");
                a.href = url;
                a.download = `sealed-selftest-${report.startedAt.slice(0, 10)}.json`;
                a.rel = "noopener";
                document.body.appendChild(a);
                a.click();
                a.remove();
                setTimeout(() => URL.revokeObjectURL(url), 60_000);
              }}
            >
              Download JSON
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
