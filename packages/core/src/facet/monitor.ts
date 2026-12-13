/**
 * Monitor / back-channel protocol shape (Phase 3b: port of sealed-tauri's backchannel protocol shape,
 * app/src/lib/backchannel.ts + app/worker/backchannel.ts — telemetry, config patches, presets, commands —
 * adapted to sealed, NOT tauri's transport).
 *
 * Transport (sealed's own, nothing new): the relay's presence WebSocket `signal` frames
 * (protocol/api.ts `PresenceClientFrame` / `PresenceServerFrame`, IdentityDO `routeSignal`). The relay
 * asserts `from_fp` from the sender's device authentication, and the payload is a device-signed CBOR
 * envelope (same pattern as protocol/live.ts `encodeSignal`/`decodeSignal`). No file data ever travels here
 * — telemetry, config, commands, and timing reports only — and the relay's transfer wire format is untouched.
 *
 * Security model, in order, for every inbound message (`MonitorSession.handleSignal`):
 *   1. Pairing gate — the sender fingerprint must resolve to a pinned contact (`resolvePeer`, the same
 *      claim-and-approve pairing the live receiver uses in apps/mobile/src/lib/live.ts); the sending device
 *      must be an active device in that contact's chain. Anything else is rejected and audited.
 *   2. Signature — the envelope verifies against that device's signing key (domain "monitor", so a monitor
 *      message can never be replayed as a WebRTC signal or any other signed object), and is at most
 *      120 s old.
 *   3. Session binding — after the opening hello, every message must carry the same 16-byte session id.
 *   4. Strict validation — `parseMonitorMessage` rejects anything malformed; a config patch with an unknown
 *      key or an out-of-range value is rejected whole, never partially applied.
 *   5. Rate limiting — config/commands are budgeted per peer (default 10/minute); telemetry per peer
 *      (default 5/second, burst 10). Excess is dropped and audited.
 *   6. Audit — every applied patch, every rejected monitor message, every pairing-gate failure and
 *      every rate-limit drop lands in `MonitorAuditLog` (and the `onAudit` hook, so the app can
 *      persist or display it). Frames that are not monitor envelopes at all (the presence socket also
 *      carries WebRTC signaling) are ignored silently, never audited.
 *
 * Tauri → sealed name mapping for the config allowlist (only settings sealed actually has):
 *   demod selector    → `decoder` ("auto" | "native" | "javascript"): sealed has no demodulator choice;
 *                        the decode path is the native grid decoder vs the JavaScript one.
 *   dual-code toggle  → `qrCodesPerScreen` (1 | 2 | 4 codes on screen, T0).
 *   tier preferences  → `tier` (sender tier 0–5) and `tiers` (receiver tier subset).
 *   QR stream         → `qrSymbolSize`, `qrHoldRefreshes60` (T0 QR stream setting, tiers.ts).
 * Deliberately NOT ported: tauri's optical ACK (redundant in sealed — the relay fast path and the torch
 * back-channel already acknowledge), `record-then-decode` (no such mode exists in sealed), the AprilTag
 * experiment (no AprilTag tracking in sealed), tile containers, palettes, and the tauri manifest /
 * no-encryption model. The `timing-report` command returns the Benchmark/Timing summary for the session.
 *
 * This module is pure except for `MonitorSession`, which takes its transport (`send`), its pairing
 * resolution (`resolvePeer`), its settings sink (`applyPatch`) and its timing source (`collectTiming`) as
 * injected callbacks, so tests drive it with fakes and the app wires it to the presence socket.
 */
import { ctEqual, fromB64url, toB64url } from "../bytes";
import { asMap, decodeCbor, encodeCbor, getBytes, getOptText, getText, getUint } from "../cbor";
import { compress } from "../crypto/keyid";
import type { SigningKey } from "../crypto/keys";
import { signObject, verifyObject } from "../crypto/sig";
import { randomBytes } from "../crypto/primitives";
import type { ChainState } from "../identity/sigchain";
import type { BenchmarkReport, BenchmarkStage } from "./bench";
import { isTier, QR_HOLDS, QR_PROFILES, type QrStreamSetting } from "./tiers";
import type { FecLevel, Tier } from "./types";

// ------------------------------------------------------------------ constants

/** Protocol version carried on every message (`v: 1`); a future v2 is a different parser, not a flag day. */
export const MONITOR_PROTOCOL_VERSION = 1;
/** Largest signed envelope the session accepts (the presence signal payload cap is 64 KiB). */
export const MONITOR_MAX_ENVELOPE_BYTES = 60 * 1024;
/** Largest JSON body inside an envelope. */
export const MONITOR_MAX_BODY_CHARS = 32 * 1024;
/** Envelope freshness, like WebRTC signaling (protocol/live.ts): 120 s. */
export const MONITOR_MAX_AGE_SECONDS = 120;
/** Default control budget: config patches + commands per peer per minute. */
export const MONITOR_CONTROL_PER_MINUTE = 10;
/** Default telemetry budget: frames per peer per second (burst allowance is twice this). */
export const MONITOR_TELEMETRY_PER_SECOND = 5;
/** Audit log capacity (ring buffer, oldest dropped first). */
export const MONITOR_AUDIT_CAPACITY = 200;

export type MonitorRole = "sender" | "receiver" | "monitor";

