/**
 * Timing bench loopback runner (Phase 3a — the acceptance gate for Phases 1, 2 and 4).
 *
 * Runs the fixed Timing configs ({T1, T2, T3} × {1 MB, 10 MB}) through a simulated camera link and
 * reports lock rate, codeword success, efficiency, wall time, goodput and projected goodput at 10/15/20/30
 * fps, per tier × payload × channel — plus the three comparisons that judge the ported phases:
 *   - Phase 1b: `sealed` vs `lda` demod (completion and goodput, same channel and tier),
 *   - Phase 2: single vs dual-code (goodput and same-frame decode rate),
 *   - Phase 4: v2 + sealed tracker vs v3 + AprilTag tracking (completion and goodput, same tier/payload/
 *     channel/demod/dual; `--apriltag both`, off by default so the default gate is unchanged).
 *
 * The link is the phone pipeline, simulated: the sender renders frames, `CameraChannel` films them
 * (pose, blur, noise, glare, drops), and the wasm native grid decoder (`BenchmarkMeter.useNative`) decodes
 * them — the same decoder the phone ships (ADR-0023), with the JavaScript receiver assembling symbols and
 * the meter's gated JS fallback catching frames the native decoder misses. The demodulator setting is
 * applied to BOTH the native decoder and the JavaScript receiver (the app's Benchmark screen does the same;
 * see bench.tsx), so an `lda` run genuinely measures LDA. The clock is simulated — one display frame per
 * sender tick at the tier's hold — so CPU slowness never inflates goodput; `cpuMs` is reported separately.
 *
 *   pnpm bench:timing [--tiers 1,2,3] [--payloads 1,10] [--payloadBytes 16384]
 *     [--channels clean,posed,glare,corner,harsh] [--demods sealed,lda] [--dual single,dual,both]
 *     [--apriltag off,on,both] [--decoder native|js] [--seed 7] [--maxTicks 20000] [--out results.json] [--json]
 *
 * Simulation only: no real-phone measurement exists yet. A simulated goodput is a rehearsal of the
 * acceptance gate, not the gate itself — the real gate is the same configs filmed by two phones.
 *
 * Re-runs vary even at a fixed `--seed`: the stream is an HPKE-sealed envelope, and `prepareBroadcastStream`
 * (optical.ts) draws a fresh ephemeral keypair plus a random nonce, CEK, streamId and transferId per stream,
 * so the rendered symbols differ every run while the payload bytes stay the same. Borderline frames flip on
 * the exact symbol pattern — expect ±1–3 ticks at 1 MB, and an occasional verification flip at Harsh
 * (T2 harsh seed 7: 147 ticks UNVERIFIED once, 145 ticks verified on re-run). Treat a single run's tick
 * count as ±2 ticks and never as exact; a seeded-envelope option would make the gate reproducible, but
 * that is a product-code change and out of scope here.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  BenchmarkMeter,
  TIERS,
  composeDual,
  dwellFrames,
  formatTimingRun,
  loadNativeDecoder,
  measureElapsed,
  prepareBenchmarkStream,
  summarizeTimingRun,
  type DemodKind,
  type FacetSender,
  type GridFrameDecoder,
  type LdaMode,
  type Tier,
  type TimingChannelId,
  type TimingRunResult,
} from "../src/index";
import { cellSizeFor } from "../src/facet/render";
import { CameraChannel, type ChannelOptions } from "../test/facet/channel";

export const TIMING_WASM_PATH = resolve("wasm/sealed_facet.wasm");

/**
 * Fast-sim channel options per Timing preset. Calibrated against the physics sim's presets
 * (`optical-channel-sim.ts`): same five scenarios, same intent (clean < posed < glare/corner < harsh),
 * expressed in the loopback sim's knobs. Tauri's `mirror` (Harsh) is omitted in both sims — neither
 * camera model expresses a mirrored display — so Harsh uses the 211° rotation (≡ 31° past upside-down)
 * plus tilt, noise and glare. `tearRate` is 0: the demod-lda-ab probe established that tear handling is
 * orthogonal to the demod/dual questions, and torn captures would only add variance here.
 */
