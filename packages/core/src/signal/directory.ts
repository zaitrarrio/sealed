/** Opt-in exact `@address` directory. Prefix search and public listing are not supported. */
import { ADDRESS_MAX, ADDRESS_MIN } from "./limits";

const ADDRESS = new RegExp(`^@[a-z][a-z0-9_]{${ADDRESS_MIN - 1},${ADDRESS_MAX - 1}}$`);

export function normalizeAddress(raw: string): string {
  const value = raw.trim().toLowerCase();
  const withAt = value.startsWith("@") ? value : `@${value}`;
  if (!ADDRESS.test(withAt)) throw new Error("address must be @ followed by 3–32 lowercase letters, digits or underscores");
  return withAt;
}

export function isAddress(raw: string): boolean {
  try {
    normalizeAddress(raw);
    return true;
  } catch {
    return false;
  }
}
