/**
 * Optical benchmark. One phone shows a looping test stream; the other films it and reports, live, how far the
 * pipeline got: codes read, valid Sealed frames, completion, throughput, and a byte-for-byte check. Nothing to
 * pair or type: the stream names its own seed and size, so the filming phone knows what to expect.
 *
 * Film uses one camera. The platform QR detector reads T0, and the same frames go to the grid decoder,
 * which probes each inner FEC level until one accepts, then the T4 patch modem and the T5 learned modem.
 * Colour-grid and palette tiers use the native decoder on builds that ship it (ADR-0023), falling back
 * to the JavaScript pixel decoder. Show can play the configured matrix; Film scores one result per row.
 *
 * Self-test is the one-phone role: it records each test's generated video and decodes the recording with
 * the native decoder. Clean recorded frames make it a ceiling measurement, not a camera measurement.
 */
import { BENCHMARK_SIZES, BenchmarkMeter, DEFAULT_QR_STREAM, DEFAULT_SELFTEST_CONFIG, FrameRecorder, MATRIX_ROW_GAP_MS, QR_HOLDS, QR_PROFILES, RECORD_CAP_BYTES_NATIVE, TIMING_CHANNEL_LABELS, decodeRecording, describeQrStream, dualBlockedReason, dualFeasible, expandSelfTestMatrix, formatBenchmarkReport, formatRecordingStats, formatTimingRun, initialMatrixFilmState, isDefaultQrStream, matrixRowDwellMs, opticalModemSetting, qrStreamSetting, stepMatrixFilm, telemetryFromBenchmarkReport, timingReportFromBenchmark, type MatrixFilmState, type QrStreamSetting, type RecordDecodeResult, type RecorderStats, type SelfTestCase, type SelfTestConfig, type TimingChannelId, prepareBenchmarkStream, type BenchmarkReport, type BenchmarkStream, type RgbaImage, type Tier } from "@sealed/core";
import * as Clipboard from "expo-clipboard";
import * as Device from "expo-device";
import { router, useLocalSearchParams } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { PixelRatio, Platform, ScrollView, Share, Text, View, useWindowDimensions } from "react-native";
import { MonitorTelemetryCard } from "../src/components/MonitorTelemetry";
import { TorchWatcher } from "../src/components/TorchWatcher";
import { TorchPlayer, isPaletteTier, type TorchMessage } from "@sealed/core";
import { FecField, PALETTE_OPTIONS, paletteLabel, streamLabel, useFecLevel } from "../src/components/fec-field";
import type { LockResult } from "../src/lib/camera-lock";
import { FacetStream } from "../src/components/FacetStream";
import { PixelCamera, type RawFrame } from "../src/components/PixelCamera";
import { SelfTestPanel } from "../src/components/SelfTestPanel";
import { createGridDecoder, nativeFacetAvailable, nativeFormat } from "../src/lib/native-facet";
import { formatBytes } from "../src/lib/bytes";
import { session, useSession } from "../src/lib/session";
import { Button, Card, Notice, P, Progress, Row, Segmented, Stack, Toggle, errorMessage, fonts } from "../src/ui/kit";

function deviceLine(): string {
  return `${Device.manufacturer ?? ""} ${Device.modelName ?? "phone"} · ${Platform.OS} ${Device.osVersion ?? ""}`.replace(/\s+/g, " ").trim();
}

type TierChoice = "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8";

function freshMatrix(): SelfTestConfig {
  return {
    ...DEFAULT_SELFTEST_CONFIG,
    tiers: [...DEFAULT_SELFTEST_CONFIG.tiers],
    fecLevels: [...(DEFAULT_SELFTEST_CONFIG.fecLevels ?? [1])],
  };
}

/** Old bench links open the matching job on Lab. */
export default function Bench() {
  const params = useLocalSearchParams<{ mode?: string }>();
  const mode = typeof params.mode === "string" ? params.mode : "device";
  const job = mode === "play" || mode === "show" || mode === "score" || mode === "film" ? "benchmark" : "selftest";
  useEffect(() => {
    router.replace({ pathname: "/lab", params: { job } });
  }, [job]);
  return null;
}

