/**
 * Camera frame → RgbaImage for the Facet decoder. VisionCamera delivers 8-bit RGB frames as BGRA on iOS
 * ('rgb-bgra-8-bit') and RGBA or RGB on Android, with row padding (bytesPerRow ≥ width × bpp).
 *
 * The frame is box-downsampled to ≤ 1024 px on the long side. A cap raise to 1920 was tried Dec 9, 2026
 * and REVERTED the same day: on simulated captures where the code is small in frame, full resolution
 * rescues T2/T3 (T2 0/10 → 9/10, T3 0/10 → 8/10 decoded frames), but the GridDetector returns ZERO
 * corner sets on grid-filling frames at ≥ 1440 px (measured: clean T1 renders, FacetReceiver 9/9 decoded
 * at 960, 13/20 at 1280, 0/20 at 1440 and 1920; detector 2 corner sets at 960, 0 at 1440/1920) — so a
 * 1920 cap breaks the common case of the user holding the phone close, and broke the mobile
 * pixel-fallback broadcast test (0/36 frames decoded at 1920 vs complete in 7 at 1024). The detector
 * failure is in detection, not observation, so the correct fix is ROI-crop: detect at ≤ 1024, then sample
 * the detected region at native resolution. The native decoder does that: it finds anchors on a plane
 * whose long side is at most 1024, then samples this full-resolution frame. This file still caps the
 * JavaScript fallback at 1024.
 */
import type { NativePixelFormat, RgbaImage } from "@sealed/core";

export type RawPixelFormat = "rgb-bgra-8-bit" | "rgb-rgba-8-bit" | "rgb-rgb-8-bit";

export function isSupportedFormat(f: string): f is RawPixelFormat {
  return f === "rgb-bgra-8-bit" || f === "rgb-rgba-8-bit" || f === "rgb-rgb-8-bit";
}

/** VisionCamera's pixel format names → the decoder's layouts (shared by the native and JS paths). */
export function nativeFormat(f: RawPixelFormat): NativePixelFormat {
  return f === "rgb-bgra-8-bit" ? "bgra" : f === "rgb-rgb-8-bit" ? "rgb" : "rgba";
}

export function toRgba(src: Uint8Array, width: number, height: number, bytesPerRow: number, format: RawPixelFormat, maxSide = 1024): RgbaImage {
  const bpp = format === "rgb-rgb-8-bit" ? 3 : 4;
  if (bytesPerRow < width * bpp) throw new Error("bytesPerRow is smaller than one row of pixels");
  if (src.length < bytesPerRow * (height - 1) + width * bpp) throw new Error("pixel buffer is shorter than the frame");
  const f = Math.max(1, Math.ceil(Math.max(width, height) / maxSide));
  const w = Math.floor(width / f);
  const h = Math.floor(height / f);
  const out = new Uint8ClampedArray(w * h * 4);
  const [ri, gi, bi] = format === "rgb-bgra-8-bit" ? [2, 1, 0] : [0, 1, 2];
  const area = f * f;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let dy = 0; dy < f; dy++) {
        let p = (y * f + dy) * bytesPerRow + x * f * bpp;
        for (let dx = 0; dx < f; dx++) {
          r += src[p + ri] as number;
          g += src[p + gi] as number;
          b += src[p + bi] as number;
          p += bpp;
        }
      }
      const o = (y * w + x) * 4;
      out[o] = r / area;
      out[o + 1] = g / area;
      out[o + 2] = b / area;
      out[o + 3] = 255;
    }
  }
  return { width: w, height: h, data: out };
}
