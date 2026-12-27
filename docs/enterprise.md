# Sealed Enterprise pilot

Evaluate with synthetic fixtures only. The managed client runs in a secure browser on an isolated origin. Its four work areas are Transfer, Vaults, Devices and Review. It exchanges signed files over an operator-selected channel. There is no central coordinator. Physical device qualification, independent security review, site authorization and commercial approval remain open.

## Run the demonstration

From a clean checkout with Node 22 and the repository's pinned pnpm, use the following commands for a disposable local evaluation. The preview server binds to loopback. Use [the operations guide](enterprise-operations.md) for a signed site build.

```sh
pnpm install --frozen-lockfile
VITE_SEALED_MANAGED=1 VITE_SEALED_BUILD="$(git rev-parse HEAD)" pnpm --filter @sealed/web build
pnpm --filter @sealed/web exec vite preview --host 127.0.0.1
```

* **Default managed build** verifies and discards opened bytes. Set `VITE_SEALED_ALLOW_EXPORT=1` at build time for a separate synthetic exercise that saves clear .bin files. Restrict the destination and track those copies separately.
* **Hardware required** with `VITE_SEALED_REQUIRE_HARDWARE=1` blocks this software edition before setup. No fallback is offered.
* **Standard build** links to a preview at `/enterprise`. Legacy modes and their relay remain accessible outside the preview. Install the managed build on a separate origin with a clean browser profile for a restricted trial.
* Every policy has its own encrypted workspace and enrollment scope. Keep the build configuration, site and storage origin consistent. Distribute changes through a reviewed release. Build flags cannot be changed from the interface.

### Private handoff

1. Use two separate browser profiles. Choose unique passphrases. In **Devices**, save a public card on each device. Exchange the cards, compare the full fingerprints separately in person and give each device a local name. Cards expire in 15 minutes. Recheck the fingerprint with a new card every 30 days.
2. Choose **Transfer → Send**, select the verified receiver, choose a synthetic file up to 8 MiB and confirm its intended recipient. Deliver the downloaded package through the approved channel. No filename travels with the plaintext.
3. Choose **Receive** and import the package. Compare both codes. Try **Decline** first. The same package should now fail on this workspace. A third device should also reject it. Ask for a fresh package and verify it within 30 minutes. In the export exercise, compare the original and recovered bytes using `cmp`. A download request alone does not establish that the file was saved.
4. In **Review**, export the signed log. Give an independent reviewer its checkpoint over another trusted channel. Have them verify against an already enrolled key. Archive before 2,048 events. At capacity the workspace becomes read-only. Provision a new device and rotate membership before reaching that limit.

### Vault exercise

This exercise uses signed packets on the isolated site. The [standard Signal vaults](signal-vaults.md) use a separate device catalog and connected delivery. Their shorter 5- and 15-minute read deadlines are accepted by the current verifier. The isolated site still requests 30 minutes by default. Older verifiers may reject a shortened deadline. Keep participants on compatible versions and preserve the original signed deadline. A standard pairing or inbox item cannot authorize this workspace.

1. Enroll the participants on each device. Use separate people and custody boundaries. The software verifies distinct keys. It cannot establish the independence of the people operating them.
2. In **Vaults**, select **Data Vault** for a threshold of at least two. Choose **Circle Vault** to require the owner's contribution and a threshold of at least three. For a 3-of-5 exercise, select four other devices plus the owner, then choose three approvals. Assign an optional emergency officer distinct from the owner.
3. Protect a synthetic file. Archive the signed vault and give it to each participant. On the requesting device, import the vault, enter a non-sensitive purpose and sign a request. Share the request with custodians. Each compares the request code, requester, purpose, action and time before approving or denying. Import the signed decisions on the requesting device. Two approvals cannot open a 3-of-5 vault. Circle also requires the owner among the approvals.
4. Requests last 30 minutes. The requester can withdraw. Imported denials and withdrawals close the request. Deliver those records to every participant. Open once in this workspace, then use a new request for subsequent access.
5. The Circle lease lasts four hours. For renewal the owner obtains a fresh quorum including the owner. Replacement signs the proposed roster and emergency role before voting. Both operations reconstruct the file on the owner client and re-encrypt it with fresh keys. Send each signed revision in order. Check the current revision with the records lead before any operation.
6. The owner can apply a preservation hold. Expiry closes ordinary access and preserves the ciphertext. A hold carries through key changes. Keep the previous signed revisions with the records lead. No disposal operation is exposed. For emergency access the owner must notify the records lead out of band, obtain an officer vote and owner vote within a five-minute quorum and submit the receipt for independent review. Emergency access does not renew a lease. Notification and review are manual.