/** Benchmark job. The camera sits under the matrix while scoring. */
export function BenchmarkJob() {
  const s = useSession();
  const [config, setConfig] = useState<SelfTestConfig>(freshMatrix);
  const matrix = useMemo(() => expandSelfTestMatrix({ ...config, lda: false }), [config]);
  const [playing, setPlaying] = useState(false);
  const [scoring, setScoring] = useState(false);
  const demod = s.settings.demod ?? "sealed";

  if (playing) {
    return <MatrixPlayback cases={matrix} onStop={() => setPlaying(false)} reduceMotion={s.settings.reduceMotion ?? false} />;
  }

  const fields = (
    <>
      <SelfTestPanel
        deviceLine={deviceLine}
        config={config}
        onConfigChange={(next) => {
          setConfig(next);
          if (next.apriltag !== config.apriltag) void session.updateSettings({ experimentalApriltagTracking: next.apriltag });
        }}
        idPrefix="bench"
        showLda={false}
        showRun={false}
        lead="Tiers, FEC, payload, dual-code, and AprilTag are the rows this benchmark plays and scores."
      />
      <Segmented
        label="Score reads every row with"
        value={demod}
        onChange={(v) => void session.updateSettings({ demod: v })}
        options={[
          ["sealed", "Sealed"],
          ["lda", "LDA"],
        ]}
      />
    </>
  );

  return (
    <Stack>
      <P>One phone plays every row. The other scores every row. This matrix belongs to the benchmark.</P>
      <Card>
        {scoring ? <ScrollView style={{ maxHeight: 240 }}>{fields}</ScrollView> : fields}
        <Button title="Play the matrix" disabled={matrix.length === 0 || scoring} testID="bench-play-matrix" onPress={() => setPlaying(true)} />
        <Button
          title={scoring ? "Stop scoring" : "Score the matrix"}
          tone="primary"
          disabled={matrix.length === 0}
          testID="bench-film"
          onPress={() => setScoring((on) => !on)}
        />
      </Card>
      {scoring ? <FilmStream placed onStop={() => setScoring(false)} /> : null}
    </Stack>
  );
}

function MatrixPlayback({ cases, onStop, reduceMotion }: { cases: SelfTestCase[]; onStop: () => void; reduceMotion: boolean }) {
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
    const timer = setTimeout(() => setPhase("gap"), matrixRowDwellMs(row));
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [phase, index, row]);

  useEffect(() => {
    if (phase !== "gap") return;
    setStream(null);
    const timer = setTimeout(() => {
      const next = indexRef.current + 1;
      if (next >= cases.length) stopRef.current();
      else {
        setIndex(next);
        setPhase("row");
      }
    }, MATRIX_ROW_GAP_MS);
    return () => clearTimeout(timer);
  }, [phase, cases.length]);

  if (!row) return null;
  if (error) {
    return (
      <Stack>
        <Notice tone="danger">{error}</Notice>
        <Button title="Stop matrix" tone="ghost" onPress={onStop} />
      </Stack>
    );
  }
  if (phase === "gap" || !stream) {
    const upcoming = phase === "gap" ? cases[index + 1] : row;
    return (
      <Stack>
        <P>
          {phase === "gap" ? "Blank between protocols" : "Preparing"} · {index + 1}/{cases.length}
          {upcoming ? ` · ${upcoming.label}` : ""}
        </P>
        <Button title="Stop matrix" tone="ghost" onPress={onStop} />
      </Stack>
    );
  }
  return (
    <FacetStream
      sender={stream.sender}
      dualCode={row.dual}
      caption={`Matrix ${index + 1}/${cases.length} · ${row.label}`}
      onStop={onStop}
      reduceMotion={reduceMotion}
    />
  );
}

