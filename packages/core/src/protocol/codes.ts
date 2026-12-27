/**
 * Displayed codes. Every code is an https URL whose secret material lives in the fragment, which browsers
 * never send to servers. Native apps register universal/app links for the origin; any other camera opens the
 * web client, which reads the fragment locally.
 *
 *   /c/<transfer_id>#<claim_secret>      Direct and Room claim (spec §6.1.1)
 *   /p#<cbor>                            pairing code (§6.3.2)
 *   /d#<cbor>                            add-device code (§6.3.4)
 *   /k#<cbor>                            Air-gap reverse key code (§6.5)
 *   /i/<invitation_id>#<secret>          Signal invitation (pairing request only)
 *   /h#<frame>                           hybrid device offer frame (Air-gap multi-frame)
 */
import { fromB64url, toB64url } from "../bytes";
import { asMap, decodeCbor, encodeCbor, getBytes, getOptText, getOptUint, getText, getUint } from "../cbor";
import { compress, decompress } from "../crypto/keyid";
import type { KeyProtection } from "../crypto/keys";

export type ParsedCode =
  | { kind: "claim"; origin: string; transferId: Uint8Array; claimSecret: Uint8Array }
  | { kind: "invite"; origin: string; invitationId: string; secret: Uint8Array }
  | { kind: "hybrid-offer"; origin: string; frame: { version: 1; stream: string; index: number; total: number; digest: string; payload: string } }
  | { kind: "pair"; origin: string; fingerprint: Uint8Array; headHash: Uint8Array; headSeq: number; nonce: Uint8Array; label: string; hybridDeviceId?: string; hybridProof?: Uint8Array }
  | { kind: "add-device"; origin: string; agreementPublicKey: Uint8Array; signingPublicKey: Uint8Array; nonce: Uint8Array; label: string; protection: KeyProtection; cosig: Uint8Array }
  | {
      kind: "reverse-key";
      origin: string;
      receiverPublicKey: Uint8Array;
      nonce: Uint8Array;
      tier: number;
      label: string;
      apriltag: boolean;
      /** Advertised codec-v4 FEC level (field 6); null when the receiver did not advertise v4. */
      fecLevel: number | null;
      /** Advertised palette capability mask (field 7: Mono=1, Quad=2, Octal=4); 0 when not advertised. */
      paletteMask: number;
    };

export class CodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CodeError";
  }
}

/**
 * A well-formed Sealed code whose origin is not in the caller's allow-list. The code itself parsed cleanly, so a
 * client can show the origin and let the user decide to trust it (e.g. a development or self-hosted web client).
 */
export class UnknownOriginError extends CodeError {
  constructor(
    readonly origin: string,
    readonly kind: ParsedCode["kind"],
  ) {
    super(`code is from an unknown origin ${origin}`);
    this.name = "UnknownOriginError";
  }
}

/** Hosts for which plain http is accepted: this machine and private (RFC 1918 / link-local / mDNS) networks. */
export function isLocalNetworkHost(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (h === "localhost" || h === "::1" || h.endsWith(".local")) return true;
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
}

function trimOrigin(origin: string): string {
  return origin.replace(/\/+$/, "");
}

export function claimCode(origin: string, transferId: Uint8Array, claimSecret: Uint8Array): string {
  return `${trimOrigin(origin)}/c/${toB64url(transferId)}#${toB64url(claimSecret)}`;
}

export function pairingCode(origin: string, p: { fingerprint: Uint8Array; headHash: Uint8Array; headSeq: number; nonce: Uint8Array; label: string; hybridDeviceId?: string; hybridProof?: Uint8Array }): string {
  const body = encodeCbor({ 1: p.fingerprint, 2: p.headHash, 3: p.headSeq, 4: p.nonce, 5: p.label.slice(0, 40), ...(p.hybridDeviceId ? { 6: p.hybridDeviceId } : {}), ...(p.hybridProof ? { 7: p.hybridProof } : {}) });
  return `${trimOrigin(origin)}/p#${toB64url(body)}`;
}

export function addDeviceCode(origin: string, p: { agreementPublicKey: Uint8Array; signingPublicKey: Uint8Array; nonce: Uint8Array; label: string; protection: KeyProtection; cosig: Uint8Array }): string {
  const body = encodeCbor({ 1: compress(p.agreementPublicKey), 2: compress(p.signingPublicKey), 3: p.nonce, 4: p.label.slice(0, 40), 5: p.protection, 6: p.cosig });
  return `${trimOrigin(origin)}/d#${toB64url(body)}`;
}

export function invitationCode(origin: string, invitationId: string, secret: Uint8Array): string {
  return `${trimOrigin(origin)}/i/${invitationId}#${toB64url(secret)}`;
}

export function reverseKeyCode(origin: string, p: { receiverPublicKey: Uint8Array; nonce: Uint8Array; tier: number; label: string; apriltag?: boolean; fecLevel?: number; paletteMask?: number }): string {
  // Field 5 (AprilTag v3 advertisement) is omitted when false; fields 6/7 (codec-v4 FEC level /
  // palette mask) are omitted when not advertised, so codes from older receivers are byte-identical
  // to before, and older senders ignore the unknown fields and fall back to v2/FEC-1 cleanly.
  const body = encodeCbor({
    1: compress(p.receiverPublicKey),
    2: p.nonce,
    3: p.tier,
    4: p.label.slice(0, 40),
    ...(p.apriltag ? { 5: 1 } : {}),
    ...(p.fecLevel !== undefined ? { 6: p.fecLevel } : {}),
    ...(p.paletteMask ? { 7: p.paletteMask } : {}),
  });
  return `${trimOrigin(origin)}/k#${toB64url(body)}`;
}

