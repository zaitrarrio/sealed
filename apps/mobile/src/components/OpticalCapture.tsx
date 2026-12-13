/**
 * Camera capture for Facet streams (spec §7.6, ADR-0010):
 *
 *   auto    (receive) one camera. The platform QR detector reads T0, and the same frames go to the grid
 *           decoder, which tries each FEC level until one accepts, then the T5 learned modem.
 *   codes   the platform QR detector only.
 *   pixels  raw frames to the native grid decoder (ADR-0023), else the JavaScript decoder.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { RgbaImage } from "@sealed/core";
import { feedAutoFrame, type FecProbe } from "../lib/auto-feed";
import { FacetDecodeSession, type DecodeProgress, type DecodeResult, type DecodeSessionOptions } from "../lib/facet-decode";
import { createGridDecoder } from "../lib/native-facet";
import { pushRawFrame } from "../lib/pixel-fallback";
import type { StreamInfo } from "./camera-overlay";
import { CodeCamera } from "./CodeCamera";
import { PixelCamera, type RawFrame } from "./PixelCamera";

interface CaptureProps {
  options: DecodeSessionOptions;
  onProgress: (p: DecodeProgress) => void;
  onComplete: (r: DecodeResult) => void;
  onError: (message: string) => void;
  /** Shown over the camera view. */
  overlay?: ReactNode;
  /** Torch on/off for the back-channel (codes path only). */
  torch?: boolean;
  /** Keep the camera running after completion, while the torch signals "done". */
  keepAlive?: boolean;
}

type Push = (session: FacetDecodeSession) => Promise<{ update: DecodeProgress; result?: DecodeResult }>;

/** Shared bookkeeping: ordered decoding, throttled progress, completion. */
function useDecoder(options: DecodeSessionOptions, onProgress: CaptureProps["onProgress"], onComplete: CaptureProps["onComplete"], onError: CaptureProps["onError"]) {
  const session = useMemo(() => new FacetDecodeSession(options), [options]);
  const [done, setDone] = useState(false);
  const [lastProgress, setLastProgress] = useState<DecodeProgress | null>(null);
  const cbs = useRef({ onProgress, onComplete, onError });
  cbs.current = { onProgress, onComplete, onError };
  const queue = useRef<Promise<void>>(Promise.resolve());
  const lastPost = useRef(0);

  const feed = useCallback(
    (push: Push): Promise<void> => {
      // Decoding is async (manifest unwrap, final open); keep inputs in order.
      const run = queue.current.then(async () => {
        if (session.finished) return;
        try {
          const { update, result } = await push(session);
          setLastProgress(update);
          const now = Date.now();
          if (result || now - lastPost.current > 150) {
            lastPost.current = now;
            cbs.current.onProgress(update);
          }
          if (result) {
            setDone(true);
            cbs.current.onComplete(result);
          }
        } catch (e) {
          if (session.finished) {
            setDone(true);
            cbs.current.onError(e instanceof Error ? e.message : String(e));
          }
        }
      });
      queue.current = run;
      return run;
    },
    [session],
  );
  const reportError = useCallback((m: string) => cbs.current.onError(m), []);

  const streamHex = lastProgress?.progress.streamId
    ? Array.from(lastProgress.progress.streamId)
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("")
    : null;

  const streamInfo: StreamInfo = {
    streamId: streamHex,
    tier: lastProgress?.progress.tier ?? null,
    calibrated: lastProgress?.progress.calibrated ?? false,
    fps: Math.round(lastProgress?.measurement.captureFps ?? 0) || null,
  };

  const isLocked = Boolean(
    lastProgress && (lastProgress.progress.framesDecoded > 0 || lastProgress.progress.streamId !== null || lastProgress.progress.tier !== null),
  );

  return { feed, done, reportError, isLocked, streamInfo };
}

export function OpticalCapture({ decode = "codes", ...props }: CaptureProps & { decode?: "auto" | "codes" | "pixels" }) {
  if (decode === "auto") return <AutoCapture {...props} />;
  return decode === "codes" ? <CodeCapture {...props} /> : <PixelCapture {...props} />;
}

