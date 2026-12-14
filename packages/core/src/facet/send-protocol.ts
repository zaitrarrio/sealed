/**
 * Send-protocol matrix, calibration ranking, and the rehearsal used to test that ranking.
 *
 * Every configuration the self-test matrix can send — each tier, and each FEC level on a grid or
 * palette tier — is one protocol. Dual-code, AprilTag, and LDA stay in the lab: they do not change
 * the everyday sender. A calibration films this list for 20 seconds. The ranking is expected
 * goodput (bytes per second times the fraction of frames that decoded). Open screen sends use the
 * top of that ranking unless the user pins a protocol.
 *
 * `observeCalibration` and `simulateTransfer` are a rehearsal, not a camera measurement. They share
 * a condition model (light, glare, blur, distance, pose, capture rate) so a test can rank protocols
 * from a pretend 20-second filming and then run an independent erasure-channel transfer to see
 * whether that ranking actually finishes faster.
 */
import { expandSelfTestMatrix } from "./selftest";
import { TIERS, TIER_REQUIREMENTS, isPaletteTier, symbolSizeFor } from "./tiers";
import type { FecLevel, Tier } from "./types";

export const CALIBRATION_DURATION_MS = 20_000;

const TIER_NAME: Record<Tier, string> = {
  0: "QR",
  1: "T1 colour grid",
  2: "T2 colour grid",
  3: "T3 colour grid",
  4: "T4 patch",
  5: "T5 learned",
  6: "Mono",
  7: "Quad",
  8: "Octal",
};

export interface SendProtocol {
  readonly id: string;
  readonly tier: Tier;
  readonly fecLevel: FecLevel;
  readonly label: string;
  /** Payload bytes per second when every frame decodes, at this tier's data rate. */
  readonly nominalBps: number;
}

export interface ProtocolObservation {
  readonly id: string;
  readonly shown: number;
  readonly decoded: number;
}

export interface RankedProtocol {
  readonly id: string;
  /** Fraction of calibration frames that decoded. 0–1. */
  readonly decodeRate: number;
  /** nominalBps × decodeRate. Higher is a faster send under this filming. */
  readonly reliableBps: number;
}

/** Best protocol first. Stored on the device. */
export interface ProtocolRanking {
  readonly at: number;
  readonly durationMs: number;
  readonly order: readonly RankedProtocol[];
}

export interface CalibrationSlot {
  readonly protocol: SendProtocol;
  readonly startMs: number;
  readonly endMs: number;
  readonly frames: number;
}

let matrixCache: readonly SendProtocol[] | null = null;

function protocolLabel(tier: Tier, fecLevel: FecLevel): string {
  const grid = tier === 1 || tier === 2 || tier === 3 || isPaletteTier(tier);
  return grid ? `${TIER_NAME[tier]} · FEC-${fecLevel}` : TIER_NAME[tier];
}

/** One row per send configuration: all tiers, and FEC 0/1/2 wherever the tier has inner FEC. */
export function sendProtocolMatrix(): readonly SendProtocol[] {
  if (matrixCache) return matrixCache;
  const rows = expandSelfTestMatrix({
    tiers: [0, 1, 2, 3, 4, 5, 6, 7, 8],
    payloadBytes: 16 * 1024,
    fecLevels: [0, 1, 2],
    dual: false,
    apriltag: false,
    lda: false,
  });
  matrixCache = rows.map((row) => ({
    id: row.id,
    tier: row.tier,
    fecLevel: row.fecLevel,
    label: protocolLabel(row.tier, row.fecLevel),
    nominalBps: symbolSizeFor(row.tier, row.fecLevel) * TIERS[row.tier].dataFps,
  }));
  return matrixCache;
}

export function sendProtocolById(id: string): SendProtocol | undefined {
  return sendProtocolMatrix().find((p) => p.id === id);
}

/** T1 at FEC-1: the open-screen default before a calibration exists. */
export function defaultSendProtocol(): SendProtocol {
  const protocol = sendProtocolById("t1-fec1");
  if (!protocol) throw new Error("send protocol matrix is missing t1-fec1");
  return protocol;
}