function ShowStream({ cases }: { cases: SelfTestCase[] }) {
  const s = useSession();
  const saved = qrStreamSetting(s.settings.qrStream);
  const [size, setSize] = useState<string>(String(BENCHMARK_SIZES[1]));
  const [tier, setTier] = useState<TierChoice>("5");
  const [qrSize, setQrSize] = useState<string>(String(saved.symbolSize));
  const [codes, setCodes] = useState<"1" | "2" | "4">(String(saved.codesPerScreen) as "1" | "2" | "4");
  const [hold, setHold] = useState<string>(String(saved.holdRefreshes60));
  const [stream, setStream] = useState<BenchmarkStream | null>(null);
  const [playingMatrix, setPlayingMatrix] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Timing bench mode (Phase 3a, the acceptance gate): persisted, default off. When on, the Show side
  // offers only the fixed Timing configs (grid tiers T1–T3 at 1 MB and 10 MB) and the filming phone's
  // report shows the timing numbers for the run.
  const [timingBench, setTimingBench] = useState(s.settings.timingBench ?? false);
  // Dual-code grid sending (Phase 2): persisted, default off. The filming phone is the other phone running
  // this same build, so this phone's native-decoder availability is the proxy for its decoder path.
  const [dualCode, setDualCode] = useState(s.settings.dualCode ?? false);
  // AprilTag tracking experiment (Phase 4, opt-in, default off): when on, this phone's grid streams paint
  // tag36h11 corners (v3) and its filming meter locks them with the ported tauri tag tracker. The sealed
  // tracker stays the default; v3 only engages when the filming phone advertised it too.
  const [apriltag, setApriltag] = useState(s.settings.experimentalApriltagTracking ?? false);
  // FEC level (codec v4), persisted in settings (default FEC-1 = current behaviour). Applies to
  // T1–T3 and the palette modes Mono/Quad/Octal. The filming phone detects this level.
  const [fecLevel, setFecLevel] = useFecLevel();
  const { width: winW, height: winH } = useWindowDimensions();
  const dpr = PixelRatio.get();
  const gridTier = tier === "1" || tier === "2" || tier === "3" ? (Number(tier) as 1 | 2 | 3) : null;
  const paletteTier = isPaletteTier(Number(tier) as Tier) ? (Number(tier) as 6 | 7 | 8) : null;
  // AprilTag v3 cannot combine with palette/FEC v4: at FEC-0/2 (or a palette tier) v4 wins in core.
  const apriltagBlocked = paletteTier !== null || fecLevel !== 1;
  const dualPath = nativeFacetAvailable() ? "native" : "js";
  const dualGate = gridTier ? dualFeasible(gridTier, Math.floor((winW - 16) * dpr), Math.floor(winH * 0.72 * dpr), dualPath) : { placement: null, why: null as string | null };
  const dualActive = dualCode && dualGate.placement !== null;

  const chosen = qrStreamSetting({ symbolSize: Number(qrSize), codesPerScreen: Number(codes), holdRefreshes60: Number(hold) });
  const isSaved = chosen.symbolSize === saved.symbolSize && chosen.codesPerScreen === saved.codesPerScreen && chosen.holdRefreshes60 === saved.holdRefreshes60;

  if (playingMatrix) return <MatrixPlayback cases={cases} onStop={() => setPlayingMatrix(false)} reduceMotion={s.settings.reduceMotion ?? false} />;

  if (stream) {
    const fps = 60 / stream.qr.holdRefreshes60;
    const profile =
      stream.tier === 0
        ? `QR ${stream.qr.symbolSize} B × ${codes} at ${fps}/s`
        : stream.tier === 5
          ? "T5 · Learned Optical Modem (Learned Grid)"
          : stream.tier === 4
            ? "T4 · Monochrome Patch Modem (Baseline)"
            : streamLabel(stream.tier, stream.fecLevel);
    return (
      <View style={{ gap: 12 }}>
        <FacetStream sender={stream.sender} codesPerScreen={stream.tier === 0 ? Number(codes) : 1} dualCode={dualActive} caption={`bench ${profile}${dualActive ? " · dual-code" : ""}${timingBench ? " · timing" : ""}${apriltag && gridTier && !apriltagBlocked ? " · apriltag v3" : ""} · ${formatBytes(stream.size)}`} onStop={() => setStream(null)} reduceMotion={s.settings.reduceMotion ?? false} />
        <TorchReadout />
        <P tone="subtle">The stream repeats until you stop it. The scoring phone can start at any time.</P>
      </View>
    );
  }
  const nominal = (Number(qrSize) * Number(codes) * (60 / Number(hold))) / 1024;
  return (
    <Stack>
      <P tone="subtle">Play one stream, or play the configured matrix ({cases.length === 1 ? "1 test" : `${cases.length} tests`}) while the other phone scores it. The matrix rows are chosen under On this device, and that choice stays when you switch.</P>
      <Toggle
        label="Timing bench mode"
        detail="The acceptance gate: fixed configs — grid tiers T1–T3 at 1 MB and 10 MB — timed end to end. The filming phone reports lock rate, codeword success, efficiency, wall time, goodput and projected goodput at 10/15/20/30 fps. Simulation is not a substitute: the real gate is two phones."
        value={timingBench}
        onChange={(v) => {
          setTimingBench(v);
          void session.updateSettings({ timingBench: v });
          if (v && tier !== "1" && tier !== "2" && tier !== "3") setTier("1");
        }}
        testID="bench-timing"
      />
      <Segmented label="Payload size" value={size} onChange={setSize} options={BENCHMARK_SIZES.map((b) => [String(b), formatBytes(b)] as const)} />
      <Segmented
        label="Stream type"
        value={tier}
        onChange={setTier}
        options={
          timingBench
            ? ([
                ["1", "T1 grid"],
                ["2", "T2"],
                ["3", "T3"],
              ] as const)
            : ([
                ["5", "T5 Learned Grid"],
                ["4", "T4 Patch (Baseline)"],
                ["0", "QR"],
                ["1", "T1 grid"],
                ["2", "T2"],
                ["3", "T3"],
                ...PALETTE_OPTIONS.map((o) => [String(o.tier) as TierChoice, o.label] as const),
              ] as const)
        }
      />
      {tier === "5" ? (
        <P tone="subtle">
          T5 Learned Optical Modem: 4-level gray cells, Walsh–Hadamard calibration tiles, a Laplacian equalizer, and Reed–Solomon on each patch. Fountain symbols are 64 bytes.
        </P>
      ) : tier === "4" ? (
        <P tone="subtle">
          T4 Monochrome Patch Modem (Oct 21 Baseline): Hard-threshold binarization over 16 monochrome patches. Vulnerable to optical blur without neural equalization.
        </P>
      ) : tier === "0" ? (
        <>
          <P tone="subtle">QR size (bytes per code)</P>
          <Segmented label="QR size" value={qrSize} onChange={setQrSize} options={QR_PROFILES.map((p) => [String(p.symbolSize), `v${p.qrVersion} · ${p.symbolSize}`] as const)} />
          <P tone="subtle">Codes on screen</P>
          <Segmented
            label="Codes on screen"
            value={codes}
            onChange={setCodes}
            options={[
              ["1", "1"],
              ["2", "2"],
              ["4", "4"],
            ]}
          />
          <P tone="subtle">Frames per second (on a 60 Hz screen)</P>
          <Segmented label="Frames per second" value={hold} onChange={setHold} options={QR_HOLDS.map((h) => [String(h), `${60 / h}/s`] as const)} />
          <P tone="subtle">{`Sends at most ${nominal.toFixed(0)} KB/s; the filming phone shows how much it actually reads.`}</P>
          <P tone="subtle">{`The lab remembers ${describeQrStream(saved)}${isDefaultQrStream(saved) ? " (the default)" : ""}.`}</P>
        </>
      ) : (
        <Notice>
          {paletteTier !== null
            ? `${paletteLabel(paletteTier)} is a colour-only palette stream (codec v4, no shape bits). The filming phone reads the palette from the frame and detects the FEC level. Choose both here so this run measures that protocol.`
            : nativeFacetAvailable()
              ? "Grid tiers are decoded by Sealed's native decoder on the filming phone; film one below to measure how fast."
              : "Grid tiers carry more per frame, but this build decodes them in JavaScript (slow); film one below to measure it first."}
        </Notice>
      )}
      {gridTier || paletteTier ? (
        <FecField
          value={fecLevel}
          onChange={setFecLevel}
          hint="Inner error-correction parity per codeword. Higher parity survives more misread cells but carries fewer bytes per frame. The filming phone detects this level from the stream."
        />
      ) : null}
      {gridTier ? (
        <>
          <Toggle
            label="Show two codes side by side"
            detail="Dual-code: two frames of the same stream at once, about twice the symbols per second when the filming phone reads both. Off by default; only engages when this screen fits two readable codes."
            value={dualCode}
            onChange={(v) => {
              setDualCode(v);
              void session.updateSettings({ dualCode: v });
            }}
            testID="bench-dual-code"
          />
          <Toggle
            label="AprilTag corners (experimental)"
            detail="Experimental: grid streams paint tag36h11 corners (v3) instead of plain anchor corners, and the filming phone locks them with the ported AprilTag tracker (pose prediction, ROI, 5-frame holdover). The sealed tracker stays the default; v3 only engages when the filming phone advertised it too. In simulation v3 is slower than v2 — its value, if any, is lock robustness under motion/tilt on a real phone."
            value={apriltag && !apriltagBlocked}
            onChange={(v) => {
              if (apriltagBlocked) return;
              setApriltag(v);
              void session.updateSettings({ experimentalApriltagTracking: v });
            }}
            testID="bench-apriltag"
          />
          {apriltagBlocked && fecLevel !== 1 ? (
            <P tone="subtle">{`AprilTag v3 cannot combine with FEC v4: at FEC-${fecLevel} the stream is codec v4 and AprilTag corners are not used. Set FEC-1 to re-enable AprilTag.`}</P>
          ) : null}
          {dualCode && !dualActive ? <Notice>{dualBlockedReason(dualGate.why, gridTier, dualPath)}</Notice> : null}
        </>
      ) : null}
      {error ? <Notice tone="danger">{error}</Notice> : null}
      <Button title="Play the matrix" disabled={cases.length === 0} testID="bench-play-matrix" onPress={() => setPlayingMatrix(true)} />
      <Button
        title={busy ? "Preparing…" : "Play this stream"}
        tone="primary"
        busy={busy}
        testID="bench-show"
        onPress={() => {
          setBusy(true);
          setError(null);
          prepareBenchmarkStream({ size: Number(size), tier: Number(tier) as Tier, apriltag: gridTier && !apriltagBlocked ? apriltag : false, ...(gridTier || paletteTier ? { fecLevel } : {}), ...(tier === "0" ? { qr: { symbolSize: Number(qrSize), holdRefreshes60: Number(hold) } } : {}) })
            .then(setStream)
            .catch((e: unknown) => setError(errorMessage(e)))
            .finally(() => setBusy(false));
        }}
      />
      {tier === "5" ? (
        <Button
          title={opticalModemSetting(s.settings.opticalModem) === "t5" ? "The lab already uses T5" : "Remember T5 for the lab"}
          testID="bench-use-t5"
          onPress={() => void session.updateSettings({ opticalModem: "t5" })}
        />
      ) : null}
      {tier === "0" ? <UseForTransfers chosen={chosen} isSaved={isSaved} /> : null}
    </Stack>
  );
}

