import type { Device } from "../enterprise/crypto";
import { Limits } from "../protocol/api";
import type { HybridPrekeyPublic } from "./contracts";
import { generateHybridPrekey, type HybridPrekeySecret } from "./hybrid-device";

export type LocalPrekey = { public: HybridPrekeyPublic; secret: HybridPrekeySecret };

// Expiry closes the claim window. A delivery sent just before expiry can still be in transit.
export const mayHavePendingDelivery = (entry: LocalPrekey, now = Date.now()) =>
  entry.public.expires + 1000 * Limits.pairedTtlSeconds > now;

export async function replenishHybridPrekeys(device: Device, store: {
  read(): Promise<LocalPrekey[] | undefined>;
  commit(matches: (entries: LocalPrekey[] | undefined) => boolean, next: LocalPrekey[]): Promise<boolean>;
}, consumed?: string): Promise<HybridPrekeyPublic[]> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const existing = (await store.read()) ?? [];
    const now = Date.now();
    const next = existing.filter(entry => entry.public.id !== consumed && mayHavePendingDelivery(entry, now));
    const live = next.filter(entry => entry.public.expires > now);
    while (live.length < 5) {
      const entry = generateHybridPrekey(device);
      next.push(entry);
      live.push(entry);
    }
    const matches = (list: LocalPrekey[] = []) =>
      list.length === existing.length && list.every((entry, i) => entry.public.id === existing[i]?.public.id);
    if (await store.commit(matches, next)) return live.map(entry => entry.public);
  }
  throw new Error("Device prekeys changed concurrently. Retry when connected.");
}
