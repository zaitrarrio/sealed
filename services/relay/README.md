# @sealed/relay

The Sealed server-blind relay (spec §9, ADR-0012): Cloudflare Workers + Hono, one Durable Object per transfer
(`TransferDO`) and per identity (`IdentityDO`), R2 for ciphertext, D1 for identities, chains and metadata. The
relay stores only ciphertext, hashes of secrets and public keys; it never holds a content key and imports no
unwrap or decrypt function (a test enforces this).

The wire contracts live in `packages/core/src/protocol/api.ts` and `packages/core/src/protocol/signal-api.ts`.
The typed client uses `Paths` and `SignalPaths` for the v1 and v2 routes.

## Layout

| Path | Purpose |
|---|---|
| `src/index.ts` | Hono router, middleware (logging, CORS, rate limits), cron sweeper |
| `src/auth.ts` | Device-signed request verification entry, bearer tokens, bounded body reads |
| `src/transfer-do.ts` | Claim race, approvals, claim expiry, upload bookkeeping, download authorization, sender/receiver sockets |
| `src/identity-do.ts` | Verified sigchain + D1 mirror, nonce cache, prekey pools, mailbox, push tokens, WebAuthn challenges, presence/signaling |
| `src/hybrid-delivery.ts` | Signed chain-device associations, device-specific prekeys, hybrid delivery and acknowledgement |
| `src/webauthn.ts` | Passkey registration and action-bound assertions (`@simplewebauthn/server`) |
| `src/push.ts` | Web Push (RFC 8291/8292), FCM HTTP v1, APNs |
| `src/turn.ts` | Cloudflare Realtime TURN, coturn shared-secret credentials, STUN fallback |
| `src/log.ts` | Closed log schema, daily-keyed IP hashing (ADR-0015) |
| `src/limits.ts` | Plan and new-account limits, Rate Limiting bindings |
| `migrations/` | D1 schema |
| `test/` | Workers-runtime tests (real DOs, R2, D1 in Miniflare) |
| `test-selfhost/` | End-to-end test over HTTP against a running relay |

## Setup

```sh
pnpm install                         # from the repository root
pnpm --filter @sealed/relay typecheck
pnpm --filter @sealed/relay test
pnpm --filter @sealed/relay db:migrate:local
pnpm --filter @sealed/relay dev      # wrangler dev on http://localhost:8787 (use --env dev for dev vars)
```

`typecheck` first emits declaration files for `@sealed/core` (`tsconfig.core-types.json`, no type checking of
core itself) so the relay checks against core's public types under Workers globals rather than DOM/Node libs.

## Endpoints

