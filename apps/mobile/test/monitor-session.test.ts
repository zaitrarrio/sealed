/**
 * Monitor session wiring (Phase 3b): patch mapping onto a settings sink, and a full session over a
 * fake presence socket — hello from a paired peer, a config patch applied, an unpaired sender's patch
 * rejected, and WebRTC signaling frames ignored without an audit entry.
 */
import { compress, createIdentity, encodeMonitorEnvelope, fromB64url, SoftwareAgreementKey, SoftwareSigningKey, toB64url, type MonitorTelemetry, type PresenceClientFrame, type PresenceServerFrame, type QrStreamSetting } from "@sealed/core";
import { describe, expect, it } from "vitest";
import { applyMonitorPatch, createMonitorSession, type MonitorSettingsSink } from "../src/lib/monitor-session";

function sinkRecorder() {
  const calls: string[] = [];
  const sink: MonitorSettingsSink = {
    setTier: (t) => calls.push(`tier=${t}`),
    setTiers: (ts) => calls.push(`tiers=${ts.join(",")}`),
    setQrStream: (p: Partial<QrStreamSetting>) => calls.push(`qr=${JSON.stringify(p)}`),
    setDecoder: (d) => calls.push(`decoder=${d}`),
  };
  return { sink, calls };
}

describe("applyMonitorPatch", () => {
  it("maps each allowlisted key onto the sink and returns the applied keys", () => {
    const { sink, calls } = sinkRecorder();
    expect(applyMonitorPatch(sink, { tier: 3, tiers: [1, 2], qrSymbolSize: 1664, qrCodesPerScreen: 2, qrHoldRefreshes60: 3, decoder: "javascript" })).toEqual(["tier", "tiers", "qrStream", "decoder"]);
    expect(calls).toEqual(["tier=3", "tiers=1,2", 'qr={"symbolSize":1664,"codesPerScreen":2,"holdRefreshes60":3}', "decoder=javascript"]);
  });
  it("applies only the keys present and merges the QR fields into one call", () => {
    const { sink, calls } = sinkRecorder();
    expect(applyMonitorPatch(sink, { qrHoldRefreshes60: 2 })).toEqual(["qrStream"]);
    expect(calls).toEqual(['qr={"holdRefreshes60":2}']);
    expect(applyMonitorPatch(sink, {})).toEqual([]);
  });
});

describe("createMonitorSession over a fake presence socket", () => {
  interface FakePresence {
    sent: PresenceClientFrame[];
    listeners: ((f: PresenceServerFrame) => void)[];
    send(frame: PresenceClientFrame): boolean;
    on(l: (f: PresenceServerFrame) => void): () => void;
  }

  function fakePresence(): FakePresence {
    const p: FakePresence = {
      sent: [],
      listeners: [],
      send(frame) {
        p.sent.push(frame);
        return true;
      },
      on(l) {
        p.listeners.push(l);
        return () => {
          p.listeners = p.listeners.filter((x) => x !== l);
        };
      },
    };
    return p;
  }

  it("runs a paired session: hello, telemetry in, config applied; stranger rejected; WebRTC ignored", async () => {
    const peerKeys = new SoftwareSigningKey();
    const monitorKeys = new SoftwareSigningKey();
    const agreement = new SoftwareAgreementKey();
    const { state: peerChain } = await createIdentity({ signing: peerKeys, agreementPublicKey: agreement.publicKey, label: "Peer", protection: "software" });
    const peerFp = toB64url(peerChain.fingerprint);
    const peerDevice = toB64url(compress(peerKeys.publicKey));
    const strangerKeys = new SoftwareSigningKey();
    const { state: strangerChain } = await createIdentity({ signing: strangerKeys, agreementPublicKey: agreement.publicKey, label: "Stranger", protection: "software" });
    const strangerFp = toB64url(strangerChain.fingerprint);
    const strangerDevice = toB64url(compress(strangerKeys.publicKey));

    const presence = fakePresence();
    const { sink, calls } = sinkRecorder();
    const seenTele: MonitorTelemetry[] = [];
    const audits: string[] = [];
    const handle = createMonitorSession({
      role: "receiver",
      device: "iPhone",
      keys: { signing: monitorKeys, agreement },
      presence: presence as never,
      sink,
      collectTiming: () => null,
      resolvePeer: async (fp) => (fp === peerFp ? { displayName: "Peer", chain: peerChain } : null),
      onTelemetry: (t) => seenTele.push(t),
      onAudit: (e) => audits.push(e.kind),
    });

    // The monitor starts a session with the peer: one signal frame, a monitor envelope.
    await handle.start(peerFp, peerDevice);
    expect(presence.sent).toHaveLength(1);
    expect(presence.sent[0]?.type).toBe("signal");
    const sessionId = handle.session.session;
    expect(sessionId).not.toBeNull();

    const deliver = async (fromFp: string, fromDevice: string, keys: SoftwareSigningKey, msg: unknown) => {
      const payload = toB64url(await encodeMonitorEnvelope(keys, fromB64url(sessionId!), JSON.stringify(msg)));
      for (const l of [...presence.listeners]) l({ type: "signal", from_fp: fromFp, from_device: fromDevice, payload });
      await new Promise((r) => setTimeout(r, 0));
    };

    // Peer answers the hello, then publishes telemetry: both arrive.
    await deliver(peerFp, peerDevice, peerKeys, { type: "hello", v: 1, session: sessionId, role: "sender", device: "Mac", ts: Date.now() });
    expect(handle.session.active).toBe(true);
    const tele: MonitorTelemetry = {
      v: 1,
      role: "sender",
      ts: Date.now(),
      locked: true,
      stage: "receiving",
      tier: 2,
      mode: "grid",
      decoder: "native",
      framesOk: 5,
      framesTotal: 20,
      symbolsOk: 10,
      symbolsNeeded: 50,
      coverage: 0.2,
      goodputBps: 1024,
      fps: 15,
      decodeMs: 8,
      errors: [],
      profile: { tier: 2, qr: null },
    };
    await deliver(peerFp, peerDevice, peerKeys, { type: "telemetry", v: 1, session: sessionId, tele, ts: Date.now() });
    expect(seenTele).toHaveLength(1);
    expect(seenTele[0]?.framesOk).toBe(5);

    // The peer pushes a config patch: applied through the sink.
    await deliver(peerFp, peerDevice, peerKeys, { type: "config", v: 1, session: sessionId, target: "receiver", patch: { tier: 1 }, source: "sender", ts: Date.now() });
    expect(calls).toEqual(["tier=1"]);
    expect(audits).toContain("patch_applied");

    // A stranger's patch (valid envelope, unknown fingerprint): rejected, nothing applied.
    const before = calls.length;
    await deliver(strangerFp, strangerDevice, strangerKeys, { type: "config", v: 1, session: sessionId, target: "receiver", patch: { tier: 0 }, source: "sender", ts: Date.now() });
    expect(calls).toHaveLength(before);
    expect(audits).toContain("unpaired_sender");

    // A WebRTC offer on the same socket is not monitor traffic: ignored, no audit entry.
    const auditCount = audits.length;
    for (const l of [...presence.listeners]) {
      l({ type: "signal", from_fp: peerFp, from_device: peerDevice, payload: toB64url(new TextEncoder().encode('{"kind":"offer"}')) });
    }
    await new Promise((r) => setTimeout(r, 0));
    expect(audits).toHaveLength(auditCount);

    await handle.stop();
    expect(handle.session.active).toBe(false);
  });
});
