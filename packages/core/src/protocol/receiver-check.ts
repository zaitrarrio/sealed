import { assertLength, concat, toHex, utf8 } from "../bytes";
import { compress } from "../crypto/keyid";
import { sha256 } from "../crypto/primitives";

/**
 * Human comparison of the actual reverse key offer before any stream is displayed or played.
 * Compare on the two physical devices. The label is untrusted and intentionally excluded.
 * This is separate from the stream SAS, which also covers the sender and is only available
 * to the receiver once frames arrive. Neither is proof of enrollment or hardware protection.
 */
export function receiverCheck(publicKey: Uint8Array, nonce: Uint8Array): string {
  assertLength(nonce, 16, "receiver nonce");
  const digest = sha256(concat(utf8("Sealed/receiver-check/v1"), compress(publicKey), nonce));
  const value = toHex(digest.slice(0, 6)).toUpperCase();
  return [value.slice(0, 4), value.slice(4, 8), value.slice(8)].join(" ");
}
