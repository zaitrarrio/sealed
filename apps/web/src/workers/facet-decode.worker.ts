/// <reference lib="webworker" />
/**
 * Facet decode worker (spec §7.6, ADR-0010). Receives raw camera frames (never encoded video), rasterizes them
 * on an OffscreenCanvas, and feeds RGBA pixels to FacetReceiver. Frames are queued with a small bound; when the
 * decoder falls behind, the oldest queued frames are dropped (Facet's RaptorQ repair symbols cover the loss).
 * On completion it unwraps (Air-gap) or reads the in-clear key (Broadcast), opens and verifies the Envelope, and
 * posts the files back.
 */
import { EnvelopeReader, FacetReceiver, LearnedTransferReceiver, airgapReceiverSas, loadNativeDecoder, openOpticalEnvelope, parseFecLevel, unwrapKey, type DemodKind, type DeviceKeys, type FecLevel, type FileEntry, type NativeDecoderFactory, type NativeGridDecoder, type ReceiveProgress, type RgbaImage, type Tier } from "@sealed/core";
import { deviceKeysFromStored } from "../lib/webcrypto-keys";
import { nativeWasmUrl } from "../lib/native-wasm";
import type { FromWorker, OpenedFileMessage, ToWorker, WorkerInit } from "./facet-protocol";

declare const self: DedicatedWorkerGlobalScope;

const MAX_QUEUE = 4;
/** Longest edge fed to the decoder; larger camera frames are downscaled to bound per-frame work. */
const MAX_EDGE = 1920;

let receiver = new FacetReceiver();
let learned = new LearnedTransferReceiver();
let framesSeen = 0;

/**
 * Cell classifier and AprilTag experiment for this capture, from the init message (Settings; defaults
 * `sealed` / off). Both are applied to the JavaScript receiver AND the native WASM decoder: the mobile
 * FacetDecodeSession sets demod on the JS receiver only, and only the Benchmark film path was fixed to
 * reach the native decoder — this worker sets both paths explicitly, so the Settings choice is never a
 * no-op on the decoder doing the real work.
 */
let demod: DemodKind = "sealed";
let apriltag = false;
/** Negotiated FEC level from the init message (default FEC-1); see the note on `demod` above. */
let fecLevel: FecLevel = 1;
/** Default first, then the other codec-v4 levels. Locked once a grid frame decodes. */
const FEC_PROBE: readonly FecLevel[] = [1, 0, 2];
let fecLock: FecLevel | null = null;
let probeCursor = 0;

/** The JavaScript receiver for the current capture, with the init message's tiers, demod and apriltag. */
function makeReceiver(tiers: Tier[] | undefined): FacetReceiver {
  return new FacetReceiver({ ...(tiers ? { tiers } : {}), demod, apriltag, fecLevel });
}

/**
 * Native grid decoder (ADR-0023): the Rust decoder as WebAssembly, loaded once per worker when a grid tier is
 * allowed. Missing (not built) or failing to load → the JavaScript decoder in FacetReceiver, as before.
 */