export function timingChannelOptions(id: TimingChannelId): Omit<ChannelOptions, "seed"> {
  switch (id) {
    case "clean":
      return { blurCells: 0.3, noise: 4, colorMix: 0.04, maxRotationDeg: 5, skew: 0.02, dropRate: 0.05, tearRate: 0, scale: [0.9, 1.0] };
    case "posed":
      return { blurCells: 0.35, noise: 5, colorMix: 0.06, maxRotationDeg: 33, skew: 0.08, dropRate: 0.1, tearRate: 0, scale: [0.8, 1.0] };
    case "glare":
      // Peak 0.95: a specular spot saturates the sensor at its centre. Peak 0.6 was measured as a no-op
      // at 1 MB (T1 glare identical to clean — lock 100%, 162 ticks) because a 60% wash only compresses
      // colour distance and RS corrects the rest; it does not discriminate. Same for corner/harsh below.
      return { blurCells: 0.3, noise: 5, colorMix: 0.05, maxRotationDeg: 8, skew: 0.02, dropRate: 0.05, tearRate: 0, scale: [0.9, 1.0], glare: { u: 0.6, v: 0.4, radius: 0.09, peak: 0.95 } };
    case "corner":
      return { blurCells: 0.3, noise: 5, colorMix: 0.05, maxRotationDeg: 15, skew: 0.02, dropRate: 0.05, tearRate: 0, scale: [0.9, 1.0], glare: { u: 0.02, v: 0.02, radius: 0.05, peak: 1.0 } };
    case "harsh":
      // Hard but inside the working zone: blur 0.4 + colourMix 0.08 + glare sat the native decoder past
      // the cliff at 16 KB (no completion in 120 ticks, JS fallback on nearly every tick), so this is
      // dialled back to blur 0.35 / noise 5 / colourMix 0.06 / drop 0.10. The demod-lda-ab probe's hard
      // channel (blur 0.45, noise 8, colourMix 0.12) fails both decoders outright and cannot discriminate.
      return { blurCells: 0.35, noise: 5, colorMix: 0.06, maxRotationDeg: 31, skew: 0.08, dropRate: 0.1, tearRate: 0, scale: [0.8, 1.0], glare: { u: 0.3, v: 0.7, radius: 0.07, peak: 0.85 } };
  }
}

/**
 * Render/capture geometry per tier. Chosen so the code stays above its pixels-per-cell floor at the
 * channel's worst pose (rotation shrinks the fitted code): single-code T1/T2 at 1280×960 (posed ≈ 4.5
 * px/cell), T3 at 1920×1440 (posed ≈ 5.4 px/cell). Dual-code pairs render at 650 px/code and film at
 * 2560×1920 for all tiers (T1/T2 posed ≈ 4.5 px/cell per code; T3 lands below its 5.0 floor there —
 * see timingGeometry — and says so in its reported px/cell). The achieved px/cell is reported per run,
 * so a run that fell below its floor says so instead of silently measuring a framing artefact.
 */
export function timingGeometry(tier: Tier, dual: boolean): { renderPx: number; capW: number; capH: number } {
  if (dual) {
    // One geometry for all tiers: T3 dual was first tried at 820 px/code on a 3600×2700 sensor (chosen to
    // hold px/cell at the T3 floor) and decoded ZERO frames in 107 captures (lock 0%, zeroTileStreak 66)
    // — the 152-grid pair at that size is outside the detector's working zone (dual.test.ts notes a
    // pre-existing detector scale limit around unit ≥ ~11). 650 px/code on 2560×1920 is the geometry the
    // T1/T2 dual runs complete at (px/cell ≈ 4.8); T3 dual is measured there instead, and the 820 px
    // failure is reported as a finding, not hidden. A T3 dual run at 650 px/code lands below the T3
    // 5.0 px/cell floor, so its px/cell is reported and the run is read as a detector-geometry datapoint.
    return { renderPx: 650, capW: 2560, capH: 1920 };
  }
  return tier === 3 ? { renderPx: 1000, capW: 1920, capH: 1440 } : { renderPx: 1000, capW: 1280, capH: 960 };
}

