import { describe, expect, it } from "vitest";
import { newDevice } from "../../src/enterprise/crypto";
import { createVault, openVault, requestVault, rotateVault, setVaultHold, voteVault } from "../../src/enterprise/vault";
import { canRelease, encodePlacement, recoverPlacement, repairPlacement } from "../../src/signal";

describe("five-custodian recovery drill", () => {
  it("separates storage recovery from Circle approval, including missing owner, hold and repair", async () => {
    const people = Array.from({ length: 5 }, () => newDevice());
    const owner = people[0]!;
    const holders = people.map((p) => p.public);
    const payload = new TextEncoder().encode("circle recovery");
    let vault = await createVault(owner, holders, 3, payload, { circle: true });
    const request = requestVault(vault, people[1]!, "Open the recovery sample");
    const twoVotes = [
      voteVault(vault, request, people[1]!.public, people[1]!, true),
      voteVault(vault, request, people[1]!.public, people[2]!, true),
    ];
    await expect(openVault(vault, request, people[1]!, twoVotes)).rejects.toThrow();

    const ownerMissing = canRelease({
      storageHave: 2, storageNeed: 2, storageTotal: 3,
      approvalsHave: 3, approvalsNeed: 3, ownerRequired: true, ownerPresent: false,
    });
    expect(ownerMissing).toEqual({ ok: false, reason: "missing-owner" });

    const votes = [
      voteVault(vault, request, people[1]!.public, owner, true),
      voteVault(vault, request, people[1]!.public, people[1]!, true),
      voteVault(vault, request, people[1]!.public, people[2]!, true),
    ];
    expect(await openVault(vault, request, people[1]!, votes)).toEqual(payload);

    const ciphertext = new Uint8Array(2048).fill(7);
    const placed = encodePlacement(
      ciphertext,
      [
        { kind: "site", domain: "site-a" },
        { kind: "site", domain: "site-b" },
        { kind: "device", domain: "device-1" },
      ],
      { transferId: "recovery", accessExpires: 10, hold: true },
    );
    expect(placed.manifest.hold).toBe(true);
    expect(recoverPlacement(placed.manifest, [
      { index: 1, bytes: placed.shards[1]! },
      { index: 2, bytes: placed.shards[2]! },
    ])).toEqual(ciphertext);
    expect(() => recoverPlacement(placed.manifest, [{ index: 0, bytes: placed.shards[0]! }])).toThrow(/insufficient-shards/);

    vault = setVaultHold(vault, owner, true);
    expect(vault.hold).toBe(true);
    expect(placed.manifest.physicalExpires).toBeGreaterThan(placed.manifest.accessExpires);

    for (const subset of [
      [0, 1],
      [0, 2],
      [1, 2],
    ] as const) {
      expect(recoverPlacement(placed.manifest, subset.map((index) => ({ index, bytes: placed.shards[index]! })))).toEqual(ciphertext);
    }
    const corrupt = placed.shards[1]!.slice();
    corrupt[0] = corrupt[0]! ^ 0xff;
    expect(() => recoverPlacement(placed.manifest, [
      { index: 0, bytes: placed.shards[0]! },
      { index: 1, bytes: corrupt },
    ])).toThrow(/corrupt shard/);
    const approvedWithoutShards = canRelease({
      storageHave: 1, storageNeed: 2, storageTotal: 3,
      approvalsHave: 3, approvalsNeed: 3, ownerRequired: true, ownerPresent: true,
    });
    expect(approvedWithoutShards).toEqual({ ok: false, reason: "insufficient-shards" });
    const shardsWithoutApproval = canRelease({
      storageHave: 2, storageNeed: 2, storageTotal: 3,
      approvalsHave: 1, approvalsNeed: 3, ownerRequired: true, ownerPresent: true,
    });
    expect(shardsWithoutApproval).toEqual({ ok: false, reason: "insufficient-quorum" });
    const repaired = repairPlacement(placed.manifest, [
      { index: 0, bytes: placed.shards[0]! },
      { index: 2, bytes: placed.shards[2]! },
    ]);
    expect(recoverPlacement(repaired.manifest, repaired.shards.map((bytes, index) => ({ index, bytes })))).toEqual(ciphertext);

    const replacement = newDevice();
    const nextHolders = [owner.public, people[1]!.public, people[2]!.public, people[3]!.public, replacement.public];
    const rotate = requestVault(vault, owner, "Replace a lost custodian", "rotate", { holders: nextHolders, emergency: null });
    const rotateVotes = [
      voteVault(vault, rotate, owner.public, owner, true),
      voteVault(vault, rotate, owner.public, people[1]!, true),
      voteVault(vault, rotate, owner.public, people[2]!, true),
    ];
    const rotated = await rotateVault(vault, rotate, owner, rotateVotes, nextHolders);
    expect(rotated.revision).toBe(vault.revision + 1);
    expect(rotated.holders.map((h) => h.id)).toEqual(nextHolders.map((h) => h.id));
    const interrupted = recoverPlacement.bind(null, placed.manifest, [{ index: 0, bytes: placed.shards[0]! }]);
    expect(interrupted).toThrow(/insufficient-shards/);
  });
});
