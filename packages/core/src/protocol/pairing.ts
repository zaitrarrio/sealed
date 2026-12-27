/**
 * Pairing ceremony (spec §6.3.3) and device management (§6.3.4–6.3.5).
 * Mutual scan: each side shows a pairing code, scans the other's, verifies the scanned chain against the
 * fingerprint and head in the code, and both users confirm the same six-digit check code.
 */
import { entropyToMnemonic, mnemonicToEntropy, validateMnemonic } from "@scure/bip39";
import { wordlist as english } from "@scure/bip39/wordlists/english.js";
import { concat, ctEqual, fromB64url, toB64url } from "../bytes";
import { asMap, decodeCbor, encodeCbor, getBytes, getText, getUint } from "../cbor";
import type { KeyProtection, SigningKey } from "../crypto/keys";
import { SoftwareSigningKey } from "../crypto/keys";
import { randomBytes, sha256 } from "../crypto/primitives";
import { deviceSas, pairingSas } from "../crypto/sas";
import { signObject, verifyObject } from "../crypto/sig";
import { activeDevices, cosignAddDevice, decodeLink, extendChain, makeLink, verifyChain, verifyChainSnapshot, type ChainState, type Statement } from "../identity/sigchain";
import { RelayError, type RelayClient } from "./client";
import { ErrorCode } from "./api";
import { addDeviceCode, pairingCode, type ParsedCode } from "./codes";

export interface PairingOffer {
  nonce: Uint8Array;
  code: string;
}

export function createPairingOffer(origin: string, me: ChainState, label: string): PairingOffer {
  const nonce = randomBytes(16);
  return { nonce, code: pairingCode(origin, { fingerprint: me.fingerprint, headHash: me.headHash, headSeq: me.seq, nonce, label }) };
}

/** Bind the optional hybrid pin to the same identity and nonce as the pairing check. */
function binding(code: { fingerprint: Uint8Array; headHash: Uint8Array; headSeq: number; nonce: Uint8Array; label: string; hybridDeviceId?: string }) {
  return ["sealed/signal/pair/device/1", code.fingerprint, code.headHash, code.headSeq, code.nonce, code.label, code.hybridDeviceId ?? null];
}

export async function createBoundPairingOffer(origin: string, me: ChainState, label: string, hybridDeviceId: string, signing: SigningKey): Promise<PairingOffer> {
  const nonce = randomBytes(16);
  const value = { fingerprint: me.fingerprint, headHash: me.headHash, headSeq: me.seq, label: label.slice(0, 40), nonce, hybridDeviceId };
  const hybridProof = await signObject(signing, "contact", binding(value));
  return { nonce, code: pairingCode(origin, { ...value, hybridProof }) };
}

export interface ScannedPeer {
  chain: ChainState;
  /** The links `chain` was verified from; cache exactly these with the contact. */
  links: Uint8Array[];
  nonce: Uint8Array;
  label: string;
  hybridDeviceId?: string;
}

/** Fetches and verifies the scanned identity's chain; it must contain the scanned head at the scanned seq. */
export async function verifyScannedPairingCode(client: RelayClient, code: Extract<ParsedCode, { kind: "pair" }>): Promise<ScannedPeer> {
  const { links } = await client.getChain(code.fingerprint);
  const chain = verifyChain(links, code.fingerprint);
  const atSeq = chain.hashes[code.headSeq];
  if (!atSeq || !ctEqual(atSeq, code.headHash)) throw new Error("the relay's copy of this identity does not match the scanned code");
  const proof = code.hybridProof;
  if (code.hybridDeviceId && (!proof || !activeDevices(chain).some((d) => verifyObject(d.signingPublicKey, "contact", binding(code), proof)))) {
    throw new Error("The hybrid device was not signed by this contact.");
  }
  return { chain, links: [...links], nonce: code.nonce, label: code.label, hybridDeviceId: code.hybridDeviceId };
}

export function pairingCheckCode(myNonce: Uint8Array, me: ChainState, peer: ScannedPeer): string {
  return pairingSas(myNonce, peer.nonce, me.fingerprint, peer.chain.fingerprint);
}

/** A pinned contact, stored only on the user's devices (never on the relay). */
export interface Contact {
  fingerprint: Uint8Array;
  displayName: string;
  pinnedSeq: number;
  pinnedHead: Uint8Array;
  pairedAt: number;
}

export function contactFromPeer(peer: ScannedPeer, displayName?: string): Contact {
  return { fingerprint: peer.chain.fingerprint, displayName: displayName ?? peer.label, pinnedSeq: peer.chain.seq, pinnedHead: peer.chain.headHash, pairedAt: Math.floor(Date.now() / 1000) };
}

