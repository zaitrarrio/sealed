/**
 * Live Paired transfers (spec §6.4.3, ADR-0013) over a WebRTC data channel, signaled through the presence
 * socket with messages signed by the device signing key (protocol/live.ts). The DTLS fingerprint is part of
 * each signed offer/answer and must match the SDP, binding the peer connection to pinned identities.
 *
 * The channel carries a complete Envelope: hello (wrap) → manifest part → sealed segments in 60 KiB chunks.
 * The receiver acknowledges every verified segment; the sender treats 15 s without an acknowledgement (or an
 * ICE failure) as a stall and the caller falls back to stored delivery.
 *
 * The Live hybrid wrap goes to the active chain device that signed the answer.
 * One-time prekeys are reserved for stored deliveries. Classical Live wraps
 * remain readable from older clients.
 */
import {
  DEVICE_KEY_PREKEY_ID,
  EnvelopeBuilder,
  EnvelopeReader,
  PayloadExtractor,
  SegmentAssembler,
  compress,
  ctEqual,
  decodeFrame,
  decodeSignal,
  dtlsMatches,
  encodeFrame,
  encodeSignal,
  fromB64url,
  newSessionId,
  randomBytes,
  sdpFingerprint,
  segmentFrames,
  toB64url,
  unwrapKey,
  type ChainState,
  type DeviceKeys,
  type DeviceRecord,
  type EnvelopeInput,
  type ExtractSink,
  type Manifest,
  type PresenceServerFrame,
  type RelayClient,
  type SignalMessage,
} from "@sealed/core";
import { commitLiveDownload } from "@sealed/core/signal/receive-commit";
import { checkHybridMembership, hybridForSigner, lookupHybridTargets, resolveHybridSender } from "@sealed/core/protocol/hybrid-targets";
import { buf } from "./bytes";
import { getContact } from "./contacts-store";
import type { PresenceSocket } from "./presence";
import { session } from "./session";

export const LIVE_STALL_MS = 15_000;
const ICE_GATHER_MS = 3_000;
const BUFFER_HIGH = 1024 * 1024;
const BUFFER_LOW = 256 * 1024;
const LIVE_TTL_SECONDS = 3600;

/** The last segment might already have arrived. Retrying here would create a second delivery. */
export class LiveUnconfirmed extends Error {}

async function contactPin(fp: string) {
  const contact = await getContact(fp);
  if (!contact || contact.blocked) throw new Error("Contact changed. Verify the contact.");
  return contact.hybridDeviceId;
}

export class LiveStall extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LiveStall";
  }
}

async function iceServers(client: RelayClient): Promise<RTCIceServer[]> {
  try {
    const t = await client.turn();
    return t.ice_servers.map((s) => ({ urls: s.urls, ...(s.username ? { username: s.username } : {}), ...(s.credential ? { credential: s.credential } : {}) }));
  } catch {
    return [];
  }
}

/** Waits for ICE gathering to finish (or a timeout) so the SDP carries candidates (non-trickle). */
function gathered(pc: RTCPeerConnection, ms = ICE_GATHER_MS): Promise<void> {
  if (pc.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      pc.removeEventListener("icegatheringstatechange", check);
      resolve();
    }
    function check() {
      if (pc.iceGatheringState === "complete") done();
    }
    pc.addEventListener("icegatheringstatechange", check);
  });
}

async function sendSignal(presence: PresenceSocket, keys: DeviceKeys, toFp: string, toDevice: string | undefined, m: SignalMessage): Promise<void> {
  const payload = toB64url(await encodeSignal(keys.signing, m));
  if (!presence.send({ type: "signal", to_fp: toFp, ...(toDevice ? { to_device: toDevice } : {}), payload })) throw new LiveStall("presence connection is not open");
}

function findDevice(chain: ChainState, compressedSigning: string): DeviceRecord | undefined {
  const target = fromB64url(compressedSigning);
  for (const d of chain.devices.values()) if (d.revokedSeq === undefined && ctEqual(compress(d.signingPublicKey), target)) return d;
  return undefined;
}

