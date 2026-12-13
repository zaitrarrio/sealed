/**
 * The build-identity line shown at the bottom of the home screen, e.g.
 * "Sealed 0.1.0 (22) · abc1234". Pure formatting lives here so it can be
 * unit-tested without expo-constants; version.ts supplies the real values.
 * A missing commit (local dev, Expo Go) shows "dev" rather than nothing, so
 * the line's absence of a SHA is itself the signal that it is not a store build.
 */
export function formatVersionLine(version: string | null | undefined, build: string | null | undefined, gitSha: string | null | undefined): string {
  const v = version?.trim() || "0.1.0";
  const b = build?.trim();
  const sha = gitSha?.trim();
  return `Sealed ${v}${b ? ` (${b})` : ""} · ${sha ? sha.slice(0, 7) : "dev"}`;
}
