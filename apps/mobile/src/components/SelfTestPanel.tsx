/**
 * Self-test panel (Benchmark screen, third role): one phone measures itself. The configured matrix
 * runs on-device — for each test the engine generates the benchmark stream, records the generated
 * video, then decodes the recording with the native decoder (JavaScript where no native decoder
 * exists, and the report says so). No second phone, no camera.
 *
 * Honest scope, shown before anything runs: decoding clean recorded frames is a ceiling
 * measurement (codec + native decoder + this device's compute), not a camera measurement. The
 * two-phone Timing bench remains the acceptance gate.
 */
import {
  DEFAULT_SELFTEST_CONFIG,
  FEC_LEVELS,
  FEC_PARITY,
  RECORD_CAP_BYTES_NATIVE,
  SELFTEST_NOTE,
  SELFTEST_PAYLOADS,
  expandSelfTestMatrix,
  formatSelfTestReport,
  runSelfTest,
  type RgbaImage,
  type SelfTestConfig,
  type SelfTestProgress,
  type SelfTestReport,
  type FecLevel,
  type SelfTestResult,
  type Tier,
} from "@sealed/core";
import { color, size } from "@sealed/tokens";
import { PALETTE_OPTIONS } from "./fec-field";
import { AlphaType, Canvas, ColorType, FilterMode, Image, MipmapMode, Skia, type SkImage } from "@shopify/react-native-skia";
import * as Clipboard from "expo-clipboard";
import { useEffect, useMemo, useRef, useState } from "react";
import { AccessibilityInfo, Share, Text, View, useWindowDimensions } from "react-native";
import { formatBytes } from "../lib/bytes";
import { createGridDecoder, nativeFacetAvailable } from "../lib/native-facet";
import { Button, Card, Notice, P, Progress, Row, Segmented, Stack, Toggle, errorMessage, fonts } from "../ui/kit";

const TIER_OPTIONS: readonly { tier: Tier; label: string; detail?: string }[] = [
  { tier: 0, label: "T0 QR", detail: "No native decoder — read by jsQR here; a live run uses the platform detector." },
  { tier: 1, label: "T1 grid" },
  { tier: 2, label: "T2 grid" },
  { tier: 3, label: "T3 grid" },
  { tier: 4, label: "T4 patch", detail: "Monochrome patch modem (baseline); native decoder when this build has it." },
  { tier: 5, label: "T5 learned", detail: "Learned optical modem; JavaScript receiver, no native decoder." },
  ...PALETTE_OPTIONS.map((o) => ({ tier: o.tier, label: o.label, detail: "Colour-only palette stream (codec v4); native decoder when this build has it." })),
];

/** Progress fires per frame; the panel repaints at most ~10×/s (finished tests always land at once). */
const UI_THROTTLE_MS = 100;

function toSkImage(rgba: RgbaImage): SkImage | null {
  const bytes = rgba.data instanceof Uint8Array ? rgba.data : new Uint8Array(rgba.data.buffer, rgba.data.byteOffset, rgba.data.byteLength);
  const data = Skia.Data.fromBytes(bytes);
  return Skia.Image.MakeImage({ width: rgba.width, height: rgba.height, colorType: ColorType.RGBA_8888, alphaType: AlphaType.Unpremul }, data, rgba.width * 4);
}

/**
 * Live preview of the video being generated, drawn with Skia the same way FacetStream draws grid
 * frames (nearest-neighbour, so cells stay sharp). Recently replaced images are disposed only
 * after two newer frames, in case the canvas is still drawing the previous one.
 */
function PreviewFrame({ image }: { image: RgbaImage }) {
  const { width } = useWindowDimensions();
  const skImage = useMemo(() => toSkImage(image), [image]);
  const recent = useRef<SkImage[]>([]);
  useEffect(() => {
    if (!skImage) return;
    recent.current.push(skImage);
    while (recent.current.length > 3) recent.current.shift()?.dispose();
  }, [skImage]);
  // Screen padding + card padding on both sides; cap the height so dual-code's wide frame and a
  // square frame both fit above the progress line.
  const scale = Math.min(Math.min(width - 64, 420) / image.width, 420 / image.height);
  const w = Math.max(1, Math.round(image.width * scale));
  const h = Math.max(1, Math.round(image.height * scale));
  return (
    <View style={{ alignItems: "center" }} accessible accessibilityLabel="Live preview of the generated test video">
      <Canvas style={{ width: w, height: h }} testID="selftest-preview">
        <Image image={skImage} x={0} y={0} width={w} height={h} fit="fill" sampling={{ filter: FilterMode.Nearest, mipmap: MipmapMode.None }} />
      </Canvas>
    </View>
  );
}

