/**
 * Hybrid packages are single-use. A transfer id that this device already opened
 * is refused as a replay instead of being unwrapped again.
 */

export function refuseHandledPackage(handled: Iterable<string>, transferId: string): void {
  for (const id of handled) {
    if (id === transferId) throw new Error("replay");
  }
}

export function rememberHandledPackage(handled: readonly string[], transferId: string, max = 1024): string[] {
  if (handled.includes(transferId)) return [...handled];
  return [...handled, transferId].slice(-max);
}

export function refuseInactiveDevice(active: boolean): void {
  if (!active) throw new Error("revoked-device");
}
