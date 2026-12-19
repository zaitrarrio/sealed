import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ml_kem1024 } from "@noble/post-quantum/ml-kem.js";
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import {
  decode, encode, hash, newDevice, open, random, seal, sign, validateDevice, validatePublic, verify, type Packet,
} from "../../src/enterprise/crypto";

// NIST ACVP-Server sample keyGen internalProjection.json, tgId 3, tcId 51.
// https://github.com/usnistgov/ACVP-Server/tree/c719d09ba78c58c8a2083f0967c23fafb2e088bc/gen-val/json-files
// Compare SHA-256 digests of the published raw output bytes to keep fixtures short.
// Running these samples is a correctness check, not a certificate.
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

describe("ACVP key generation samples", () => {
  it("ML-KEM-keyGen-FIPS203, ML-KEM-1024", () => {
    const d = "7C8871D318C2C067887104C7E51C86D10F91CE1EBBFDC1C05584468E878D1114";
    const z = "EF0634E59C78932B723A17FD4053A08B61CEAA9ABEF3B2B16E0D4BABEE33A2A0";
    const keys = ml_kem1024.keygen(Uint8Array.from(Buffer.from(d + z, "hex")));
    expect(sha(keys.publicKey)).toBe("0dd1df69dfe2385da4c63d10126fac981f52e36658bdc95e1c718c6a34294fc7");
    expect(sha(keys.secretKey)).toBe("f0b9dd13cd09c85eccf703eb9df8f5e9576d21a8c6e30225e18c0021384d043f");
  });

  it("ML-DSA-keyGen-FIPS204, ML-DSA-87", () => {
    const seed = "8998D24AC3C5BC14F7A882DB264AD148BDA19CA0245B5FF3619C23886EAAE8E8";
    const keys = ml_dsa87.keygen(Uint8Array.from(Buffer.from(seed, "hex")));
    expect(sha(keys.publicKey)).toBe("50fd0cb1bdcec5db75098c5acfd140cd0cf09ebae89b761fab699e549b81f8ef");
    expect(sha(keys.secretKey)).toBe("5a4eab3182818d36036fdfc369f8019d136fc404e687f40f65169b5606132ff8");
  });
});

const sender = newDevice();
const recipient = newDevice();
const context = "transfer:sample";
const message = random(32);
const packet = seal(sender, recipient.public, context, message);
const altered = (s: string) => (s[0] === "A" ? "B" : "A") + s.slice(1);

describe("mandatory signed hybrid packet", () => {
  it.each([0, 1, 32, 8192, 12288, 65537])("round-trips %i binary bytes through JSON", n => {
    const data = n === 0 ? new Uint8Array() : random(n);
    const p = seal(sender, recipient.public, context, data);
    const restored = open(recipient, sender.public, context, JSON.parse(JSON.stringify(p)));
    expect(sha(restored)).toBe(sha(data));
    expect(encode(data)).toBe(Buffer.from(data).toString("base64url"));
  });

  it("generates fresh encryption material per packet", () => {
    const next = seal(sender, recipient.public, context, message);
    expect(next.nonce).not.toBe(packet.nonce);
    expect(next.ephemeral).not.toBe(packet.ephemeral);
    expect(next.encapsulation).not.toBe(packet.encapsulation);
    expect(next.ciphertext).not.toBe(packet.ciphertext);
  });

  it("requires a trusted sender, the intended receiver and the same context", () => {
    expect(() => open(recipient, recipient.public, context, packet)).toThrow();
    expect(() => open(sender, sender.public, context, packet)).toThrow();
    expect(() => open(recipient, sender.public, "vault:sample", packet)).toThrow();
    expect(() => seal(sender, recipient.public, "", message)).toThrow();
  });

  it.each(["nonce", "signature", "ephemeral", "encapsulation", "ciphertext", "sender", "recipient"] as const)(
    "rejects altered %s", field => {
      expect(() => open(recipient, sender.public, context, { ...packet, [field]: altered(packet[field]) })).toThrow();
    },
  );

  it("rejects an unsigned, legacy, ambiguous or oversized packet", () => {
    const { signature: _, ...unsigned } = packet;
    for (const p of [unsigned, { ...packet, version: 1 }, { ...packet, unknown: 1 }, { ...packet, ciphertext: "AA" }]) {
      expect(() => open(recipient, sender.public, context, p as Packet)).toThrow();
    }
    expect(() => seal(sender, recipient.public, context, new Uint8Array(17 * 1024 * 1024 + 1))).toThrow();
  });

  it("binds the full public bundle to the ID and checks local key pairs", () => {
    validateDevice(JSON.parse(JSON.stringify(recipient)));
    for (const name of ["agreement", "kem", "signing"] as const) {
      expect(() => validatePublic({ ...recipient.public, [name]: sender.public[name] })).toThrow();
      const changed = { ...recipient, secret: { ...recipient.secret, [name]: sender.secret[name] } };
      expect(() => validateDevice(changed)).toThrow();
    }
    expect(() => validatePublic({ ...sender.public, secret: sender.secret } as typeof sender.public)).toThrow();
  });

  it("preserves order-independent JSON signatures and application separation", () => {
    const statement = { purpose: "review", claims: [5, null, true] };
    const sig = sign(sender, "audit", statement);
    expect(decode(sig)).toHaveLength(4627);
    expect(verify(sender.public, "audit", { claims: [5, null, true], purpose: "review" }, sig)).toBe(true);
    expect(verify(sender.public, "grant", statement, sig)).toBe(false);
    expect(verify(sender.public, "audit", { ...statement, purpose: "read" }, sig)).toBe(false);
    expect(verify(recipient.public, "audit", statement, sig)).toBe(false);
    expect(verify(sender.public, "audit", statement, "")).toBe(false);
    expect(verify(sender.public, "audit", statement, altered(sig))).toBe(false);
    expect(() => sign({ public: sender.public, secret: recipient.secret }, "audit", statement)).toThrow();
  });

  it("rejects noncanonical inputs and invalid key lengths", () => {
    for (const bad of ["A", "AB", "ABC", "/+_", "AA=", "AA\n"]) expect(() => decode(bad)).toThrow();
    for (const bad of [NaN, Infinity, undefined, new Date(), { a: undefined }, new Array(1)]) {
      expect(() => hash(bad)).toThrow();
    }
    expect(() => validatePublic({ ...sender.public, signing: "AA" })).toThrow();
  });
});
