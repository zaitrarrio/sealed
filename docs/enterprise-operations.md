# Sealed managed evaluation

Use synthetic data on isolated test equipment. A signed client proves that a trusted release key signed specific bytes. Deployment, procurement, hardware, physical transfer and independent assurance each require their own evidence. Keep the site closed to operational use until its designated decision maker accepts the exact configuration.

## Reproduce a candidate · G01

Start with two independent, disposable checkouts of the same reviewed commit. Treat this as a new baseline. Do not carry over earlier pass counts, signatures or performance claims. Use identical Node patch releases, OS and architecture, with the pnpm version in package.json. Build on a separate machine with access to an approved package mirror. The serving machine needs no registry access.

Run from the repository root in a fresh shell. Capture the complete terminal and CI logs outside the checkout. Ensure no local environment files, build caches or unapproved Vite variables are present.

```sh
set -eu
OUT=$(mktemp -d)
REV=$(git rev-parse HEAD)
git status --porcelain
node --version
pnpm --version
pnpm install --frozen-lockfile
pnpm -r typecheck
pnpm --filter @sealed/core --filter @sealed/relay --filter @sealed/web --filter @sealed/tokens test
node --test tools/enterprise/*.test.mjs
VITE_SEALED_MANAGED=1 VITE_SEALED_BUILD="$REV" pnpm --filter @sealed/web build
cp -R apps/web/dist "$OUT/dist"
node tools/enterprise/release.mjs manifest "$OUT/dist" > "$OUT/manifest.json"
pnpm list -r --depth Infinity --json > "$OUT/dependencies.json"
printf '%s\n' "$OUT"
```

Repeat the remaining platform, browser, native, Rust and WASM jobs from the candidate's CI. Record runner versions, commands, counts, retries, failures and every skipped case with its owner and rationale. Keep absolute paths in restricted build logs. Compare both manifests with `cmp`, compare test reports, review dependency and generated code differences, then reconcile each missing or changed path against the earlier record. Block signing on unexplained changes, missing required runs or inconsistent outputs. A managed marker check alone cannot establish which code was compiled. Review the entry point and exercise the packaged client.

## Sign and verify

Use the reviewed CLI from an independently controlled checkout. Place the approved candidate in a private staging directory. The signing operator independently obtains the full commit ID from the change record. Read the Ed25519 private PEM from a protected descriptor on an isolated signer. Keep private material off runners, command lines, distribution media and target systems. In the examples, `REV` comes from the approved change record and `OUT` holds the transferred package.

```sh
node tools/enterprise/release.mjs sign "$OUT/dist" "$OUT/manifest.json" "$REV" \
  < /protected/release.pem > "$OUT/manifest.sig"
```

Distribute only dist, manifest.json and the binary manifest.sig. Provision the matching SPKI public PEM and approved revision through separate trusted channels. On the disconnected destination, verify **before** starting the client. This command requires Node and the reviewed verification script. It works without a checkout, installed dependencies or a network connection.

```sh
node tools/enterprise/release.mjs verify "$OUT/dist" "$OUT/manifest.json" "$REV" \
  "$OUT/manifest.sig" /trust/release.pub
```

A failed check stops deployment. Quarantine mismatched packages. Rotate keys by independently distributing a new pin, revoking the old pin and re-signing a reviewed release. Keep a second approver's receipt of the pin change. Never update the pin from the site being verified.

## Serve inside the boundary · G10

Use a dedicated origin and clean managed browser profiles with no old service worker or shared origin storage. The evaluation profile serves static assets only. It has no relay, live session service, server inbox or stored transfer mode. An interruption can lose unsaved local work. Do not infer continuity for a different relay or storage configuration.

| Flow | Exposed information | Control |
| --- | --- | --- |
| Build host to package mirror | Package names, versions, host address | Separate build boundary, frozen lock, audited imports |
| Browser to site gateway | Address, certificate, timing, URL and byte counts | Site mTLS, local CRL, no request logging, per-certificate limits |
| Gateway to static server | Method and asset path | Local Unix socket, no client identity forwarded, verified in-memory files |
| Browser to file system | Files, exports, decrypted bytes and potentially sensitive filenames | Restrict destination, clipboard, downloads, sync and removable media by endpoint policy |
| Operators to evidence store | Scoped IDs, reports, signed records and decisions | Separate access policy, retention schedule and legal holds |

