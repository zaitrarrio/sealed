/**
 * Optical benchmark (web). One device shows a looping test stream; the other films it and reports how far the
 * pipeline got: codes read, valid Sealed frames, completion, throughput and a byte-for-byte check. Nothing to
 * pair or type — the stream names its own seed and size.
 *
 * The filming side reads QR frames with the browser's BarcodeDetector when it has one (Chrome on Android and
 * macOS, Edge), otherwise it hands camera frames to Sealed's own decoder in a worker. The report says which.
 */
import { DEFAULT_SELFTEST_CONFIG, MATRIX_ROW_GAP_MS, expandSelfTestMatrix, formatBenchmarkReport, initialMatrixFilmState, matrixRowDwellMs, prepareBenchmarkStream, stepMatrixFilm, TorchPlayer, type BenchmarkReport, type BenchmarkStream, type MatrixFilmState, type SelfTestCase, type SelfTestConfig } from "@sealed/core";
import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router";
import { CameraOverlay } from "../components/camera-overlay";
import { FacetStream } from "../components/FacetStream";
import { Notice, Progress, errorMessage } from "../components/ui";
import { session, useSession } from "../lib/session";
import { CameraError, feedFrames, lockCameraSettings, openCamera, qrDetector, setTorch, stopStream, torchSupported, watchQrCodes } from "../lib/camera";
import { MatrixFields } from "../components/matrix-config";
import type { FromBenchWorker, ToBenchWorker } from "../workers/bench.worker";

function freshMatrix(): SelfTestConfig {
  return {
    ...DEFAULT_SELFTEST_CONFIG,
    tiers: [...DEFAULT_SELFTEST_CONFIG.tiers],
    fecLevels: [...(DEFAULT_SELFTEST_CONFIG.fecLevels ?? [1])],
  };
}

/** Old bench links open the matching job on Lab. */
export function BenchPage() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  useEffect(() => {
    const mode = params.get("mode");
    const job = mode === "research" ? "simulation" : mode === "play" || mode === "show" || mode === "score" || mode === "film" ? "benchmark" : "selftest";
    navigate(`/lab?job=${job}`, { replace: true });
  }, [navigate, params]);
  return null;
}

/** Benchmark job: its own matrix, then Play or Score. Scoring keeps the camera under this block. */
export function BenchmarkPanel() {
  const s = useSession();
  const [config, setConfig] = useState<SelfTestConfig>(freshMatrix);
  const matrix = useMemo(() => expandSelfTestMatrix(config), [config]);
  const [playing, setPlaying] = useState(false);
  const [scoring, setScoring] = useState(false);
  const demod = s.settings.demod ?? "sealed";
  const stop = () => {
    setPlaying(false);
    setScoring(false);
  };

  return (
    <div className={scoring ? "stack benchmark-live" : "stack"}>
      <p className="muted" style={{ margin: 0 }}>
        One device plays every row. The other scores every row. This matrix belongs to the benchmark.
      </p>
      <section className="card stack benchmark-window" data-testid="benchmark-window">
        <MatrixFields config={config} onChange={setConfig} disabled={playing || scoring} idPrefix="bench" />
        <label className="field">
          Score reads every row with
          <select
            value={demod}
            data-testid="lab-demod"
            disabled={scoring}
            onChange={(e) => void session.updateSettings({ demod: e.target.value as "sealed" | "lda" })}
          >
            <option value="sealed">Sealed</option>
            <option value="lda">LDA</option>
          </select>
        </label>
        <div className="row">
          <button
            type="button"
            className="btn"
            disabled={matrix.length === 0 || scoring}
            data-testid="bench-play-matrix"
            onClick={() => {
              setScoring(false);
              setPlaying(true);
            }}
          >
            Play the matrix
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={matrix.length === 0 || playing}
            data-testid="bench-film"
            onClick={() => {
              if (scoring) stop();
              else {
                setPlaying(false);
                setScoring(true);
              }
            }}
          >
            {scoring ? "Stop scoring" : "Score the matrix"}
          </button>
        </div>
      </section>
      {playing && <MatrixPlayback cases={matrix} onStop={() => setPlaying(false)} />}
      {scoring && (
        <div className="receiver-window" data-testid="receiver-window">
          <FilmStream placed demod={demod} apriltag={config.apriltag} onStop={() => setScoring(false)} />
        </div>
      )}
    </div>
  );
}