export interface TimingLoopbackOptions {
  tier: Tier;
  payloadBytes: number;
  demod?: DemodKind;
  ldaMode?: LdaMode;
  dual?: boolean;
  /** Phase 4: v3 AprilTag corners + tag tracker (default false = v2 + sealed tracker). */
  apriltag?: boolean;
  channel?: TimingChannelId;
  seed?: number;
  /** "native" (wasm decoder, the phone pipeline) or "js" (JavaScript fallback path only). */
  decoder?: "native" | "js";
  /** Hard cap on sender ticks (safety; the dwell rule normally stops the run first). */
  maxTicks?: number;
}

export type TimedRunResult = TimingRunResult & { cpuMs: number };

export async function runTimingLoopback(o: TimingLoopbackOptions): Promise<TimedRunResult> {
  const tier = o.tier;
  const payloadBytes = o.payloadBytes;
  const demod = o.demod ?? "sealed";
  const ldaMode = o.ldaMode ?? "priors";
  const dual = o.dual ?? false;
  const apriltag = o.apriltag ?? false;
  const channelId = o.channel ?? "clean";
  const seed = o.seed ?? 7;
  const decoderKind = o.decoder ?? "native";
  const spec = TIERS[tier];
  const geo = timingGeometry(tier, dual);
  const codesPerTick = dual ? 2 : 1;
  const perFrame = spec.symbolSize * codesPerTick;
  const maxTicks = o.maxTicks ?? Math.ceil(dwellFrames(payloadBytes + 160, perFrame) / codesPerTick) * 2;

  // Simulated clock: one display frame per sender tick at the tier's hold (60 Hz display).
  const tickMs = (spec.holdRefreshes60 * 1000) / 60;
  let simMs = 1000;
  const clock = { now: () => simMs, tick: () => { simMs += tickMs; } };

  const meter = new BenchmarkMeter({ now: clock.now, demod, ldaMode, apriltag });
  let native: GridFrameDecoder | null = null;
  if (decoderKind === "native") {
    if (!existsSync(TIMING_WASM_PATH)) {
      throw new Error(`native decoder requested but ${TIMING_WASM_PATH} is missing — run "pnpm build" (tools/build-facet-wasm.sh) first`);
    }
    const factory = await loadNativeDecoder(readFileSync(TIMING_WASM_PATH));
    native = factory.create([1, 2, 3]);
    meter.useNative(native);
    // The constructor set the JavaScript receiver's demod; this propagates it to the native decoder too
    // (the Rust decoder's LDA is priors-only, so `features` mode stays JavaScript-only there).
    meter.setDemod(demod, ldaMode);
    // Same for the AprilTag experiment (ABI 4): the native decoder's tag tracker follows the meter.
    meter.setApriltag(apriltag);
  }

  try {
    const { sender } = await prepareBenchmarkStream({ size: payloadBytes, tier, seed, apriltag });
    // Grid tiers return a FacetSender; dual-code needs its nextDual().
    const facetSender = sender as FacetSender;
    if (dual && typeof facetSender.nextDual !== "function") throw new Error("dual-code needs a FacetSender (grid tier) stream");
    const channel = new CameraChannel({ seed: seed * 31 + tier, width: geo.capW, height: geo.capH, ...timingChannelOptions(channelId) });
    const cellPx = cellSizeFor(geo.renderPx, spec.grid);
    const cpu0 = performance.now();
    let ticks = 0;
    while (ticks < maxTicks && !meter.complete) {
      ticks++;
      let image;
      if (dual) {
        const [a, b] = facetSender.nextDual();
        image = composeDual(sender.render(a, geo.renderPx), sender.render(b, geo.renderPx), "x");
      } else {
        image = sender.render(sender.next(), geo.renderPx);
      }
      if (!channel.delivered()) {
        clock.tick();
        continue;
      }
      const cap = channel.capture(image, cellPx);
      meter.pushImage(cap.image);
      clock.tick();
    }
    await meter.finished();
    const cpuMs = Math.round(performance.now() - cpu0);
    const report = meter.report();
    const summary = meter.metricsSummary();
    const lockedCaptures = summary?.lockedPushes ?? 0;
    const wallMs = measureElapsed(report.elapsedMs, lockedCaptures, spec.holdRefreshes60);
    return {
      ...summarizeTimingRun({
        tier: tier as 1 | 2 | 3,
        payloadBytes,
        demod,
        ldaMode,
        dual,
        apriltag,
        channel: channelId,
        captures: report.inputs,
        lockedCaptures,
        ticksShown: ticks,
        codesPerTick,
        framesSeen: report.framesSeen ?? 0,
        framesDecoded: report.validFrames,
        symbolsReceived: report.symbolsReceived,
        symbolsNeeded: report.symbolsNeeded,
        wallMs,
        completed: meter.complete,
        verified: report.verified === true,
        metrics: summary,
      }),
      cpuMs,
    };
  } finally {
    native?.dispose();
  }
}

