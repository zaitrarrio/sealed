import { active, build, policy, type Profile } from "./workspace";

export type FleetFilter = "all" | "eligible" | "attention";
export type FleetState = "eligible" | "revoked" | "expired" | "blocked";

export function fleet(profile: Profile, now: number) {
  // Match eligibility to actual delivery. The local key isn't a possible recipient.
  const trusted = new Set(active(profile, now).slice(1).map(d => d.id));
  return profile.contacts.map(c => {
    const id = c.card.device.id;
    const state: FleetState = trusted.has(id) ? "eligible" :
      c.revoked ? "revoked" : c.until <= now ? "expired" : "blocked";
    return { id, name: c.name, state, until: c.until };
  });
}

export function filterFleet(rows: ReturnType<typeof fleet>, filter: FleetFilter) {
  return rows.filter(({ state }) => filter === "all" || (filter === "eligible") === (state === "eligible"));
}

/** Deliberately limited to local public peer identifiers and their trust state.
 * Neither the user's names for peers nor key material, receipts or vaults belong here.
 */
export function inventory(profile: Profile, filter: FleetFilter, now: number) {
  const rows = fleet(profile, now);
  const devices = filterFleet(rows, filter).map(({ id, state, until }) => ({
    fingerprint: id, state, verifiedUntil: new Date(until).toISOString(),
  }));
  return {
    schema: "sealed-local-inventory-v1", scope: "Peer devices on this browser", build, policy,
    generatedAt: new Date(now).toISOString(), filter, totalPeers: rows.length, devices,
  };
}