| Method | Path | Auth |
|---|---|---|
| GET | `/v1/health` | none |
| POST | `/v1/identities` | none (genesis link verified with `verifyChain`) |
| GET | `/v1/identities/{fp}/chain?since=` | none |
| POST | `/v1/identities/{fp}/links` | device signature, signer active after applying the links |
| POST | `/v1/identities/{fp}/prekeys` | device signature; a device uploads only its own prekeys |
| GET | `/v1/identities/{fp}/prekeys/count?device=` | device signature (own identity) |
| POST | `/v1/identities/{fp}/prekeys/claim` | any device signature |
| POST | `/v1/transfers` | device signature |
| PUT | `/v1/transfers/{id}/manifest`, `/segments/{n}`, `/padding/{k}` | `Bearer {upload_token}` |
| POST | `/v1/transfers/{id}/finalize` | `Bearer {upload_token}` |
| GET / DELETE | `/v1/transfers/{id}` | device signature (sender) |
| GET (WS) | `/v1/transfers/{id}/events?token=` | upload token |
| POST | `/v1/transfers/{id}/claims` | claim secret |
| POST | `/v1/transfers/{id}/claims/{cid}/approve` | device signature (sender) + UV evidence |
| POST | `/v1/transfers/{id}/claims/{cid}/deny` | device signature (sender) |
| DELETE | `/v1/transfers/{id}/claims/{cid}` | device signature (sender), revoke |
| GET | `/v1/transfers/{id}/claims/{cid}/wrap` | `Bearer {claim_token}` |
| POST | `/v1/transfers/{id}/claims/{cid}/complete` | `Bearer {claim_token}` |
| GET | `/v1/transfers/{id}/manifest`, `/segments/{n}` | claim token, or device signature holding a mailbox delivery |
| GET | `/v1/claims/{cid}?wait=` (≤ 25 s long-poll) | `Bearer {claim_token}` |
| GET (WS) | `/v1/claims/{cid}/events?token=` | claim token |
| POST | `/v1/mailbox/{fp}` | device signature (sender of the transfer) |
| GET | `/v1/mailbox` | device signature (items for the signing device only) |
| DELETE | `/v1/mailbox/items/{transfer_id}` | device signature |
| GET (WS) | `/v1/presence?sig=` | device signature over `GET` + path without query |
| GET | `/v1/turn` | device signature |
| POST | `/v1/devices/push` | device signature |
| POST | `/v1/webauthn/register/options`, `/register/verify`, `/authenticate/options` | device signature |
| POST | `/v1/reports` | claim token or device signature |
| PUT | `/v2/identities/{fp}/device` | active device signature for this fingerprint and a signed hybrid association |
| GET | `/v2/identities/{fp}/devices` | any active device signature, returns active signed associations |
| GET | `/v2/identities/{fp}/device` | any active device signature, legacy single-key view |
| POST | `/v2/identities/{fp}/prekeys` | authenticated owner of the key that signed each prekey |
| POST | `/v2/identities/{fp}/prekeys/claim` | any active device signature, target a long-term hybrid ID with `{"device":"…"}` |
| POST | `/v2/mailbox/{fp}` | originating device of this paired transfer |
| GET | `/v2/mailbox` | authenticated recipient device, returns only that device's wraps |
| DELETE | `/v2/mailbox/{transfer_id}` | authenticated recipient device, acknowledges only that device's copy |

Errors are `{"error": ErrorCode, "message"?: string}` with the HTTP status codes the spec names
(`409 claim_consumed`, `410 claim_window_closed`, `429 room_full`, `410 revoked`, `409 chain_invalid`, …).

### Notes on behavior

- **Claim race.** The TransferDO checks and consumes the Direct claim in one synchronous step, so exactly one
  claim is ever accepted. `H(cs)` is compared in constant time. Claim tokens are `{transfer_id}.{secret}` (opaque
  to clients) so the Worker can route them to the right object; only their SHA-256 is stored.
- **Approval UV.** `{"kind":"device"}` is accepted only when the approving device's chain entry declares
  `secure-enclave`, `strongbox` or `tee`. `{"kind":"webauthn"}` must be an assertion with the UV flag from a
  passkey registered to the identity, over a challenge issued by `/v1/webauthn/authenticate/options` for exactly
  `approve:{transferId}:{claimId}:{b64url(sha256(wrap))}`. Challenges are single-use and expire after 5 minutes.
- **Sockets.** WebSockets use the Hibernatable WebSocket API. The sender socket replays existing claims on
  connect; the receiver socket sends the current status first. Presence `{"type":"ping"}` is auto-answered
  without waking the object.
- **Expiry.** Unapproved claims expire after 120 s by DO alarm. Transfers expire at their TTL by DO alarm, which
  deletes R2 objects and marks the D1 row. Direct wraps are deleted 1 hour after the receiver confirms. Mailbox
  items expire with the transfer. The cron sweeper (`17 * * * *`) catches anything an alarm missed, including
  R2 objects whose `expires` metadata has passed.

### Hybrid device enrollment and delivery

Each installation publishes its public hybrid key with a domain-separated signature covering the identity
fingerprint, chain signing key and hybrid ID. The ID commits to the agreement, KEM and signature keys.
The Worker checks the signature against the authenticated active signer. A second device cannot take over
a published ID or replace its own association with another key. Replacing a lost key requires revoking
the old installation and enrolling a fresh chain device.

A sender verifies the associations against the contact's signed identity chain and any existing hybrid pin.
A missing pinned key requires contact verification. If an active contact device lacks a signed key, open
the updated app on that device before sending. The client prepares one hybrid wrap per contact device and
a separate batch for the sender's other enrolled devices. Each one-time prekey belongs to a single target
device. An empty pool returns 404 and allows use of that device's long-term hybrid key. An unavailable
target returns 409 and must be refreshed.