export function formatSendRate(bps: number): string {
  if (!Number.isFinite(bps) || bps <= 0) return "0 KB/s";
  if (bps >= 1024) {
    const kb = bps / 1024;
    return `${kb >= 10 ? kb.toFixed(0) : kb.toFixed(1)} KB/s`;
  }
  return `${Math.round(bps)} B/s`;
}

export function describeSendProtocol(protocol: SendProtocol): string {
  return `${protocol.label} · ${formatSendRate(protocol.nominalBps)}`;
}

/** Equal time for every protocol, so a 20-second video samples the whole matrix. */
export function calibrationSchedule(durationMs = CALIBRATION_DURATION_MS): CalibrationSlot[] {
  const protocols = sendProtocolMatrix();
  const slice = durationMs / protocols.length;
  return protocols.map((protocol, i) => {
    const startMs = Math.round(i * slice);
    const endMs = i === protocols.length - 1 ? durationMs : Math.round((i + 1) * slice);
    const frames = Math.max(1, Math.round(((endMs - startMs) / 1000) * TIERS[protocol.tier].dataFps));
    return { protocol, startMs, endMs, frames };
  });
}

function clamp01(n: number): number {
  if (n <= 0) return 0;
  if (n >= 1) return 1;
  return n;
}

/** Full credit at the tier's floor, a short step just under it, then a steep fall. */
function ratioKeep(ratio: number): number {
  if (ratio >= 1) return 0.98;
  if (ratio >= 0.9) return 0.7 + ((ratio - 0.9) / 0.1) * 0.28;
  return ratio ** 4 * 0.4;
}

/** How hard a tier is to capture: spec floors for grids, and the same idea for QR and the patch modems. */
function captureFloor(tier: Tier): { minCaptureFps: number; minPixelsPerCell: number } {
  if (tier === 1 || tier === 2 || tier === 3 || isPaletteTier(tier)) return TIER_REQUIREMENTS[tier];
  if (tier === 0) return { minCaptureFps: 15, minPixelsPerCell: 2.2 };
  return { minCaptureFps: 24, minPixelsPerCell: 3.2 };
}

/**
 * Chance one displayed frame of this protocol decodes under a filming condition.
 * A ratio under the tier's floor falls off with the square, so a 30 fps camera does not
 * pretend to keep a 110 fps grid. Extra FEC pulls a marginal frame back up; it cannot
 * save a frame the camera never resolved.
 */
export function decodeProbability(protocol: SendProtocol, condition: CalibrationCondition): number {
  const spec = TIERS[protocol.tier];
  const floor = captureFloor(protocol.tier);
  const fpsKeep = ratioKeep(condition.captureFps / floor.minCaptureFps);
  const pxKeep = ratioKeep(condition.pixelsPerCell / floor.minPixelsPerCell);
  // More colours need more separation. Glare and backlight close that gap; QR barely notices.
  const colourWash = condition.colourStress * (spec.colorBits === 0 ? 0.22 : 0.7 + 0.28 * spec.colorBits);
  const colourKeep = clamp01(1 - colourWash);
  const blurKeep = condition.blurCells <= 0.3 ? 1 : clamp01(1 - (condition.blurCells - 0.3) * (0.65 + 0.2 * spec.colorBits));
  const raw = fpsKeep * pxKeep * colourKeep * blurKeep * (1 - clamp01(condition.drop));
  // FEC repairs a frame the camera almost resolved. It does not invent a frame that was blurred away.
  if (spec.rsN === 0 || raw < 0.28) return clamp01(raw);
  const recover = protocol.fecLevel === 2 ? 0.5 : protocol.fecLevel === 1 ? 0.32 : 0.1;
  return clamp01(raw + (1 - raw) * recover * clamp01(raw / 0.4));
}

export type CalibrationLighting = "dim" | "indoor" | "bright" | "glare" | "backlit";
export type CalibrationOrientation = "straight" | "tilted" | "sideways" | "far" | "close";