/** Front-camera view of the other phone's torch: brightness, gate state and decoded messages (ADR-0022). */
function TorchReadout() {
  const [sample, setSample] = useState<{ brightness: number; on: boolean } | null>(null);
  const [log, setLog] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const onMessage = useCallback((m: TorchMessage) => setLog((l) => [`${new Date().toLocaleTimeString()} ${m}`, ...l].slice(0, 6)), []);
  const onSample = useCallback((brightness: number, on: boolean) => setSample({ brightness, on }), []);
  return (
    <Card>
      <TorchWatcher onMessage={onMessage} onSample={onSample} onError={setError} />
      <P tone="subtle">Back-channel (front camera watching their torch)</P>
      <Text style={{ fontFamily: fonts.mono, fontSize: 12, color: "#CFC4B8" }}>{sample ? `brightness ${sample.brightness.toFixed(0)} · torch ${sample.on ? "ON" : "off"}` : "no frames yet"}</Text>
      {log.map((l) => (
        <Text key={l} style={{ fontFamily: fonts.mono, fontSize: 12, color: "#F4EDE4" }}>
          {l}
        </Text>
      ))}
      {error ? <Notice tone="danger">{error}</Notice> : null}
    </Card>
  );
}

/**
 * Saves the shown setting for this phone's offline sends. The sender decides how codes are drawn, so the choice
 * lives on the showing side: once the other phone reports "verified" at a good speed, keep it.
 */
