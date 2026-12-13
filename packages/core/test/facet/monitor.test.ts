/**
 * Monitor / back-channel protocol shape (Phase 3b): validation, patch allowlist, presets, signed envelope,
 * pairing gate, rate limiting, audit logging, and the two-sided session over a fake transport.
 */
import { describe, expect, it } from "vitest";
import { fromB64url, toB64url } from "../../src/bytes";
import { encodeCbor } from "../../src/cbor";
import { compress } from "../../src/crypto/keyid";
import { SoftwareSigningKey } from "../../src/crypto/keys";
import { signObject } from "../../src/crypto/sig";
import { createIdentity, type ChainState } from "../../src/identity/sigchain";
import type { BenchmarkReport } from "../../src/facet/bench";
import {
  MONITOR_PRESETS,
  MonitorAuditLog,
  MonitorRateLimiter,
  MonitorSession,
  decodeMonitorEnvelope,
  encodeMonitorEnvelope,
  isSessionId,
  monitorPreset,
  parseMonitorBody,
  parseMonitorMessage,
  telemetryFromBenchmarkReport,
  timingSummaryFromBenchmarkReport,
  validateMonitorPatch,
  type MonitorConfigPatch,
  type MonitorMessage,
  type MonitorPeerIdentity,
  type MonitorTelemetry,
  type MonitorTimingSummary,
} from "../../src/facet/monitor";

const SESSION = "AAECAwQFBgcICQoLDA0ODw=="; // 16 bytes 0..15 as base64url

function tele(over: Partial<MonitorTelemetry> = {}): MonitorTelemetry {
  return {
    v: 1,
    role: "receiver",
    ts: 1_700_000_000_000,
    locked: true,
    stage: "receiving",
    tier: 2,
    mode: "grid",
    decoder: "native",
    framesOk: 12,
    framesTotal: 40,
    symbolsOk: 30,
    symbolsNeeded: 100,
    coverage: 0.3,
    goodputBps: 2048,
    fps: 20,
    decodeMs: 9,
    errors: [],
    profile: { tier: 2, qr: null },
    ...over,
  };
}

function summary(over: Partial<MonitorTimingSummary> = {}): MonitorTimingSummary {
  return {
    v: 1,
    stage: "receiving",
    tier: 2,
    mode: "grid",
    decoder: "native",
    elapsedMs: 4000,
    timeToFirstFrameMs: 800,
    inputs: 80,
    validFrames: 24,
    fraction: 0.3,
    goodputBps: 2048,
    decodeMs: 9,
    verified: null,
    error: null,
    ...over,
  };
}

describe("validateMonitorPatch (allowlist)", () => {
  it("accepts a full valid patch", () => {
    const r = validateMonitorPatch({ tier: 3, tiers: [1, 2, 3], qrSymbolSize: 1664, qrCodesPerScreen: 2, qrHoldRefreshes60: 3, decoder: "javascript" });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.patch).toEqual({ tier: 3, tiers: [1, 2, 3], qrSymbolSize: 1664, qrCodesPerScreen: 2, qrHoldRefreshes60: 3, decoder: "javascript" });
  });
  it("rejects unknown keys whole", () => {
    for (const p of [{ palette: 1 }, { apriltag: true }, { demod: 1 }, { linkAck: "auto" }, { tier: 2, gradient_refine_quad: true }]) {
      const r = validateMonitorPatch(p);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toMatch(/unknown key/);
    }
  });
  it("rejects out-of-range values", () => {
    const bad: unknown[] = [
      { tier: 9 },
      { tier: -1 },
      { tier: 1.5 },
      { tiers: [] },
      { tiers: [0, 0] },
      { tiers: [0, 9] },
      { fecLevel: 3 },
      { tiers: [1, 2, 3, 4, 5, 0, 1] },
      { qrSymbolSize: 1000 },
      { qrCodesPerScreen: 3 },
      { qrHoldRefreshes60: 5 },
      { decoder: "lda" },
    ];
    for (const p of bad) expect(validateMonitorPatch(p).ok).toBe(false);
    // Palette tiers and FEC levels are valid remote config (codec v4).
    expect(validateMonitorPatch({ tier: 7, fecLevel: 2 }).ok).toBe(true);
    expect(validateMonitorPatch({ tiers: [6, 7, 8] }).ok).toBe(true);
  });
  it("rejects empty and non-object patches", () => {
    for (const p of [{}, null, undefined, [], "tier", 3]) expect(validateMonitorPatch(p).ok).toBe(false);
  });
});

