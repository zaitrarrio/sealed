/**
 * JavaScript surface of the SealedFacet native module (ios/SealedFacetModule.swift, android/.../SealedFacetModule.kt):
 * the Rust grid decoder (ADR-0023) behind the same contract the web uses for its WebAssembly build
 * (`GridFrameDecoder` in @sealed/core). Frames cross the bridge as base64 strings (a few kilobytes each).
 *
 * The module is optional: without the cross-compiled library (`task build:facet-ios` / `build:facet-android`)
 * `nativeFacetAvailable()` is false and the apps keep the JavaScript decoder.
 */
import type { DemodKind, FecLevel, GridFrameDecoder, NativePixelFormat, RgbaImage } from "@sealed/core";
import { requireOptionalNativeModule } from "expo";

interface NativeModule {
  available(): boolean;
  create(tiersMask: number): number;
  destroy(handle: number): void;
  push(handle: number, pixels: Uint8Array, width: number, height: number, stride: number, format: number): string[];
  pixelsPerCell(handle: number): number;
  /** ABI 3: cell classifier for grid tiers (0 sealed, 1 LDA). */
  setDemod(handle: number, kind: number): void;
  /** ABI 4: AprilTag tracking experiment (0 off, 1 on). */
  setApriltag(handle: number, enabled: number): void;
  /** ABI 5: negotiated FEC level for codec-v4 streams (0/1/2). Absent on older modules. */
  setFec?(handle: number, level: number): void;
}

const native = requireOptionalNativeModule<NativeModule>("SealedFacet");
const FORMAT_CODE: Record<NativePixelFormat, number> = { rgba: 0, bgra: 1, rgb: 2 };

export function nativeFacetAvailable(): boolean {
  try {
    return Boolean(native?.available());
  } catch {
    return false;
  }
}

function fromBase64(s: string): Uint8Array {
  const bin = globalThis.atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export class NativeFacetDecoder implements GridFrameDecoder {
  private handle: number;

  constructor(tiers: readonly number[]) {
    if (!native) throw new Error("SealedFacet native module is not linked");
    let mask = 0;
    for (const t of tiers) if ((t >= 1 && t <= 4) || (t >= 6 && t <= 8)) mask |= 1 << t;
    this.handle = native.create(mask);
    if (!this.handle) throw new Error("SealedFacet: could not create a decoder (library missing or no grid tier)");
  }

  push(image: RgbaImage): Uint8Array[] {
    const data = image.data instanceof Uint8Array ? image.data : new Uint8Array(image.data.buffer, image.data.byteOffset, image.data.byteLength);
    return this.pushRaw(data, image.width, image.height, image.width * 4, "rgba");
  }

  pushRaw(data: Uint8Array, width: number, height: number, stride: number, format: NativePixelFormat): Uint8Array[] {
    if (!this.handle || !native) return [];
    return native.push(this.handle, data, width, height, stride, FORMAT_CODE[format]).map(fromBase64);
  }

  get pixelsPerCell(): number {
    return this.handle && native ? native.pixelsPerCell(this.handle) : 0;
  }

  /**
   * Cell classifier for grid tiers (Phase 1b): `sealed` is the VAMP-only default, `lda` the ported
   * tauri LDA colour demodulator. No-op when the linked module predates ABI 3.
   */
  setDemod(kind: DemodKind): void {
    if (!this.handle || !native || typeof native.setDemod !== "function") return;
    native.setDemod(this.handle, kind === "lda" ? 1 : 0);
  }

  /**
   * AprilTag tracking experiment (Phase 4, ABI 4): on enables the ported tauri tag tracker in the
   * native decoder. No-op when the linked module predates ABI 4.
   */
  setApriltag(enabled: boolean): void {
    if (!this.handle || !native || typeof native.setApriltag !== "function") return;
    native.setApriltag(this.handle, enabled ? 1 : 0);
  }

  /**
   * Negotiated FEC level for codec-v4 palette/FEC streams (ABI 5). No-op when the linked module
   * predates ABI 5 (it stays FEC-1 and rejects v4 streams cleanly).
   */
  setFec(level: FecLevel): void {
    if (!this.handle || !native || typeof native.setFec !== "function") return;
    native.setFec(this.handle, level);
  }

  dispose(): void {
    if (this.handle && native) native.destroy(this.handle);
    this.handle = 0;
  }
}

/** A decoder for `tiers`, or null when the native library is not available on this build. */
export function createNativeFacetDecoder(tiers: readonly number[]): NativeFacetDecoder | null {
  if (!nativeFacetAvailable()) return null;
  try {
    return new NativeFacetDecoder(tiers);
  } catch {
    return null;
  }
}