/** A peer that passed the pairing gate: a pinned contact's refreshed chain. */
export interface MonitorPeerIdentity {
  displayName: string;
  chain: ChainState;
}

// ------------------------------------------------------------------ telemetry

export type MonitorMode = "qr" | "grid" | "patch" | "learned";
export type MonitorDecoder = "native" | "javascript";

/**
 * The telemetry record (versioned). Tauri's tiles/cells map onto sealed's symbols/frames: `framesOk` is valid
 * Sealed frames, `symbolsOk`/`symbolsNeeded` the RaptorQ progress, `coverage` the received fraction.
 * Built from a `BenchmarkReport` by `telemetryFromBenchmarkReport`; the live-transfer path feeds the same
 * shape from `FacetReceiver` progress (follow-up: Phase 0 instrumentation owns those hooks).
 */
export interface MonitorTelemetry {
  v: 1;
  role: "sender" | "receiver";
  /** Epoch ms on the sending device. */
  ts: number;
  /** The stream is locked: descriptor known and frames flowing. */
  locked: boolean;
  stage: BenchmarkStage;
  tier: Tier | null;
  mode: MonitorMode;
  decoder: MonitorDecoder | null;
  /** Valid Sealed frames decoded this session. */
  framesOk: number;
  /** Capture inputs (camera frames / detector reads). */
  framesTotal: number;
  symbolsOk: number;
  symbolsNeeded: number;
  /** Received fraction 0–1. */
  coverage: number;
  goodputBps: number;
  /** Capture inputs per second. */
  fps: number;
  /** Decode ms per camera frame; null on the platform-detector (QR) path. */
  decodeMs: number | null;
  /** Recent error strings, most recent last, max 3. */
  errors: string[];
  /** The settings in force on the sending device. */
  profile: { tier: Tier | null; qr: QrStreamSetting | null };
  /** One-line human note, e.g. the receiver's current hint. */
  note?: string;
}

/** The timing-report payload: the Benchmark/Timing summary for the current session (a `BenchmarkReport` subset). */
export interface MonitorTimingSummary {
  v: 1;
  stage: BenchmarkStage;
  tier: Tier | null;
  mode: MonitorMode;
  decoder: MonitorDecoder | null;
  elapsedMs: number;
  timeToFirstFrameMs: number | null;
  inputs: number;
  validFrames: number;
  fraction: number;
  goodputBps: number;
  decodeMs: number | null;
  verified: boolean | null;
  error: string | null;
}

export function monitorModeForTier(tier: Tier | null): MonitorMode {
  if (tier === null || tier === 0) return "qr";
  if (tier <= 3) return "grid";
  return tier === 4 ? "patch" : "learned";
}

/** Builds the telemetry record from a BenchmarkMeter report (the Benchmark screen's live numbers). */
export function telemetryFromBenchmarkReport(
  r: BenchmarkReport,
  role: "sender" | "receiver",
  opts: { ts?: number; note?: string; qr?: QrStreamSetting | null } = {},
): MonitorTelemetry {
  return {
    v: 1,
    role,
    ts: opts.ts ?? Date.now(),
    locked: r.stage === "receiving" || r.stage === "complete" || r.stage === "verified",
    stage: r.stage,
    tier: r.tier,
    mode: monitorModeForTier(r.tier),
    decoder: r.decoder,
    framesOk: r.validFrames,
    framesTotal: r.inputs,
    symbolsOk: r.symbolsReceived,
    symbolsNeeded: r.symbolsNeeded,
    coverage: r.fraction,
    goodputBps: r.goodputBytesPerSecond,
    fps: r.inputsPerSecond,
    decodeMs: r.decodeMsPerFrame,
    errors: r.error ? [r.error] : [],
    profile: { tier: r.tier, qr: opts.qr ?? null },
    ...(opts.note ? { note: opts.note } : {}),
  };
}

/** Builds the timing-report summary from a BenchmarkMeter report. */
export function timingSummaryFromBenchmarkReport(r: BenchmarkReport): MonitorTimingSummary {
  return {
    v: 1,
    stage: r.stage,
    tier: r.tier,
    mode: monitorModeForTier(r.tier),
    decoder: r.decoder,
    elapsedMs: r.elapsedMs,
    timeToFirstFrameMs: r.timeToFirstFrameMs,
    inputs: r.inputs,
    validFrames: r.validFrames,
    fraction: r.fraction,
    goodputBps: r.goodputBytesPerSecond,
    decodeMs: r.decodeMsPerFrame,
    verified: r.verified,
    error: r.error,
  };
}

// ------------------------------------------------------------------ config patches

/**
 * The allowlist: the only settings a paired peer may change remotely. Every key maps to a real sealed
 * setting — `tier` is the sender tier (TIERS), `tiers` the receiver's `FacetReceiverOptions.tiers`,
 * the `qr*` keys the saved `QrStreamSetting` (tiers.ts), `decoder` the native-vs-JavaScript decode path.
 */
export interface MonitorConfigPatch {
  tier?: Tier;
  tiers?: Tier[];
  /** Negotiated FEC level (codec v4): 0/1/2 = parity 32/48/64. */
  fecLevel?: FecLevel;
  qrSymbolSize?: number;
  qrCodesPerScreen?: 1 | 2 | 4;
  qrHoldRefreshes60?: number;
  decoder?: "auto" | "native" | "javascript";
}