describe("presets", () => {
  it("robust / max-speed / timing exist and every patch validates", () => {
    expect(MONITOR_PRESETS.map((p) => p.id)).toEqual(["robust", "max-speed", "timing"]);
    for (const preset of MONITOR_PRESETS) {
      expect(preset.patches.length).toBeGreaterThan(0);
      for (const patch of preset.patches) expect(validateMonitorPatch(patch).ok).toBe(true);
    }
    expect(monitorPreset("robust")?.patches).toEqual([{ tier: 0, qrSymbolSize: 840, qrCodesPerScreen: 1, qrHoldRefreshes60: 6 }]);
    expect(monitorPreset("max-speed")?.patches).toEqual([{ tier: 3 }]);
    expect(monitorPreset("timing")?.patches).toHaveLength(4);
    expect(monitorPreset("nope")).toBeUndefined();
  });
});

describe("parseMonitorMessage", () => {
  const base = { v: 1 as const, session: SESSION, ts: 1_700_000_000_000 };
  it("accepts every message kind", () => {
    const msgs: MonitorMessage[] = [
      { ...base, type: "hello", role: "monitor", device: "iPhone" },
      { ...base, type: "telemetry", tele: tele() },
      { ...base, type: "config", target: "receiver", patch: { tier: 1 }, source: "monitor" },
      { ...base, type: "config", target: "both", patch: { tier: 1 }, preset: "robust", source: "monitor" },
      { ...base, type: "command", target: "receiver", kind: "timing-report", source: "monitor" },
      { ...base, type: "timing-report", summary: summary(), source: "receiver" },
      { ...base, type: "event", level: "warn", msg: "tilt the phone", source: "receiver" },
      { ...base, type: "bye" },
    ];
    for (const m of msgs) expect(parseMonitorMessage(m)).toEqual(m);
  });
  it("rejects wrong version, bad session id, unknown types and bad fields", () => {
    expect(parseMonitorMessage({ ...base, v: 2, type: "bye" })).toBeNull();
    expect(parseMonitorMessage({ ...base, session: "AAEC", type: "bye" })).toBeNull();
    expect(parseMonitorMessage({ ...base, type: "ack-result" })).toBeNull();
    expect(parseMonitorMessage({ ...base, type: "telemetry", tele: tele({ coverage: 1.5 }) })).toBeNull();
    expect(parseMonitorMessage({ ...base, type: "telemetry", tele: { ...tele(), tier: 9 } })).toBeNull();
    expect(parseMonitorMessage({ ...base, type: "telemetry", tele: tele({ errors: ["a", "b", "c", "d"] }) })).toBeNull();
    expect(parseMonitorMessage({ ...base, type: "config", target: "receiver", patch: { tier: 2, palette: 1 }, source: "monitor" })).toBeNull();
    expect(parseMonitorMessage({ ...base, type: "config", target: "receiver", patch: { tier: 9 }, source: "monitor" })).toBeNull();
    expect(parseMonitorMessage({ ...base, type: "command", target: "receiver", kind: "signal-test", source: "monitor" })).toBeNull();
    expect(parseMonitorMessage({ ...base, type: "event", level: "warn", msg: "x".repeat(501), source: "receiver" })).toBeNull();
    expect(parseMonitorMessage({ ...base, type: "timing-report", summary: { ...summary(), stage: "done" }, source: "receiver" })).toBeNull();
  });
  it("never throws on hostile input", () => {
    for (const raw of [null, undefined, 0, "x", [], {}, { type: "telemetry" }, { v: 1, session: SESSION, ts: "now", type: "bye" }, JSON.parse('{"v":1,"session":"AAECAwQFBgcICQoLDA0ODw==","ts":1,"type":"telemetry","tele":{"__proto__":{"x":1}}}')]) {
      expect(() => parseMonitorMessage(raw)).not.toThrow();
      expect(parseMonitorMessage(raw)).toBeNull();
    }
    expect(parseMonitorBody("{not json")).toBeNull();
    expect(parseMonitorBody("x".repeat(40_000))).toBeNull();
  });
  it("validates session ids", () => {
    expect(isSessionId(SESSION)).toBe(true);
    expect(isSessionId("AAEC")).toBe(false);
    expect(isSessionId("!!!")).toBe(false);
    expect(isSessionId(16)).toBe(false);
  });
});