export interface CalibrationCondition {
  readonly id: string;
  readonly label: string;
  readonly lighting: CalibrationLighting;
  readonly orientation: CalibrationOrientation;
  /** Camera frames per second while filming the screen. */
  readonly captureFps: number;
  /** 0 colours stay separate, 1 they wash together. */
  readonly colourStress: number;
  /** Blur in code cells. */
  readonly blurCells: number;
  /** Pixels across one code cell at this distance and angle. */
  readonly pixelsPerCell: number;
  /** Extra frames lost to motion. 0–1. */
  readonly drop: number;
}

/**
 * Filming conditions for the rehearsal: several lights and several ways of holding the phone.
 * Numbers follow the same intent as the timing-bench presets (clean is easier than glare, a
 * tilted phone loses frames) plus capture rate and pixels per cell, which decide the tier.
 */
export const CALIBRATION_CONDITIONS: readonly CalibrationCondition[] = [
  { id: "bright-close", label: "Bright, close, phone held straight", lighting: "bright", orientation: "close", captureFps: 120, colourStress: 0.04, blurCells: 0.22, pixelsPerCell: 7, drop: 0.02 },
  { id: "bright-straight", label: "Bright room, straight on", lighting: "bright", orientation: "straight", captureFps: 30, colourStress: 0.08, blurCells: 0.3, pixelsPerCell: 5.2, drop: 0.03 },
  { id: "indoor-straight", label: "Indoor light, straight on", lighting: "indoor", orientation: "straight", captureFps: 30, colourStress: 0.14, blurCells: 0.34, pixelsPerCell: 4.7, drop: 0.04 },
  { id: "indoor-tilted", label: "Indoor light, tilted", lighting: "indoor", orientation: "tilted", captureFps: 30, colourStress: 0.18, blurCells: 0.42, pixelsPerCell: 4.1, drop: 0.1 },
  { id: "indoor-sideways", label: "Indoor light, from the side", lighting: "indoor", orientation: "sideways", captureFps: 30, colourStress: 0.22, blurCells: 0.48, pixelsPerCell: 3.5, drop: 0.18 },
  { id: "indoor-far", label: "Indoor light, across the room", lighting: "indoor", orientation: "far", captureFps: 30, colourStress: 0.16, blurCells: 0.55, pixelsPerCell: 2.8, drop: 0.08 },
  { id: "dim-straight", label: "Dim room, straight on", lighting: "dim", orientation: "straight", captureFps: 24, colourStress: 0.38, blurCells: 0.45, pixelsPerCell: 4.0, drop: 0.08 },
  { id: "dim-far", label: "Dim room, far away", lighting: "dim", orientation: "far", captureFps: 24, colourStress: 0.48, blurCells: 0.62, pixelsPerCell: 2.4, drop: 0.14 },
  { id: "glare-straight", label: "Glare on the screen, straight on", lighting: "glare", orientation: "straight", captureFps: 30, colourStress: 0.78, blurCells: 0.36, pixelsPerCell: 4.8, drop: 0.06 },
  { id: "glare-tilted", label: "Glare, phone tilted", lighting: "glare", orientation: "tilted", captureFps: 30, colourStress: 0.84, blurCells: 0.5, pixelsPerCell: 3.8, drop: 0.16 },
  { id: "backlit-straight", label: "Screen against a bright window", lighting: "backlit", orientation: "straight", captureFps: 30, colourStress: 0.5, blurCells: 0.4, pixelsPerCell: 4.4, drop: 0.07 },
  { id: "backlit-sideways", label: "Backlit, from the side", lighting: "backlit", orientation: "sideways", captureFps: 24, colourStress: 0.58, blurCells: 0.55, pixelsPerCell: 3.2, drop: 0.2 },
];

/** What a 20-second filming of the calibration codes would count under this condition. */
export function observeCalibration(condition: CalibrationCondition, durationMs = CALIBRATION_DURATION_MS): ProtocolObservation[] {
  return calibrationSchedule(durationMs).map((slot) => {
    const decoded = Math.round(slot.frames * decodeProbability(slot.protocol, condition));
    return { id: slot.protocol.id, shown: slot.frames, decoded: Math.min(slot.frames, decoded) };
  });
}

