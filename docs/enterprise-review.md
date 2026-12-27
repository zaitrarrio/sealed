# Review a Sealed enterprise pilot

Use this procedure with synthetic or otherwise permitted pilot data. Keep keys, review files and customer records outside the source tree. The verifier runs offline and never needs the private part of a device.

## Prepare the reviewer workstation

Start from an independently obtained copy of the exact candidate and the frozen dependency install. From the repository root, run the following commands.

```sh
cd packages/core
pnpm exec vitest run test/enterprise/audit.test.ts test/enterprise/readiness.test.ts
pnpm exec esbuild tools/verify-enterprise.ts --bundle --platform=node --target=node22 --format=esm --outfile=dist/verify-enterprise.mjs
```

Use a trusted clock. For an isolated review, carry the built verifier to the separate workstation and check its digest against the builder's authenticated record. The commands below assume the same relative paths. Verification exits with code 1 on a failed check or unreadable input.

## Verify a receipt

1. At enrollment, authenticate the operator and independently confirm the public device ID. Keep just the public device JSON as `trusted-device.json` in the reviewer's trusted records.
2. At the agreed cutoff, witness the device's latest checkpoint and archive it through a separately authenticated channel. Store the exact 64-character value in `expected-checkpoint.txt`. Retain earlier checkpoints, cutoff timestamps and associated public device IDs to investigate any forks or gaps.
3. Obtain the receipt JSON. Reject a key or checkpoint supplied solely by the same untrusted export. On the reviewer workstation run the command below.

```sh
node dist/verify-enterprise.mjs receipt trusted-device.json expected-checkpoint.txt receipt.json
```

The verifier checks one device's signatures, actor reference, sequence, links, nondecreasing device times and final checkpoint. To rehearse with test material, change a reason, exchange two rows or remove the last row, keeping the trusted checkpoint fixed. Each modified receipt must fail.

Receipts expose build and policy tags, pseudonymous actor and request references, times, actions, reasons and integrity fields. Use random request identifiers. Predictable inputs may be recognizable even when hashed. Protect these records as linkable metadata. A verified chain reaches its witnessed cutoff. It cannot establish that an offline client recorded every action, that its clock was accurate or that a signing key stayed under one person's control. Reconcile against independent observations and earlier receipts. Archive before the 2,048-event limit. This implementation stops appends at that limit and has no automatic rollover.

## Measure the buyer's workflow

Match one baseline attempt with one Sealed attempt using the same permitted sample, participant group and equipment. Give each pair a fresh opaque code. Record elapsed time through success or failure, retries, interventions, copies, staff minutes and support minutes. Exclude support time from staff time to prevent double counting. Record rates in a single currency per hour.

`compareTrials` keeps failed and unmatched attempts in the totals. It reports completions over attempts, median and slowest elapsed time, total labor cost and labor cost per success. With zero completions the last metric is unavailable. Hardware, implementation, training and service fees are excluded. Retain them separately before claiming overall savings.

If pairs are incomplete, repeat or stop. Stop on unintended release or prohibited storage. Have the buyer record the decision to expand, repeat or stop together with the comparison, assumptions and exceptions. Only an affirmative expansion decision qualifies for the value gate.

## Review expansion

The `gates` command checks signed attestations and the exact files reviewed. It makes no external qualification, licensing, pricing or deployment decision. A successful result concerns the supplied scope only. An external release process must enforce the result before widening access.

1. Pin ten distinct public signing keys in a trusted role-to-public-device JSON object named `authorities.json`. The roles are `builder`, `field`, `records`, `operator`, `assessor`, `buyer`, `prime`, `partner1`, `partner2` and `sponsor`. Authenticate authority, independence and validity separately. Remove revoked keys immediately. Never import a trust store from the party submitting approvals.
2. Prepare an independently controlled `scope.json` containing exactly `build`, `policy`, `boundary`, `sites`, `dataClass`, `configuration`, `support`, `exceptions`, `monitoring`, `ordering` and `reviewBy`. Use immutable versioned record IDs of 1–96 characters from letters, digits, dot, colon, underscore or hyphen, with `none` for no exceptions. Set `reviewBy` to the next review deadline in Unix milliseconds. Any change requires a fresh set of signatures.
3. List the required files. Each key is a folder under `evidence/`. Use its listed filenames exactly, without extensions. Keep the folder read-only during review. Each file must be nonempty, at most 16 MiB and contain the record or an authenticated manifest of the reviewed artifacts.

```sh
node dist/verify-enterprise.mjs requirements
node dist/verify-enterprise.mjs digest assurance evidence
```

4. Have each responsible reviewer validate the records for their gate and compute the digest locally, substituting their gate ID for `assurance`. Require a documented applicability decision for every excluded requirement. Missing evidence, expired credentials, open mandatory findings or an unavailable required qualification block signature. The verifier compares bytes. Each signer remains responsible for authenticating the underlying evidence.
5. In the responsible party's controlled signing process use `signGate(device, gateId, scope, evidenceDigest, validUntilMs)` from `@sealed/core/enterprise/readiness`. Sign only after confirming the expected build and scope. The approval must expire no later than the earliest relevant evidence expiry or scope review. Collect the returned signed objects in a JSON array named `approvals.json`. Keep private keys on the signing side.
6. Verify the complete set against the expected scope, pinned keys and local files. A missing, expired, duplicate or mismatched approval blocks expansion. Resolve the listed gates and rerun before release. Preserve the scope, artifacts, decision time, trust history and result for later review.

```sh
node dist/verify-enterprise.mjs gates scope.json authorities.json approvals.json evidence
```

For assurance, trace each applicable profile requirement to the precise provider, service, build, configuration, environment and certificate where required. Review identity and update signing separately. For the sponsor, check acquisition, cloud applicability, classification, incident ownership, change control and system authorization separately. For each firm, validate approved language, current scoped credentials, references, contacts and signed workshare. The prime must also confirm distribution rights, order eligibility, signatory authority and a written price for every phase.

## Connected client boundary

Standard Signal activity shows the state last observed on that device. A queue entry, notification or local archive cannot stand in for signed evidence. Continue to verify the original packet and checkpoints in the isolated reader. The [connected vault guide](signal-vaults.md) describes the separate request lifecycle and its limits.