export function encodeContacts(contacts: readonly Contact[]): Uint8Array {
  return encodeCbor({ v: 1, c: contacts.map((c) => ({ 1: c.fingerprint, 2: c.displayName, 3: c.pinnedSeq, 4: c.pinnedHead, 5: c.pairedAt })) });
}

export function decodeContacts(b: Uint8Array): Contact[] {
  const m = asMap(decodeCbor(b), "contacts");
  const list = m["c"];
  if (!Array.isArray(list)) throw new Error("contacts: bad shape");
  return (list as unknown[]).map((v, i) => {
    const c = asMap(v as never, `contact ${i}`);
    return { fingerprint: getBytes(c, 1, "contact", 32), displayName: getText(c, 2, "contact"), pinnedSeq: getUint(c, 3, "contact"), pinnedHead: getBytes(c, 4, "contact", 32), pairedAt: getUint(c, 5, "contact") };
  });
}

/**
 * Refreshes a contact's chain from the relay. Every new link must extend the pinned history; a fork or a
 * chain that no longer contains the pinned head throws, and the UI must block sending (ADR-0006).
 */
export async function refreshContactChain(client: RelayClient, contact: Contact, cached?: ChainState): Promise<{ chain: ChainState; links: Uint8Array[]; changedDevices: boolean }> {
  const { links } = await client.getChain(contact.fingerprint);
  const chain = verifyChain(links, contact.fingerprint);
  const pinned = chain.hashes[contact.pinnedSeq];
  if (!pinned || !ctEqual(pinned, contact.pinnedHead)) throw new Error("contact identity forked from the pinned history");
  if (cached) {
    if (chain.seq < cached.seq) throw new Error("contact identity is older than the verified history");
    extendChain(cached, links);
  }
  const changedDevices = !cached || cached.seq !== chain.seq;
  return { chain, changedDevices, links };
}

// ------------------------------------------------------------------ adding devices

export interface NewDeviceOffer {
  nonce: Uint8Array;
  code: string;
  statement: Extract<Statement, { type: "add_device" }>;
}

/** On the NEW device: displays its keys and a precomputed co-signature so the existing device can add it. */
export async function createAddDeviceOffer(origin: string, device: { signing: SigningKey; agreementPublicKey: Uint8Array; label: string; protection: KeyProtection }): Promise<NewDeviceOffer> {
  const nonce = randomBytes(16);
  const base = { type: "add_device" as const, agreementPublicKey: device.agreementPublicKey, signingPublicKey: device.signing.publicKey, label: device.label, protection: device.protection };
  const cosig = await cosignAddDevice(device.signing, base);
  return {
    nonce,
    statement: { ...base, cosig },
    code: addDeviceCode(origin, { agreementPublicKey: device.agreementPublicKey, signingPublicKey: device.signing.publicKey, nonce, label: device.label, protection: device.protection, cosig }),
  };
}

export function addDeviceCheckCode(code: Extract<ParsedCode, { kind: "add-device" }>): string {
  return deviceSas(code.nonce, code.agreementPublicKey, code.signingPublicKey);
}

/**
 * A newly enrolled peer can publish its signed medium-term prekey during the
 * approval prompt. Retry once only if the entire previously verified prefix
 * is intact and the only intervening statements were prekey rotations.
 * A roster or recovery change requires a new review.
 */
async function appendDeviceChange(
  client: RelayClient, me: ChainState, signer: SigningKey,
  statement: Extract<Statement, { type: "add_device" | "revoke_device" }>,
): Promise<ChainState> {
  const append = async (head: ChainState) => {
    const link = await makeLink(head, signer, statement);
    const next = extendChain(head, [link]);
    await client.appendLinks([link]);
    return next;
  };
  try {
    return await append(me);
  } catch (error) {
    if (!(error instanceof RelayError) || error.status !== 409 || error.code !== ErrorCode.ChainInvalid) throw error;
    const { links } = await client.getChain(me.fingerprint);
    const latest = verifyChainSnapshot(links, me.fingerprint, me);
    if (latest.seq <= me.seq || !links.slice(me.seq + 1).every(link => decodeLink(link).statement.type === "rotate_mpk")) {
      throw new Error("Identity changed. Review the current devices and try again.", { cause: error });
    }
    return append(latest);
  }
}

/** On the EXISTING device: appends the add_device link after the user confirmed the check code. */
export async function approveNewDevice(client: RelayClient, me: ChainState, signer: SigningKey, code: Extract<ParsedCode, { kind: "add-device" }>): Promise<ChainState> {
  const statement: Statement = { type: "add_device", agreementPublicKey: code.agreementPublicKey, signingPublicKey: code.signingPublicKey, label: code.label, protection: code.protection, cosig: code.cosig };
  return appendDeviceChange(client, me, signer, statement);
}