/** QR detector and raw frames together. Pixel work pauses once a T0 stream is actually decoding. */
function AutoCapture({ options, onProgress, onComplete, onError, overlay, torch = false, keepAlive = false }: CaptureProps) {
  const { feed, done, reportError, isLocked, streamInfo } = useDecoder(options, onProgress, onComplete, onError);
  const learned = options.modem === "t5";
  const native = useMemo(() => (learned ? null : createGridDecoder([1, 2, 3, 6, 7, 8])), [learned]);
  useEffect(() => () => native?.dispose(), [native]);
  useEffect(() => {
    native?.setDemod?.(options.demod ?? "sealed");
  }, [native, options.demod]);
  const probe = useRef<FecProbe>({ level: null, misses: 0 });
  const [pauseFrames, setPauseFrames] = useState(false);
  const lastQr = useRef(0);

  useEffect(() => {
    if (!pauseFrames) return;
    const t = setInterval(() => {
      if (performance.now() - lastQr.current > 800) setPauseFrames(false);
    }, 400);
    return () => clearInterval(t);
  }, [pauseFrames]);

  const onCode = useCallback(
    (text: string, at: number) =>
      void feed(async (s) => {
        const out = await s.pushCode(text, at);
        const p = out.update.progress;
        if (p.tier === 0 && p.framesDecoded > 0) {
          lastQr.current = performance.now();
          setPauseFrames(true);
        }
        return out;
      }),
    [feed],
  );
  const onRaw = useCallback(
    (f: RawFrame, at: number) =>
      feed((s) => feedAutoFrame(s, native, f, at, probe.current, options.apriltag ?? false)),
    [feed, native, options.apriltag],
  );
  return (
    <PixelCamera
      onImage={() => Promise.resolve()}
      onRaw={onRaw}
      onCode={onCode}
      pauseFrames={pauseFrames}
      torch={torch}
      active={!done || keepAlive}
      onError={reportError}
      isLocked={isLocked}
      streamInfo={streamInfo}
      {...(overlay ? { overlay } : {})}
    />
  );
}

function CodeCapture({ options, onProgress, onComplete, onError, overlay, torch = false, keepAlive = false }: CaptureProps) {
  const { feed, done, reportError, isLocked, streamInfo } = useDecoder(options, onProgress, onComplete, onError);
  const onCode = useCallback((text: string, at: number) => void feed((s) => s.pushCode(text, at)), [feed]);
  return (
    <CodeCamera
      onCode={onCode}
      active={!done || keepAlive}
      torch={torch}
      onError={reportError}
      isLocked={isLocked}
      streamInfo={streamInfo}
      {...(overlay ? { overlay } : {})}
    />
  );
}

function PixelCapture({ options, onProgress, onComplete, onError, overlay }: CaptureProps) {
  const { feed, done, reportError, isLocked, streamInfo } = useDecoder(options, onProgress, onComplete, onError);
  const learned = options.modem === "t5";
  const native = useMemo(() => (learned ? null : createGridDecoder([1, 2, 3, 6, 7, 8])), [learned]);
  useEffect(() => () => native?.dispose(), [native]);
  // Cell classifier (Phase 1b): the user's demod setting reaches the native decoder too.
  useEffect(() => {
    native?.setDemod?.(options.demod ?? "sealed");
  }, [native, options.demod]);
  // AprilTag tracking experiment (Phase 4): the flag reaches the native decoder too.
  useEffect(() => {
    native?.setApriltag?.(options.apriltag ?? false);
  }, [native, options.apriltag]);
  // Negotiated FEC level (codec v4): the setting reaches the native decoder too, or a Mono/Quad/Octal
  // (or FEC-0/2) stream would fail its checks on the path doing the real work.
  useEffect(() => {
    native?.setFec?.(options.fecLevel ?? 1);
  }, [native, options.fecLevel]);
  const onImage = useCallback((image: RgbaImage, at: number) => feed((s) => s.push(image, at)), [feed]);
  const onRaw = useCallback(
    (f: RawFrame, at: number) => feed((s) => pushRawFrame(s, native, f, at)),
    [feed, native],
  );
  return (
    <PixelCamera
      onImage={onImage}
      {...(native ? { onRaw } : {})}
      active={!done}
      onError={reportError}
      isLocked={isLocked}
      streamInfo={streamInfo}
      {...(overlay ? { overlay } : {})}
    />
  );
}
