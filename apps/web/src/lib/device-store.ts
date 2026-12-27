/**
 * Persistent device state in IndexedDB: the non-extractable device keys, the user's profile (label, identity
 * fingerprint, cached chain links) and settings. The chain is re-verified from link 0 on every load.
 */
import { fromB64url, toB64url, verifyChain, type ChainState, type ProtocolRanking } from "@sealed/core";
import type { SendModeChoice } from "./mode-resolution";
import { kvDelete, kvGet, kvSet } from "./idb";
import { deviceKeysFromStored, generateStoredDeviceKeys, type StoredDeviceKeys, type WebDeviceKeys } from "./webcrypto-keys";

const KEYS = "device-keys";
const PROFILE = "profile";
const SETTINGS = "settings";

export interface Profile {
  displayName?: string;
  label: string;
  /** base64url identity fingerprint; absent until the browser creates or joins an identity. */
  fingerprint?: string;
  /** base64url encoded links of the last verified chain. */
  chainLinks?: string[];
  passkeyRegistered?: boolean;
  paperKeyCreatedAt?: number;
  onboardedAt?: number;
}

export interface Settings {
  relayUrl?: string;
  pushEnabled?: boolean;
  /** Other Sealed client origins the user chose to trust for codes (e.g. sealed.gialabs.sh codes on a dev server). */
  trustedCodeOrigins?: string[];
  /** How this browser draws QR streams when sending offline (set from the Benchmark; ADR-0020). */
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
   * Colour demodulator for grid tiers T1–T3 (tauri port Phase 1b, mirrors mobile): `sealed` is the built-in
   * VAMP-only decoder; `lda` is the ported tauri LDA colour demodulator, which learns from decoded frames.
   * Absent means `sealed`. It never changes what is sent — only how this browser reads.
   */
  demod?: "sealed" | "lda";
  /**
   * Dual-code grid sending (tauri port Phase 2, mirrors mobile): show two frames of one stream side by side
   * in grid streams. Persisted, default off; only engages when the display passes the dual-placement gate.
   */
  dualCode?: boolean;
  /**
   * AprilTag tracking experiment (tauri port Phase 4, opt-in, default off, mirrors mobile): when on, grid
   * senders paint tag36h11 corners (v3) and the receiver locks them with the ported AprilTag tracker. v3
   * only engages when the other side opted in too. The sealed tracker stays the default.
   */
  experimentalApriltagTracking?: boolean;
  /**
   * Negotiated inner-FEC level for grid/palette streams (codec v4): 0 = parity 32, 1 = parity 48
   * (the historical level, and the default when absent), 2 = parity 64. Advertised in the reverse
   * key code and used by this browser's sender, receiver and benchmark; both sides must match.
   */
  fecLevel?: 0 | 1 | 2;
}

/** Loads this browser's device keys, generating and persisting them on first use (receivers need no account). */
export async function loadOrCreateDeviceKeys(): Promise<WebDeviceKeys> {
  const existing = await kvGet<StoredDeviceKeys>(KEYS);
  if (existing) return deviceKeysFromStored(existing);
  const fresh = await generateStoredDeviceKeys();
  await kvSet(KEYS, fresh);
  // Another tab may have raced us; whichever write landed is authoritative.
  const stored = await kvGet<StoredDeviceKeys>(KEYS);
  return deviceKeysFromStored(stored ?? fresh);
}

/** Replaces the device keys (used when an unused browser restores with a paper key into fresh keys). */
export async function resetDeviceKeys(): Promise<WebDeviceKeys> {
  const fresh = await generateStoredDeviceKeys();
  await kvSet(KEYS, fresh);
  return deviceKeysFromStored(fresh);
}

export function defaultDeviceLabel(ua: string = typeof navigator === "undefined" ? "" : navigator.userAgent): string {
  const browser = /Edg\//.test(ua) ? "Edge" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "Browser";
  const os = /Android/.test(ua) ? "Android" : /iPhone|iPad|iPod/.test(ua) ? "iOS" : /Mac OS X/.test(ua) ? "macOS" : /Windows/.test(ua) ? "Windows" : /CrOS/.test(ua) ? "ChromeOS" : /Linux/.test(ua) ? "Linux" : "";
  return os ? `${browser} on ${os}` : browser;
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

/** Verifies cached links against the stored fingerprint; returns null when they no longer verify. */
export function verifyCachedChain(p: Profile): ChainState | null {
  if (!p.fingerprint || !p.chainLinks || p.chainLinks.length === 0) return null;
  try {
    return verifyChain(p.chainLinks.map(fromB64url), fromB64url(p.fingerprint));
  } catch {
    return null;
  }
}