describe("telemetry / timing builders", () => {
  const report = (tier: number | null, stage: BenchmarkReport["stage"] = "receiving"): BenchmarkReport =>
    ({
      stage,
      verdict: "Receiving.",
      tier,
      symbolSize: 8280,
      payloadBytes: 65536,
      inputs: 80,
      validFrames: 24,
      symbolsReceived: 30,
      symbolsNeeded: 100,
      fraction: 0.3,
      elapsedMs: 4000,
      timeToFirstFrameMs: 800,
      inputsPerSecond: 20,
      validFramesPerSecond: 6,
      goodputBytesPerSecond: 2048,
      recentLoss: 0.05,
      decodeMsPerFrame: 9,
      decoder: "native",
      verified: null,
      error: null,
    }) as BenchmarkReport;

  it("maps tiers to modes and carries the report numbers", () => {
    expect(telemetryFromBenchmarkReport(report(0), "receiver").mode).toBe("qr");
    expect(telemetryFromBenchmarkReport(report(2), "receiver").mode).toBe("grid");
    expect(telemetryFromBenchmarkReport(report(4), "receiver").mode).toBe("patch");
    expect(telemetryFromBenchmarkReport(report(5), "receiver").mode).toBe("learned");
    expect(telemetryFromBenchmarkReport(report(null, "no-input"), "receiver").mode).toBe("qr");
    const t = telemetryFromBenchmarkReport(report(2), "receiver", { qr: { symbolSize: 840, codesPerScreen: 1, holdRefreshes60: 6 } });
    expect(t.framesOk).toBe(24);
    expect(t.framesTotal).toBe(80);
    expect(t.symbolsOk).toBe(30);
    expect(t.coverage).toBe(0.3);
    expect(t.goodputBps).toBe(2048);
    expect(t.locked).toBe(true);
    expect(t.profile.qr?.symbolSize).toBe(840);
    expect(telemetryFromBenchmarkReport(report(2, "no-input"), "receiver").locked).toBe(false);
    expect(parseMonitorMessage({ v: 1, session: SESSION, ts: 1, type: "telemetry", tele: t })).not.toBeNull();
  });
  it("builds a timing summary that parses", () => {
    const s = timingSummaryFromBenchmarkReport(report(3, "verified"));
    expect(s.stage).toBe("verified");
    expect(s.mode).toBe("grid");
    expect(s.goodputBps).toBe(2048);
    expect(parseMonitorMessage({ v: 1, session: SESSION, ts: 1, type: "timing-report", summary: s, source: "receiver" })).not.toBeNull();
  });
});

describe("signed envelope", () => {
  it("round-trips, and rejects a wrong key, a stale envelope, tampering and a foreign domain", async () => {
    const key = new SoftwareSigningKey();
    const other = new SoftwareSigningKey();
    const session = fromB64url(SESSION);
    const body = JSON.stringify({ type: "bye", v: 1, session: SESSION, ts: 1 });
    const now = Math.floor(Date.now() / 1000);
    const bytes = await encodeMonitorEnvelope(key, session, body, now);
    expect(decodeMonitorEnvelope(bytes, key.publicKey, now)).toEqual({ session, ts: now, body });
    expect(() => decodeMonitorEnvelope(bytes, other.publicKey, now)).toThrow(/signature invalid/);
    expect(() => decodeMonitorEnvelope(bytes, key.publicKey, now + 121)).toThrow(/stale/);
    const tampered = new Uint8Array(bytes);
    tampered[tampered.length - 1]! ^= 1;
    expect(() => decodeMonitorEnvelope(tampered, key.publicKey, now)).toThrow();
    // Signed under the WebRTC "signal" domain: must not verify as a monitor envelope.
    const foreign = encodeCbor({ 1: "monitor", 2: session, 3: now, 4: body, 5: await signObject(key, "signal", { 1: "monitor", 2: session, 3: now, 4: body }) });
    expect(() => decodeMonitorEnvelope(foreign, key.publicKey, now)).toThrow(/signature invalid/);
    await expect(encodeMonitorEnvelope(key, new Uint8Array(8), body)).rejects.toThrow(/16 bytes/);
  });
});