function UseForTransfers({ chosen, isSaved }: { chosen: QrStreamSetting; isSaved: boolean }) {
  if (isSaved) {
    return (
      <Row>
        <P tone="subtle">The lab already remembers this setting.</P>
        {!isDefaultQrStream(chosen) ? <Button small tone="ghost" title="Back to default" onPress={() => void session.updateSettings({ qrStream: { ...DEFAULT_QR_STREAM } })} /> : null}
      </Row>
    );
  }
  return (
    <Card>
      <P>After a test: if the other phone reached “verified” quickly, remember this for lab streams. Send and Receive stay on the default QR stream.</P>
      <Button title={`Remember ${describeQrStream(chosen)} for the lab`} testID="bench-use" onPress={() => void session.updateSettings({ qrStream: chosen, opticalModem: "qr" })} />
    </Card>
  );
}

function matrixFilmLine(r: BenchmarkReport): string {
  const tier = r.tier === null ? "no tier" : `T${r.tier}`;
  const fec = r.fecLevel === null ? "" : ` · FEC-${r.fecLevel}`;
  const rate = r.goodputBytesPerSecond > 0 ? ` · ${(r.goodputBytesPerSecond / 1024).toFixed(1)} KB/s` : "";
  return `${tier}${fec} · ${r.stage}${rate}`;
}