let nativeFactory: Promise<NativeDecoderFactory | null> | null = null;
let native: NativeGridDecoder | null = null;
let nativeSetup: Promise<void> | null = null;
function loadNative(): Promise<NativeDecoderFactory | null> {
  nativeFactory ??= (async () => {
    try {
      return await loadNativeDecoder(init?.nativeWasm ?? fetch(nativeWasmUrl));
    } catch (e) {
      console.warn("native grid decoder unavailable; using the JavaScript decoder", e);
      post({ type: "note", message: `native grid decoder unavailable (${e instanceof Error ? e.message : String(e)}); using the JavaScript decoder` });
      return null;
    }
  })();
  return nativeFactory;
}
async function setupNative(tiers: number[] | undefined): Promise<void> {
  native?.dispose();
  native = null;
  const target = receiver;
  const nativeTiers = (tiers ?? [0, 1, 2, 3, 6, 7, 8]).filter((t) => (t >= 1 && t <= 3) || (t >= 6 && t <= 8));
  if (nativeTiers.length === 0) return;
  const f = await loadNative();
  if (!f || target !== receiver) return;
  let decoder: NativeGridDecoder | undefined;
  try {
    decoder = f.create(nativeTiers);
    // The demodulator and AprilTag choices reach the native decoder too (see the note on `demod` above):
    // without these calls an "LDA" or v3 run would decode sealed-native and only fall back to LDA/tags in
    // JavaScript, so the Settings choice would be silently ignored on the path doing the real work.
    decoder.setDemod(demod);
    decoder.setApriltag(apriltag);
    decoder.setFec(fecLevel);
    native = decoder;
    receiver.setGridFromImages(false);
    post({ type: "note", message: `native grid decoder ready for tiers ${nativeTiers.join(",")}` });
  } catch (error) {
    decoder?.dispose();
    native = null;
    receiver.setGridFromImages(true);
    console.warn("native grid setup failed, using the JavaScript decoder", error);
  }
}
let init: WorkerInit | null = null;
let device: DeviceKeys | null = null;
let queue: { frame: VideoFrame | ImageBitmap; timestamp: number }[] = [];
let busy = false;
let finished = false;
let canvas: OffscreenCanvas | null = null;
let ctx: OffscreenCanvasRenderingContext2D | null = null;
let manifestFiles: { path: string; size: number }[] | null = null;
/** Descriptor whose manifest part was already tried, so a failing unwrap is not repeated every frame. */
let manifestTried: object | null = null;
let lastPost = 0;

function post(msg: FromWorker, transfer: Transferable[] = []): void {
  self.postMessage(msg, transfer);
}

function frameSize(f: VideoFrame | ImageBitmap): { w: number; h: number } {
  if ("displayWidth" in f) return { w: f.displayWidth, h: f.displayHeight };
  return { w: f.width, h: f.height };
}

function closeFrame(f: VideoFrame | ImageBitmap): void {
  try {
    f.close();
  } catch {
    // already closed
  }
}

function rasterize(f: VideoFrame | ImageBitmap): ImageData | null {
  const { w, h } = frameSize(f);
  if (!w || !h) return null;
  const scale = Math.min(1, MAX_EDGE / Math.max(w, h));
  const cw = Math.max(1, Math.round(w * scale));
  const ch = Math.max(1, Math.round(h * scale));
  if (!canvas || canvas.width !== cw || canvas.height !== ch) {
    canvas = new OffscreenCanvas(cw, ch);
    ctx = canvas.getContext("2d", { willReadFrequently: true, alpha: false });
  }
  if (!ctx) return null;
  ctx.drawImage(f, 0, 0, cw, ch);
  return ctx.getImageData(0, 0, cw, ch);
}

/** File names from the descriptor's manifest part, once it can be opened (Air-gap needs the unwrapped key). */
async function tryManifest(): Promise<void> {
  if (manifestFiles) return;
  const d = receiver.descriptor;
  if (!d?.manifestPart || manifestTried === d) return;
  manifestTried = d;
  try {
    let cek: Uint8Array | null = null;
    if (d.cek) cek = d.cek;
    else if (d.wrap && device) {
      if (d.wrap.length > 1024 || new TextDecoder().decode(d.wrap) === "hybrid-v2") return;
      cek = await unwrapKey(d.wrap, device.agreement, { kind: "airgap", streamId: d.streamId });
    }
    if (!cek) return;
    const reader = await EnvelopeReader.open(d.manifestPart, cek);
    manifestFiles = reader.manifest.files.map((f: FileEntry) => ({ path: f.path, size: f.size }));
  } catch {
    // Not decodable yet (or not for this device); the final open reports real errors.
  }
}

/** T5 owns the capture once it has packets and the grid receiver has not. */
function useLearned(): boolean {
  return init?.modem === "t5" || (learned.progress.packetsReceived > 0 && receiver.progress.framesDecoded === 0);
}

function currentSas(): string | null {
  if (!init?.airgap) return null;
  const source = useLearned() ? learned : receiver;
  return airgapReceiverSas(source, init.airgap.nonce, init.airgap.agreementPublic);
}