describe("MonitorRateLimiter", () => {
  it("budgets control per minute and telemetry per second, per peer", () => {
    let now = 1_700_000_000_000;
    const lim = new MonitorRateLimiter({ nowMs: () => now });
    for (let i = 0; i < 10; i++) expect(lim.allow("peer-a", "control")).toBe(true);
    expect(lim.allow("peer-a", "control")).toBe(false);
    expect(lim.allow("peer-b", "control")).toBe(true); // other peer unaffected
    now += 61_000;
    expect(lim.allow("peer-a", "control")).toBe(true);
    for (let i = 0; i < 10; i++) expect(lim.allow("peer-a", "telemetry")).toBe(true);
    expect(lim.allow("peer-a", "telemetry")).toBe(false);
    now += 1000;
    expect(lim.allow("peer-a", "telemetry")).toBe(true);
  });
});

describe("MonitorAuditLog", () => {
  it("keeps the newest entries up to capacity", () => {
    const log = new MonitorAuditLog(3);
    log.add("patch_applied", "fp1", "a");
    log.add("patch_applied", "fp1", "b");
    log.add("patch_applied", "fp1", "c");
    log.add("patch_applied", "fp1", "d");
    expect(log.entries.map((e) => e.detail)).toEqual(["b", "c", "d"]);
    const seen: string[] = [];
    const log2 = new MonitorAuditLog(10, (e) => seen.push(e.kind));
    log2.add("unpaired_sender", "fp2", "x");
    expect(seen).toEqual(["unpaired_sender"]);
  });
});

// ------------------------------------------------------------------ session

interface World {
  peerKeys: SoftwareSigningKey;
  monitorKeys: SoftwareSigningKey;
  peerChain: ChainState;
  peerFp: string;
  peerDevice: string;
  strangerKeys: SoftwareSigningKey;
  strangerChain: ChainState;
  strangerFp: string;
  strangerDevice: string;
  now: () => number;
  setNow: (ms: number) => void;
}

async function makeWorld(): Promise<World> {
  let now = Date.now();
  const peerKeys = new SoftwareSigningKey();
  const monitorKeys = new SoftwareSigningKey();
  const strangerKeys = new SoftwareSigningKey();
  const { state: peerChain } = await createIdentity({ signing: peerKeys, agreementPublicKey: new SoftwareSigningKey().publicKey, label: "Peer", protection: "software" });
  const { state: strangerChain } = await createIdentity({ signing: strangerKeys, agreementPublicKey: new SoftwareSigningKey().publicKey, label: "Stranger", protection: "software" });
  return {
    peerKeys,
    monitorKeys,
    peerChain,
    peerFp: toB64url(peerChain.fingerprint),
    peerDevice: toB64url(compress(peerKeys.publicKey)),
    strangerKeys,
    strangerChain,
    strangerFp: toB64url(strangerChain.fingerprint),
    strangerDevice: toB64url(compress(strangerKeys.publicKey)),
    now: () => now,
    setNow: (ms: number) => {
      now = ms;
    },
  };
}

function peerIdentity(w: World): MonitorPeerIdentity {
  return { displayName: "Peer", chain: w.peerChain };
}

/** Flushes the fire-and-forget fake transport (microtasks, then a timer turn). */
const tick = () => new Promise<void>((r) => setTimeout(r, 0));

