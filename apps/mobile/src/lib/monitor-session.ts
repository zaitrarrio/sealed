/**
 * Monitor session wiring (Phase 3b): binds the core `MonitorSession` (packages/core/src/facet/monitor.ts)
 * to the app's presence socket, device keys and pinned contacts.
 *
 * Transport is the presence socket's `signal` frames — the same channel live transfers use, relayed
 * cross-identity by IdentityDO with a relay-asserted `from_fp`. The session's pairing gate resolves the
 * sender against the pinned contacts (`resolvePairedPeer`, the claim-and-approve pairing); a revoked
 * device cannot even authenticate to the presence socket, so the cached chain below is the local pin
 * check on top of the relay's own revocation check. Pass a custom `resolvePeer` to refresh the chain
 * (paired.ts `refreshContact`) instead.
 *
 * The settings a remote patch may change live in the screen that owns them (Benchmark, for the optical
 * settings): the screen passes a `MonitorSettingsSink` whose setters update its state, and
 * `applyMonitorPatch` maps each allowlisted key onto it. Nothing here touches the transfer wire format.
 */
import {
  MonitorSession,
  fromB64url,
  isMonitorEnvelope,
  toB64url,
  type DeviceKeys,
  type MonitorAuditEntry,
  type MonitorCommandKind,
  type MonitorConfigPatch,
  type MonitorPeerIdentity,
  type MonitorTelemetry,
  type MonitorTimingSummary,
  type PresenceServerFrame,
  type FecLevel,
  type QrStreamSetting,
  type Tier,
} from "@sealed/core";
import { cachedChain, getContact } from "./contacts-store";
import type { PresenceSocket } from "./presence";

/** The settings a remote patch may change on this device; the owning screen provides the setters. */
export interface MonitorSettingsSink {
  setTier(tier: Tier): void;
  setTiers(tiers: readonly Tier[]): void;
  setQrStream(patch: Partial<QrStreamSetting>): void;
  setDecoder(decoder: "auto" | "native" | "javascript"): void;
  setFecLevel?(fecLevel: FecLevel): void;
}

/**
 * Applies an already-validated patch to a sink; returns the keys actually changed. Pure (unit-tested);
 * `MonitorSession` calls this through its `applyPatch` callback after the pairing gate and validation.
 */
export function applyMonitorPatch(sink: MonitorSettingsSink, patch: MonitorConfigPatch): string[] {
  const applied: string[] = [];
  if (patch.tier !== undefined) {
    sink.setTier(patch.tier);
    applied.push("tier");
  }
  if (patch.tiers !== undefined) {
    sink.setTiers(patch.tiers);
    applied.push("tiers");
  }
  if (patch.qrSymbolSize !== undefined || patch.qrCodesPerScreen !== undefined || patch.qrHoldRefreshes60 !== undefined) {
    sink.setQrStream({
      ...(patch.qrSymbolSize !== undefined ? { symbolSize: patch.qrSymbolSize } : {}),
      ...(patch.qrCodesPerScreen !== undefined ? { codesPerScreen: patch.qrCodesPerScreen } : {}),
      ...(patch.qrHoldRefreshes60 !== undefined ? { holdRefreshes60: patch.qrHoldRefreshes60 } : {}),
    });
    applied.push("qrStream");
  }
  if (patch.fecLevel !== undefined && sink.setFecLevel) {
    sink.setFecLevel(patch.fecLevel);
    applied.push("fecLevel");
  }
  if (patch.decoder !== undefined) {
    sink.setDecoder(patch.decoder);
    applied.push("decoder");
  }
  return applied;
}

/**
 * Pairing-gate resolver over the app's pinned contacts (same shape as the live receiver's
 * `resolveSender` in inbox.ts). Null when the fingerprint is not a pinned contact, is blocked, or has
 * no cached chain.
 */
export async function resolvePairedPeer(fp: string): Promise<MonitorPeerIdentity | null> {
  const rec = await getContact(fp);
  if (!rec || rec.blocked) return null;
  const chain = cachedChain(rec);
  if (!chain) return null;
  return { displayName: rec.displayName, chain };
}

export interface MonitorSessionHandle {
  session: MonitorSession;
  /** Starts a session with a paired peer; returns the session id (base64url). */
  start(peerFp: string, peerDevice?: string | null): Promise<string>;
  /** Ends the session and detaches from the presence socket. */
  stop(): Promise<void>;
  /** Publishes this device's telemetry to the peer (no-op when no session is active). */
  publishTelemetry(tele: MonitorTelemetry): Promise<boolean>;
}

export interface CreateMonitorSessionOptions {
  role: "sender" | "receiver";
  /** Short human label for this device (no PII — model/OS family only). */
  device: string;
  keys: DeviceKeys;
  presence: PresenceSocket;
  sink: MonitorSettingsSink;
  /** Current timing summary for `timing-report` replies; null when nothing is running. */
  collectTiming: () => MonitorTimingSummary | null;
  resolvePeer?: (fp: string) => Promise<MonitorPeerIdentity | null>;
  onTelemetry?: (tele: MonitorTelemetry, fromFp: string) => void;
  onTimingReport?: (summary: MonitorTimingSummary, fromFp: string) => void;
  onCommand?: (kind: MonitorCommandKind, fromFp: string) => void;
  onEvent?: (level: "info" | "warn" | "error", msg: string, fromFp: string) => void;
  onAudit?: (entry: MonitorAuditEntry) => void;
}

/** Creates a monitor session bound to a presence socket; returns the handle (call `stop` to detach). */
export function createMonitorSession(o: CreateMonitorSessionOptions): MonitorSessionHandle {
  const session = new MonitorSession({
    role: o.role,
    device: o.device,
    keys: o.keys.signing,
    resolvePeer: o.resolvePeer ?? resolvePairedPeer,
    applyPatch: (patch) => applyMonitorPatch(o.sink, patch),
    collectTiming: o.collectTiming,
    send: (toFp, toDevice, payload) =>
      o.presence.send({
        type: "signal",
        to_fp: toFp,
        ...(toDevice ? { to_device: toDevice } : {}),
        payload: toB64url(payload),
      }),
    ...(o.onTelemetry ? { onTelemetry: o.onTelemetry } : {}),
    ...(o.onTimingReport ? { onTimingReport: o.onTimingReport } : {}),
    ...(o.onCommand ? { onCommand: o.onCommand } : {}),
    ...(o.onEvent ? { onEvent: o.onEvent } : {}),
    ...(o.onAudit ? { onAudit: o.onAudit } : {}),
  });

  const unsubscribe = o.presence.on((frame: PresenceServerFrame) => {
    if (frame.type !== "signal") return;
    let bytes: Uint8Array;
    try {
      bytes = fromB64url(frame.payload);
    } catch {
      return;
    }
    // WebRTC signaling shares this socket: only monitor envelopes reach the session.
    if (!isMonitorEnvelope(bytes)) return;
    void session.handleSignal(frame.from_fp, frame.from_device, bytes).catch(() => undefined);
  });

  return {
    session,
    start: (peerFp, peerDevice) => session.start(peerFp, peerDevice),
    stop: async () => {
      unsubscribe();
      await session.stop();
    },
    publishTelemetry: (tele) => session.publishTelemetry(tele),
  };
}