export const MONITOR_PATCH_KEYS: readonly (keyof MonitorConfigPatch)[] = ["tier", "tiers", "fecLevel", "qrSymbolSize", "qrCodesPerScreen", "qrHoldRefreshes60", "decoder"] as const;

export type MonitorPatchResult = { ok: true; patch: MonitorConfigPatch } | { ok: false; reason: string };

const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/**
 * Strictly validate a remote config patch. Unknown keys, out-of-range values and an empty patch are all
 * rejected whole — the caller logs the reason and applies nothing, never a half-understood change.
 */
export function validateMonitorPatch(patch: unknown): MonitorPatchResult {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return { ok: false, reason: "patch must be an object" };
  const p = patch as Record<string, unknown>;
  for (const k of Object.keys(p)) {
    if (!(MONITOR_PATCH_KEYS as readonly string[]).includes(k)) return { ok: false, reason: `unknown key "${k}"` };
  }
  const out: MonitorConfigPatch = {};
  if (p.tier !== undefined) {
    if (!isInt(p.tier) || !isTier(p.tier)) return { ok: false, reason: "tier must be an integer 0–8" };
    out.tier = p.tier;
  }
  if (p.tiers !== undefined) {
    if (!Array.isArray(p.tiers) || p.tiers.length === 0 || p.tiers.length > 9) return { ok: false, reason: "tiers must be a non-empty list of at most 9 tiers" };
    const seen = new Set<number>();
    for (const t of p.tiers) {
      if (!isInt(t) || !isTier(t)) return { ok: false, reason: "tiers must be integers 0–8" };
      if (seen.has(t)) return { ok: false, reason: "tiers must not repeat a tier" };
      seen.add(t);
    }
    out.tiers = [...p.tiers];
  }
  if (p.fecLevel !== undefined) {
    if (p.fecLevel !== 0 && p.fecLevel !== 1 && p.fecLevel !== 2) return { ok: false, reason: "fecLevel must be 0, 1 or 2" };
    out.fecLevel = p.fecLevel;
  }
  if (p.qrSymbolSize !== undefined) {
    if (!isInt(p.qrSymbolSize) || !QR_PROFILES.some((q) => q.symbolSize === p.qrSymbolSize)) {
      return { ok: false, reason: `qrSymbolSize must be one of ${QR_PROFILES.map((q) => q.symbolSize).join(", ")}` };
    }
    out.qrSymbolSize = p.qrSymbolSize;
  }
  if (p.qrCodesPerScreen !== undefined) {
    if (p.qrCodesPerScreen !== 1 && p.qrCodesPerScreen !== 2 && p.qrCodesPerScreen !== 4) return { ok: false, reason: "qrCodesPerScreen must be 1, 2 or 4" };
    out.qrCodesPerScreen = p.qrCodesPerScreen;
  }
  if (p.qrHoldRefreshes60 !== undefined) {
    if (!isInt(p.qrHoldRefreshes60) || !(QR_HOLDS as readonly number[]).includes(p.qrHoldRefreshes60)) {
      return { ok: false, reason: `qrHoldRefreshes60 must be one of ${QR_HOLDS.join(", ")}` };
    }
    out.qrHoldRefreshes60 = p.qrHoldRefreshes60;
  }
  if (p.decoder !== undefined) {
    if (p.decoder !== "auto" && p.decoder !== "native" && p.decoder !== "javascript") return { ok: false, reason: 'decoder must be "auto", "native" or "javascript"' };
    out.decoder = p.decoder;
  }
  if (Object.keys(out).length === 0) return { ok: false, reason: "empty patch" };
  return { ok: true, patch: out };
}

// ------------------------------------------------------------------ presets

export interface MonitorPreset {
  id: string;
  name: string;
  desc: string;
  /** One patch, or one patch per timing config (Timing test: the monitor steps through them). */
  patches: MonitorConfigPatch[];
}

/** Tauri's Robust / Max-speed / Timing, renamed to sealed concepts. */
export const MONITOR_PRESETS: readonly MonitorPreset[] = [
  {
    id: "robust",
    name: "Robust",
    desc: "QR 840 B · 1 code · 10/s — the lock-first fallback.",
    patches: [{ tier: 0, qrSymbolSize: 840, qrCodesPerScreen: 1, qrHoldRefreshes60: 6 }],
  },
  {
    id: "max-speed",
    name: "Max speed",
    desc: "T3 grid — densest grid code, needs a clean lock.",
    patches: [{ tier: 3 }],
  },
  {
    id: "timing",
    name: "Timing test",
    desc: "The four timing configs: T1, T2, T3 grid, then QR.",
    patches: [{ tier: 1 }, { tier: 2 }, { tier: 3 }, { tier: 0, qrSymbolSize: 840, qrCodesPerScreen: 1, qrHoldRefreshes60: 6 }],
  },
];

export function monitorPreset(id: string): MonitorPreset | undefined {
  return MONITOR_PRESETS.find((p) => p.id === id);
}

// ------------------------------------------------------------------ messages

export type MonitorCommandKind = "timing-report" | "restart" | "stop" | "start";