function resultLine(r: SelfTestResult): string {
  if (r.outcome !== "passed") return r.failureReason ?? r.outcome;
  const lock = r.lockRate !== null ? `lock ${Math.round(r.lockRate * 100)}%` : "lock n/a";
  const decode =
    r.nativeDecodeMsMean !== null ? `${r.nativeDecodeMsMean} ms native decode/frame` : r.pushMsMean !== null ? `${r.pushMsMean} ms push/frame` : "no decode timing";
  return `${(r.goodputComputeBound / 1024).toFixed(1)} KB/s compute-bound · ${lock} · ${decode}${r.decoder ? ` · ${r.decoder}` : ""}`;
}

export function SelfTestPanel({ deviceLine }: { deviceLine: () => string }) {
  const [tiers, setTiers] = useState<Tier[]>([...DEFAULT_SELFTEST_CONFIG.tiers]);
  const [payload, setPayload] = useState<string>(String(DEFAULT_SELFTEST_CONFIG.payloadBytes));
  const [dual, setDual] = useState(DEFAULT_SELFTEST_CONFIG.dual);
  const [apriltag, setApriltag] = useState(DEFAULT_SELFTEST_CONFIG.apriltag);
  const [lda, setLda] = useState(DEFAULT_SELFTEST_CONFIG.lda);
  const [fecLevels, setFecLevels] = useState<FecLevel[]>([...(DEFAULT_SELFTEST_CONFIG.fecLevels ?? [1])]);
  const [running, setRunning] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [progress, setProgress] = useState<SelfTestProgress | null>(null);
  const [preview, setPreview] = useState<RgbaImage | null>(null);
  const [results, setResults] = useState<SelfTestResult[]>([]);
  const [report, setReport] = useState<SelfTestReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  // The preview is rapidly changing patterns; with Reduce Motion on it stays hidden, as the
  // streaming screen pauses behind a confirmation in that case.
  const [reduceMotion, setReduceMotion] = useState(false);
  const cancelled = useRef(false);
  const lastUiAt = useRef(0);

  useEffect(() => {
    void AccessibilityInfo.isReduceMotionEnabled()
      .then(setReduceMotion)
      .catch(() => undefined);
  }, []);
  // Leaving the role mid-run cancels the matrix instead of decoding on in the background.
  useEffect(
    () => () => {
      cancelled.current = true;
    },
    [],
  );

  const config: SelfTestConfig = useMemo(
    () => ({
      tiers: [...tiers].sort((a, b) => a - b),
      payloadBytes: Number(payload),
      dual,
      apriltag,
      lda,
      fecLevels: [...fecLevels].sort((a, b) => a - b),
      seed: DEFAULT_SELFTEST_CONFIG.seed ?? 7,
    }),
    [tiers, payload, dual, apriltag, lda, fecLevels],
  );
  const matrix = useMemo(() => expandSelfTestMatrix(config), [config]);

  const onProgress = (p: SelfTestProgress) => {
    if (p.phase === "done" && p.result) {
      const result = p.result;
      setResults((prev) => {
        const i = prev.findIndex((r) => r.id === result.id);
        return i >= 0 ? prev.map((r, j) => (j === i ? result : r)) : [...prev, result];
      });
      setProgress(p);
      lastUiAt.current = Date.now();
      return;
    }
    const now = Date.now();
    if (now - lastUiAt.current < UI_THROTTLE_MS) return;
    lastUiAt.current = now;
    setProgress(p);
    if (p.preview) setPreview(p.preview);
  };

  const run = () => {
    if (running || matrix.length === 0) return;
    cancelled.current = false;
    lastUiAt.current = 0;
    setRunning(true);
    setStopping(false);
    setProgress(null);
    setPreview(null);
    setResults([]);
    setReport(null);
    setError(null);
    setCopied(false);
    void runSelfTest(config, {
      recordCapBytes: RECORD_CAP_BYTES_NATIVE,
      makeNative: () => createGridDecoder([1, 2, 3, 4, 6, 7, 8]),
      device: deviceLine(),
      onProgress,
      isCancelled: () => cancelled.current,
    })
      .then((r) => {
        setReport(r);
        setResults(r.tests);
      })
      .catch((e: unknown) => setError(errorMessage(e)))
      .finally(() => {
        setRunning(false);
        setStopping(false);
        setProgress(null);
        setPreview(null);
      });
  };

  const progressFraction = progress
    ? progress.phase === "recording"
      ? progress.framesPlanned > 0
        ? progress.framesRecorded / progress.framesPlanned
        : 0
      : progress.phase === "decoding"
        ? progress.symbolsNeeded > 0
          ? progress.symbolsReceived / progress.symbolsNeeded
          : progress.framesRecorded > 0
            ? progress.framesDecoded / progress.framesRecorded
            : 0
        : 1
    : 0;
  const progressLabel = progress
    ? progress.phase === "recording"
      ? `${progress.framesRecorded}/${progress.framesPlanned} frames recorded · recording ${formatBytes(progress.recordingBytes)} / ${formatBytes(progress.capBytes)}`
      : progress.phase === "decoding"
        ? `${progress.framesDecoded} frames decoded · ${progress.symbolsReceived}/${progress.symbolsNeeded || "?"} symbols · recording ${formatBytes(progress.recordingBytes)} / ${formatBytes(progress.capBytes)}`
        : `${progress.test.label} done`
    : "";
  const nativeRowsInReport = report?.tests.some((t) => (t.tier >= 1 && t.tier <= 4) || t.tier >= 6) ?? false;
  const runLabel = report ? "Run full benchmark again" : "Run full benchmark";
  const runControls = (place: "top" | "end") => {
    const testID = running ? (place === "top" ? "selftest-stop" : "selftest-stop-end") : place === "top" ? "selftest-run" : "selftest-run-end";
    return running ? (
      <Button
        title={stopping ? "Stopping…" : "Stop full benchmark"}
        tone="ghost"
        disabled={stopping}
        testID={testID}
        onPress={() => {
          cancelled.current = true;
          setStopping(true);
        }}
      />
    ) : (
      <Button title={runLabel} tone="primary" disabled={matrix.length === 0} testID={testID} onPress={run} />
    );
  };

  return (
    <Stack>
      <P>
        This phone alone, no camera: it generates each test stream, records the video it generates, then decodes the recording with the native decoder and reports per test.
      </P>
      <Notice>{SELFTEST_NOTE}</Notice>
      {runControls("top")}
      {!nativeFacetAvailable() ? (
        <Notice tone="danger">
          Native decoder unavailable on this build — grid and T4 rows will decode in JavaScript (slow), and the report will say so. Timings from such a run are not native timings.
        </Notice>
      ) : null}

      <Text style={{ fontFamily: fonts.display, fontSize: size.xl, color: color.text }}>Configuration</Text>
      <P tone="subtle">Tiers</P>
      {TIER_OPTIONS.map(({ tier, label, detail }) => (
        <Toggle
          key={tier}
          label={label}
          {...(detail ? { detail } : {})}
          value={tiers.includes(tier)}
          onChange={(v) => {
            if (running) return;
            setTiers((prev) => (v ? [...prev, tier] : prev.filter((t) => t !== tier)));
          }}
          testID={`selftest-tier-${tier}`}
        />
      ))}

      <P tone="subtle">FEC levels (grid and palette tiers)</P>
      {FEC_LEVELS.map((level) => (
        <Toggle
          key={level}
          label={`FEC-${level} · parity ${FEC_PARITY[level]}${level === 1 ? " (default)" : ""}`}
          detail="Each selected level adds a row per grid/palette tier (T1–T3, Mono/Quad/Octal)."
          value={fecLevels.includes(level)}
          onChange={(v) => {
            if (running) return;
            setFecLevels((prev) => (v ? [...prev, level] : prev.filter((l) => l !== level)));
          }}
          testID={`selftest-fec-${level}`}
        />
      ))}

      <P tone="subtle">Payload</P>
      <Segmented
        label="Payload"
        value={payload}
        onChange={(v) => {
          if (!running) setPayload(v);
        }}
        options={SELFTEST_PAYLOADS.map((b) => [String(b), formatBytes(b)] as const)}
      />
      <P tone="subtle">The payload applies to the grid tiers. T0 is capped at 32 KB, T4/T5 at 16 KB and Mono at 64 KB — the preview below shows the effective size of every row.</P>

      <Toggle
        label="Dual-code rows"
        detail="Adds one dual-code row per enabled grid/palette tier: two codes side by side in each recorded frame."
        value={dual}
        onChange={(v) => {
          if (!running) setDual(v);
        }}
        testID="selftest-dual"
      />
      <Toggle
        label="AprilTag v3 rows (experimental)"
        detail="Adds one AprilTag v3 row per enabled grid tier (T1–T3 only; AprilTag v3 cannot combine with palette/FEC v4), locked with the ported AprilTag tracker. Experimental; the sealed tracker stays the default."
        value={apriltag}
        onChange={(v) => {
          if (!running) setApriltag(v);
        }}
        testID="selftest-apriltag"
      />
      <Toggle
        label="LDA demod rows"
        detail="Adds one LDA-demod row per enabled grid/palette tier, decoded with the LDA demodulator instead of the sealed one."
        value={lda}
        onChange={(v) => {
          if (!running) setLda(v);
        }}
        testID="selftest-lda"
      />
      {running ? <P tone="subtle">Configuration is locked while the self-test runs.</P> : null}

      <Card>
        <P tone="default">{matrix.length === 1 ? "Will run 1 test" : `Will run ${matrix.length} tests`}</P>
        {matrix.length === 0 ? (
          <P tone="subtle">No tests selected — turn on at least one tier. The opt-in rows only add grid-tier tests, so they need T1, T2 or T3 on as well.</P>
        ) : (
          <View style={{ gap: 2 }}>
            {matrix.map((c, i) => (
              <Text key={c.id} style={{ fontFamily: fonts.mono, fontSize: 12, color: "#CFC4B8", lineHeight: 18 }}>
                {`${i + 1}. ${c.label}${c.cappedFrom !== null ? ` (capped from ${formatBytes(c.cappedFrom)})` : ""}`}
              </Text>
            ))}
          </View>
        )}
      </Card>

      {error ? <Notice tone="danger">{error}</Notice> : null}
      {runControls("end")}

      {running && progress ? (
        <Card>
          <P tone="default">{`Test ${progress.testIndex + 1}/${progress.totalTests} · ${progress.test.label} · ${progress.phase}`}</P>
          <Progress fraction={progressFraction} label={progressLabel} />
          {preview ? (
            reduceMotion ? (
              <P tone="subtle">Preview hidden: Reduce Motion is on, and the generated video is rapidly changing patterns.</P>
            ) : (
              <>
                <PreviewFrame image={preview} />
                <P tone="subtle">
                  {progress.phase === "recording"
                    ? "The generated video, as recorded. Preview updates about 10 times a second."
                    : "Last generated frame — the recording is now being decoded."}
                </P>
              </>
            )
          ) : null}
        </Card>
      ) : null}

      {results.length > 0 ? (
        <Card>
          <P tone="default">Results</P>
          {results.map((r) => (
            <View key={r.id} style={{ gap: 2 }} testID={`selftest-result-${r.id}`}>
              <P tone={r.outcome === "passed" ? "ok" : r.outcome === "failed" ? "danger" : "subtle"}>{`${r.outcome.toUpperCase()} · ${r.label}`}</P>
              <P tone="subtle" mono>
                {resultLine(r)}
              </P>
            </View>
          ))}
        </Card>
      ) : null}

      {report ? (
        <Card>
          <P tone={report.summary.failed > 0 ? "danger" : report.summary.passed === report.summary.total ? "ok" : "default"}>
            {`${report.summary.passed}/${report.summary.total} passed${report.summary.failed ? `, ${report.summary.failed} failed` : ""}${report.summary.skipped ? `, ${report.summary.skipped} skipped` : ""}${report.summary.cancelled ? `, ${report.summary.cancelled} cancelled` : ""} · ${(report.durationMs / 1000).toFixed(1)} s`}
          </P>
          {report.nativeAvailable ? (
            <P tone="subtle">Native decoder available and used for the grid/T4 rows.</P>
          ) : nativeRowsInReport ? (
            <Notice tone="danger">Native decoder was unavailable — grid/T4 rows decoded in JavaScript. These timings are not native timings.</Notice>
          ) : (
            <P tone="subtle">No native-decoder rows in this run: T0 and T5 decode in JavaScript by design.</P>
          )}
          <Text selectable style={{ fontFamily: fonts.mono, fontSize: 12, color: "#CFC4B8", lineHeight: 18 }}>
            {formatSelfTestReport(report)}
          </Text>
          <Row>
            <Button
              small
              title={copied ? "Copied" : "Copy report"}
              testID="selftest-copy"
              onPress={() => void Clipboard.setStringAsync(`${formatSelfTestReport(report)}\n\n${JSON.stringify(report)}`).then(() => setCopied(true))}
            />
            <Button small tone="ghost" title="Share" testID="selftest-share" onPress={() => void Share.share({ message: formatSelfTestReport(report) })} />
          </Row>
        </Card>
      ) : null}
    </Stack>
  );
}
