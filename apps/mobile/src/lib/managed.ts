/** Build-time policy. Never accept a URL, session, preference or runtime override here. */
const profile = process.env.EXPO_PUBLIC_SEALED_MANAGED;
export const MANAGED = profile !== undefined && profile !== "0";

/** Defense in depth in case a future route bypasses the launch gate. */
export function requireStandardClient(): void {
  if (MANAGED) throw new Error("This transfer is disabled by policy. Open your organization's Sealed enterprise site.");
}