const COMMAND_KINDS: ReadonlySet<string> = new Set(["timing-report", "restart", "stop", "start"]);
const STAGES: ReadonlySet<string> = new Set(["no-input", "no-sealed-frames", "receiving", "complete", "verified", "failed"]);
const MODES: ReadonlySet<string> = new Set(["qr", "grid", "patch", "learned"]);

export type MonitorMessage =
  | { type: "hello"; v: 1; session: string; role: MonitorRole; device: string; ts: number }
  | { type: "telemetry"; v: 1; session: string; tele: MonitorTelemetry; ts: number }
  | { type: "config"; v: 1; session: string; target: "sender" | "receiver" | "both"; patch: MonitorConfigPatch; preset?: string; source: MonitorRole; ts: number }
  | { type: "command"; v: 1; session: string; target: "sender" | "receiver" | "both"; kind: MonitorCommandKind; source: MonitorRole; ts: number }
  | { type: "timing-report"; v: 1; session: string; summary: MonitorTimingSummary; source: "receiver"; ts: number }
  | { type: "event"; v: 1; session: string; level: "info" | "warn" | "error"; msg: string; source: MonitorRole; ts: number }
  | { type: "bye"; v: 1; session: string; ts: number };

const isStr = (v: unknown): v is string => typeof v === "string";
const isRole = (v: unknown): v is MonitorRole => v === "sender" || v === "receiver" || v === "monitor";
const isTarget = (v: unknown): v is "sender" | "receiver" | "both" => v === "sender" || v === "receiver" || v === "both";

/** A 16-byte session id as base64url (the JSON form of the envelope's session bytes). */
export function isSessionId(v: unknown): v is string {
  if (!isStr(v)) return false;
  try {
    return fromB64url(v).length === 16;
  } catch {
    return false;
  }
}

function parseTelemetry(v: unknown): MonitorTelemetry | null {
  if (!v || typeof v !== "object") return null;
  const t = v as Record<string, unknown>;
  if (t.v !== MONITOR_PROTOCOL_VERSION) return null;
  if (t.role !== "sender" && t.role !== "receiver") return null;
  if (!isNum(t.ts) || typeof t.locked !== "boolean" || !isStr(t.stage) || !STAGES.has(t.stage)) return null;
  if (!(t.tier === null || (isInt(t.tier) && isTier(t.tier)))) return null;
  if (!isStr(t.mode) || !MODES.has(t.mode)) return null;
  if (!(t.decoder === null || t.decoder === "native" || t.decoder === "javascript")) return null;
  for (const k of ["framesOk", "framesTotal", "symbolsOk", "symbolsNeeded"] as const) {
    if (!isInt(t[k]) || (t[k] as number) < 0) return null;
  }
  if (!isNum(t.coverage) || (t.coverage as number) < 0 || (t.coverage as number) > 1) return null;
  if (!isNum(t.goodputBps) || (t.goodputBps as number) < 0) return null;
  if (!isNum(t.fps) || (t.fps as number) < 0) return null;
  if (!(t.decodeMs === null || (isNum(t.decodeMs) && (t.decodeMs as number) >= 0))) return null;
  if (!Array.isArray(t.errors) || t.errors.length > 3 || !t.errors.every((e) => isStr(e) && e.length <= 200)) return null;
  const prof = t.profile as Record<string, unknown> | null;
  if (!prof || typeof prof !== "object") return null;
  if (!(prof.tier === null || (isInt(prof.tier) && isTier(prof.tier)))) return null;
  if (prof.qr !== null) {
    const qr = prof.qr as Record<string, unknown> | null;
    if (
      !qr ||
      typeof qr !== "object" ||
      !isInt(qr.symbolSize) ||
      !QR_PROFILES.some((q) => q.symbolSize === qr.symbolSize) ||
      !(qr.codesPerScreen === 1 || qr.codesPerScreen === 2 || qr.codesPerScreen === 4) ||
      !isInt(qr.holdRefreshes60) ||
      !(QR_HOLDS as readonly number[]).includes(qr.holdRefreshes60)
    ) {
      return null;
    }
  }
  if (t.note !== undefined && (!isStr(t.note) || t.note.length > 200)) return null;
  return t as unknown as MonitorTelemetry;
}

function parseTimingSummary(v: unknown): MonitorTimingSummary | null {
  if (!v || typeof v !== "object") return null;
  const s = v as Record<string, unknown>;
  if (s.v !== MONITOR_PROTOCOL_VERSION) return null;
  if (!isStr(s.stage) || !STAGES.has(s.stage)) return null;
  if (!(s.tier === null || (isInt(s.tier) && isTier(s.tier)))) return null;
  if (!isStr(s.mode) || !MODES.has(s.mode)) return null;
  if (!(s.decoder === null || s.decoder === "native" || s.decoder === "javascript")) return null;
  if (!isNum(s.elapsedMs) || (s.elapsedMs as number) < 0) return null;
  if (!(s.timeToFirstFrameMs === null || (isNum(s.timeToFirstFrameMs) && (s.timeToFirstFrameMs as number) >= 0))) return null;
  if (!isInt(s.inputs) || (s.inputs as number) < 0 || !isInt(s.validFrames) || (s.validFrames as number) < 0) return null;
  if (!isNum(s.fraction) || (s.fraction as number) < 0 || (s.fraction as number) > 1) return null;
  if (!isNum(s.goodputBps) || (s.goodputBps as number) < 0) return null;
  if (!(s.decodeMs === null || (isNum(s.decodeMs) && (s.decodeMs as number) >= 0))) return null;
  if (!(s.verified === null || typeof s.verified === "boolean")) return null;
  if (!(s.error === null || (isStr(s.error) && s.error.length <= 500))) return null;
  return s as unknown as MonitorTimingSummary;
}