// ---------------------------------------------------------------- CLI

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? (process.argv[i + 1] as string) : fallback;
}

const hasFlag = (name: string): boolean => process.argv.includes(`--${name}`);

function parseList<T>(name: string, fallback: T[], parse: (s: string) => T): T[] {
  const raw = arg(name, "");
  if (!raw) return fallback;
  return raw.split(",").map((s) => parse(s.trim()));
}

interface GateVerdict {
  label: string;
  a: TimingRunResult;
  b: TimingRunResult;
  text: string;
}

function phase1bVerdicts(results: TimingRunResult[]): GateVerdict[] {
  const out: GateVerdict[] = [];
  const key = (r: TimingRunResult) => `${r.tier}|${r.payloadBytes}|${r.channel}|${r.dual}`;
  const byKey = new Map<string, TimingRunResult>();
  for (const r of results) byKey.set(`${key(r)}|${r.demod}`, r);
  for (const r of results) {
    if (r.demod !== "sealed") continue;
    const lda = byKey.get(`${key(r)}|lda`);
    if (!lda) continue;
    const label = `T${r.tier} ${(r.payloadBytes / (1024 * 1024)).toFixed(0)} MB ${r.channel} ${r.dual ? "dual" : "single"}`;
    const gp = (x: TimingRunResult) => (x.goodput / 1024).toFixed(1);
    let text: string;
    if (r.completed && lda.completed) {
      const ratio = lda.goodput / Math.max(1, r.goodput);
      text = `both complete: LDA ${gp(lda)} vs sealed ${gp(r)} KB/s (${ratio.toFixed(2)}×)`;
    } else if (!r.completed && lda.completed) {
      text = `LDA COMPLETES where sealed does not (${lda.symbolsReceived}/${lda.symbolsNeeded} vs ${r.symbolsReceived}/${r.symbolsNeeded} symbols)`;
    } else if (r.completed && !lda.completed) {
      text = `LDA REGRESSES: sealed completes, LDA does not (${lda.symbolsReceived}/${lda.symbolsNeeded} symbols)`;
    } else {
      text = `neither completes (sealed ${r.symbolsReceived}/${r.symbolsNeeded}, LDA ${lda.symbolsReceived}/${lda.symbolsNeeded} symbols)`;
    }
    out.push({ label, a: r, b: lda, text });
  }
  return out;
}