function waitOpen(dc: RTCDataChannel, signal: AbortSignal): Promise<void> {
  if (signal.aborted || dc.readyState === "closed" || dc.readyState === "closing") return Promise.reject(new LiveStall("live connection unavailable"));
  if (dc.readyState === "open") return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new LiveStall("live connection did not open"));
    signal.addEventListener("abort", onAbort, { once: true });
    dc.addEventListener("open", () => resolve(), { once: true });
    dc.addEventListener("close", () => reject(new LiveStall("live channel closed")), { once: true });
  });
}

async function drain(dc: RTCDataChannel, signal: AbortSignal): Promise<void> {
  if (signal.aborted || dc.readyState !== "open") throw new LiveStall("Live send interrupted.");
  if (dc.bufferedAmount <= BUFFER_HIGH) return;
  await new Promise<void>((resolve, reject) => {
    dc.bufferedAmountLowThreshold = BUFFER_LOW;
    const onLow = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      reject(new LiveStall("live channel closed"));
    };
    const cleanup = () => {
      signal.removeEventListener("abort", onClose);
      dc.removeEventListener("bufferedamountlow", onLow);
      dc.removeEventListener("close", onClose);
    };
    signal.addEventListener("abort", onClose, { once: true });
    dc.addEventListener("bufferedamountlow", onLow);
    dc.addEventListener("close", onClose);
  });
}

export interface LiveSendOptions {
  client: RelayClient;
  presence: PresenceSocket;
  keys: DeviceKeys;
  self: { fingerprint: Uint8Array; label: string; chain: ChainState };
  recipient: ChainState;
  files: readonly EnvelopeInput[];
  source?: string;
  onProgress?: (sentBytes: number, totalBytes: number) => void;
  signal?: AbortSignal;
  checkRelease?: () => Promise<void>;
}

/**
 * Sends files live to whichever online device of `recipient` answers first. Resolves when the receiver has
 * acknowledged every segment; rejects with LiveStall on ICE failure or 15 s without progress.
 */