/**
 * Strictly validate one decoded JSON value as a monitor message. Returns null for anything malformed —
 * the session drops it and audits the rejection. Never throws on hostile input.
 */
export function parseMonitorMessage(raw: unknown): MonitorMessage | null {
  if (!raw || typeof raw !== "object") return null;
  const m = raw as Record<string, unknown>;
  if (m.v !== MONITOR_PROTOCOL_VERSION || !isSessionId(m.session) || !isNum(m.ts)) return null;
  const session = m.session as string;
  const ts = m.ts as number;
  switch (m.type) {
    case "hello":
      return isRole(m.role) && isStr(m.device) && m.device.length > 0 && m.device.length <= 64
        ? { type: "hello", v: 1, session, role: m.role, device: m.device, ts }
        : null;
    case "telemetry": {
      const tele = parseTelemetry(m.tele);
      return tele ? { type: "telemetry", v: 1, session, tele, ts } : null;
    }
    case "config": {
      const r = validateMonitorPatch(m.patch);
      return r.ok && isTarget(m.target) && isRole(m.source) && (m.preset === undefined || isStr(m.preset))
        ? { type: "config", v: 1, session, target: m.target, patch: r.patch, ...(isStr(m.preset) ? { preset: m.preset } : {}), source: m.source, ts }
        : null;
    }
    case "command":
      return isTarget(m.target) && isStr(m.kind) && COMMAND_KINDS.has(m.kind) && isRole(m.source)
        ? { type: "command", v: 1, session, target: m.target, kind: m.kind as MonitorCommandKind, source: m.source, ts }
        : null;
    case "timing-report": {
      const summary = parseTimingSummary(m.summary);
      return summary && m.source === "receiver" ? { type: "timing-report", v: 1, session, summary, source: "receiver", ts } : null;
    }
    case "event":
      return (m.level === "info" || m.level === "warn" || m.level === "error") && isStr(m.msg) && m.msg.length <= 500 && isRole(m.source)
        ? { type: "event", v: 1, session, level: m.level, msg: m.msg, source: m.source, ts }
        : null;
    case "bye":
      return { type: "bye", v: 1, session, ts };
    default:
      return null;
  }
}