1. Provision a reviewed Node image by immutable digest offline. Stage the verified application and independently checked server scripts on read-only host paths. Use a host firewall with outbound traffic denied. Permit the isolated client VLAN to reach only the approved gateway. Disable background browser sync, telemetry and external DNS. Capture traffic at the boundary to check this independently of browser policy.
2. Export `NODE_IMAGE`, `APPROVED_REVISION`, `SIGNED_RELEASE` and `PINNED_TRUST`. The last two are absolute paths to the release directory and the separate directory containing release.pub. Create an empty, dedicated `SOCKET_DIR` at /run/sealed with mode 0750, owned by nonzero `SITE_UID` and shared gateway group `SITE_GID`. Never mount signing material. Inspect `docker compose -f deploy/enterprise/compose.yml config`, then run `docker compose -f deploy/enterprise/compose.yml up -d --pull never`. The container has no external network interface.
3. Adapt [gateway.conf](../deploy/enterprise/gateway.conf) on a dedicated host gateway. Replace both example hostnames, install site credentials, site-specific client CA and current revocations. Validate with `nginx -t` before enabling ingress. Restrict certificate issuance to authorized endpoints. Check missing, expired and revoked client certificates. Reload the CRL after revocation and disconnect active sessions. Certificate access controls site entry. Verify recipient identity separately.
4. Check the displayed build on / and /enterprise. Confirm no uploads, query strings, relay requests, off-origin loads or worker execution. Observe request limits of 10/s per client with a burst of 40 at ingress and 30/s with a burst of 300 globally at the application. Inspect responses for 429. The loopback fallback of serve.mjs exists for local tests only.
5. Monitor service health, rejection counts, recovery time, disk capacity and certificate expiry externally. Use synthetic probes and aggregate counters. Disable upstream request capture and inspect host, gateway, browser and container logs for accidental metadata. Approve retention and deletion periods before testing. Keep no payloads, credentials or named transfer logs in monitoring.

### Restore and roll back

Set recovery time and allowable loss targets in the change record first. Back up both the candidate and last approved release, deployment configuration, image digest, trust history and signed evidence in protected storage. Recover endpoint data through the separate custodian procedure. A site backup has no copy of user vaults.

Interrupt a synthetic session, stop ingress and time the outage. Restore onto a fresh host, independently re-provision trust, verify, restart and compare the build ID, endpoint denial tests and prior signed records. Exercise a damaged copy and an unexpected revision. Both must fail closed. For rollback, obtain a new scoped approval for the prior revision, confirm compatibility and revocation status, then repeat verification and replace the service. Close previously loaded tabs. Reconcile unsaved work, test a fresh transfer and record actual recovery time, loss and remaining risks. On exposure isolate the site, preserve restricted evidence, revoke affected credentials and notify the designated incident owner before resumption.

## Physical field protocol · G05

The static managed server disables camera and microphone access. Test optical receive on a separately reviewed camera-capable build. Track connected lab, isolated optical and acoustic results separately. Unsupported paths remain unmet.

1. Agree equipment, OS, fixture sizes, distances, angles, glare, attempt counts, timeout and success criteria in advance. Use synthetic fixtures and record SHA-384 before sending. Obtain consent for a filmed run and keep credentials, codes and personal identifiers out of the recording.
2. Preload both clients, keep the phone in Receive and require explicit camera consent. Check denial, automatic settings where supported, recipient confirmation and cancellation. For isolation, disable network interfaces and observe both devices and the boundary. Do not count a run that needed network feedback as isolated.
3. Time every attempt, including stalls, retries and failures. Obstruct the camera and confirm a clean stop with no success message or partial release. Compare the received bytes exactly and record the recovered digest. Any false completion blocks acceptance. Keep per-device results, traffic observations and consent records in restricted storage.

## Assurance and decisions · G11, G12, G14

Start from [evidence-template.json](../deploy/enterprise/evidence-template.json) outside the source tree. Nulls mean missing evidence. Duplicate rows per attempt, requirement and phase. Use opaque references to controlled documents. Keep sensitive contracts and footage outside the application.

* **Assessor.** Inventory the v2 P-256 and ML-KEM-1024 agreement, HKDF-SHA-384, AES-256-GCM and ML-DSA-87 signatures against the actual providers and lock digest. Include randomness, vault wrapping, shares, endpoint storage, transport TLS, identity and classical Ed25519 updates. Record applicable profile, provider version, certificate and permitted operating environment per requirement. Archive known-answer and interoperability results. Track independent findings through owner, fix, retest and closure. Keep unsupported requirements unmet. Plan separate, versioned identity and update-signing transitions with rollover and rollback tests.
* **Sponsor.** Determine acquisition, cloud applicability, system authorization and classified-use requirements separately. Record the named decision maker, sites, permitted data, support and incident owners, exceptions, monitoring, ordering, expiry and next review. Require a new decision on boundary, scope, policy or release changes. Keep access closed when authorization lapses.
* **Commercial lead.** Obtain distinct written approvals from the prime and both proposed partners for exact representations, workshare, distribution rights, credential scope and dates, references and contacts. Verify the solicitation, vehicle and order eligibility. Reconcile the first paid phase. Require an agreed deliverable, acceptance owner and signed price with currency and validity for every phase. Withhold unapproved claims and commitments.

Follow the [offline review procedure](enterprise-review.md#review-expansion) for the required evidence filenames and gates. The worksheet is an index. Only the designated authorities may attest to records they have reviewed. Map each partner role to its documented signatory and keep that mapping in the controlled order record. Populate Scope with immutable reference IDs and reviewBy in UTC epoch milliseconds. Use evidenceDigest for each complete evidence folder, signGate for the corresponding decision and evaluateRelease to verify the exact archived bytes, scope, independently pinned authorities and trusted time. Block expansion on any failed gate. The static server verifies release integrity only and cannot decide organizational authorization.

## Signal compatibility

The connected standard clients have separate identity, Inbox and vault repositories. Keep the managed origin and release inventory separate. Never route a signed packet to the connected vault event queue or infer an isolated operator's permission from a paired contact. Re-run each [managed profile check](signal-release.md) against its own build after a shared protocol change.
