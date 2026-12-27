# ADR 0026 · Standard Signal vault catalog and local retirement

**Status** Proposed for review. No change to enterprise storage or export permissions.

## Context

The old standard clients overwrote a Personal library or one shared slot. A library manifest binds ciphertext and a policy to an owner. The isolated signed exchange supports no authoritative destruction, no threshold change within an existing signed chain and no file mutation inside an approved read. Treating a roster edit or an empty list on one screen as authority to replace or destroy signed data would break those guarantees.

## Decision

Keep a local v2 catalog under the existing hybrid device. Publish a complete authenticated generation by comparing the previously read generation inside one IndexedDB write transaction on web or one serialized encrypted file replacement on Expo. A generation conflict requires a new review. Validate and migrate the original slots together, keeping the original copies for recovery. A failed first commit can be retried. A corrupt v2 catalog never falls through to replacing it with older data. The catalog uses the existing hybrid enterprise packet implementation, with ordered chunk contexts bound to the same random snapshot, generation, chunk count and position.

Personal is permanent. The Personal file index and its unaffected encrypted file IDs survive additions and deletions. Folders can remain empty. Deleting a selection removes only files and empty folders from the active generation. Retained rollback records can still contain older ciphertext.

Create named Data and Circle vaults first as local drafts. The draft owns no content, signed revision, request, grant or remote dependency. Discard requires a freshly verified operation, the reviewed generation and a local owner. Keep the local log of draft removal. The first file set creates a signed vault with a new signed ID. The draft's audit entries follow that ID. An owner may change the local display name separately from a signed policy change. Use the existing rotation operation for roster replacement. A protected vault is immutable with respect to its contents and threshold. Creation always requires content, so no protected vault is eligible for local removal. A hold blocks new operations in these clients until released. Original enterprise retention and emergency semantics remain unchanged.

Carry signed requests and decisions inside the existing hybrid packets via authenticated, recipient-specific relay delivery. The standard requester is the vault owner. Pairing makes a known device eligible for selection. It grants no access. A request is for a single read of the whole vault, a lease renewal, a rotation or an existing emergency recovery. Only the first permits choosing a shorter deadline. The signed deadline cannot extend beyond the original 30-minute maximum. Older clients reject 5- and 15-minute deadlines, so use 30 minutes with older signed readers.

## Consequences and outstanding work

No action erases delivered files, peer packets, prior backups or audit entries. Authoritative shared retirement would require a separately negotiated signed terminal operation, proof that dependent grants have ended, retention rules and peer reconciliation. It is unsupported. Changing a protected threshold or editing protected files likewise requires a negotiated revision protocol. These operations remain unavailable in both clients.

Snapshot rewrite cost grows with history. The highest generation is local, so restoring the entire device to an older backup can also restore old decisions. Rollback detection across device restore requires an independent checkpoint. Software hybrid keys on web retain the browser profile's existing protection limits. Neither local sealing nor reader cleanup prevents screenshots or copying by an authorized recipient.
