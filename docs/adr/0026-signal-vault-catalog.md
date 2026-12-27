# ADR 0026 · Standard Signal vault catalog, signed revisions and retirement

**Status** Proposed for review. No change to enterprise storage or export permissions.

## Context

The old standard clients overwrote a Personal library or one shared slot. A library manifest binds ciphertext and a policy to an owner. The isolated signed exchange supports no authoritative destruction, no threshold change within an existing signed chain and no file mutation inside an approved read. Treating a roster edit or an empty list on one screen as authority to replace or destroy signed data would break those guarantees.

## Decision

Keep a local v2 catalog under the existing hybrid device. Publish a complete authenticated generation by comparing the previously read generation inside one IndexedDB write transaction on web or one serialized encrypted file replacement on Expo. A generation conflict requires a new review. Validate and migrate the original slots together, keeping the original copies for recovery. A failed first commit can be retried. A corrupt v2 catalog never falls through to replacing it with older data. The catalog uses the existing hybrid enterprise packet implementation, with ordered chunk contexts bound to the same random snapshot, generation, chunk count and position.

Personal is permanent. The Personal file index and its unaffected encrypted file IDs survive additions and deletions. Folders can remain empty. Deleting a selection removes only files and empty folders from the active generation. Retained rollback records can still contain older ciphertext.

Create named Data and Circle vaults first as local drafts. The draft owns no content, signed revision, request, grant or remote dependency. Discard requires a freshly verified operation, the reviewed generation and a local owner. Keep the local log of draft removal. The first file set creates a signed vault with a new signed ID. The draft's audit entries follow that ID. An owner may change the local display name separately from a signed policy change. Each protected revision is immutable. A successful management request publishes a successor with a new epoch and the same vault identity. Only unprotected empty drafts are eligible for local removal. A hold blocks new operations in these clients until released. Original enterprise retention and emergency semantics remain unchanged.

Carry signed requests and decisions inside the existing hybrid packets via authenticated, recipient-specific relay delivery. The standard requester is the vault owner. Pairing makes a known device eligible for selection. It grants no access. A request is for a single read of the whole vault, a lease renewal, a rotation, a library change or an existing emergency recovery. Only the first permits choosing a shorter deadline. The signed deadline cannot extend beyond the original 30-minute maximum. Older clients reject 5- and 15-minute deadlines, so use 30 minutes with older signed readers.

## Signed changes on standard clients

Use the existing owner-required rotation and release primitives. Introduce a distinct `sealed-library-change-v1` signed request carrying the intended change. Older verifiers and the isolated enterprise workflow reject the unfamiliar request. No new cryptographic suite, relay endpoint or plaintext service-side metadata is required. No new use of the enterprise export path is permitted.

The owner signs a proposal against a specific parent manifest. Every approval binds that entire request. The owner votes explicitly. Before release the requester checks active signing devices, resolves any new roster again, and reconciles incoming decisions after fresh user verification. The old threshold and custodian keys govern the entire operation. A holder removed from the proposed roster may still vote under the old policy. An incoming holder cannot replace a missing vote. A rejected, expired, withdrawn, held or stale operation cannot complete. The same generation check that protects local writes also covers the encrypted outbox and audit entry.

| Change | Signed input | Result |
| --- | --- | --- |
| Policy | Proposed roster and count | Re-encrypt with fresh shares under the new policy. Check distinct keys, owner membership, current quorum and Data or Circle minima. |
| Files | Addition and removal counts plus a randomized commitment over exact staged bytes, media types and paths | Verify the owner-local patch, apply exact removals, reject duplicates and invalid paths, then re-encrypt. Sign an empty marker only when the resulting list is empty. |
| Retirement | Separate request bound to the signed empty revision | Require no hold, live local grant, unexpired reader, pending request or unresolved outbound dependency. Check decrypted emptiness and issue a terminal signed revision. Keep the history and prior ciphertext. |

Changes preserve the original lease and Circle designation. Only a separate authorized renewal extends the lease. A continuing holder receives the new manifest, signed proposal and sufficient distinct prior votes including the owner. The key releases inside these votes remain encrypted to the original requester. Verify the signatures and times at the signed revision timestamp, parent hash, policy, new epoch and commitment to the request. Reject a local denial, withdrawal or superseded request. A newly added custodian first pins the manifest in a subsequent authenticated proposal. No action reveals the prior file contents to a newly proposed custodian.

Apply file transformations in the [library module](../../packages/core/src/enterprise/vault-content.ts). The [signed protocol](../../packages/core/src/enterprise/vault.ts) returns only the new manifest. A read session cannot be reused as an edit grant. Keep the staged file material only in the device-encrypted snapshot until resolved or swept on synchronization after expiry. The requester and continuing peers retain prior revisions for audit and conflict detection.

## Consequences and outstanding work

No action erases delivered files, peer packets, prior backups or audit entries. Terminal status applies to updated participants that have reconciled it. The relay transports opaque events for a limited time. It does not order all decisions globally, attest third-party retention or force offline clients to receive a terminal record. Keep every participating device upgraded. Never downgrade to write through an old policy. Restoring a prior snapshot or missing signed revisions requires an independent review.

The sealed revision including its evidence must fit the 480 KiB ciphertext cap. Large file sets and high thresholds may exceed the cap. A failed publication preserves the old policy and its ciphertext. The operator may withdraw, reduce the proposed change and request another vote. A larger protocol for historical replay and oversized evidence remains future work.

Snapshot rewrite cost grows with history. The highest generation is local, so restoring the entire device to an older backup can also restore old decisions. Rollback detection across device restore requires an independent checkpoint. Software hybrid keys on web retain the browser profile's existing protection limits. Neither local sealing nor reader cleanup prevents screenshots or copying by an authorized recipient.