/** One inbound envelope, as the peer would send it. */
async function inbound(w: World, keys: SoftwareSigningKey, sessionB64: string, msg: MonitorMessage): Promise<Uint8Array> {
  return encodeMonitorEnvelope(keys, fromB64url(sessionB64), JSON.stringify(msg), Math.floor(w.now() / 1000));
}

interface SessionHarness {
  session: MonitorSession;
  applied: MonitorConfigPatch[];
  telemetry: MonitorTelemetry[];
  timingReports: MonitorTimingSummary[];
  commands: string[];
  sent: { toFp: string; toDevice: string | null; payload: Uint8Array }[];
}

function makeSession(w: World, role: "sender" | "receiver" = "receiver"): SessionHarness {
  const applied: MonitorConfigPatch[] = [];
  const telemetry: MonitorTelemetry[] = [];
  const timingReports: MonitorTimingSummary[] = [];
  const commands: string[] = [];
  const sent: { toFp: string; toDevice: string | null; payload: Uint8Array }[] = [];
  const session = new MonitorSession({
    role,
    device: "iPhone",
    keys: w.monitorKeys,
    resolvePeer: async (fp) => (fp === w.peerFp ? peerIdentity(w) : null),
    applyPatch: (p) => {
      applied.push(p);
      return Object.keys(p);
    },
    collectTiming: () => summary(),
    send: (toFp, toDevice, payload) => {
      sent.push({ toFp, toDevice, payload });
      return true;
    },
    onTelemetry: (t) => telemetry.push(t),
    onTimingReport: (s) => timingReports.push(s),
    onCommand: (k) => commands.push(k),
    nowMs: w.now,
  });
  return { session, applied, telemetry, timingReports, commands, sent };
}

