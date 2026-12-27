/**
 * Persistent device state: the user's profile (label, identity fingerprint, cached chain links) and settings,
 * in encrypted app storage. Device keys live in the platform keystore (native-keys.ts). The chain is re-verified
 * from link 0 on every load.
 */
import * as Device from "expo-device";
import { fromB64url, toB64url, verifyChain, type ChainState, type ProtocolRanking } from "@sealed/core";
import type { SendModeChoice } from "./mode-resolution";
import { kvDelete, kvGet, kvSet } from "./storage";
import type { KeyPolicy } from "../../modules/sealed-keystore";

const PROFILE = "profile";
const SETTINGS = "settings";

export interface Profile {
  displayName?: string;
  label: string;
  fingerprint?: string;
  chainLinks?: string[];
  paperKeyCreatedAt?: number;
  onboardedAt?: number;
}

export interface Settings {
  relayUrl?: string;
  pushEnabled?: boolean;
  /** Key gating chosen at onboarding: biometrics only, or biometrics with passcode fallback. */
  keyPolicy?: KeyPolicy;
  reduceMotion?: boolean;
  /** Web client origins the user chose to trust for codes (development or self-hosted deployments). */
  trustedCodeOrigins?: string[];
  /** Last measured optical decode performance, used to choose the capability tier of the next key code. */
  opticalMeasurement?: { captureFps: number; decodeMsPerFrame: number; at: number };
  /** How this phone draws QR streams when sending offline (set from the Benchmark; ADR-0020). */
  qrStream?: { symbolSize: number; codesPerScreen: 1 | 2 | 4; holdRefreshes60: number };
  /** Last way the user chose to send. Missing defaults to private optical. */
  sendMode?: SendModeChoice;
  /** Pinned open-screen protocol. Null or absent uses the calibration ranking, or T1 at FEC-1. */
  sendProtocolId?: string | null;
  /** Best-first ranking from the last 20-second calibration video. */
  protocolRanking?: ProtocolRanking;
  /** Screen modem for send and receive. Missing means QR. */
  opticalModem?: "qr" | "t5";
  /**
   * Dual-code grid sending (Phase 2): show two frames of one stream side by side in the Benchmark's grid
   * streams. Persisted, default off; only engages when the display passes the dual-placement gate.
   */
  dualCode?: boolean;
  /**
   * Colour demodulator for grid tiers T1–T3 (Phase 1b): `sealed` is the built-in VAMP-only
   * decoder; `lda` is the ported tauri LDA colour demodulator, which learns from decoded frames.
   * Absent means `sealed`. Defaults to `sealed` unless bench numbers justify `lda` for T1/T2.
   */
  demod?: "sealed" | "lda";
  /**
   * Timing bench mode (Phase 3a, the acceptance gate): when on, the Benchmark screen offers the fixed
   * Timing configs (grid tiers T1–T3 at 1 MB and 10 MB) and the filming phone's report shows the timing
   * numbers — lock rate, codeword success, efficiency, wall time, goodput and projected goodput at
   * 10/15/20/30 fps. Persisted, default off.
   */
  timingBench?: boolean;
  /**
   * Record-then-decode diagnostic (Phase 3c): when on, the Benchmark's grid filming records raw camera
   * frames into a byte-capped ring buffer (300 MB on this phone) for offline re-decode. Persisted,
   * default off; recordings are local-only and never uploaded.
   */
  recordDecode?: boolean;
  /**
   * AprilTag tracking experiment (Phase 4, opt-in, default off): when on, grid senders paint tag36h11
   * corners (v3) and the receiver locks them with the ported tauri AprilTag tracker (pose prediction,
   * ROI, 5-frame holdover). The sealed tracker stays the default; this only engages when the other side
   * advertised v3 too. Exposed ONLY on the Benchmark (developer/Test-Mode) screen, never main settings.
   * Persisted, default off.
   */
  experimentalApriltagTracking?: boolean;
  /**
   * Negotiated inner-FEC level for grid/palette streams (codec v4): 0 = parity 32, 1 = parity 48
   * (the historical level, and the default when absent), 2 = parity 64. Advertised in the reverse
   * key code and used by this phone's sender, receiver and benchmark; both sides must match.
   */
  fecLevel?: 0 | 1 | 2;
}

export function defaultDeviceLabel(): string {
  const name = Device.deviceName?.trim();
  if (name) return name.slice(0, 40);
  const model = Device.modelName ?? (Device.osName === "iOS" ? "iPhone" : "Android phone");
  return model.slice(0, 40);
}

export async function loadProfile(): Promise<Profile> {
  return (await kvGet<Profile>(PROFILE)) ?? { label: defaultDeviceLabel() };
}

export async function saveProfile(p: Profile): Promise<void> {
  await kvSet(PROFILE, p);
}

export async function clearProfile(): Promise<void> {
  await kvDelete(PROFILE);
}

export async function loadSettings(): Promise<Settings> {
  return (await kvGet<Settings>(SETTINGS)) ?? {};
}

export async function saveSettings(s: Settings): Promise<void> {
  await kvSet(SETTINGS, s);
}

export function encodeChainLinks(links: readonly Uint8Array[]): string[] {
  return links.map(toB64url);
}

export function verifyCachedChain(p: Profile): ChainState | null {
  if (!p.fingerprint || !p.chainLinks || p.chainLinks.length === 0) return null;
  try {
    return verifyChain(p.chainLinks.map(fromB64url), fromB64url(p.fingerprint));
  } catch {
    return null;
  }
}
