/**
 * Camera capture for Facet streams (spec §7.6, ADR-0010). When only QR (T0) frames are expected and the browser
 * has a QR BarcodeDetector, the detector reads each frame's text on the main thread and the decode worker gets
 * only that text — fast, and the code can be anywhere in view. Otherwise raw frames go to the decode worker.
 * Live progress (coverage) comes back from the worker. Camera settings are locked after the stream is detected.
 */
import { useEffect, useRef, useState } from "react";
import { CameraOverlay } from "./camera-overlay";
import { CameraError, fastCaptureReady, feedFrames, lockCameraSettings, openCamera, qrDetector, rollbackExposure, setTorch, stopStream, torchSupported, watchQrCodes } from "../lib/camera";
import { cameraReadbackPlan } from "@sealed/core";
import type { FromWorker, ToWorker, WorkerInit } from "../workers/facet-protocol";
import { Notice } from "./ui";

export type CaptureUpdate = Extract<FromWorker, { type: "progress" }>;
export type CaptureResult = Extract<FromWorker, { type: "complete" }>;

export function OpticalCapture({
  init,
  onProgress,
  onComplete,
  onError,
  torch = false,
  onTorchSupport,
}: {
  init: WorkerInit;
  onProgress: (p: CaptureUpdate) => void;
  onComplete: (r: CaptureResult) => void;
  onError: (message: string) => void;
  /** Torch on/off for the back-channel to the sender (ADR-0022). */
  torch?: boolean;
  onTorchSupport?: (supported: boolean) => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const trackRef = useRef<MediaStreamTrack | null>(null);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [locked, setLocked] = useState<string[] | null>(null);
  const [reader, setReader] = useState<"detector" | "frames" | "both" | null>(null);
  const [nativeDecoder, setNativeDecoder] = useState(false);
  const [mirrored, setMirrored] = useState(true);
  const [lastUpdate, setLastUpdate] = useState<CaptureUpdate | null>(null);
  const cbs = useRef({ onProgress, onComplete, onError, onTorchSupport });
  cbs.current = { onProgress, onComplete, onError, onTorchSupport };

  useEffect(() => {
    const track = trackRef.current;
    if (track) void setTorch(track, torch);
  }, [torch]);

  useEffect(() => {
    const worker = new Worker(new URL("../workers/facet-decode.worker.ts", import.meta.url), { type: "module" });
    let stream: MediaStream | null = null;
    let stopFeed: (() => void) | null = null;
    let cancelled = false;
    let lockedOnce = false;
    worker.onmessage = (ev: MessageEvent<FromWorker>) => {
      const m = ev.data;
      if (m.type === "note") {
        console.info(m.message);
      } else if (m.type === "progress") {
        setLastUpdate(m);
        cbs.current.onProgress(m);
        setNativeDecoder(m.nativeDecoder);
        if (!lockedOnce && (m.progress.calibrated || m.progress.framesDecoded > 0) && stream) {
          lockedOnce = true;
          const track = stream.getVideoTracks()[0];
          if (track) void lockCameraSettings(track).then(setLocked);
        }
      } else if (m.type === "complete") {
        stopFeed?.();
        cbs.current.onComplete(m);
      } else {
        cbs.current.onError(m.message);
      }
    };
    worker.onerror = (e) => cbs.current.onError(e.message || "The decoder stopped.");
    worker.postMessage(init satisfies ToWorker);
    void (async () => {
      try {
        stream = await openCamera({ width: 1920, height: 1080, frameRate: 60 });
        if (cancelled) {
          stopStream(stream);
          return;
        }
        const video = videoRef.current;
        if (!video) return;
        video.srcObject = stream;
        await video.play().catch(() => undefined);
        const track = stream.getVideoTracks()[0] ?? null;
        trackRef.current = track;
        const facing = track?.getSettings().facingMode;
        if (facing === "environment") setMirrored(false);
        if (track) {
          cbs.current.onTorchSupport?.(torchSupported(track));
          const fps = Number(track.getSettings().frameRate ?? 30);
          const projectedPx = Math.round((video.videoWidth || 1280) * 0.5);
          if (fastCaptureReady(projectedPx, fps)) {
            const caps = typeof track.getCapabilities === "function" ? track.getCapabilities() as MediaTrackCapabilities & { zoom?: { max?: number } } : {};
            const plan = cameraReadbackPlan({ projectedPx, targetZoom: 1.2, maxZoom: caps.zoom?.max ?? 1 });
            try {
              await track.applyConstraints({ advanced: [{ zoom: plan.zoom } as MediaTrackConstraintSet] });
            } catch {
              // zoom is best-effort on this camera
            }
          }
        }
        const learnedOnly = init.modem === "t5";
        const tiers = init.tiers;
        const qrOnly = !learnedOnly && tiers !== undefined && tiers.every((t) => t === 0);
        const wantQr = !learnedOnly && (tiers === undefined || tiers.includes(0));
        const detector = wantQr ? await qrDetector() : null;
        if (cancelled) return;
        const stops: Array<() => void> = [];
        if (detector) {
          stops.push(
            watchQrCodes(video, detector, (text, timestamp) => {
              const msg: ToWorker = { type: "code", text, timestamp };
              worker.postMessage(msg);
            }),
          );
        }
        if (!qrOnly || !detector) {
          stops.push(
            feedFrames(stream, video, (frame, timestamp) => {
              const msg: ToWorker = { type: "frame", frame, timestamp };
              worker.postMessage(msg, [frame as unknown as Transferable]);
            }),
          );
        }
        stopFeed = () => {
          for (const stop of stops) stop();
        };
        setReader(detector && !qrOnly ? "both" : detector ? "detector" : "frames");
      } catch (e) {
        setCameraError(e instanceof CameraError ? e.message : "The camera could not start.");
      }
    })();
    return () => {
      cancelled = true;
      stopFeed?.();
      const track = trackRef.current ?? stream?.getVideoTracks()[0] ?? null;
      if (track) void rollbackExposure(track);
      trackRef.current = null;
      stopStream(stream);
      worker.terminate();
    };
    // The worker is configured once per mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const isLocked = Boolean(
    lastUpdate &&
      (lastUpdate.progress.calibrated ||
        lastUpdate.progress.framesDecoded > 0 ||
        lastUpdate.progress.fraction > 0),
  );

  return (
    <div className="stack">
      {cameraError ? (
        <Notice tone="danger">{cameraError}</Notice>
      ) : (
        <div className={`scanner ${mirrored ? "is-mirrored" : ""}`}>
          <video ref={videoRef} playsInline muted aria-label="Camera view of the sender's screen" />
          <CameraOverlay
            isLocked={isLocked}
            streamInfo={{
              streamId: lastUpdate?.progress.streamId
                ? Array.from(lastUpdate.progress.streamId)
                    .map((b) => b.toString(16).padStart(2, "0"))
                    .join("")
                : null,
              tier: lastUpdate?.progress.tier ?? null,
              calibrated: lastUpdate?.progress.calibrated ?? false,
              validFrames: lastUpdate?.progress.framesDecoded,
              totalFrames: lastUpdate?.progress.framesSeen,
              fps: lastUpdate?.measurement?.captureFps,
            }}
            isMirrored={mirrored}
            onToggleMirror={() => setMirrored((m) => !m)}
          />
        </div>
      )}
      {reader && (
        <p className="subtle" data-testid="capture-reader" data-native={nativeDecoder ? "1" : "0"}>
          {reader === "detector" ? "Reading with the browser's QR detector — the code can be anywhere in view." : reader === "both" ? "Reading the screen. A QR stream, a colour grid, or palette frames are picked up on their own." : init.modem === "t5" ? "Reading the T5 learned modem from camera frames. Hold the other screen close and steady." : `Reading camera frames in Sealed's ${nativeDecoder ? "native" : "JavaScript"} decoder; hold the other screen close and steady.`}
        </p>
      )}
      {locked && <p className="subtle">{locked.length ? `Camera ${locked.join(", ")} locked for the stream.` : "This camera does not allow locking focus or exposure; hold steady."}</p>}
      {lastUpdate?.measurement && (
        <p className="subtle" data-testid="fast-profile">
          {fastCaptureReady(Math.round((lastUpdate.measurement.pixelsPerCell || 0) * 32), lastUpdate.measurement.captureFps)
            ? "Fast optical profile is eligible on this camera."
            : "Fast optical profile stays off until the measured code is large enough and the camera is at least 24 fps."}
        </p>
      )}
    </div>
  );
}
