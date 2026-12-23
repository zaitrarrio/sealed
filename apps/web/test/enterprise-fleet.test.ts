import { describe, expect, it } from "vitest";
import { newDevice } from "@sealed/core/enterprise/crypto";
import { card, enroll, type Profile } from "../src/enterprise/workspace";
import { filterFleet, fleet, inventory } from "../src/enterprise/fleet";

const profile: Profile = {
  device: newDevice(), contacts: [], used: [], vaults: null, trials: [], log: [],
};
const now = 1_800_000_000_000;
for (const name of ["eligible peer", "revoked peer", "expired peer"]) {
  const issued = name === "expired peer" ? now - 30 * 86_400_000 : now;
  profile.contacts = enroll(profile, card(newDevice(), issued), name, issued);
}
profile.contacts[1]!.revoked = true;

describe("local peer inventory", () => {
  it("uses exact trust expiry and excludes the device running the workspace", () => {
    const rows = fleet(profile, now);
    expect(rows.map(d => d.state)).toEqual(["expired", "revoked", "eligible"]);
    expect(filterFleet(rows, "attention")).toEqual(rows.slice(0, 2));
    expect(filterFleet(rows, "eligible")).toEqual(rows.slice(2));
    expect(fleet(profile, now - 1).map(d => d.state)).toEqual(["eligible", "revoked", "blocked"]);
    expect(fleet(profile, now + 30 * 86_400_000).map(d => d.state)).toEqual(["expired", "revoked", "expired"]);
  });

  it("exports only the selected public peer metadata", () => {
    const report = inventory(profile, "eligible", now);
    expect(report.totalPeers).toBe(3);
    expect(report.devices).toEqual([{
      fingerprint: profile.contacts[2]!.card.device.id, state: "eligible",
      verifiedUntil: new Date(profile.contacts[2]!.until).toISOString(),
    }]);
    expect(JSON.stringify(report)).not.toContain("eligible peer");
    expect(JSON.stringify(report)).not.toContain(profile.device.secret.signing);
    expect(inventory({ ...profile, contacts: [] }, "all", now).devices).toEqual([]);
  });
});