function phase2Verdicts(results: TimingRunResult[]): GateVerdict[] {
  const out: GateVerdict[] = [];
  const key = (r: TimingRunResult) => `${r.tier}|${r.payloadBytes}|${r.channel}|${r.demod}`;
  const byKey = new Map<string, TimingRunResult>();
  for (const r of results) byKey.set(`${key(r)}|${r.dual ? "dual" : "single"}`, r);
  for (const r of results) {
    if (r.dual) continue;
    const dual = byKey.get(`${key(r)}|dual`);
    if (!dual) continue;
    const label = `T${r.tier} ${(r.payloadBytes / (1024 * 1024)).toFixed(0)} MB ${r.channel} ${r.demod}`;
    const gp = (x: TimingRunResult) => (x.goodput / 1024).toFixed(1);
    let text: string;
    if (r.completed && dual.completed) {
      const ratio = dual.goodput / Math.max(1, r.goodput);
      text = `both complete: dual ${gp(dual)} vs single ${gp(r)} KB/s (${ratio.toFixed(2)}×), same-frame ${((dual.sameFrameDecodeRate ?? 0) * 100).toFixed(0)}%`;
    } else if (!r.completed && dual.completed) {
      text = `dual COMPLETES where single does not, same-frame ${((dual.sameFrameDecodeRate ?? 0) * 100).toFixed(0)}%`;
    } else if (r.completed && !dual.completed) {
      text = `dual REGRESSES: single completes, dual does not (${dual.symbolsReceived}/${dual.symbolsNeeded} symbols, same-frame ${((dual.sameFrameDecodeRate ?? 0) * 100).toFixed(0)}%)`;
    } else {
      text = `neither completes (single ${r.symbolsReceived}/${r.symbolsNeeded}, dual ${dual.symbolsReceived}/${dual.symbolsNeeded} symbols)`;
    }
    out.push({ label, a: r, b: dual, text });
  }
  return out;
}

function phase4Verdicts(results: TimingRunResult[]): GateVerdict[] {
  const out: GateVerdict[] = [];
  const key = (r: TimingRunResult) => `${r.tier}|${r.payloadBytes}|${r.channel}|${r.demod}|${r.dual ? "dual" : "single"}`;
  const byKey = new Map<string, TimingRunResult>();
  for (const r of results) byKey.set(`${key(r)}|${r.apriltag ? "apriltag" : "v2"}`, r);
  for (const r of results) {
    if (r.apriltag) continue;
    const tag = byKey.get(`${key(r)}|apriltag`);
    if (!tag) continue;
    const label = `T${r.tier} ${(r.payloadBytes / (1024 * 1024)).toFixed(0)} MB ${r.channel} ${r.demod} ${r.dual ? "dual" : "single"}`;
    const gp = (x: TimingRunResult) => (x.goodput / 1024).toFixed(1);
    let text: string;
    if (r.completed && tag.completed) {
      const ratio = tag.goodput / Math.max(1, r.goodput);
      text = `both complete: v3+AprilTag ${gp(tag)} vs v2+sealed ${gp(r)} KB/s (${ratio.toFixed(2)}×)`;
    } else if (!r.completed && tag.completed) {
      text = `v3+AprilTag COMPLETES where v2 does not (${tag.symbolsReceived}/${tag.symbolsNeeded} vs ${r.symbolsReceived}/${r.symbolsNeeded} symbols)`;
    } else if (r.completed && !tag.completed) {
      text = `v3+AprilTag REGRESSES: v2 completes, v3 does not (${tag.symbolsReceived}/${tag.symbolsNeeded} symbols)`;
    } else {
      text = `neither completes (v2 ${r.symbolsReceived}/${r.symbolsNeeded}, v3 ${tag.symbolsReceived}/${tag.symbolsNeeded} symbols)`;
    }
    out.push({ label, a: r, b: tag, text });
  }
  return out;
}