export async function revokeDevice(client: RelayClient, me: ChainState, signer: SigningKey, target: Uint8Array, reason: string): Promise<ChainState> {
  return appendDeviceChange(client, me, signer, { type: "revoke_device", signingPublicKey: target, reason });
}

// ------------------------------------------------------------------ paper keys (spec §6.3.5 — BIP-39; base32 kept for recovery of older keys)

const B32 = "ABCDEFGHJKMNPQRSTVWXYZ0123456789"; // Crockford-style, no I L O U

function b32encode(b: Uint8Array): string {
  let bits = 0;
  let acc = 0;
  let out = "";
  for (const x of b) {
    acc = (acc << 8) | x;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += B32[(acc >> bits) & 31];
    }
  }
  if (bits > 0) out += B32[(acc << (5 - bits)) & 31];
  return out;
}

function b32decode(s: string): Uint8Array {
  const clean = s.toUpperCase().replace(/[^A-Z0-9]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
  const out: number[] = [];
  let bits = 0;
  let acc = 0;
  for (const ch of clean) {
    const v = B32.indexOf(ch);
    if (v < 0) throw new Error("invalid paper key character");
    acc = (acc << 5) | v;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((acc >> bits) & 0xff);
    }
  }
  return new Uint8Array(out);
}

/** 4-byte binding checksum: SHA-256(fingerprint ∥ secret)[0..4]. */
export function paperChecksum(fingerprint: Uint8Array, secret: Uint8Array): Uint8Array {
  return sha256(concat(fingerprint, secret)).slice(0, 4);
}

/**
 * BIP-39 paper key (spec §6.3.5): fingerprint prefix, 24-word mnemonic of the signing secret, and a hex
 * checksum binding the phrase to the identity. Format: `<fp_b64url>: <24 words> / <8 hex>`.
 */