/** A protocol has to land at least half its calibration frames before it is a candidate to send. */
const USABLE_DECODE_RATE = 0.5;

function compareRank(a: RankedProtocol, b: RankedProtocol): number {
  const aOk = a.decodeRate >= USABLE_DECODE_RATE ? 1 : 0;
  const bOk = b.decodeRate >= USABLE_DECODE_RATE ? 1 : 0;
  if (aOk !== bOk) return bOk - aOk;
  if (b.reliableBps !== a.reliableBps) return b.reliableBps - a.reliableBps;
  if (b.decodeRate !== a.decodeRate) return b.decodeRate - a.decodeRate;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** Rank every matrix protocol. `usable` is false when the video contained no decoded frame. */
export function rankFromObservations(observations: readonly ProtocolObservation[], at = Date.now()): { ranking: ProtocolRanking; usable: boolean } {
  const byId = new Map(observations.map((o) => [o.id, o]));
  const order = sendProtocolMatrix().map((protocol) => {
    const seen = byId.get(protocol.id);
    const shown = seen?.shown ?? 0;
    const decoded = shown > 0 ? Math.max(0, Math.min(shown, seen?.decoded ?? 0)) : 0;
    const decodeRate = shown > 0 ? decoded / shown : 0;
    return { id: protocol.id, decodeRate, reliableBps: protocol.nominalBps * decodeRate };
  });
  order.sort(compareRank);
  return {
    ranking: { at, durationMs: CALIBRATION_DURATION_MS, order },
    usable: order.some((row) => row.decodeRate > 0),
  };
}

export function protocolRankingSetting(value: unknown): ProtocolRanking | undefined {
  if (!value || typeof value !== "object") return undefined;
  const o = value as { at?: unknown; durationMs?: unknown; order?: unknown };
  if (!Array.isArray(o.order) || typeof o.at !== "number") return undefined;
  const order: RankedProtocol[] = [];
  for (const row of o.order) {
    if (!row || typeof row !== "object") return undefined;
    const r = row as { id?: unknown; decodeRate?: unknown; reliableBps?: unknown };
    if (typeof r.id !== "string" || !sendProtocolById(r.id)) return undefined;
    if (typeof r.decodeRate !== "number" || typeof r.reliableBps !== "number") return undefined;
    order.push({ id: r.id, decodeRate: r.decodeRate, reliableBps: r.reliableBps });
  }
  if (order.length === 0) return undefined;
  return { at: o.at, durationMs: typeof o.durationMs === "number" ? o.durationMs : CALIBRATION_DURATION_MS, order };
}

/**
 * T4 and T5 use their own modems. An open send's descriptor does not fit those frames, so a file
 * send cannot use them. Calibration still shows their codes and can rank them.
 */
export function carriesOpenSend(protocol: SendProtocol): boolean {
  return protocol.tier !== 4 && protocol.tier !== 5;
}

/** Pinned protocol, else the best calibrated protocol that can carry an open send, else T1 at FEC-1. */
export function resolveSendProtocol(choice?: { sendProtocolId?: string | null; protocolRanking?: unknown }): SendProtocol {
  if (typeof choice?.sendProtocolId === "string" && choice.sendProtocolId) {
    const pinned = sendProtocolById(choice.sendProtocolId);
    if (pinned) return pinned;
  }
  const ranking = protocolRankingSetting(choice?.protocolRanking);
  for (const row of ranking?.order ?? []) {
    const protocol = sendProtocolById(row.id);
    if (protocol && carriesOpenSend(protocol)) return protocol;
  }
  return defaultSendProtocol();
}

function rankingOrNeutral(ranking: ProtocolRanking | undefined, at: number): ProtocolRanking {
  const parsed = protocolRankingSetting(ranking);
  if (parsed && parsed.order.length === sendProtocolMatrix().length) return parsed;
  const { ranking: neutral } = rankFromObservations(
    sendProtocolMatrix().map((protocol) => ({ id: protocol.id, shown: 1, decoded: 1 })),
    at,
  );
  return neutral;
}

/**
 * Receiver feedback during a send. "working" moves this protocol to the front, ahead of a
 * faster configuration that looked good in an older filming. "failing" marks it slow so the
 * next cycle leaves it.
 */
export function applyReceiverFeedback(ranking: ProtocolRanking | undefined, id: string, verdict: "working" | "failing", at = Date.now()): ProtocolRanking {
  const protocol = sendProtocolById(id);
  const base = rankingOrNeutral(ranking, at);
  if (!protocol) return { ...base, at };
  const best = base.order.reduce((max, row) => Math.max(max, row.reliableBps), 0);
  const order = base.order.map((row) => ({ ...row }));
  const row = order.find((r) => r.id === id);
  if (!row) return { ...base, at };
  if (verdict === "working") {
    row.decodeRate = Math.max(row.decodeRate, 0.9);
    row.reliableBps = Math.max(row.reliableBps, best + 1, protocol.nominalBps * 0.9);
  } else {
    row.decodeRate = Math.min(row.decodeRate, 0.2);
    row.reliableBps = protocol.nominalBps * row.decodeRate * row.decodeRate;
  }
  order.sort(compareRank);
  return { at, durationMs: base.durationMs, order };
}

/** Next open-send protocol in the ranking (or fastest-first when nothing is calibrated). Wraps. */
export function cycleSendProtocol(currentId: string | undefined, ranking?: ProtocolRanking): SendProtocol {
  const parsed = protocolRankingSetting(ranking);
  const ranked = parsed ? parsed.order.map((row) => row.id) : sendProtocolMatrix().slice().sort((a, b) => b.nominalBps - a.nominalBps || (a.id < b.id ? -1 : 1)).map((p) => p.id);
  const order = ranked.filter((id) => {
    const protocol = sendProtocolById(id);
    return protocol ? carriesOpenSend(protocol) : false;
  });
  const index = currentId ? order.indexOf(currentId) : -1;
  const nextId = order[(index + 1) % order.length] ?? order[0];
  return sendProtocolById(nextId ?? "") ?? defaultSendProtocol();
}

export interface TransferSimResult {
  readonly id: string;
  readonly completed: boolean;
  readonly elapsedMs: number;
  readonly goodputBps: number;
  readonly framesSent: number;
  readonly framesDecoded: number;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Erasure-channel send of `payloadBytes`. Each frame arrives with `decodeProbability`, and a miss
 * makes the next frame more likely to miss (the phone is still moving). Two frames have to land
 * before payload symbols count, standing in for the descriptor. This is not the pixel decoder.
 */
export function simulateTransfer(protocol: SendProtocol, condition: CalibrationCondition, payloadBytes: number, seed = 1): TransferSimResult {
  const p = decodeProbability(protocol, condition);
  const spec = TIERS[protocol.tier];
  const symbol = symbolSizeFor(protocol.tier, protocol.fecLevel);
  const symbolsNeeded = Math.max(1, Math.ceil((payloadBytes + 512) / symbol));
  const preambleNeeded = 2;
  const frameMs = 1000 / spec.dataFps;
  const maxFrames = Math.min(12_000, Math.ceil((symbolsNeeded + preambleNeeded) / Math.max(p, 0.05)) + 80);
  const rng = mulberry32((seed + protocol.tier * 17 + protocol.fecLevel * 3 + Math.round(condition.captureFps)) >>> 0);
  let frames = 0;
  let decoded = 0;
  let preamble = 0;
  let symbols = 0;
  let streak = 0;
  while (frames < maxFrames && symbols < symbolsNeeded) {
    frames++;
    const ok = rng() < p * (streak > 0 ? 1 - condition.drop : 1);
    if (!ok) {
      streak++;
      continue;
    }
    streak = 0;
    decoded++;
    if (preamble < preambleNeeded) preamble++;
    else symbols++;
  }
  const completed = symbols >= symbolsNeeded;
  const elapsedMs = frames * frameMs;
  return {
    id: protocol.id,
    completed,
    elapsedMs,
    goodputBps: completed ? Math.round((payloadBytes * 1000) / elapsedMs) : 0,
    framesSent: frames,
    framesDecoded: decoded,
  };
}