A delivery addresses the long-term hybrid ID even when the encrypted packet names an ephemeral prekey.
The Worker validates the batch before granting downloads to the addressed chain keys. D1 commits all
wraps for one fingerprint in one batch. The grant in the transfer Durable Object and the separate
sender-copy request are independent of that D1 transaction. If a response is lost, retry the same transfer
and batch. The first row for each transfer and recipient device wins. Acknowledgement erases the wrap and
retains its routing record until expiry, preventing a retry from recreating an Inbox item. A revoked
device cannot fetch, acknowledge or download, including mail queued before revocation. Removal cannot
recall plaintext already downloaded.

### Upgrading a relay with existing mail

1. Back up D1 and apply `0007_signal_devices.sql` through the migration runner before starting this Worker.
   The migration adds a table, nullable routing fields, an acknowledgement flag and indexes. It preserves
   the old singleton, prekeys and queued ciphertext. On interruption, rerun the migration runner after
   checking `d1_migrations`. Test a restored copy with `node --test tools/signal/migrations.test.mjs`.
2. Upgrade the Worker, then the clients. Each client signs its existing keys on first publication. Legacy
   authenticated single-key PUTs can register an unsigned key but cannot erase an existing signature.
   The signed list never contains unsigned keys. A historical singleton can serve legacy reads when the
   chain has only ever had one device. With multiple devices, each installation needs to publish its
   own key. Historical prekey-addressed mail uses the stored bundle to identify the receiving installation.
   If neither the device ID nor a surviving bundle identifies the owner, the relay withholds that item.
3. For rollback, preserve the upgraded schema and the device-aware Worker while reverting client changes.
   Older Workers used fingerprint-wide mailbox reads and acknowledgements. Pause hybrid writes and
   drain or export pending records before any Worker downgrade. Restoring an old snapshot alone loses
   later enrollments and delivery records. Transfers created before this Worker lack a stored originating
   device and retain the sender fingerprint check until expiry.

Run `pnpm --filter @sealed/relay exec vitest run test/signal.test.ts test/paired.test.ts` for device binding,
revocation, prekey targeting, independent ACKs, self-copies and compatible readers.

## Secrets and variables

Set secrets with `wrangler secret put NAME` (add `--env dev` for the dev environment).