function FilmStream({ placed = false, onStop }: { placed?: boolean; onStop?: () => void }) {
  const s = useSession();
  const [run, setRun] = useState(0);
  const [running, setRunning] = useState(placed);
  const meter = useRef(new BenchmarkMeter());
  const matrixOn = useRef(false);
  const filmState = useRef<MatrixFilmState | null>(null);
  const [report, setReport] = useState<BenchmarkReport | null>(null);
  const [matrixMode, setMatrixMode] = useState(placed);
  const [rows, setRows] = useState<BenchmarkReport[]>([]);
  matrixOn.current = matrixMode;
  const [copied, setCopied] = useState(false);
  const [timingCopied, setTimingCopied] = useState(false);
  // Timing bench mode (Phase 3a): the filming conditions, as the user sees them — the loopback bench
  // knows its channel from the sim, but a live run only knows what the user reports.
  const [channel, setChannel] = useState<TimingChannelId>("clean");
  const [lock, setLock] = useState<LockResult | null>(null);
  const [cameraFps, setCameraFps] = useState<number | null>(null);
  // Record-then-decode diagnostic (Phase 3c): persisted, default off. When on, the camera records
  // raw frames into a byte-capped ring buffer (300 MB on this phone, oldest evicted first);
  // "Decode recording" replays them offline through the same decode path, so one filmed session can be
  // re-decoded with either demodulator without re-filming. The replay detects FEC the same way the live
  // run does. Local-only: the recording never leaves the phone, and no audio is recorded.
  const [recordDecode, setRecordDecode] = useState(s.settings.recordDecode ?? false);
  const recorder = useRef(new FrameRecorder(RECORD_CAP_BYTES_NATIVE));
  const recordOn = useRef(recordDecode);
  recordOn.current = recordDecode;
  const [recStats, setRecStats] = useState<RecorderStats | null>(null);
  const [replayDemod, setReplayDemod] = useState<"sealed" | "lda">(s.settings.demod ?? "sealed");
  const [offline, setOffline] = useState<RecordDecodeResult | null>(null);
  const [decoding, setDecoding] = useState(false);
  const [decodeError, setDecodeError] = useState<string | null>(null);
  const [offlineCopied, setOfflineCopied] = useState(false);
  const [pauseFrames, setPauseFrames] = useState(false);
  const lastQr = useRef(0);
  const [torch, setTorch] = useState(false);
  const player = useMemo(() => new TorchPlayer(setTorch), []);
  useEffect(() => () => player.stop(), [player]);
  const native = useRef<ReturnType<typeof createGridDecoder>>(null);
  useEffect(() => () => native.current?.dispose(), []);

  // Live numbers four times a second while running. Matrix mode keeps the camera up and
  // starts a fresh meter each time Show moves to the next protocol.
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => {
      const r = meter.current.report();
      setReport(r);
      if (recordOn.current) setRecStats(recorder.current.stats());
      if (!matrixOn.current) {
        if (r.stage === "verified" || r.stage === "failed") setRunning(false);
        return;
      }
      const now = performance.now();
      filmState.current ??= initialMatrixFilmState(now);
      const step = stepMatrixFilm(filmState.current, r, now);
      filmState.current = step.state;
      if (step.action === "commit") setRows((prev) => [...prev, r]);
      if (step.action === "commit" || step.action === "rearm") {
        const demod = s.settings.demod ?? "sealed";
        const apriltag = s.settings.experimentalApriltagTracking ?? false;
        meter.current = new BenchmarkMeter({ demod, apriltag });
        if (native.current) {
          meter.current.useNative(native.current);
          meter.current.setDemod(demod);
          meter.current.setApriltag(apriltag);
        }
        setReport(meter.current.report());
      }
    }, 250);
    return () => clearInterval(t);
    // Settings are read when a row closes. The interval stays up for the whole run.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [running, run]);

  // A run stopped before the first 250 ms tick still leaves a recording worth showing.
  useEffect(() => {
    if (!running && recordOn.current) setRecStats(recorder.current.stats());
  }, [running]);

  // Grid runs teach the capability check how fast this phone decodes. A QR run has no decode time.
  useEffect(() => {
    if (running || !report?.decodeMsPerFrame) return;
    void session.updateSettings({ opticalMeasurement: { captureFps: report.inputsPerSecond, decodeMsPerFrame: report.decodeMsPerFrame, at: Date.now() } });
  }, [running, report]);

  // A QR stream pauses pixel frames so the platform detector keeps the rate. A quiet gap resumes them.
  useEffect(() => {
    if (!pauseFrames) return;
    const t = setInterval(() => {
      if (performance.now() - lastQr.current > 800) setPauseFrames(false);
    }, 400);
    return () => clearInterval(t);
  }, [pauseFrames]);

  const start = () => {
    const demod = s.settings.demod ?? "sealed";
    const apriltag = s.settings.experimentalApriltagTracking ?? false;
    // FEC is not passed: the meter probes until a grid or palette frame decodes.
    meter.current = new BenchmarkMeter({ demod, apriltag });
    // Colour-grid, palette and T4 go through the native decoder (ADR-0023). T5 is not a native tier; the meter runs the learned receiver when native returns no frame.
    native.current?.dispose();
    native.current = createGridDecoder([1, 2, 3, 4, 6, 7, 8]);
    if (native.current) {
      meter.current.useNative(native.current);
      // The demodulator setting reaches the native decoder too (Phase 1b wired the JavaScript receiver
      // only); without this an "LDA" run would measure sealed-native + LDA-fallback, and the Timing
      // comparison would be meaningless on the path that does the real work.
      meter.current.setDemod(demod);
      // Same for the AprilTag experiment (Phase 4): the native decoder needs the flag too, or a v3 run
      // would measure native-sealed + JS-tag-fallback. The meter applies it only at FEC-1.
      meter.current.setApriltag(apriltag);
    }
    setPauseFrames(false);
    setReport(meter.current.report());
    setRows([]);
    filmState.current = initialMatrixFilmState(performance.now());
    setCopied(false);
    setTimingCopied(false);
    setOffline(null);
    setDecodeError(null);
    setOfflineCopied(false);
    recorder.current = new FrameRecorder(RECORD_CAP_BYTES_NATIVE);
    setRecStats(null);
    setRun((n) => n + 1);
    setRunning(true);
  };

  useEffect(() => {
    if (!placed) return;
    start();
    // The benchmark page mounts this once, already in matrix mode.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [placed]);

  const onCode = useCallback((text: string) => {
    meter.current.pushCode(text);
    if (meter.current.report().tier === 0) {
      lastQr.current = performance.now();
      setPauseFrames(true);
    }
  }, []);
  const onImage = useCallback(async (image: RgbaImage, at: number) => {
    if (recordOn.current) {
      recorder.current.record({ data: image.data, width: image.width, height: image.height, stride: image.width * 4, format: "rgba", at });
    }
    meter.current.pushImage(image);
  }, []);
  const onRaw = useCallback(async (f: RawFrame, at: number) => {
    const dec = native.current;
    if (!dec) return;
    if (recordOn.current) {
      recorder.current.record({ data: f.data, width: f.width, height: f.height, stride: f.bytesPerRow, format: nativeFormat(f.format), at });
    }
    meter.current.pushRaw(f.data, f.width, f.height, f.bytesPerRow, nativeFormat(f.format));
  }, []);

  /** Replays the recording offline through the same decode path, with the chosen demodulator. */
  const decode = () => {
    if (decoding) return;
    setDecoding(true);
    setDecodeError(null);
    void decodeRecording(recorder.current, {
      demod: replayDemod,
      ...(nativeFacetAvailable() ? { makeNative: () => createGridDecoder([1, 2, 3, 4, 6, 7, 8]) } : {}),
    })
      .then((r) => {
        setOffline(r);
        setOfflineCopied(false);
      })
      .catch((e: unknown) => setDecodeError(errorMessage(e)))
      .finally(() => setDecoding(false));
  };

  const lockLine = lock ? `locked ${lock.locked.join(", ") || "nothing"}${lock.bias !== undefined ? ` · bias ${lock.bias}` : ""}${lock.exposure ? ` · 1/${Math.round(1 / lock.exposure.durationS)} s ISO ${lock.exposure.iso}` : ""}` : "auto focus/exposure";
  const cameraLine = cameraFps ? `camera ${cameraFps} fps (reads cleanly up to ${Math.floor(cameraFps / 2)} frames/s)` : "camera fps unknown";
  const full = report ? { ...report, device: `${deviceLine()} · ${cameraLine} · ${lockLine}` } : null;
  const overlay = report ? <LiveNumbers r={report} lock={`${cameraLine} · ${lockLine}`} /> : null;
  // Timing bench mode (Phase 3a): the timing view of this run, when the mode is on and a grid tier ran.
  // Dual is detected from the meter (a push that accepted two frames); the channel is the user's call.
  const timing =
    s.settings.timingBench && full
      ? timingReportFromBenchmark(full, {
          demod: s.settings.demod ?? "sealed",
          dual: (full.metricsSummary?.maxCodesPerPush ?? 0) >= 2,
          apriltag: s.settings.experimentalApriltagTracking ?? false,
          channel,
        })
      : null;

  return (
    <Stack>
      {!placed ? (
        <>
      {s.settings.timingBench ? (
        <Segmented
          label="Channel (conditions while filming)"
          value={channel}
          onChange={setChannel}
          options={(["clean", "posed", "glare", "corner", "harsh"] as const).map((c) => [c, TIMING_CHANNEL_LABELS[c]] as const)}
        />
      ) : null}
      <P tone="subtle">Point this camera at the other phone. One stream stops when that protocol finishes. Score the matrix keeps the camera on while Play the test runs every configured row, and records a result each time the protocol changes. LDA rows use the demodulator in Lab, not a separate picture.</P>
      <Toggle
        label="Score the matrix"
        detail="Keep the camera on through every row the other phone plays, and save a result when the protocol changes."
        value={matrixMode}
        onChange={setMatrixMode}
        testID="bench-score-matrix"
      />
      <Toggle
        label="Record frames, decode later"
        detail="Diagnostic: records the raw camera frames into a 300 MB ring buffer on this phone (oldest frames drop first) and replays them offline through the same decoder — re-decode one filmed session with either demodulator without re-filming. The replay detects the FEC level. Local only: recordings never leave this phone, and no audio is recorded."
        value={recordDecode}
        onChange={(v) => {
          setRecordDecode(v);
          void session.updateSettings({ recordDecode: v });
        }}
        testID="bench-record-decode"
      />
      <Toggle
        label="AprilTag tracking (experimental)"
        detail="When the detected stream is FEC-1, lock grid frames with the ported AprilTag tracker (tag36h11 corners, pose prediction, ROI, 5-frame holdover). Off by default; the sender must show v3 corners too. Palette and FEC-0/2 streams stay on the sealed tracker."
        value={s.settings.experimentalApriltagTracking ?? false}
        onChange={(v) => {
          void session.updateSettings({ experimentalApriltagTracking: v });
        }}
        testID="bench-apriltag-film"
      />
      {!running ? <Button title={report ? "Score again" : "Start scoring"} tone="primary" onPress={start} testID="bench-film" /> : null}
        </>
      ) : null}
      {running ? (
        <PixelCamera
          key={run}
          onImage={onImage}
          onCode={onCode}
          pauseFrames={pauseFrames}
          torch={torch}
          {...(native.current ? { onRaw } : {})}
          onLock={setLock}
          onCameraFps={setCameraFps}
          isLocked={Boolean(report && (report.validFrames > 0 || report.stage === "receiving" || report.tier !== null))}
          streamInfo={{
            tier: report?.tier,
            calibrated: Boolean(report && report.validFrames > 0),
            fps: cameraFps,
            goodputBytesPerSecond: report?.goodputBytesPerSecond,
          }}
          overlay={overlay}
          label="Camera view of the test stream"
        />
      ) : null}
      {running ? (
        <>
          <P tone="subtle">Flash the torch at the showing phone (its screen should say what it read):</P>
          <Row>
            <Button small title="Slower" onPress={() => player.play("slower")} />
            <Button small title="Faster" onPress={() => player.play("faster")} />
            <Button small title="Done" onPress={() => player.play("done")} />
          </Row>
        </>
      ) : null}
      {running ? <Button title="Stop" tone="ghost" onPress={() => { setRunning(false); onStop?.(); }} /> : null}
      {recordDecode && recStats && recStats.frames > 0 ? (
        <Card>
          <P>{`Recording — ${formatRecordingStats(recStats)}`}</P>
          <P tone="subtle">Local only — never uploaded, no audio. Delete removes it from this phone.</P>
          {!running ? (
            <>
              <Segmented label="Replay demodulator" value={replayDemod} onChange={setReplayDemod} options={[["sealed", "Sealed"], ["lda", "LDA"]]} />
              <Row>
                <Button small title={decoding ? "Decoding…" : "Decode recording"} busy={decoding} onPress={decode} />
                <Button
                  small
                  tone="danger"
                  title="Delete recording"
                  onPress={() => {
                    recorder.current.clear();
                    setRecStats(null);
                    setOffline(null);
                    setDecodeError(null);
                  }}
                />
              </Row>
              {decodeError ? <Notice tone="danger">{decodeError}</Notice> : null}
              {offline ? (
                <>
                  <P tone={offline.report.stage === "failed" ? "danger" : offline.report.stage === "verified" ? "ok" : "default"}>
                    {`Recorded decode · ${offline.replayed} frames replayed · ${offline.report.decoder ?? "javascript"} decoder · ${offline.demod === "lda" ? "LDA" : "Sealed"} demod`}
                  </P>
                  <Text selectable style={{ fontFamily: fonts.mono, fontSize: 12, color: "#CFC4B8", lineHeight: 18 }}>
                    {formatBenchmarkReport(offline.report)}
                  </Text>
                  <Row>
                    <Button small title={offlineCopied ? "Copied" : "Copy recorded report"} onPress={() => void Clipboard.setStringAsync(`${formatBenchmarkReport(offline.report)}\n\n${JSON.stringify(offline.report)}`).then(() => setOfflineCopied(true))} />
                  </Row>
                </>
              ) : null}
            </>
          ) : (
            <P tone="subtle">Stop filming to decode the recording.</P>
          )}
        </Card>
      ) : null}
      {full ? (
        <>
          <Card>
            <P tone={full.stage === "failed" ? "danger" : full.stage === "verified" ? "ok" : "default"}>{full.verdict}</P>
            <Progress fraction={full.fraction} label={`${full.symbolsReceived}/${full.symbolsNeeded || "?"} symbols`} />
            <Text selectable style={{ fontFamily: fonts.mono, fontSize: 12, color: "#CFC4B8", lineHeight: 18 }}>
              {rows.length > 0 ? `${rows.length} matrix row${rows.length === 1 ? "" : "s"}\n${rows.map((row) => matrixFilmLine(row)).join("\n")}\n\n` : ""}
              {formatBenchmarkReport(full)}
            </Text>
            <Row>
              <Button small title={copied ? "Copied" : "Copy report"} onPress={() => void Clipboard.setStringAsync(`${formatBenchmarkReport(full)}\n\n${JSON.stringify(full)}`).then(() => setCopied(true))} />
              <Button small tone="ghost" title="Share" onPress={() => void Share.share({ message: formatBenchmarkReport(full) })} />
            </Row>
          </Card>
          {/* The monitor record: the same live numbers in the shape a paired monitor receives over the
              back channel (Phase 3b). A remote monitor session feeds this same card; until one is
              connected it shows this phone's own record. */}
          <MonitorTelemetryCard tele={telemetryFromBenchmarkReport(full, "receiver")} label="Monitor record — what a paired monitor sees" />
          {timing ? (
            <Card>
              <P>Timing bench — {TIMING_CHANNEL_LABELS[channel]} · {timing.demod === "lda" ? "LDA" : "Sealed"} demod{timing.dual ? " · dual-code" : ""}</P>
              <Text selectable style={{ fontFamily: fonts.mono, fontSize: 12, color: "#CFC4B8", lineHeight: 18 }}>
                {formatTimingRun(timing)}
              </Text>
              <P tone="subtle">Live run: efficiency uses captures as the frame count (the showing phone's tick count is unknown here); the loopback bench reports the exact figure. No real-phone Timing gate exists yet — this is the rehearsal.</P>
              <Row>
                <Button small title={timingCopied ? "Copied" : "Copy timing report"} onPress={() => void Clipboard.setStringAsync(formatTimingRun(timing)).then(() => setTimingCopied(true))} />
              </Row>
            </Card>
          ) : null}
        </>
      ) : null}
    </Stack>
  );
}

function LiveNumbers({ r, lock }: { r: BenchmarkReport; lock: string }) {
  return (
    <Text style={{ fontFamily: fonts.mono, fontSize: 12, color: "#F4EDE4" }}>
      {`${r.inputs} read · ${r.validFrames} valid · ${Math.round(r.fraction * 100)}% · ${(r.goodputBytesPerSecond / 1024).toFixed(1)} KB/s · ${(r.elapsedMs / 1000).toFixed(0)} s\n${lock}`}
    </Text>
  );
}
