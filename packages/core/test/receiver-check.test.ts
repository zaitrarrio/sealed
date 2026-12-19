import { expect, it } from "vitest";
import { compress } from "../src/crypto/keyid";
import { SoftwareAgreementKey } from "../src/crypto/keys";
import { receiverCheck } from "../src/protocol/receiver-check";

it("matches the pre-release check across SEC1 encodings and binds receiver and session", () => {
  const receiver = new SoftwareAgreementKey(new Uint8Array(32).fill(1));
  const other = new SoftwareAgreementKey(new Uint8Array(32).fill(3));
  const nonce = new Uint8Array(16).fill(2);
  const expected = "A92D 8664 FE9B";
  expect(receiverCheck(receiver.publicKey, nonce)).toBe(expected);
  expect(receiverCheck(compress(receiver.publicKey), nonce)).toBe(expected);
  expect(receiverCheck(other.publicKey, nonce)).not.toBe(expected);
  expect(receiverCheck(receiver.publicKey, new Uint8Array(16))).not.toBe(expected);
  expect(() => receiverCheck(receiver.publicKey, new Uint8Array())).toThrow();
});