export async function sendLive(o: LiveSendOptions): Promise<{ transferId: string; manifest: Manifest; device: string }> {
  const { requireHybridWrites } = await import("./hybrid-writes");
  requireHybridWrites();
  const session = newSessionId();
  const toFp = toB64url(o.recipient.fingerprint);
  const pc = new RTCPeerConnection({ iceServers: await iceServers(o.client) });
  const dc = pc.createDataChannel("sealed", { ordered: true });
  dc.binaryType = "arraybuffer";
  const stall = new AbortController();
  let stallTimer: ReturnType<typeof setTimeout> | null = null;
  const bump = () => {
    if (stallTimer) clearTimeout(stallTimer);
    stallTimer = setTimeout(() => stall.abort(), LIVE_STALL_MS);
  };
  const outer = o.signal;
  const onOuterAbort = () => stall.abort();
  outer?.addEventListener("abort", onOuterAbort, { once: true });
  let lastSent = false;
  let peerDevice: string | null = null;
  let unsubscribe: (() => void) | null = null;
  try {
    if (outer?.aborted) throw new LiveStall("Live send cancelled.");
    bump();
    await pc.setLocalDescription(await pc.createOffer());
    await gathered(pc);
    const offerSdp = pc.localDescription?.sdp ?? "";
    const fp = sdpFingerprint(offerSdp);
    if (!fp) throw new LiveStall("no DTLS fingerprint in the local offer");

    if (stall.signal.aborted) throw new LiveStall("Live send interrupted.");
    const answered = new Promise<{ device: DeviceRecord; deviceId: string; msg: SignalMessage }>((resolve, reject) => {
      stall.signal.addEventListener("abort", () => reject(new LiveStall("no live answer")), { once: true });
      unsubscribe = o.presence.on((frame: PresenceServerFrame) => {
        if (frame.type !== "signal" || frame.from_fp !== toFp) return;
        const dev = findDevice(o.recipient, frame.from_device);
        if (!dev) return;
        let msg: SignalMessage;
        try {
          msg = decodeSignal(fromB64url(frame.payload), dev.signingPublicKey);
        } catch {
          return;
        }
        if (!ctEqual(msg.session, session)) return;
        if (msg.kind === "answer" && !peerDevice) {
          if (!dtlsMatches(msg)) {
            reject(new LiveStall("the answer's DTLS fingerprint does not match its signature"));
            return;
          }
          peerDevice = frame.from_device;
          resolve({ device: dev, deviceId: frame.from_device, msg });
        } else if (msg.kind === "ice" && frame.from_device === peerDevice && msg.body) {
          void pc.addIceCandidate(JSON.parse(msg.body) as RTCIceCandidateInit).catch(() => undefined);
        } else if (msg.kind === "bye" && frame.from_device === peerDevice) {
          stall.abort();
        }
      });
    });

    answered.catch(() => undefined);
    await sendSignal(o.presence, o.keys, toFp, undefined, { kind: "offer", session, ts: Math.floor(Date.now() / 1000), body: offerSdp, dtlsFingerprint: fp });
    const { device, deviceId, msg } = await answered;
    await pc.setRemoteDescription({ type: "answer", sdp: msg.body });
    pc.addEventListener("connectionstatechange", () => {
      if (pc.connectionState === "failed" || pc.connectionState === "closed") stall.abort();
    });
    await waitOpen(dc, stall.signal);
    bump();

    // Build the Envelope in memory and stream it.
    const transferId = randomBytes(16);
    const cek = randomBytes(32);
    const builder = new EnvelopeBuilder({
      transferId,
      cek,
      ttlSeconds: LIVE_TTL_SECONDS,
      sender: { key: o.keys.signing, label: o.self.label, fingerprint: o.self.fingerprint },
      ...(o.source ? { source: o.source } : {}),
    });
    const segments: Uint8Array[] = [];
    for await (const seg of builder.build(o.files)) segments.push(seg.bytes);
    const hybridStore = await import("./hybrid-store");
    const hybridSender = await hybridStore.ensurePublishedDevice(o.client, toB64url(o.self.fingerprint));
    const [recipients, self] = await Promise.all([
      lookupHybridTargets(o.client, o.recipient, await contactPin(toFp)),
      lookupHybridTargets(o.client, o.self.chain),
    ]);
    if (hybridForSigner(self, o.keys.signing.publicKey).id !== hybridSender.public.id) throw new Error("Sender device key changed.");
    // A sibling device might be online while the original pairing device is
    // offline. Only the device that signed the answer can open this wrap.
    const hybridRecipient = hybridForSigner(recipients, device.signingPublicKey);
    await Promise.all([checkHybridMembership(o.client, o.recipient), checkHybridMembership(o.client, o.self.chain)]);
    await o.checkRelease?.();
    if (outer?.aborted || stall.signal.aborted) throw new LiveStall("Live send cancelled.");
    const { wrapHybridCek, encodeHybridWrap } = await import("@sealed/core");
    const wrap = encodeHybridWrap(wrapHybridCek(hybridSender, hybridRecipient, cek, { mode: "paired", transferId, expires: Date.now() + LIVE_TTL_SECONDS * 1000 }));
    const totalBytes = segments.reduce((a, s) => a + s.length, 0);
    let acked = -1;
    let ackedBytes = 0;
    if (stall.signal.aborted) throw new LiveStall("Live send interrupted.");
    const allAcked = new Promise<void>((resolve, reject) => {
      stall.signal.addEventListener("abort", () => reject(new LiveStall("live transfer stalled")), { once: true });
      dc.addEventListener("message", (ev: MessageEvent) => {
        if (!(ev.data instanceof ArrayBuffer)) return;
        let f;
        try {
          f = decodeFrame(new Uint8Array(ev.data));
        } catch {
          return;
        }
        if (f.t === "ack" && f.index === acked + 1) {
          acked = f.index;
          ackedBytes += segments[f.index]?.length ?? 0;
          bump();
          o.onProgress?.(ackedBytes, totalBytes);
          if (acked === segments.length - 1) resolve();
        } else if (f.t === "error") {
          reject(new LiveStall(`receiver error: ${f.message}`));
        }
      });
    });
    allAcked.catch(() => undefined);
    const send = async (bytes: Uint8Array) => {
      if (stall.signal.aborted) throw new LiveStall("live transfer stalled");
      await drain(dc, stall.signal);
      if (stall.signal.aborted || dc.readyState !== "open") throw new LiveStall("Live send interrupted.");
      dc.send(buf(bytes));
    };
    await send(encodeFrame({ t: "hello", transferId: toB64url(transferId), wrap, prekeyId: DEVICE_KEY_PREKEY_ID, segments: segments.length }));
    await send(encodeFrame({ t: "manifest", bytes: builder.manifestPart() }));
    for (let i = 0; i < segments.length; i++) for (const chunk of segmentFrames(i, segments[i] as Uint8Array)) await send(chunk);
    lastSent = true;
    await send(encodeFrame({ t: "done" }));
    await allAcked;
    return { transferId: toB64url(transferId), manifest: builder.getManifest(), device: deviceId };
  } catch (e) {
    if (peerDevice) await sendSignal(o.presence, o.keys, toFp, peerDevice, { kind: "bye", session, ts: Math.floor(Date.now() / 1000), body: "" }).catch(() => undefined);
    if (lastSent) throw new LiveUnconfirmed("No final receipt. Check with the recipient before retrying. No Inbox copy was sent.");
    throw e instanceof LiveStall ? e : new LiveStall(e instanceof Error ? e.message : String(e));
  } finally {
    if (stallTimer) clearTimeout(stallTimer);
    outer?.removeEventListener("abort", onOuterAbort);
    (unsubscribe as (() => void) | null)?.();
    try {
      dc.close();
      pc.close();
    } catch {
      // closed
    }
  }
}

