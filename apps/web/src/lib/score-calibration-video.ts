/**
 * Samples one frame from the middle of each 20-second calibration slot and asks the decoder
 * whether that configuration is in the picture. A miss is a miss; the caller can still correct the marks.
 */
import { BenchmarkMeter, calibrationSchedule, type ProtocolObservation, type SendProtocol } from "@sealed/core";

function seek(video: HTMLVideoElement, time: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const finish = (error?: Error) => {
      window.clearTimeout(timer);
      video.removeEventListener("seeked", onSeeked);
      video.removeEventListener("error", onError);
      if (error) reject(error);
      else resolve();
    };
    const onSeeked = () => finish();
    const onError = () => finish(new Error("Could not read that video."));
    const timer = window.setTimeout(() => finish(), 2000);
    video.addEventListener("seeked", onSeeked);
    video.addEventListener("error", onError);
    if (Math.abs(video.currentTime - time) < 0.04) {
      finish();
      return;
    }
    video.currentTime = time;
  });
}

function frameDecoded(image: ImageData, protocol: SendProtocol): boolean {
  try {
    const meter = new BenchmarkMeter({ fecLevel: protocol.fecLevel });
    meter.pushImage({ width: image.width, height: image.height, data: image.data });
    return (meter.metricsSummary()?.lockedPushes ?? 0) > 0;
  } catch {
    return false;
  }
}

/** One observation per protocol, in schedule order. A decoded sample counts as the whole slot. */
export async function scoreCalibrationVideo(file: File): Promise<ProtocolObservation[]> {
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";
  const url = URL.createObjectURL(file);
  video.src = url;
  try {
    await new Promise<void>((resolve, reject) => {
      video.onloadedmetadata = () => resolve();
      video.onerror = () => reject(new Error("Could not open that video."));
    });
    if (!Number.isFinite(video.duration) || video.duration <= 0) throw new Error("That video has no duration.");
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) throw new Error("Could not read frames from that video.");
    const schedule = calibrationSchedule();
    const observations: ProtocolObservation[] = [];
    for (const slot of schedule) {
      const mid = Math.min(Math.max(0, video.duration - 0.05), ((slot.startMs + slot.endMs) / 2 / 20_000) * video.duration);
      await seek(video, mid);
      const scale = Math.min(1, 960 / Math.max(video.videoWidth, 1));
      const width = Math.max(1, Math.round(video.videoWidth * scale));
      const height = Math.max(1, Math.round(video.videoHeight * scale));
      canvas.width = width;
      canvas.height = height;
      ctx.drawImage(video, 0, 0, width, height);
      const image = ctx.getImageData(0, 0, width, height);
      const decoded = frameDecoded(image, slot.protocol);
      observations.push({ id: slot.protocol.id, shown: slot.frames, decoded: decoded ? slot.frames : 0 });
    }
    return observations;
  } finally {
    URL.revokeObjectURL(url);
  }
}
