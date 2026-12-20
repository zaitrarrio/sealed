/** No content sniffing, HTML rendering or inline documents. Only bounded UTF-8 text. */
export function readerText(bytes: Uint8Array): string {
  const unsupported = () => new Error("Reader supports plain UTF-8 text up to 256 KiB. No file was saved. Request a new delivery or approval to try again.");
  if (!bytes.byteLength || bytes.byteLength > 256 * 1024) throw unsupported();
  let value: string;
  try { value = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { throw unsupported(); }
  // Allow line breaks and tabs. Refuse NULs, other controls and bidi overrides.
  if (!value || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(value)) {
    throw unsupported();
  }
  return value;
}

export function readerDeadline(now: number, expiresAt: number) {
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(expiresAt) || now >= expiresAt) {
    throw new Error("Viewing period ended. Request fresh approval.");
  }
  return Math.min(now + 5 * 60_000, expiresAt);
}