function MatrixPlayback({ cases, onStop }: { cases: SelfTestCase[]; onStop: () => void }) {
  const [index, setIndex] = useState(0);
  const [phase, setPhase] = useState<"row" | "gap">("row");
  const [stream, setStream] = useState<BenchmarkStream | null>(null);
  const [error, setError] = useState<string | null>(null);
  const indexRef = useRef(0);
  const stopRef = useRef(onStop);
  indexRef.current = index;
  stopRef.current = onStop;
  const row = cases[index];

  useEffect(() => {
    if (phase !== "row" || !row) return;
    let cancelled = false;
    setStream(null);
    const grid = row.tier === 1 || row.tier === 2 || row.tier === 3 || row.tier >= 6;
    void prepareBenchmarkStream({
      size: row.payloadBytes,
      tier: row.tier,
      seed: (0x5eed0000 + index) >>> 0,
      ...(row.apriltag ? { apriltag: true } : {}),
      ...(grid ? { fecLevel: row.fecLevel } : {}),
    })
      .then((next) => {
        if (!cancelled) setStream(next);
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(errorMessage(e));
      });
    const timer = window.setTimeout(() => setPhase("gap"), matrixRowDwellMs(row));
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [phase, index, row]);

  useEffect(() => {
    if (phase !== "gap") return;
    setStream(null);
    const timer = window.setTimeout(() => {
      const next = indexRef.current + 1;
      if (next >= cases.length) stopRef.current();
      else {
        setIndex(next);
        setPhase("row");
      }
    }, MATRIX_ROW_GAP_MS);
    return () => window.clearTimeout(timer);
  }, [phase, cases.length]);

  if (!row) return null;
  if (error) {
    return (
      <div className="stack">
        <Notice tone="danger">{error}</Notice>
        <button type="button" className="btn ghost block" onClick={onStop}>
          Stop matrix
        </button>
      </div>
    );
  }
  if (phase === "gap" || !stream) {
    const upcoming = phase === "gap" ? cases[index + 1] : row;
    return (
      <div className="stack">
        <p style={{ margin: 0 }}>
          {phase === "gap" ? "Blank between protocols" : "Preparing"} · {index + 1}/{cases.length}
          {upcoming ? ` · ${upcoming.label}` : ""}
        </p>
        <button type="button" className="btn ghost block" onClick={onStop}>
          Stop matrix
        </button>
      </div>
    );
  }
  return (
    <FacetStream
      sender={stream.sender}
      dualCode={row.dual}
      caption={`Matrix ${index + 1}/${cases.length} · ${row.label}`}
      onStop={onStop}
    />
  );
}


function matrixFilmLine(r: BenchmarkReport): string {
  const tier = r.tier === null ? "no tier" : `T${r.tier}`;
  const fec = r.fecLevel === null ? "" : ` · FEC-${r.fecLevel}`;
  const rate = r.goodputBytesPerSecond > 0 ? ` · ${(r.goodputBytesPerSecond / 1024).toFixed(1)} KB/s` : "";
  return `${tier}${fec} · ${r.stage}${rate}`;
}


function FilmStream({
  placed = false,
  demod: demodProp,
  apriltag: apriltagProp = false,
  onStop,
}: {
  placed?: boolean;
  demod?: "sealed" | "lda";
  apriltag?: boolean;
  onStop?: () => void;
}) {
  const s = useSession();
  const videoRef = useRef<HTMLVideoElement>(null);
  const [running, setRunning] = useState(placed);
  const [report, setReport] = useState<BenchmarkReport | null>(null);
  const [matrixMode, setMatrixMode] = useState(placed);
  const [rows, setRows] = useState<BenchmarkReport[]>([]);
  const [reader, setReader] = useState<"detector" | "frames" | "both" | null>(null);
  const [camera, setCamera] = useState<string>("");
  const [mirrored, setMirrored] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [torchOk, setTorchOk] = useState<boolean | null>(null);
  const [apriltag, setApriltag] = useState(s.settings.experimentalApriltagTracking ?? false);
  const track = useRef<MediaStreamTrack | null>(null);
  const matrixOn = useRef(placed);
  const filmState = useRef<MatrixFilmState | null>(null);
  const generation = useRef(0);
  const pinned = useRef<BenchmarkReport | null>(null);
  matrixOn.current = matrixMode;
  const demodKind = demodProp ?? s.settings.demod ?? "sealed";
  const apriltagKind = placed ? apriltagProp : apriltag;
  const player = useMemo(() => new TorchPlayer((on) => void (track.current && setTorch(track.current, on))), []);
  useEffect(() => () => player.stop(), [player]);

  useEffect(() => {
    if (!running) return;
    const worker = new Worker(new URL("../workers/bench.worker.ts", import.meta.url), { type: "module" });
    let stream: MediaStream | null = null;
    let stop: (() => void) | null = null;
    let cancelled = false;
    let lockedOnce = false;
    // Only recent hardware reads can suspend raw capture. Reports repeat the cumulative
    // valid frame count every 250 ms, even when only the pixel decoder is producing QR reads.
    let lastDetectorRead = -Infinity;
    let qrLocked = false;
    const demod = demodKind;
    const restartMeter = () => {
      generation.current += 1;
      worker.postMessage({ type: "start", demod, apriltag: apriltagKind, matrix: true } satisfies ToBenchWorker);
    };
    worker.onmessage = (ev: MessageEvent<FromBenchWorker>) => {
      if (cancelled) return;
      if (matrixOn.current && ev.data.generation < generation.current) return;
      generation.current = ev.data.generation;
      const report = ev.data.report;
      qrLocked = report.tier === 0 && report.validFrames > 0;
      if (!lockedOnce && report.validFrames > 0 && stream) {
        lockedOnce = true;
        const track = stream.getVideoTracks()[0];
        if (track) void lockCameraSettings(track).then((l) => setCamera((c) => `${c} · locked ${l.join(", ") || "nothing"}`));
      }
      if (!matrixOn.current) {
        setReport(report);
        if (report.stage === "verified" || report.stage === "failed") setRunning(false);
        return;
      }
      const now = performance.now();
      filmState.current ??= initialMatrixFilmState(now);
      const step = stepMatrixFilm(filmState.current, report, now);
      filmState.current = step.state;
      if (step.action === "begin") pinned.current = null;
      if (step.action === "commit") {
        pinned.current = report;
        setRows((prev) => [...prev, report]);
      }
      if (pinned.current && step.action !== "begin") {
        setReport(pinned.current);
        if (step.action === "commit" || step.action === "rearm") restartMeter();
        return;
      }
      setReport(report);
      if (step.action === "commit" || step.action === "rearm") restartMeter();
    };
    worker.postMessage({ type: "start", demod, apriltag: apriltagKind, matrix: matrixOn.current } satisfies ToBenchWorker);
    void (async () => {
      try {
        stream = await openCamera({ width: 1920, height: 1080, frameRate: 60 });
        if (cancelled) {
          stopStream(stream);
          return;
        }
        const video = videoRef.current;
        if (!video) return;
        video.srcObject = stream;
        await video.play().catch(() => undefined);
        const vt = stream.getVideoTracks()[0] ?? null;
        track.current = vt;
        const facing = vt?.getSettings().facingMode;
        if (facing === "environment") setMirrored(false);
        setTorchOk(vt ? torchSupported(vt) : false);
        const fps = vt?.getSettings().frameRate;
        setCamera(fps ? `camera ${Math.round(fps)} fps (reads cleanly up to ${Math.floor(fps / 2)} frames/s)` : "camera fps unknown");

        // Dual Engine: run BarcodeDetector on live video (hardware QR) AND feed raw video frames to worker (native SIMD WASM Grid)
        const detector = await qrDetector();
        if (cancelled) return;
        let stopDetector: (() => void) | null = null;
        if (detector) {
          stopDetector = watchQrCodes(video, detector, (text) => {
            lastDetectorRead = performance.now();
            worker.postMessage({ type: "code", text } satisfies ToBenchWorker);
          });
        }

        const stopFrames = feedFrames(stream, video, (frame) => {
          if (qrLocked && performance.now() - lastDetectorRead < 800) {
            try {
              frame.close();
            } catch {
              // already closed
            }
            return;
          }
          worker.postMessage({ type: "frame", frame } satisfies ToBenchWorker, [frame as unknown as Transferable]);
        });

        setReader(detector ? "both" : "frames");

        stop = () => {
          stopDetector?.();
          stopFrames();
        };
      } catch (e) {
        setError(e instanceof CameraError ? e.message : errorMessage(e));
        setRunning(false);
      }
    })();
    return () => {
      cancelled = true;
      stop?.();
      track.current = null;
      stopStream(stream);
      worker.terminate();
    };
  }, [running, demodKind, apriltagKind]);

  const full = report ? { ...report, device: `${navigator.userAgent}${reader ? ` · ${reader === "both" ? "Dual Engine (Hardware QR + WASM Grid)" : "WASM Grid frames"}` : ""}${camera ? ` · ${camera}` : ""}` } : null;
  const isLocked = Boolean(
    report &&
      (report.validFrames > 0 ||
        report.stage === "receiving" ||
        report.stage === "complete" ||
        report.stage === "verified"),
  );
  const text = full ? formatBenchmarkReport(full) : "";

  return (
    <div className="stack">
      {error && <Notice tone="danger">{error}</Notice>}
      {!placed && !running && (
        <div className="stack" style={{ gap: 10 }}>
          <p className="subtle" style={{ margin: 0 }}>
            Point this camera at the other device. One stream stops when that protocol finishes. Score the matrix keeps the camera on while Play the test runs every configured row, and records a result each time the protocol changes.
          </p>
          <label className="toggle">
            <input
              type="checkbox"
              checked={apriltag}
              onChange={(e) => {
                setApriltag(e.target.checked);
                void session.updateSettings({ experimentalApriltagTracking: e.target.checked });
              }}
              data-testid="bench-apriltag-film"
            />
            <span>
              AprilTag tracking (experimental){" "}
              <span className="subtle">— when the detected stream is FEC-1, lock grid frames with the ported AprilTag tracker (tag36h11 corners, pose prediction, ROI, 5-frame holdover). Off by default; the showing device must show v3 corners too. Palette and FEC-0/2 streams stay on the sealed tracker.</span>
            </span>
          </label>
          <p className="subtle" style={{ margin: 0 }}>
            Reading with {s.settings.demod === "lda" ? "LDA" : "Sealed"} demodulation — change in Lab. LDA matrix rows are this setting, not a separate picture.
          </p>
          <label className="toggle">
            <input type="checkbox" checked={matrixMode} onChange={(e) => setMatrixMode(e.target.checked)} data-testid="bench-score-matrix" />
            <span>
              Score the matrix <span className="subtle">— keep the camera on through every row the other device plays, and save a result when the protocol changes.</span>
            </span>
          </label>
          <button
            type="button"
            className="btn primary block"
            data-testid="bench-film"
            onClick={() => {
              setReport(null);
              setRows([]);
              generation.current = 0;
              filmState.current = initialMatrixFilmState(performance.now());
              setCopied(false);
              setError(null);
              setRunning(true);
            }}
          >
            {report ? "Score again" : "Start scoring"}
          </button>
        </div>
      )}
      {running && (
        <div className={`scanner ${mirrored ? "is-mirrored" : ""}`}>
          <video ref={videoRef} playsInline muted aria-label="Camera view of the test stream" />
          <CameraOverlay
            isLocked={isLocked}
            streamInfo={{
              tier: report?.tier ?? null,
              calibrated: report?.validFrames ? report.validFrames > 0 : false,
              validFrames: report?.validFrames,
              totalFrames: report?.inputs,
              fps: report?.validFramesPerSecond,
              goodputBytesPerSecond: report?.goodputBytesPerSecond,
              lossEstimate: report?.recentLoss,
            }}
            isMirrored={mirrored}
            onToggleMirror={() => setMirrored((m) => !m)}
          />
        </div>
      )}
      {reader && running && (
        <p className="subtle">
          {reader === "both"
            ? "Hardware QR, native colour-grid, palette and T4, and the JavaScript T5 learned modem. FEC is detected from the stream."
            : "Native colour-grid, palette and T4, plus the JavaScript T5 learned modem. FEC is detected from the stream."}
        </p>
      )}
      {running && torchOk !== null && (
        <div className="stack">
          <p className="subtle">{torchOk ? "Flash the torch at the showing device (its screen should say what it read):" : "This browser cannot switch the torch, so it cannot signal the sender."}</p>
          {torchOk && (
            <div className="row">
              <button type="button" className="btn small" onClick={() => player.play("slower")}>
                Slower
              </button>
              <button type="button" className="btn small" onClick={() => player.play("faster")}>
                Faster
              </button>
              <button type="button" className="btn small" onClick={() => player.play("done")}>
                Done
              </button>
            </div>
          )}
        </div>
      )}
      {running && (
        <button
          type="button"
          className="btn ghost"
          onClick={() => {
            setRunning(false);
            onStop?.();
          }}
        >
          Stop
        </button>
      )}
      {rows.length > 0 && (
        <div className="card stack" data-testid="bench-matrix-rows">
          <p style={{ margin: 0 }}>
            <strong>
              {rows.length} matrix row{rows.length === 1 ? "" : "s"}
            </strong>
          </p>
          <ul className="muted" style={{ margin: 0, paddingLeft: 20 }}>
            {rows.map((row, i) => (
              <li key={i}>{matrixFilmLine(row)}</li>
            ))}
          </ul>
        </div>
      )}
      {full && (
        <div className="card stack" data-testid="bench-report" data-stage={full.stage}>
          <p style={{ margin: 0, color: full.stage === "failed" ? "var(--crimson-text)" : full.stage === "verified" ? "var(--success)" : undefined }}>
            {full.verdict}
          </p>
          <Progress fraction={full.fraction} label={`${full.symbolsReceived}/${full.symbolsNeeded || "?"} symbols`} />
          <pre className="mono" style={{ whiteSpace: "pre-wrap", margin: 0, fontSize: 12 }}>
            {text}
          </pre>
          <div className="row">
            <button type="button" className="btn small" onClick={() => void navigator.clipboard.writeText(`${text}\n\n${JSON.stringify(full)}`).then(() => setCopied(true))}>
              {copied ? "Copied" : "Copy report"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