async function runGate(): Promise<void> {
  const tiers = parseList("tiers", [1, 2, 3] as Tier[], Number) as Tier[];
  const payloads = parseList("payloads", [1, 10], Number).map((mb) => Math.round(mb * 1024 * 1024));
  const payloadBytesArg = Number(arg("payloadBytes", "0"));
  const sizes = payloadBytesArg > 0 ? [payloadBytesArg] : payloads;
  const channels = parseList("channels", ["clean", "posed", "glare", "corner", "harsh"] as TimingChannelId[], (s) => s as TimingChannelId);
  const demods = parseList("demods", ["sealed", "lda"] as DemodKind[], (s) => s as DemodKind);
  const dualArg = arg("dual", "both");
  const duals = dualArg === "both" ? [false, true] : dualArg === "dual" ? [true] : [false];
  const apriltagArg = arg("apriltag", "off");
  const apriltags = apriltagArg === "both" ? [false, true] : apriltagArg === "on" ? [true] : [false];
  const decoder = arg("decoder", "native") as "native" | "js";
  const seed = Number(arg("seed", "7"));
  const maxTicks = Number(arg("maxTicks", "0")) || undefined;
  const json = hasFlag("json");
  const outFile = arg("out", "");

  const runs: TimingLoopbackOptions[] = [];
  for (const tier of tiers) {
    for (const payloadBytes of sizes) {
      for (const channel of channels) {
        for (const demod of demods) {
          for (const dual of duals) {
            for (const apriltag of apriltags) {
              runs.push({ tier, payloadBytes, demod, dual, apriltag, channel, seed, decoder, maxTicks });
            }
          }
        }
      }
    }
  }

  if (!json) process.stderr.write(`Timing bench: ${runs.length} runs (tiers ${tiers.join(",")}, payloads ${sizes.map((s) => `${(s / 1048576).toFixed(s < 1048576 ? 2 : 0)} MB`).join(",")}, channels ${channels.join(",")}, demods ${demods.join(",")}, dual ${dualArg}, apriltag ${apriltagArg}, decoder ${decoder})…\n`);
  const results: TimedRunResult[] = [];
  // Write the --out file after every run, not just at the end: a long gate slice may be cut short by a
  // timeout, and the completed runs are still the gate's data.
  const writeOut = (partial: boolean): void => {
    if (!outFile) return;
    writeFileSync(outFile, `${JSON.stringify({ decoder, runs: results.length, total: runs.length, partial, timestamp: new Date().toISOString(), results }, null, 2)}\n`, "utf8");
  };
  for (const [i, run] of runs.entries()) {
    const r = await runTimingLoopback(run);
    results.push(r);
    writeOut(true);
    if (!json) {
      process.stderr.write(`[${i + 1}/${runs.length}] `);
      console.log(formatTimingRun(r));
      console.log(`  cpu ${Math.round(r.cpuMs / 1000)} s · decoder ${decoder}`);
    }
  }

  if (json) {
    console.log(JSON.stringify({ decoder, runs: results.length, timestamp: new Date().toISOString(), results }, null, 2));
  } else {
    console.log("\n— Phase 1b verdict (sealed vs LDA, same tier/payload/channel) —");
    for (const v of phase1bVerdicts(results)) console.log(`  ${v.label}: ${v.text}`);
    console.log("\n— Phase 2 verdict (single vs dual-code, same tier/payload/channel) —");
    for (const v of phase2Verdicts(results)) console.log(`  ${v.label}: ${v.text}`);
    const p4 = phase4Verdicts(results);
    if (p4.length > 0) {
      console.log("\n— Phase 4 verdict (v2+sealed vs v3+AprilTag, same tier/payload/channel/demod/dual) —");
      for (const v of p4) console.log(`  ${v.label}: ${v.text}`);
    }
    const completed = results.filter((r) => r.completed && r.verified).length;
    console.log(`\n${completed}/${results.length} runs completed and verified. Simulation only — no real-phone measurement exists yet.`);
  }
  if (outFile) {
    writeOut(false);
    if (!json) console.log(`Results written to ${outFile}`);
  }
}

const isMain =
  typeof process !== "undefined" &&
  Boolean(
    process.argv[1] &&
      (process.argv[1].endsWith("timing-bench.mjs") ||
        process.argv[1].endsWith("timing-bench.ts") ||
        process.argv[1].endsWith("timing-bench")),
  );

if (isMain) {
  void runGate();
}