/** Tries each unlocked FEC level on one image. Locks the level that returns frames. */
function takeNative(image: RgbaImage): Uint8Array[] {
  if (!native) return [];
  const order = fecLock !== null ? [fecLock] : FEC_PROBE;
  for (const level of order) {
    native.setApriltag(apriltag && level === 1);
    native.setFec(level);
    receiver.setFecLevel(level);
    const frames = native.push(image);
    if (frames.length > 0) {
      fecLock = level;
      fecLevel = level;
      return frames;
    }
  }
  return [];
}

async function complete(): Promise<void> {
  finished = true;
  try {
    const source = useLearned() ? learned : receiver;
    const opened = await openOpticalEnvelope(source, { ...(device ? { device } : {}), ...(init?.hybridRecipient ? { hybridRecipient: init.hybridRecipient } : {}) });
    const files: OpenedFileMessage[] = opened.files.map((f) => ({
      path: f.entry.path,
      size: f.entry.size,
      mediaType: f.entry.mediaType,
      ...(f.entry.mtime !== undefined ? { mtime: f.entry.mtime } : {}),
      data: f.data,
    }));
    const s = opened.manifest.sender;
    post(
      {
        type: "complete",
        mode: opened.mode,
        files,
        sender: s ? { label: s.label, signingPublicKey: s.signingPublicKey, ...(s.fingerprint ? { fingerprint: s.fingerprint } : {}) } : null,
        publisher: opened.publisher ?? null,
      },
      files.map((f) => f.data.buffer as ArrayBuffer),
    );
  } catch (e) {
    post({ type: "error", message: e instanceof Error ? e.message : String(e) });
  }
}

async function pump(): Promise<void> {
  if (busy) return;
  busy = true;
  try {
    // Only wait for a local instantiation. Unprobed streams may still decode in JavaScript
    // while fetching the module. Camera frames remain bounded by MAX_QUEUE during startup.
    if (init?.nativeWasm && nativeSetup) await nativeSetup;
    while (queue.length > 0 && !finished) {
      const item = queue.shift()!;
      let img: ImageData | null = null;
      try {
        img = rasterize(item.frame);
      } finally {
        closeFrame(item.frame);
      }
      if (!img) continue;
      const image = { width: img.width, height: img.height, data: img.data };
      if (useLearned()) {
        framesSeen++;
        learned.pushImage(image, item.timestamp);
        if (learned.progress.verified === false) {
          post({ type: "error", message: "T5 stream failed its integrity check" });
          finished = true;
          return;
        }
        const progress = learned.facetProgress(framesSeen);
        const now = performance.now();
        if (progress.complete || now - lastPost > 100) {
          lastPost = now;
          post({ type: "progress", progress, sas: currentSas(), senderLabel: learned.descriptor?.senderLabel ?? null, files: manifestFiles, queue: queue.length, measurement: { captureFps: 0, pixelsPerCell: 0, decodeMsPerFrame: 0 }, nativeDecoder: false });
        }
        if (progress.complete) {
          for (const q of queue) closeFrame(q.frame);
          queue = [];
          await complete();
        }
        continue;
      }
      let progress: ReceiveProgress;
      if (native) {
        // Every FEC level on this frame; the receiver then only looks for QR codes when none accept.
        const frames = takeNative(image);
        for (const f of frames) receiver.pushFrameBytes(f, item.timestamp);
        if (frames.length > 0) progress = receiver.progress;
        else if (receiver.progress.framesDecoded === 0 && learned.pushImage(image, item.timestamp)) {
          framesSeen++;
          const learnedProgress = learned.facetProgress(framesSeen);
          const now = performance.now();
          if (learnedProgress.complete || now - lastPost > 100) {
            lastPost = now;
            post({ type: "progress", progress: learnedProgress, sas: currentSas(), senderLabel: learned.descriptor?.senderLabel ?? null, files: manifestFiles, queue: queue.length, measurement: { captureFps: 0, pixelsPerCell: 0, decodeMsPerFrame: 0 }, nativeDecoder: native !== null });
          }
          if (learnedProgress.complete) {
            for (const q of queue) closeFrame(q.frame);
            queue = [];
            await complete();
          }
          continue;
        } else progress = receiver.push(image, item.timestamp);
      } else {
        const level = fecLock ?? FEC_PROBE[probeCursor % FEC_PROBE.length]!;
        if (fecLock === null) probeCursor++;
        receiver.setFecLevel(level);
        progress = receiver.push(image, item.timestamp);
        if (progress.framesDecoded > 0) fecLock = level;
        else if (learned.pushImage(image, item.timestamp)) {
          framesSeen++;
          const learnedProgress = learned.facetProgress(framesSeen);
          const now = performance.now();
          if (learnedProgress.complete || now - lastPost > 100) {
            lastPost = now;
            post({ type: "progress", progress: learnedProgress, sas: currentSas(), senderLabel: learned.descriptor?.senderLabel ?? null, files: manifestFiles, queue: queue.length, measurement: { captureFps: 0, pixelsPerCell: 0, decodeMsPerFrame: 0 }, nativeDecoder: false });
          }
          if (learnedProgress.complete) {
            for (const q of queue) closeFrame(q.frame);
            queue = [];
            await complete();
          }
          continue;
        }
      }
      await tryManifest();
      const now = performance.now();
      if (progress.complete || now - lastPost > 100) {
        lastPost = now;
        const d = receiver.descriptor;
        post({ type: "progress", progress, sas: currentSas(), senderLabel: d?.senderLabel ?? null, files: manifestFiles, queue: queue.length, measurement: receiver.measure(), nativeDecoder: native !== null });
      }
      if (progress.complete) {
        for (const q of queue) closeFrame(q.frame);
        queue = [];
        await complete();
      }
    }
  } finally {
    busy = false;
  }
}