export function encodePaperKey(fingerprint: Uint8Array, key: SoftwareSigningKey): string {
  const phrase = entropyToMnemonic(key.secretKey, english);
  const sum = [...paperChecksum(fingerprint, key.secretKey)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${toB64url(fingerprint)}: ${phrase} / ${sum}`;
}

/** Legacy base32 paper key (ADR-0016 §5); still accepted by {@link decodePaperKey}. */
export function encodePaperKeyBase32(fingerprint: Uint8Array, key: SoftwareSigningKey): string {
  const body = concat(fingerprint, key.secretKey);
  const raw = b32encode(concat(body, sha256(body).slice(0, 4)));
  return raw.match(/.{1,5}/g)!.join("-");
}

export function decodePaperKey(text: string): { fingerprint: Uint8Array; key: SoftwareSigningKey } {
  const trimmed = text.trim();
  // BIP-39 form: "word word … / aabbccdd" — fingerprint is recovered from the checksum only when the
  // caller already knows it; for recovery the chain is fetched by scanning — here we require the
  // fingerprint to be supplied via the checksum binding by storing fingerprint in a prefix form when needed.
  // Compact BIP-39 recovery: "fp_b64url: phrase / checksum" is also accepted.
  const fpPrefixed = /^([A-Za-z0-9_-]{43}):\s*(.+)$/.exec(trimmed);
  if (fpPrefixed) {
    let fingerprint: Uint8Array;
    try {
      fingerprint = fromB64url(fpPrefixed[1]!);
      if (fingerprint.length !== 32) throw new Error("bad fp");
    } catch {
      throw new Error("paper key fingerprint is malformed");
    }
    const rest = fpPrefixed[2]!;
    const bip = /^(.+?)\s*\/\s*([0-9a-fA-F]{8})$/.exec(rest);
    const phrase = bip?.[1]?.trim().toLowerCase() ?? "";
    if (!bip || !validateMnemonic(phrase, english)) throw new Error("invalid recovery phrase");
    const secret = mnemonicToEntropy(phrase, english);
    const sum = paperChecksum(fingerprint, secret);
    const expect = bip[2]!.toLowerCase();
    const got = [...sum].map((b) => b.toString(16).padStart(2, "0")).join("");
    if (expect !== got) throw new Error("paper key checksum mismatch");
    return { fingerprint, key: new SoftwareSigningKey(secret) };
  }
  // Standalone BIP-39 + checksum without fingerprint prefix is not enough to recover the fingerprint;
  // fall through to legacy base32 which embeds it.
  const bipOnly = /^(.+?)\s*\/\s*([0-9a-fA-F]{8})$/.exec(trimmed);
  if (bipOnly && validateMnemonic(bipOnly[1]!.trim(), english)) {
    throw new Error("recovery phrase needs the identity prefix (scan the QR or paste the full recovery line)");
  }
  const raw = b32decode(trimmed).slice(0, 68);
  if (raw.length !== 68) throw new Error("paper key has the wrong length");
  const body = raw.slice(0, 64);
  if (!ctEqual(raw.slice(64), sha256(body).slice(0, 4))) throw new Error("paper key checksum mismatch");
  return { fingerprint: body.slice(0, 32), key: new SoftwareSigningKey(body.slice(32)) };
}

/** Creates a paper key and appends `add_paper_key`. Show the returned text once; never store it. */
export async function createPaperKey(client: RelayClient, me: ChainState, signer: SigningKey): Promise<{ text: string; chain: ChainState }> {
  const paper = new SoftwareSigningKey();
  const link = await makeLink(me, signer, { type: "add_paper_key", signingPublicKey: paper.publicKey });
  const next = extendChain(me, [link]);
  await client.appendLinks([link]);
  return { text: encodePaperKey(me.fingerprint, paper), chain: next };
}

/** Recovery on a fresh install: the paper key adds this device and revokes the listed lost devices. */
export async function recoverWithPaperKey(
  client: RelayClient,
  paperText: string,
  device: { signing: SigningKey; agreementPublicKey: Uint8Array; label: string; protection: KeyProtection },
  revoke: (state: ChainState) => Uint8Array[],
): Promise<ChainState> {
  const { fingerprint, key } = decodePaperKey(paperText);
  const { links } = await client.getChain(fingerprint);
  let state = verifyChain(links, fingerprint);
  const base = { type: "add_device" as const, agreementPublicKey: device.agreementPublicKey, signingPublicKey: device.signing.publicKey, label: device.label, protection: device.protection };
  const cosig = await cosignAddDevice(device.signing, base);
  const newLinks: Uint8Array[] = [];
  const add = await makeLink(state, key, { ...base, cosig });
  state = extendChain(state, [add]);
  newLinks.push(add);
  for (const target of revoke(state)) {
    const l = await makeLink(state, key, { type: "revoke_device", signingPublicKey: target, reason: "recovered with paper key" });
    state = extendChain(state, [l]);
    newLinks.push(l);
  }
  // The paper key signs; relay authentication uses the newly added device.
  const prev = client.identity;
  client.identity = { fingerprint, signing: device.signing };
  try {
    await client.appendLinks(newLinks);
  } finally {
    if (prev) client.identity = prev;
  }
  return state;
}

export function fingerprintLabel(fp: Uint8Array): string {
  return toB64url(fp).slice(0, 8);
}

/**
 * On the NEW device, after the existing device appended the add_device link: scan the existing device's
 * pairing code to learn the identity, and confirm the verified chain contains this device as active.
 */
export async function joinIdentity(client: RelayClient, code: Extract<ParsedCode, { kind: "pair" }>, mySigningPublicKey: Uint8Array): Promise<ChainState> {
  const { chain } = await verifyScannedPairingCode(client, code);
  const me = [...chain.devices.values()].find((d) => ctEqual(d.signingPublicKey, mySigningPublicKey) && d.revokedSeq === undefined);
  if (!me) throw new Error("this device has not been added to that identity yet");
  return chain;
}

// ------------------------------------------------------------------ one-sided pairing (spec §6.3.3)

/**
 * Return bundle for one-sided pairing: Alice shows a code; Bob scans it and posts this encrypted bundle
 * to the relay under Alice's fingerprint. Alice's device pulls it and both confirm the same safety code.
 */
export interface PairingReturnBundle {
  version: 1;
  /** Bob's verified chain links (base64url). */
  links: string[];
  nonce: string;
  label: string;
  /** Safety code Bob computed; Alice must match. */
  sas: string;
}

/** Build the return bundle Bob posts after scanning Alice's pairing code. */
export function buildPairingReturnBundle(peer: ScannedPeer, bob: ChainState, bobNonce: Uint8Array, bobLabel: string): PairingReturnBundle {
  const sas = pairingSas(peer.nonce, bobNonce, peer.chain.fingerprint, bob.fingerprint);
  return {
    version: 1,
    links: peer.links.map(toB64url),
    nonce: toB64url(bobNonce),
    label: bobLabel,
    sas,
  };
}

/** Alice confirms a return bundle against her local nonce and fingerprint. */
export function confirmPairingReturnBundle(
  me: ChainState,
  myNonce: Uint8Array,
  bundle: PairingReturnBundle,
): { peer: ChainState; sas: string; label: string } {
  const links = bundle.links.map(fromB64url);
  const peer = verifyChain(links);
  const bobNonce = fromB64url(bundle.nonce);
  const sas = pairingSas(myNonce, bobNonce, me.fingerprint, peer.fingerprint);
  if (sas !== bundle.sas) throw new Error("safety codes do not match");
  return { peer, sas, label: bundle.label };
}