/** Parse one decoded envelope body; null when it is not a valid message. */
export function parseMonitorBody(body: string): MonitorMessage | null {
  if (body.length > MONITOR_MAX_BODY_CHARS) return null;
  try {
    return parseMonitorMessage(JSON.parse(body) as unknown);
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------ signed envelope

/**
 * Signed CBOR envelope carried as a presence `signal` payload (base64url of these bytes). Same shape as
 * protocol/live.ts signaling — {1: kind, 2: session, 3: ts, 4: body, 5: signature} — but domain-separated
 * with SignatureType "monitor", so it verifies only here.
 */
export interface MonitorEnvelope {
  session: Uint8Array; // 16 bytes
  ts: number; // epoch seconds
  body: string; // JSON MonitorMessage
}

function envelopeObject(e: MonitorEnvelope) {
  return { 1: "monitor", 2: e.session, 3: e.ts, 4: e.body };
}

export async function encodeMonitorEnvelope(key: SigningKey, session: Uint8Array, body: string, tsSeconds = Math.floor(Date.now() / 1000)): Promise<Uint8Array> {
  if (session.length !== 16) throw new Error("monitor session id must be 16 bytes");
  const sig = await signObject(key, "monitor", envelopeObject({ session, ts: tsSeconds, body }));
  return encodeCbor({ ...envelopeObject({ session, ts: tsSeconds, body }), 5: sig });
}

/**
 * True when `bytes` decode as a monitor envelope (CBOR map with kind "monitor"). Never throws.
 * The presence socket multiplexes protocols — WebRTC signaling frames share it — so the session and
 * its callers use this to tell monitor traffic apart before any signature work or audit entry.
 */
export function isMonitorEnvelope(bytes: Uint8Array): boolean {
  try {
    const m = asMap(decodeCbor(bytes), "monitor");
    return getText(m, 1, "monitor") === "monitor";
  } catch {
    return false;
  }
}

/** Verifies a monitor envelope against the sending device's signing key; rejects stale envelopes. Throws on failure. */
export function decodeMonitorEnvelope(
  bytes: Uint8Array,
  senderSigningPublic: Uint8Array,
  nowSeconds = Math.floor(Date.now() / 1000),
  maxAgeSeconds = MONITOR_MAX_AGE_SECONDS,
): MonitorEnvelope {
  const m = asMap(decodeCbor(bytes), "monitor");
  if (getText(m, 1, "monitor") !== "monitor") throw new Error("not a monitor envelope");
  const session = getBytes(m, 2, "monitor", 16);
  const ts = getUint(m, 3, "monitor");
  const body = getText(m, 4, "monitor");
  const sig = getBytes(m, 5, "monitor", 64);
  if (getOptText(m, 6, "monitor") !== undefined) throw new Error("unexpected monitor envelope field");
  if (!verifyObject(senderSigningPublic, "monitor", envelopeObject({ session, ts, body }), sig)) throw new Error("monitor signature invalid");
  if (Math.abs(nowSeconds - ts) > maxAgeSeconds) throw new Error("monitor envelope is stale");
  return { session, ts, body };
}

// ------------------------------------------------------------------ rate limiting

type RateKind = "control" | "telemetry";

/** Per-peer token buckets (injectable clock, so tests drive it exactly). */
export class MonitorRateLimiter {
  private readonly buckets = new Map<string, { control: number; telemetry: number; at: number }>();

  constructor(
    private readonly opts: { controlPerMinute?: number; telemetryPerSecond?: number; nowMs?: () => number } = {},
  ) {}

  private now(): number {
    return this.opts.nowMs?.() ?? Date.now();
  }

  /** True when this peer may send one message of `kind` now (and consumes the token). */
  allow(peerFp: string, kind: RateKind): boolean {
    const now = this.now();
    const controlRate = (this.opts.controlPerMinute ?? MONITOR_CONTROL_PER_MINUTE) / 60; // per second
    const teleRate = this.opts.telemetryPerSecond ?? MONITOR_TELEMETRY_PER_SECOND;
    const controlCap = this.opts.controlPerMinute ?? MONITOR_CONTROL_PER_MINUTE;
    const teleCap = teleRate * 2; // burst allowance
    let b = this.buckets.get(peerFp);
    if (!b) {
      b = { control: controlCap, telemetry: teleCap, at: now };
      this.buckets.set(peerFp, b);
    }
    const elapsedS = Math.max(0, (now - b.at) / 1000);
    b.at = now;
    b.control = Math.min(controlCap, b.control + elapsedS * controlRate);
    b.telemetry = Math.min(teleCap, b.telemetry + elapsedS * teleRate);
    if (kind === "control") {
      if (b.control < 1) return false;
      b.control -= 1;
      return true;
    }
    if (b.telemetry < 1) return false;
    b.telemetry -= 1;
    return true;
  }
}

// ------------------------------------------------------------------ audit log

export type MonitorAuditKind =
  | "session_started"
  | "session_ended"
  | "patch_applied"
  | "patch_rejected"
  | "command_received"
  | "message_rejected"
  | "unpaired_sender"
  | "rate_limited";

export interface MonitorAuditEntry {
  /** Epoch ms. */
  ts: number;
  /** Base64url fingerprint of the peer (or "" for local events). */
  peerFp: string;
  kind: MonitorAuditKind;
  detail: string;
}

/** In-memory ring buffer of audit entries; the app persists or displays them via `onAudit`. */
export class MonitorAuditLog {
  private readonly list: MonitorAuditEntry[] = [];

  constructor(
    private readonly capacity = MONITOR_AUDIT_CAPACITY,
    private readonly onAudit?: (e: MonitorAuditEntry) => void,
  ) {}

  add(kind: MonitorAuditKind, peerFp: string, detail: string, ts = Date.now()): MonitorAuditEntry {
    const entry: MonitorAuditEntry = { ts, peerFp, kind, detail };
    this.list.push(entry);
    while (this.list.length > this.capacity) this.list.shift();
    this.onAudit?.(entry);
    return entry;
  }

  get entries(): readonly MonitorAuditEntry[] {
    return this.list;
  }

  clear(): void {
    this.list.length = 0;
  }
}

// ------------------------------------------------------------------ session

export interface MonitorSessionOptions {
  /** This device's role in the transfer being monitored. */
  role: "sender" | "receiver";
  /** Short human label for this device (no PII — model/OS family only). */
  device: string;
  /** This device's signing key, for outbound envelopes. */
  keys: SigningKey;
  /**
   * Pairing gate: resolve a sender fingerprint to its pinned contact; null when the sender is not a
   * paired peer (or is blocked). The session never applies anything from a fingerprint this returns null for.
   */
  resolvePeer: (fp: string) => Promise<MonitorPeerIdentity | null>;
  /** Applies a validated patch to this device's settings; returns the keys actually changed. */
  applyPatch: (patch: MonitorConfigPatch) => string[];
  /** Current timing summary for `timing-report` replies; null when nothing is running. */
  collectTiming: () => MonitorTimingSummary | null;
  /** Transport: send one signed envelope to a peer over the presence socket; false when not connected. */
  send: (toFp: string, toDevice: string | null, payload: Uint8Array) => boolean;
  onTelemetry?: (tele: MonitorTelemetry, fromFp: string) => void;
  onTimingReport?: (summary: MonitorTimingSummary, fromFp: string) => void;
  onCommand?: (kind: MonitorCommandKind, fromFp: string) => void;
  onEvent?: (level: "info" | "warn" | "error", msg: string, fromFp: string) => void;
  onAudit?: (entry: MonitorAuditEntry) => void;
  nowMs?: () => number;
  rateLimit?: { controlPerMinute?: number; telemetryPerSecond?: number };
}

export interface MonitorInboundOutcome {
  accepted: boolean;
  reason?: string;
}

function findDevice(chain: ChainState, compressedSigning: string): { signingPublicKey: Uint8Array } | undefined {
  let target: Uint8Array;
  try {
    target = fromB64url(compressedSigning);
  } catch {
    return undefined;
  }
  for (const d of chain.devices.values()) {
    if (d.revokedSeq === undefined && ctEqual(compress(d.signingPublicKey), target)) return d;
  }
  return undefined;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/**
 * One monitor session with one paired peer: the pairing gate, the signed envelope, session binding,
 * strict validation, rate limiting and the audit log, over an injected presence-socket transport.
 *
 * Handshake race: both sides may send `hello` at once with different session ids. A hello that arrives
 * while the session is still in its handshake window (no non-hello message accepted yet) is adopted and
 * re-sent, so the two sides converge on one id; once the session is established, a mismatched hello is
 * rejected instead of hijacking it.
 */
export class MonitorSession {
  readonly audit: MonitorAuditLog;
  private readonly limiter: MonitorRateLimiter;
  private sessionId: Uint8Array | null = null;
  private peerFp: string | null = null;
  private peerDevice: string | null = null;
  private peerRoleValue: MonitorRole | null = null;
  private established = false;

  constructor(private readonly o: MonitorSessionOptions) {
    this.audit = new MonitorAuditLog(MONITOR_AUDIT_CAPACITY, o.onAudit);
    this.limiter = new MonitorRateLimiter({ ...(o.rateLimit ?? {}), ...(o.nowMs ? { nowMs: o.nowMs } : {}) });
  }

  get active(): boolean {
    return this.sessionId !== null;
  }

  get peer(): string | null {
    return this.peerFp;
  }

  get session(): string | null {
    return this.sessionId ? toB64url(this.sessionId) : null;
  }

  /** The peer's role in the transfer, once its hello has arrived. */
  get peerRole(): MonitorRole | null {
    return this.peerRoleValue;
  }

  private nowMs(): number {
    return this.o.nowMs?.() ?? Date.now();
  }

  private async sendMessage(toFp: string, toDevice: string | null, msg: MonitorMessage): Promise<boolean> {
    if (!this.sessionId) return false;
    const payload = await encodeMonitorEnvelope(this.o.keys, this.sessionId, JSON.stringify(msg));
    return this.o.send(toFp, toDevice, payload);
  }

  /** Starts a session with a paired peer: sends `hello` and returns the session id (base64url). */
  async start(peerFp: string, peerDevice?: string | null): Promise<string> {
    this.sessionId = randomBytes(16);
    this.peerFp = peerFp;
    this.peerDevice = peerDevice ?? null;
    this.peerRoleValue = null;
    this.established = false;
    const hello: MonitorMessage = { type: "hello", v: 1, session: toB64url(this.sessionId), role: this.o.role, device: this.o.device, ts: this.nowMs() };
    await this.sendMessage(peerFp, this.peerDevice, hello);
    this.audit.add("session_started", peerFp, `monitor session started with ${peerFp.slice(0, 8)}…`);
    return toB64url(this.sessionId);
  }

  /** Ends the session (sends `bye` when a peer is known) and clears all session state. */
  async stop(): Promise<void> {
    if (this.sessionId && this.peerFp) {
      const bye: MonitorMessage = { type: "bye", v: 1, session: toB64url(this.sessionId), ts: this.nowMs() };
      await this.sendMessage(this.peerFp, this.peerDevice, bye).catch(() => undefined);
      this.audit.add("session_ended", this.peerFp, "monitor session ended");
    }
    this.sessionId = null;
    this.peerFp = null;
    this.peerDevice = null;
    this.peerRoleValue = null;
    this.established = false;
  }

  /** Publishes this device's telemetry to the peer (no-op when no session is active). */
  async publishTelemetry(tele: MonitorTelemetry): Promise<boolean> {
    if (!this.sessionId || !this.peerFp) return false;
    return this.sendMessage(this.peerFp, this.peerDevice, { type: "telemetry", v: 1, session: toB64url(this.sessionId), tele, ts: this.nowMs() });
  }

  /** Sends a config patch to the peer (as the monitor); the peer validates and applies it. */
  async sendConfig(target: "sender" | "receiver" | "both", patch: MonitorConfigPatch, preset?: string): Promise<boolean> {
    if (!this.sessionId || !this.peerFp) return false;
    const r = validateMonitorPatch(patch);
    if (!r.ok) throw new Error(`refusing to send an invalid patch: ${r.reason}`);
    return this.sendMessage(this.peerFp, this.peerDevice, {
      type: "config",
      v: 1,
      session: toB64url(this.sessionId),
      target,
      patch: r.patch,
      ...(preset ? { preset } : {}),
      source: "monitor",
      ts: this.nowMs(),
    });
  }

  /** Sends a command to the peer (as the monitor). */
  async sendCommand(target: "sender" | "receiver" | "both", kind: MonitorCommandKind): Promise<boolean> {
    if (!this.sessionId || !this.peerFp) return false;
    return this.sendMessage(this.peerFp, this.peerDevice, { type: "command", v: 1, session: toB64url(this.sessionId), target, kind, source: "monitor", ts: this.nowMs() });
  }

  /**
   * Handles one inbound presence `signal` frame (payload = signed monitor envelope). Runs the pairing
   * gate, signature check, session binding, strict validation and rate limiting, in that order; every
   * rejection is audited with its reason.
   */
  async handleSignal(fromFp: string, fromDevice: string, payload: Uint8Array): Promise<MonitorInboundOutcome> {
    const reject = (kind: MonitorAuditKind, reason: string): MonitorInboundOutcome => {
      this.audit.add(kind, fromFp, reason);
      return { accepted: false, reason };
    };
    if (payload.length > MONITOR_MAX_ENVELOPE_BYTES) return reject("message_rejected", `oversize envelope (${payload.length} bytes)`);
    // The presence socket multiplexes protocols (WebRTC signaling shares it): a frame that is not a
    // monitor envelope is not monitor traffic, so it is ignored silently — never audited as a rejection.
    if (!isMonitorEnvelope(payload)) return { accepted: false, reason: "not a monitor envelope" };
    // 1. Pairing gate: only a pinned contact's active device may speak.
    let peer: MonitorPeerIdentity | null;
    try {
      peer = await this.o.resolvePeer(fromFp);
    } catch {
      peer = null;
    }
    if (!peer) return reject("unpaired_sender", "sender is not a paired peer");
    const device = findDevice(peer.chain, fromDevice);
    if (!device) return reject("unpaired_sender", "sender device is not in the paired contact's chain");
    // 2. Signature + freshness.
    let env: MonitorEnvelope;
    try {
      env = decodeMonitorEnvelope(payload, device.signingPublicKey, Math.floor(this.nowMs() / 1000));
    } catch (e) {
      return reject("message_rejected", e instanceof Error ? e.message : "bad envelope");
    }
    // 3. Session binding: only a hello may open a session. A hello in the handshake window converges
    // the two sides on one id (adopt + re-send); afterwards a mismatched id is a hijack attempt.
    // 4. Strict validation (parsed once, before binding decisions that depend on the message type).
    const msg = parseMonitorBody(env.body);
    if (!msg) return reject("message_rejected", "malformed monitor message");
    if (!this.sessionId) {
      if (msg.type !== "hello") return reject("message_rejected", "first message is not a hello");
      this.sessionId = env.session;
      this.peerFp = fromFp;
      this.peerDevice = fromDevice;
      this.established = false;
      } else if (!bytesEqual(env.session, this.sessionId)) {
      if (msg.type === "hello" && !this.established) {
        this.sessionId = env.session;
        this.peerFp = fromFp;
        this.peerDevice = fromDevice;
        this.audit.add("session_started", fromFp, "adopted peer hello session id");
        await this.sendMessage(fromFp, fromDevice, { type: "hello", v: 1, session: toB64url(this.sessionId), role: this.o.role, device: this.o.device, ts: this.nowMs() });
      } else {
        return reject("message_rejected", "session id mismatch");
      }
    }
    if (fromFp !== this.peerFp) return reject("message_rejected", "sender fingerprint does not match the session peer");
    if (msg.type !== "hello") this.established = true;
    // 5. Rate limiting (config/commands share the control budget; telemetry has its own).
    if (msg.type === "telemetry") {
      if (!this.limiter.allow(fromFp, "telemetry")) return reject("rate_limited", "telemetry rate limit exceeded");
    } else if (msg.type === "config" || msg.type === "command") {
      if (!this.limiter.allow(fromFp, "control")) return reject("rate_limited", "control rate limit exceeded");
    }
    // 6. Dispatch.
    switch (msg.type) {
      case "hello":
        this.peerRoleValue = msg.role;
        this.audit.add("session_started", fromFp, `peer joined as ${msg.role} (${msg.device})`);
        return { accepted: true };
      case "telemetry":
        this.o.onTelemetry?.(msg.tele, fromFp);
        return { accepted: true };
      case "config": {
        if (msg.target !== "both" && msg.target !== this.o.role) {
          return reject("patch_rejected", `config addressed to ${msg.target}, this device is ${this.o.role}`);
        }
        let applied: string[];
        try {
          applied = this.o.applyPatch(msg.patch);
        } catch (e) {
          return reject("patch_rejected", e instanceof Error ? e.message : "patch application failed");
        }
        this.audit.add("patch_applied", fromFp, `applied ${applied.join(", ") || "(no change)"}${msg.preset ? ` (preset ${msg.preset})` : ""} from ${msg.source}`);
        return { accepted: true };
      }
      case "command": {
        if (msg.target !== "both" && msg.target !== this.o.role) {
          return reject("message_rejected", `command addressed to ${msg.target}, this device is ${this.o.role}`);
        }
        this.audit.add("command_received", fromFp, `${msg.kind} from ${msg.source}`);
        if (msg.kind === "timing-report") {
          const summary = this.o.collectTiming();
          if (summary && this.sessionId) {
            await this.sendMessage(fromFp, fromDevice, { type: "timing-report", v: 1, session: toB64url(this.sessionId), summary, source: "receiver", ts: this.nowMs() });
          }
        } else {
          this.o.onCommand?.(msg.kind, fromFp);
        }
        return { accepted: true };
      }
      case "timing-report":
        this.o.onTimingReport?.(msg.summary, fromFp);
        return { accepted: true };
      case "event":
        this.o.onEvent?.(msg.level, msg.msg, fromFp);
        return { accepted: true };
      case "bye":
        this.audit.add("session_ended", fromFp, "peer ended the monitor session");
        this.sessionId = null;
        this.peerFp = null;
        this.peerDevice = null;
        this.peerRoleValue = null;
        this.established = false;
        return { accepted: true };
    }
  }
}