/** A code read by the browser's detector: no pixels to decode; same bookkeeping as a frame. */
async function handleCode(text: string, timestamp: number): Promise<void> {
  const progress = receiver.pushQrCode(text, timestamp);
  await tryManifest();
  const now = performance.now();
  if (progress.complete || now - lastPost > 100) {
    lastPost = now;
    const d = receiver.descriptor;
    post({ type: "progress", progress, sas: currentSas(), senderLabel: d?.senderLabel ?? null, files: manifestFiles, queue: queue.length, measurement: receiver.measure(), nativeDecoder: native !== null });
  }
  if (progress.complete && !finished) {
    for (const q of queue) closeFrame(q.frame);
    queue = [];
    await complete();
  }
}

self.onmessage = (ev: MessageEvent<ToWorker>) => {
  const msg = ev.data;
  switch (msg.type) {
    case "init":
      init = msg;
      // Only "lda" selects LDA; anything else (including an unknown stored value) stays sealed.
      demod = msg.demod === "lda" ? "lda" : "sealed";
      apriltag = msg.apriltag === true;
      fecLevel = parseFecLevel(msg.fecLevel);
      fecLock = null;
      probeCursor = 0;
      receiver = makeReceiver(msg.tiers);
      learned = new LearnedTransferReceiver();
      framesSeen = 0;
      nativeSetup = setupNative(msg.modem === "t5" ? [] : msg.tiers);
      finished = false;
      manifestFiles = null;
      manifestTried = null;
      device = msg.airgap
        ? deviceKeysFromStored({ agreementPrivate: msg.airgap.agreementPrivate, agreementPublic: msg.airgap.agreementPublic, signingPrivate: msg.airgap.signingPrivate, signingPublic: msg.airgap.signingPublic, createdAt: 0 })
        : null;
      return;
    case "reset":
      for (const q of queue) closeFrame(q.frame);
      queue = [];
      fecLock = null;
      probeCursor = 0;
      receiver = makeReceiver(init?.tiers);
      learned = new LearnedTransferReceiver();
      framesSeen = 0;
      nativeSetup = setupNative(init?.modem === "t5" ? [] : init?.tiers);
      finished = false;
      manifestFiles = null;
      manifestTried = null;
      return;
    case "code":
      if (finished || !init) return;
      void handleCode(msg.text, msg.timestamp);
      return;
    case "frame":
      if (finished || !init) {
        closeFrame(msg.frame);
        return;
      }
      queue.push({ frame: msg.frame, timestamp: msg.timestamp });
      while (queue.length > MAX_QUEUE) closeFrame(queue.shift()!.frame);
      void pump();
      return;
  }
};