const PROTECTIONS: readonly KeyProtection[] = ["secure-enclave", "strongbox", "tee", "browser", "software"];

/**
 * Parses any Sealed code. `allowedOrigins`, when given, rejects well-formed codes from other hosts with
 * UnknownOriginError (checked after the code itself parsed, so the error always describes a genuine code).
 */
export function parseCode(text: string, allowedOrigins?: readonly string[]): ParsedCode {
  const parsed = parseAnyOrigin(text);
  if (allowedOrigins && !allowedOrigins.map(trimOrigin).includes(parsed.origin)) throw new UnknownOriginError(parsed.origin, parsed.kind);
  return parsed;
}

function parseAnyOrigin(text: string): ParsedCode {
  let url: URL;
  try {
    url = new URL(text.trim());
  } catch {
    throw new CodeError("not a Sealed code");
  }
  const origin = url.origin;
  // The origin only routes a phone camera to the right app or page; the secret travels in the fragment, which no
  // client sends anywhere. Plain http is therefore accepted for local development hosts.
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLocalNetworkHost(url.hostname))) {
    throw new CodeError("codes must use https");
  }
  const frag = url.hash.replace(/^#/, "");
  if (!frag) throw new CodeError("code is missing its secret fragment");
  try {
    const claim = url.pathname.match(/^\/c\/([A-Za-z0-9_-]{22})\/?$/);
    if (claim) {
      const transferId = fromB64url(claim[1]!);
      const claimSecret = fromB64url(frag);
      if (transferId.length !== 16 || claimSecret.length !== 16) throw new CodeError("malformed claim code");
      return { kind: "claim", origin, transferId, claimSecret };
    }
    const invite = url.pathname.match(/^\/i\/([A-Za-z0-9_-]{22})\/?$/);
    if (invite) {
      const secret = fromB64url(frag);
      if (url.search || url.username || url.password || toB64url(fromB64url(invite[1]!)) !== invite[1] || secret.length !== 16 || toB64url(secret) !== frag) throw new CodeError("malformed invitation code");
      return { kind: "invite", origin, invitationId: invite[1]!, secret };
    }
    if (url.pathname.replace(/\/+$/, "") === "/h") {
      const frame = JSON.parse(new TextDecoder().decode(fromB64url(frag))) as {
        version: 1;
        stream: string;
        index: number;
        total: number;
        digest: string;
        payload: string;
      };
      if (frame?.version !== 1 || typeof frame.stream !== "string") throw new CodeError("malformed hybrid offer");
      return { kind: "hybrid-offer", origin, frame };
    }
    const m = asMap(decodeCbor(fromB64url(frag)), "code");
    switch (url.pathname.replace(/\/$/, "")) {
      case "/p": {
        const hybridDeviceId = getOptText(m, 6, "pair");
        if (hybridDeviceId !== undefined && !/^[A-Za-z0-9_-]{64}$/.test(hybridDeviceId)) throw new CodeError("invalid hybrid device id");
        return { kind: "pair", ...(hybridDeviceId ? { hybridDeviceId, hybridProof: getBytes(m, 7, "pair", 64) } : {}), origin, fingerprint: getBytes(m, 1, "pair", 32), headHash: getBytes(m, 2, "pair", 32), headSeq: getUint(m, 3, "pair"), nonce: getBytes(m, 4, "pair", 16), label: getText(m, 5, "pair") };
      }
      case "/d": {
        const protection = getText(m, 5, "add-device") as KeyProtection;
        if (!PROTECTIONS.includes(protection)) throw new CodeError("unknown key protection");
        return {
          kind: "add-device",
          origin,
          agreementPublicKey: decompress(getBytes(m, 1, "add-device", 33)),
          signingPublicKey: decompress(getBytes(m, 2, "add-device", 33)),
          nonce: getBytes(m, 3, "add-device", 16),
          label: getText(m, 4, "add-device"),
          protection,
          cosig: getBytes(m, 6, "add-device", 64),
        };
      }
      case "/k":
        return {
          kind: "reverse-key",
          origin,
          receiverPublicKey: decompress(getBytes(m, 1, "reverse-key", 33)),
          nonce: getBytes(m, 2, "reverse-key", 16),
          tier: getUint(m, 3, "reverse-key"),
          label: getText(m, 4, "reverse-key"),
          apriltag: getOptUint(m, 5, "reverse-key") === 1,
          fecLevel: getOptUint(m, 6, "reverse-key") ?? null,
          paletteMask: getOptUint(m, 7, "reverse-key") ?? 0,
        };
      default:
        throw new CodeError("unknown code type");
    }
  } catch (e) {
    if (e instanceof CodeError) throw e;
    throw new CodeError(`malformed code: ${(e as Error).message}`);
  }
}