describe("MonitorSession pairing gate", () => {
  it("accepts a hello from a paired peer and establishes the session", async () => {
    const w = await makeWorld();
    const h = makeSession(w);
    const out = await h.session.handleSignal(w.peerFp, w.peerDevice, await inbound(w, w.peerKeys, SESSION, { type: "hello", v: 1, session: SESSION, role: "sender", device: "Mac", ts: w.now() }));
    expect(out.accepted).toBe(true);
    expect(h.session.active).toBe(true);
    expect(h.session.peer).toBe(w.peerFp);
    expect(h.session.audit.entries.some((e) => e.kind === "session_started")).toBe(true);
  });

  it("rejects an unpaired sender's patch — nothing is applied, the rejection is audited", async () => {
    const w = await makeWorld();
    const h = makeSession(w);
    const payload = await inbound(w, w.strangerKeys, SESSION, { type: "hello", v: 1, session: SESSION, role: "sender", device: "Stranger", ts: w.now() });
    // The stranger cannot even open a session: resolvePeer returns null for its fingerprint.
    const hello = await h.session.handleSignal(w.strangerFp, w.strangerDevice, payload);
    expect(hello.accepted).toBe(false);
    expect(hello.reason).toMatch(/not a paired peer/);
    expect(h.session.active).toBe(false);
    expect(h.applied).toEqual([]);
    expect(h.session.audit.entries.map((e) => e.kind)).toContain("unpaired_sender");

    // And a config patch smuggled in as a first message from the stranger is rejected the same way.
    const patch = await inbound(w, w.strangerKeys, SESSION, { type: "config", v: 1, session: SESSION, target: "receiver", patch: { tier: 0 }, source: "monitor", ts: w.now() });
    const out = await h.session.handleSignal(w.strangerFp, w.strangerDevice, patch);
    expect(out.accepted).toBe(false);
    expect(h.applied).toEqual([]);
    expect(h.session.audit.entries.filter((e) => e.kind === "unpaired_sender")).toHaveLength(2);
  });

  it("rejects a paired fingerprint speaking from an unknown device", async () => {
    const w = await makeWorld();
    const h = makeSession(w);
    const out = await h.session.handleSignal(w.peerFp, toB64url(compress(new SoftwareSigningKey().publicKey)), await inbound(w, w.peerKeys, SESSION, { type: "hello", v: 1, session: SESSION, role: "sender", device: "Mac", ts: w.now() }));
    expect(out.accepted).toBe(false);
    expect(out.reason).toMatch(/not in the paired contact's chain/);
  });

  it("rejects a tampered envelope and a stale one", async () => {
    const w = await makeWorld();
    const h = makeSession(w);
    const good = await inbound(w, w.peerKeys, SESSION, { type: "hello", v: 1, session: SESSION, role: "sender", device: "Mac", ts: w.now() });
    const tampered = new Uint8Array(good);
    tampered[10]! ^= 1;
    expect((await h.session.handleSignal(w.peerFp, w.peerDevice, tampered)).accepted).toBe(false);
    w.setNow(w.now() + 200_000);
    expect((await h.session.handleSignal(w.peerFp, w.peerDevice, good)).accepted).toBe(false);
    expect(h.session.audit.entries.some((e) => e.kind === "message_rejected")).toBe(true);
  });

  it("rejects a first message that is not a hello, and oversize envelopes", async () => {
    const w = await makeWorld();
    const h = makeSession(w);
    const out = await h.session.handleSignal(w.peerFp, w.peerDevice, await inbound(w, w.peerKeys, SESSION, { type: "telemetry", v: 1, session: SESSION, tele: tele(), ts: w.now() }));
    expect(out.accepted).toBe(false);
    expect(out.reason).toMatch(/not a hello/);
    expect((await h.session.handleSignal(w.peerFp, w.peerDevice, new Uint8Array(70 * 1024))).accepted).toBe(false);
  });
});

describe("MonitorSession config + commands", () => {
  async function established(w: World, h: SessionHarness): Promise<void> {
    const out = await h.session.handleSignal(w.peerFp, w.peerDevice, await inbound(w, w.peerKeys, SESSION, { type: "hello", v: 1, session: SESSION, role: "monitor", device: "Mac", ts: w.now() }));
    expect(out.accepted).toBe(true);
  }

  it("applies a valid patch and audits it; rejects a wrong-target patch", async () => {
    const w = await makeWorld();
    const h = makeSession(w, "receiver");
    await established(w, h);
    const out = await h.session.handleSignal(
      w.peerFp,
      w.peerDevice,
      await inbound(w, w.peerKeys, SESSION, { type: "config", v: 1, session: SESSION, target: "receiver", patch: { tier: 1, qrCodesPerScreen: 2 }, preset: "robust", source: "monitor", ts: w.now() }),
    );
    expect(out.accepted).toBe(true);
    expect(h.applied).toEqual([{ tier: 1, qrCodesPerScreen: 2 }]);
    const entry = h.session.audit.entries.find((e) => e.kind === "patch_applied");
    expect(entry?.detail).toMatch(/tier, qrCodesPerScreen/);
    expect(entry?.detail).toMatch(/preset robust/);
    const wrong = await h.session.handleSignal(
      w.peerFp,
      w.peerDevice,
      await inbound(w, w.peerKeys, SESSION, { type: "config", v: 1, session: SESSION, target: "sender", patch: { tier: 1 }, source: "monitor", ts: w.now() }),
    );
    expect(wrong.accepted).toBe(false);
    expect(h.applied).toHaveLength(1);
    expect(h.session.audit.entries.some((e) => e.kind === "patch_rejected")).toBe(true);
  });

  it("rejects a malformed config whole (unknown patch key never applies)", async () => {
    const w = await makeWorld();
    const h = makeSession(w);
    await established(w, h);
    const out = await h.session.handleSignal(
      w.peerFp,
      w.peerDevice,
      await inbound(w, w.peerKeys, SESSION, { type: "config", v: 1, session: SESSION, target: "receiver", patch: { tier: 1, palette: 2 } as unknown as MonitorConfigPatch, source: "monitor", ts: w.now() }),
    );
    expect(out.accepted).toBe(false);
    expect(h.applied).toEqual([]);
    expect(h.session.audit.entries.some((e) => e.kind === "message_rejected")).toBe(true);
  });

  it("rate-limits control messages per peer and recovers after a minute", async () => {
    const w = await makeWorld();
    const h = makeSession(w);
    await established(w, h);
    for (let i = 0; i < 10; i++) {
      const out = await h.session.handleSignal(
        w.peerFp,
        w.peerDevice,
        await inbound(w, w.peerKeys, SESSION, { type: "command", v: 1, session: SESSION, target: "receiver", kind: "restart", source: "monitor", ts: w.now() }),
      );
      expect(out.accepted).toBe(true);
    }
    const limited = await h.session.handleSignal(
      w.peerFp,
      w.peerDevice,
      await inbound(w, w.peerKeys, SESSION, { type: "command", v: 1, session: SESSION, target: "receiver", kind: "restart", source: "monitor", ts: w.now() }),
    );
    expect(limited.accepted).toBe(false);
    expect(limited.reason).toMatch(/rate limit/);
    expect(h.session.audit.entries.some((e) => e.kind === "rate_limited")).toBe(true);
    expect(h.commands).toHaveLength(10);
    w.setNow(w.now() + 61_000);
    const ok = await h.session.handleSignal(
      w.peerFp,
      w.peerDevice,
      await inbound(w, w.peerKeys, SESSION, { type: "command", v: 1, session: SESSION, target: "receiver", kind: "restart", source: "monitor", ts: w.now() }),
    );
    expect(ok.accepted).toBe(true);
  });

  it("rate-limits telemetry (burst 10/s) without blocking control", async () => {
    const w = await makeWorld();
    const h = makeSession(w);
    await established(w, h);
    for (let i = 0; i < 10; i++) {
      expect((await h.session.handleSignal(w.peerFp, w.peerDevice, await inbound(w, w.peerKeys, SESSION, { type: "telemetry", v: 1, session: SESSION, tele: tele(), ts: w.now() }))).accepted).toBe(true);
    }
    expect((await h.session.handleSignal(w.peerFp, w.peerDevice, await inbound(w, w.peerKeys, SESSION, { type: "telemetry", v: 1, session: SESSION, tele: tele(), ts: w.now() }))).accepted).toBe(false);
    expect(h.telemetry).toHaveLength(10);
    // Control still flows: the telemetry bucket is separate.
    expect((await h.session.handleSignal(w.peerFp, w.peerDevice, await inbound(w, w.peerKeys, SESSION, { type: "command", v: 1, session: SESSION, target: "receiver", kind: "stop", source: "monitor", ts: w.now() }))).accepted).toBe(true);
  });

  it("answers timing-report with the current summary", async () => {
    const w = await makeWorld();
    const h = makeSession(w);
    await established(w, h);
    const out = await h.session.handleSignal(
      w.peerFp,
      w.peerDevice,
      await inbound(w, w.peerKeys, SESSION, { type: "command", v: 1, session: SESSION, target: "receiver", kind: "timing-report", source: "monitor", ts: w.now() }),
    );
    expect(out.accepted).toBe(true);
    expect(h.sent).toHaveLength(1);
    const reply = decodeMonitorEnvelope(h.sent[0]!.payload, w.monitorKeys.publicKey, Math.floor(w.now() / 1000));
    const msg = parseMonitorBody(reply.body);
    expect(msg?.type).toBe("timing-report");
    if (msg?.type === "timing-report") {
      expect(msg.summary.stage).toBe("receiving");
      expect(msg.summary.goodputBps).toBe(2048);
      expect(msg.source).toBe("receiver");
    }
    expect(h.session.audit.entries.some((e) => e.kind === "command_received" && e.detail.includes("timing-report"))).toBe(true);
  });

  it("rejects a message on a different session id once established, and ends on bye", async () => {
    const w = await makeWorld();
    const h = makeSession(w);
    await established(w, h);
    // One non-hello message establishes the session.
    await h.session.handleSignal(w.peerFp, w.peerDevice, await inbound(w, w.peerKeys, SESSION, { type: "telemetry", v: 1, session: SESSION, tele: tele(), ts: w.now() }));
    const other = "MTExMTExMTExMTExMTExMQ=="; // 16 bytes of 0x11
    const out = await h.session.handleSignal(w.peerFp, w.peerDevice, await inbound(w, w.peerKeys, other, { type: "telemetry", v: 1, session: other, tele: tele(), ts: w.now() }));
    expect(out.accepted).toBe(false);
    expect(out.reason).toMatch(/session id mismatch/);
    const bye = await h.session.handleSignal(w.peerFp, w.peerDevice, await inbound(w, w.peerKeys, SESSION, { type: "bye", v: 1, session: SESSION, ts: w.now() }));
    expect(bye.accepted).toBe(true);
    expect(h.session.active).toBe(false);
    expect(h.session.audit.entries.some((e) => e.kind === "session_ended")).toBe(true);
  });
});

describe("MonitorSession two-sided over a fake transport", () => {
  it("hello, telemetry and a config patch flow both ways between paired peers", async () => {
    const w = await makeWorld();
    const now = Date.now();
    const nowMs = () => now;
    const receivedTele: MonitorTelemetry[] = [];
    const applied: MonitorConfigPatch[] = [];
    const receivedTiming: MonitorTimingSummary[] = [];

    // B is the monitor; its own identity chain is what A resolves in the pairing gate.
    const { state: monitorChain } = await createIdentity({ signing: w.monitorKeys, agreementPublicKey: new SoftwareSigningKey().publicKey, label: "Monitor", protection: "software" });
    const monitorFp = toB64url(monitorChain.fingerprint);
    const aFp = w.peerFp; // A is the filming phone (receiver role)
    const aDevice = w.peerDevice;
    const bDevice = toB64url(compress(w.monitorKeys.publicKey));

    // Each side's `send` delivers straight to the other side's handleSignal.
    let a: MonitorSession;
    let b: MonitorSession;
    const link = async (from: "a" | "b", payload: Uint8Array) => {
      if (from === "a") await b.handleSignal(aFp, aDevice, payload);
      else await a.handleSignal(monitorFp, bDevice, payload);
    };
    a = new MonitorSession({
      role: "receiver",
      device: "iPhone",
      keys: w.peerKeys,
      resolvePeer: async (fp) => (fp === monitorFp ? { displayName: "Monitor", chain: monitorChain } : null),
      applyPatch: (p) => {
        applied.push(p);
        return Object.keys(p);
      },
      collectTiming: () => summary(),
      send: (_toFp, _toDevice, payload) => {
        void link("a", payload);
        return true;
      },
      onTelemetry: (t) => receivedTele.push(t),
      nowMs,
    });
    b = new MonitorSession({
      role: "sender",
      device: "Mac",
      keys: w.monitorKeys,
      resolvePeer: async (fp) => (fp === aFp ? { displayName: "Filming phone", chain: w.peerChain } : null),
      applyPatch: (p) => {
        applied.push(p);
        return Object.keys(p);
      },
      collectTiming: () => summary(),
      send: (_toFp, _toDevice, payload) => {
        void link("b", payload);
        return true;
      },
      onTelemetry: (t) => receivedTele.push(t),
      onTimingReport: (s) => receivedTiming.push(s),
      nowMs,
    });

    // B (monitor) starts a session with A; A adopts the hello, then publishes telemetry; B patches A.
    await b.start(aFp, aDevice);
    await tick();
    expect(a.active).toBe(true);
    expect(b.active).toBe(true);
    expect(a.session).toBe(b.session);
    await a.publishTelemetry(tele({ role: "receiver" }));
    await tick();
    expect(receivedTele).toHaveLength(1);
    expect(receivedTele[0]?.framesOk).toBe(12);
    await b.sendConfig("receiver", { tier: 1 });
    await tick();
    expect(applied).toEqual([{ tier: 1 }]);
    await b.sendCommand("receiver", "timing-report");
    await tick();
    await tick();
    expect(receivedTiming).toHaveLength(1);
    expect(receivedTiming[0]?.stage).toBe("receiving");
    expect(receivedTiming[0]?.goodputBps).toBe(2048);
    expect(b.audit.entries.some((e) => e.kind === "message_rejected")).toBe(false);
  });
});