## Protection and limits

| Path | Available protection | Boundary |
| --- | --- | --- |
| Managed file delivery | v2 P-256 plus ML-KEM-1024, HKDF-SHA-384, AES-256-GCM and mandatory ML-DSA-87 signatures | Signed sender, recipient and authenticated policy context. No v1 import or downgrade. |
| Data and Circle Vault | AES-256-GCM payload, Shamir key shares, v2 encrypted share packets and signed requests, decisions and revisions | Circle adds an owner-only inner key. The vault manifest has its own format version 1. Public IDs, roster, purpose, decisions, times and sizes are visible to packet holders. |
| Local workspace | AES-256-GCM, random salt and per-write nonce, PBKDF2-SHA-256 with 600,000 iterations | Software private keys, names, signed vaults, decisions and measurements are encrypted together in IndexedDB. Stale writes fail. Five minutes idle locks the UI. |
| Standard Direct, Room, paired, optical, sound, local links and calls | Existing legacy capabilities only | Excluded from managed v2. Keep old records on a separate authorized legacy installation for review. No managed mailbox fallback. |
| Native restricted client | Refusal screen | No qualified native key provider or v2 mobile client. |
| Release signing and gateway | Ed25519, TLS and client certificates | Classical controls. Review these separately from payload protection. |

Use a trusted clock. The client refuses detected rollback against persisted activity, future requests and late approvals. Offline clients cannot detect every clock change, stale restore, conflicting first import or withheld decision. They cannot remotely revoke copies. Signed approvals bind requests in this client, but shares remain reusable within a key epoch if extracted by a modified client. Do not rely on client expiry against a malicious recipient. Revoke a lost key locally on every participating device and rotate custody while a valid quorum and the owner remain available. Prior copies stay outside this control.

No cloud recovery or passphrase reset exists. Loss of owner keys can permanently prevent Circle access. To restore on a fresh recipient, enroll the new key, obtain the latest archived signed vault, confirm the revision independently and request a fresh quorum. Replace a lost custodian through the current quorum. A site restore recovers the signed software only. The 48 MiB encrypted-profile input budget includes history, encoded ciphertext and signatures. OS memory, browser eviction, backups and exported copies need independent endpoint controls.

## Acceptance register

| Gap | Implemented in this revision | Evidence still required before operational acceptance |
| --- | --- | --- |
| G01 | Pinned replacement baseline, known-answer tests, reproducible build comparison and unsigned CI inventory | Independent rebuild, reconciliation and authorized release signature |
| G02 | Managed entry, dispatch guards, no open mode, private standard default, consent and denial receipts | Site-level denial and residual storage inventory |
| G03 | Signed hybrid packages and share handoff with explicit compatibility exclusions | Independent protocol and provider assessment for the intended profile |
| G04 | Expiring signed cards, manual fingerprint checks, local revocation and hardware-only refusal | Physical key provenance, managed endpoint controls and interrupted export inspection |
| G05 | Private pre-release check, receiver restart, automatic camera features where available and simulated browser tests | Consented field trials for pose, glare, obstruction, radio isolation and sound |
| G06 | Multi-client threshold ceremony, replacement, rejection, withdrawal and recovery | Five people with independently controlled devices and observed outages |
| G07 | Chained signed receipts, separate checkpoint, browser and offline verifiers | Independent signer enrollment and witnessed cutoff |
| G08 | Versioned Circle lease, owner participation, fresh approvals and rekey | Trusted clock source, outage drill and measured recovery |
| G09 | Persistent hold, limited emergency flow and disabled disposal | Records authority, notification review, restored copies and disposal scope |
| G10 | Pinned static serving, gateway template, restore and rollback checks | Install in the actual boundary, monitor egress and test recovery targets |
| G11 | Provider inventory, test vectors and evidence digest verification | Applicable certificates, independent report and remediation closure |
| G12 | Scoped signatures, separate sponsor role, review deadline and missing-evidence refusal | Named sponsor decision for the exact configuration and boundary |
| G13 | Matched trial entry, failures, timing, interventions, copies and labor cost per success | Witnessed comparison and buyer decision with non-labor costs |
| G14 | Separate signed evidence for prime and two partner roles | Actual rights, credentials, approved statements, pricing and ordering eligibility |

See [client policy](managed-clients.md), [review and trial instructions](enterprise-review.md), [operations](enterprise-operations.md) and the [evidence worksheet](../deploy/enterprise/evidence-template.json). The release verifier checks signatures, scope, time and exact evidence bytes. Human authorities decide the substance. The pilot interface cannot authorize use.