export interface IncomingLive {
  id: string;
  fromFp: string;
  fromDevice: string;
  senderLabel: string;
  manifest: Manifest | null;
  bytesDone: number;
  totalBytes: number;
  status: "connecting" | "receiving" | "done" | "failed";
  error?: string;
}

export interface LiveReceiverOptions {
  client: RelayClient;
  presence: PresenceSocket;
  keys: DeviceKeys;
  /** Resolves a sender fingerprint to its pinned, refreshed chain; null when not a contact or blocked. */
  resolveSender: (fp: string) => Promise<{ chain: ChainState; displayName: string } | null>;
  /** A sink for each incoming transfer's files. */
  makeSink: (id: string) => ExtractSink & { discard?: () => Promise<void> };
  onUpdate: (t: IncomingLive) => void;
}

/** Answers live offers from pinned contacts and receives their Envelopes. Returns a stop function. */
export function startLiveReceiver(o: LiveReceiverOptions): () => void {
  const sessions = new Map<string, { pc: RTCPeerConnection; timer: ReturnType<typeof setTimeout> }>();
  let stopped = false;
  function retire(key: string) {
    const candidate = sessions.get(key);
    if (!candidate) return;
    sessions.delete(key);
    clearTimeout(candidate.timer);
    candidate.pc.close();
  }
  /** Sinks of transfers still in flight; a transfer that ends without completing keeps nothing. */
  const pending = new Map<string, { discard?: () => unknown }>();
  const abandon = (key: string) => {
    const sink = pending.get(key);
    pending.delete(key);
    void Promise.resolve(sink?.discard?.()).catch(() => undefined);
  };
  const unsubscribe = o.presence.on((frame) => {
    if (frame.type !== "signal") return;
    void handle(frame).catch(() => undefined);
  });

  async function handle(frame: Extract<PresenceServerFrame, { type: "signal" }>): Promise<void> {
    const sender = await o.resolveSender(frame.from_fp);
    if (!sender) return;
    const dev = findDevice(sender.chain, frame.from_device);
    if (!dev) return;
    const msg = decodeSignal(fromB64url(frame.payload), dev.signingPublicKey);
    const key = toB64url(msg.session);
    if (msg.kind === "bye") {
      retire(key);
      return;
    }
    if (msg.kind === "ice") {
      const s = sessions.get(key);
      if (s && msg.body) await s.pc.addIceCandidate(JSON.parse(msg.body) as RTCIceCandidateInit).catch(() => undefined);
      return;
    }
    if (msg.kind !== "offer" || sessions.has(key)) return;
    // Paired calls use the same signaling path with call=true (ADR-0013); this receiver is data-only.
    if (msg.call) return;
    if (!dtlsMatches(msg)) return;
    const servers = await iceServers(o.client);
    if (stopped || sessions.has(key)) return;
    const pc = new RTCPeerConnection({ iceServers: servers });
    // The signed offer can reach several siblings. Only the selected answer
    // gets a data channel. Retire unused offers without phantom Inbox rows.
    const timer = setTimeout(() => retire(key), LIVE_STALL_MS + ICE_GATHER_MS);
    sessions.set(key, { pc, timer });
    const state: IncomingLive = { id: key, fromFp: frame.from_fp, fromDevice: frame.from_device, senderLabel: sender.displayName, manifest: null, bytesDone: 0, totalBytes: 0, status: "connecting" };
    const update = (patch: Partial<IncomingLive>) => {
      Object.assign(state, patch);
      o.onUpdate({ ...state });
    };
    pc.addEventListener("datachannel", (ev) => {
      if (stopped || sessions.get(key)?.pc !== pc || pending.has(key)) { ev.channel.close(); return; }
      clearTimeout(timer);
      update({});
      receiveChannel(ev.channel, dev, sender.chain, frame.from_fp, update, key);
    }, { once: true });
    pc.addEventListener("connectionstatechange", () => {
      if (pc.connectionState !== "failed" && pc.connectionState !== "closed") return;
      if (pending.has(key) && state.status !== "done") {
        update({ status: "failed", error: "connection lost" });
        abandon(key);
      }
      if (sessions.get(key)?.pc === pc) retire(key);
    });
    await pc.setRemoteDescription({ type: "offer", sdp: msg.body });
    await pc.setLocalDescription(await pc.createAnswer());
    await gathered(pc);
    const sdp = pc.localDescription?.sdp ?? "";
    const fp = sdpFingerprint(sdp);
    if (!fp || stopped || sessions.get(key)?.pc !== pc) {
      if (sessions.get(key)?.pc === pc) retire(key);
      return;
    }
    await sendSignal(o.presence, o.keys, frame.from_fp, frame.from_device, { kind: "answer", session: msg.session, ts: Math.floor(Date.now() / 1000), body: sdp, dtlsFingerprint: fp });
  }

  function receiveChannel(dc: RTCDataChannel, senderDevice: DeviceRecord, senderChain: ChainState, fromFp: string, update: (p: Partial<IncomingLive>) => void, key: string): void {
    dc.binaryType = "arraybuffer";
    const sink = o.makeSink(key);
    pending.set(key, sink);
    const assembler = new SegmentAssembler();
    let hello: Extract<ReturnType<typeof decodeFrame>, { t: "hello" }> | null = null;
    let reader: EnvelopeReader | null = null;
    let extractor: PayloadExtractor | null = null;
    let chain = Promise.resolve();
    let segmentsDone = 0;
    let finished = false;
    const fail = (message: string) => {
      if (finished) return;
      finished = true;
      update({ status: "failed", error: message });
      try {
        dc.send(buf(encodeFrame({ t: "error", message })));
      } catch {
        // closed
      }
      dc.close();
      abandon(key);
    };
    dc.addEventListener("close", () => {
      if (!stopped && !finished && pending.get(key) === sink) fail("Live channel closed.");
      retire(key);
    }, { once: true });
    dc.addEventListener("message", (ev: MessageEvent) => {
      if (!(ev.data instanceof ArrayBuffer)) return;
      const bytes = new Uint8Array(ev.data);
      // Serialize processing: decrypting a segment is async and must stay in order.
      chain = chain
        .then(async () => {
          if (finished || !pending.has(key)) return;
          const f = decodeFrame(bytes);
          if (f.t === "hello") {
            if (hello) throw new Error("duplicate hello");
            hello = f;
            return;
          }
          if (f.t === "manifest") {
            if (!hello) throw new Error("manifest before hello");
            if (reader) throw new Error("duplicate manifest");
            const transferId = fromB64url(hello.transferId);
            let cek: Uint8Array;
            if (hello.wrap.length > 1024) {
              const hybridStore = await import("./hybrid-store");
              const recipient = await hybridStore.loadOrCreateHybridDevice();
              await Promise.all([checkHybridMembership(o.client, senderChain), session.refreshOwnChain()]);
              const { decodeHybridWrap, openHybridCek, refuseHandledPackage, refuseInactiveDevice } = await import("@sealed/core");
              refuseInactiveDevice(session.getSnapshot().active);
              refuseHandledPackage(await hybridStore.listHandledPackages(), hello.transferId);
              const hybrid = decodeHybridWrap(hello.wrap);
              const sender = await resolveHybridSender(o.client, senderChain, hybrid.packet.sender, await contactPin(fromFp));
              if (sender.signingPublicKey && !ctEqual(sender.signingPublicKey, senderDevice.signingPublicKey)) {
                throw new Error("Live wrap and offer were signed by different devices.");
              }
              cek = openHybridCek(recipient, sender.device, hybrid, { mode: "paired", transferId, expires: hybrid.expires });
            } else {
              cek = await unwrapKey(hello.wrap, o.keys.agreement, { kind: "paired", transferId, prekeyId: hello.prekeyId }, senderDevice.agreementPublicKey);
            }
            reader = await EnvelopeReader.open(f.bytes, cek, { expectedTransferId: transferId, requireSigner: senderDevice.signingPublicKey });
            const m = reader.manifest;
            if (m.segmentCount !== hello.segments) throw new Error("segment count mismatch");
            const sender = m.sender?.fingerprint;
            if (!sender || toB64url(sender) !== fromFp) throw new Error("manifest names a different sender identity");
            extractor = new PayloadExtractor(m, sink);
            update({ status: "receiving", manifest: m, totalBytes: m.files.reduce((a, x) => a + x.size, 0) });
            return;
          }
          if (f.t === "chunk") {
            if (!reader || !extractor) throw new Error("data before manifest");
            for (const seg of assembler.add(f)) {
              const m = reader.manifest;
              const last = seg.index === m.segmentCount - 1;
              await extractor.push(await reader.decryptSegment(seg.index, seg.bytes), last);
              segmentsDone = seg.index + 1;
              const total = m.files.reduce((a, x) => a + x.size, 0);
              update({ bytesDone: Math.min(total, Math.round((segmentsDone / m.segmentCount) * total)) });
              if (last) {
                const committed = await commitLiveDownload(pending, key, sink, async () => {
                  if (hello && hello.wrap.length > 1024) {
                    const store = await import("./hybrid-store");
                    await store.markPackageHandled(hello.transferId);
                  }
                });
                if (!committed) return;
                finished = true;
                update({ status: "done" });
              }
              // Publish local replay state before confirming the final segment.
              dc.send(buf(encodeFrame({ t: "ack", index: seg.index })));
            }
            return;
          }
          if (f.t === "error") throw new Error(f.message);
        })
        .catch((e: unknown) => fail(e instanceof Error ? e.message : String(e)));
    });
  }

  return () => {
    stopped = true;
    unsubscribe();
    for (const key of sessions.keys()) retire(key);
    for (const key of [...pending.keys()]) abandon(key);
  };
}