| Name | Kind | Purpose |
|---|---|---|
| `IP_HASH_SECRET` | secret | Root key for the daily-rotating IP hash (ADR-0015). Required in production. |
| `TURN_KEY_ID`, `TURN_KEY_API_TOKEN` | secret | Cloudflare Realtime TURN credential issuance. STUN-only without them. |
| `TURN_URLS`, `TURN_SHARED_SECRET` | var/secret | Self-hosted coturn (`use-auth-secret`), instead of Cloudflare TURN. |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` | secret | Web Push. Uncompressed P-256 public key and raw 32-byte private key, base64url. |
| `VAPID_SUBJECT` | var | `mailto:` or https contact for VAPID. |
| `FCM_SERVICE_ACCOUNT_JSON` | secret | Firebase service-account JSON (needs `cloudmessaging` permission). |
| `APNS_KEY_ID`, `APNS_TEAM_ID`, `APNS_KEY_P8`, `APNS_BUNDLE_ID` | secret | APNs token auth (`.p8` PKCS#8 PEM). |
| `APNS_ENVIRONMENT` | var | `production` (default) or `sandbox`. |
| `ALLOWED_ORIGINS` | var | Comma-separated web origins for CORS. |
| `PUBLIC_URL` | var | Base URL used to build `events_url`s. Empty means the request origin. |
| `WEBAUTHN_RP_ID`, `WEBAUTHN_RP_NAME`, `WEBAUTHN_ORIGIN` | var | Passkey relying party and accepted origins. |

Generate VAPID keys with any Web Push tool, or with Node:

```sh
node -e 'const c=require("crypto");const k=c.generateKeyPairSync("ec",{namedCurve:"P-256"});const j=k.privateKey.export({format:"jwk"});const pub=Buffer.concat([Buffer.from([4]),Buffer.from(j.x,"base64url"),Buffer.from(j.y,"base64url")]);console.log("VAPID_PUBLIC_KEY="+pub.toString("base64url"));console.log("VAPID_PRIVATE_KEY="+j.d)'
```

## Deployment

Each environment is `production`, `dev`, or `preview`. Provision creates that environment's D1 database, writes its id into `wrangler.jsonc`, creates its R2 bucket, adds the 8-day `t/` lifecycle rule (spec §9.4), and applies migrations. It also generates `IP_HASH_SECRET` into gitignored `.secrets/<environment>.env`. That file is not a Worker secret: Cloudflare only accepts a secret once a Worker exists, and deploy is what creates the Worker. Deploy checks the database, bucket, lifecycle rule, and migrations, then uploads the Worker. On the first upload it passes `.secrets/<environment>.env` as `--secrets-file`, so the Worker and `IP_HASH_SECRET` are created together. Later deploys leave the secret in place. The Worker custom domain is the environment's `PUBLIC_URL` host, attached by the upload; that zone must already be on the Cloudflare account. The first deploy of an environment has to run where that secrets file was written.

```sh
pnpm --filter @sealed/relay provision dev
pnpm --filter @sealed/relay deploy dev
```

From the repo root, `task relay:provision -- dev` and `task relay:deploy -- production` do the same. Deploy runs the relay typecheck and tests first. Optional push and TURN secrets are still set with `wrangler secret put` (add `--env dev` or `--env preview`).

`pnpm --filter @sealed/relay build` bundles to `dist/` without deploying (`wrangler deploy --dry-run`). The
Rate Limiting namespaces in `wrangler.jsonc` (`1001`–`1003`) must be unique within the account.

`compatibility_date` is `2026-08-15`, the newest date the pinned test runtime supports
(`@cloudflare/vitest-pool-workers` 0.23.0 ships workerd 2026-08-22), so tests run with production semantics.
`nodejs_compat` is not needed.

## Self-hosting

`deploy/selfhost/` runs the same `dist/index.js` on workerd through Miniflare, with Durable Objects, R2 and D1
persisted in a Docker volume. The optional `turn` profile adds coturn.

```sh
cp deploy/selfhost/.env.example deploy/selfhost/.env
docker compose -f deploy/selfhost/docker-compose.yml up -d --build
curl http://localhost:8787/v1/health
RELAY_URL=http://localhost:8787 pnpm --filter @sealed/relay test:selfhost
docker compose -f deploy/selfhost/docker-compose.yml down
```

Behind a TLS-intercepting proxy, point `SEALED_BUILD_CA_FILE` at its CA bundle for the build. It is mounted as a
BuildKit secret and is not stored in the image. Rate limiting is a no-op without the Cloudflare binding, so put
your own edge limits in front of a self-hosted relay.

## Tests

`pnpm --filter @sealed/relay test` runs in the Workers runtime with real Durable Objects, R2 and D1:

- Direct: the full flow through `RelayClient` (`startShare` → `claimTransfer` → SAS equality → device-UV approve →
  `waitForApproval` → `downloadTransfer`, exact bytes); replayed claims (409); 50 concurrent claims with exactly one
  accepted; deny; sender-only actions; claim expiry by alarm; transfer expiry by alarm and by the sweeper; cancel.
- Room: cap (429), window (410), revoke (410 for wrap and ciphertext), 7-day TTL cap.
- Uploads: token checks, size limits, short last segment, finalize validation, part leases.
- Identities: genesis verification, `?since`, forks and skipped seqs (409), stranger and revoked signers,
  paper-key recovery where the new device signs.
- Request signatures: replay, stale timestamp, body tampering, query binding.
- Paired: one-time prekey hand-out, `sendToContact` → mailbox → `receivePaired` with exact bytes, self-copy to the
  sender's second device, device-key fallback, delivery validation.
- Presence: signaling between identities and to one device, presence counts, ping/pong, socket auth and replay.
- WebAuthn: registration and an action-bound approval from a software ES256 authenticator; wrong action,
  missing UV, foreign passkey, challenge replay and wrong origin are rejected.
- Push: the RFC 8291 Appendix A vector, plus Web Push, FCM and APNs request shapes and signature checks.
- TURN, CORS, rate-limit mapping, error bodies, the log schema (no raw IPs), and the relay-blind import check.
