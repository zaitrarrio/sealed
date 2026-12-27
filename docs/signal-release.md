# Signal release and recovery guide

## Setup and checks

Use an isolated checkout with Node 22.13+ or 24, pnpm 10.28.0, Rust stable and the wasm32-unknown-unknown target. Keep synthetic databases, credentials and traces outside the worktree. Do not point the local harness at a hosted tenant.

```sh
pnpm install --frozen-lockfile
bash tools/build-facet-wasm.sh
bash tools/check-wasm-budget.sh packages/core/wasm
pnpm -r typecheck
pnpm --filter @sealed/core --filter @sealed/relay --filter @sealed/web --filter @sealed/tokens --filter @sealed/mobile test
node --test tools/signal/*.test.mjs tools/enterprise/*.test.mjs deploy/preview/identity.test.mjs
cargo test -p sealed-core -p sealed-facet --release
pnpm --filter @sealed/core fixtures:grid
pnpm --filter @sealed/core exec vitest run test/facet/native.test.ts
pnpm --filter @sealed/core exec vitest run test/facet/timing-bench.test.ts test/facet/selftest.test.ts test/facet/quad-fec.test.ts -t 'timing loopback smoke|decodes a T1 recording with the native|Mono/Quad/Octal'
cargo test -p sealed-facet --release --test receiver --test parity_detect
pnpm --filter @sealed/mobile export
pnpm --filter @sealed/web build
pnpm --filter @sealed/web exec playwright install --with-deps chromium
pnpm --filter @sealed/web exec playwright test -c e2e/playwright.config.ts --list
pnpm --filter @sealed/web e2e
pnpm --filter @sealed/web e2e:built
bash deploy/preview/build.sh
pnpm --filter @sealed/web exec node e2e/built-web.mjs
```

The [browser harness](../apps/web/e2e/run.mjs) applies migrations to a fresh local directory and starts Wrangler on 127.0.0.1:8787 and Vite on localhost:5173. Use these exact hosts for WebAuthn. Clean up servers before rerunning. To inspect a persistent local test instance, use the same flags in the harness with a private `--persist-to` directory for both commands and supply `SEALED_E2E_APP_URL` and `SEALED_E2E_RELAY_URL`. Test self-hosted behavior with `RELAY_URL=http://127.0.0.1:8787 pnpm --filter @sealed/relay test:selfhost`. Keep private relay logs and failure traces local. The capture flag `SIGNAL_CAPTURES` selects a directory for synthetic browser screenshots. Inspect before sharing. See [Expo device testing](../apps/mobile/README.md#signal-device-lab).

The `e2e:built` command runs the same browser journeys against optimized Vite assets with its own temporary storage, app on localhost:5175 and relay on 127.0.0.1:8789. Unset both E2E URL overrides. The separate [startup check](../apps/web/e2e/built-web.mjs) opens the contents of the existing standard `dist` in Chromium with external requests blocked. It verifies the short Git revision and navigation into setup. Run it after a build with `VITE_GIT_SHA` set to the current commit and before switching traffic. A development server can hide module initialization errors in optimized chunks.

Run the [managed job](../.github/workflows/ci.yml) from a clean revision. Set `VITE_SEALED_MANAGED=1` and `VITE_SEALED_BUILD` to its full SHA, clear both optional policy flags, build twice and compare unsigned manifest output outside the tree. Run `pnpm --filter @sealed/web exec node e2e/enterprise.mjs verify`. Rebuild with only `VITE_SEALED_REQUIRE_HARDWARE=1` added before `hardware`. Remove that flag and rebuild with `VITE_SEALED_ALLOW_EXPORT=1` before `export`. Never publish the permissive test bundle. Restricted native builds continue to refuse connected mode.

## Storage, flows and failure boundaries

- Web device state remains in IndexedDB `sealed` schema 1. Native uses the existing encrypted device store. The per-identity `signal-activity-v1` journal stores transfer ID, peer fingerprint when known, direction, first-seen time, last observed status, archive state and local file references. Web journal metadata is local, visible to scripts on the same origin. The journal is not a proof of delivery. Readers reject replay that would reopen an acknowledged item as unread. Old acknowledgement-only history cannot recover a deleted payload.
- Browser staging uses a session key. The `signal-received-v1` cache re-encrypts verified deliveries up to 8 MiB and 99 files using the signed library format. The encrypted index binds names and media types to the delivery. Remove local copy keeps the history. Exported copies, OS previews and user-selected destinations have separate retention. Mobile keeps the encrypted received-file store. Losing the device keys or clearing site data can make local copies unrecoverable.
- Contact pins, device trust and user verification are separate. The relay verifies web assertions for a single salted commitment under `local:`. Native uses a fresh protected signing operation. A workspace unlock authorizes neither Direct release nor a vault vote. Account sign-in cannot recreate device keys. If a device is revoked, use another enrolled device or the paper recovery flow. Do not clear the old profile before independently verifying recovery.
- Reconnect triggers mailbox refresh. Stable IDs collapse repeat notifications. The hybrid reader takes precedence on overlap. A missing legacy endpoint can fall back on 404, while authentication errors remain visible. Signed vault decisions are polled and replayed idempotently. Inspect signed history, current roster and request deadline before retrying. Never count a storage replica or notification as authorization.
- See [pairing](signal-pairing.md), [Direct and paired transport](signal-send.md), [vault repository](signal-vaults.md) and [ADR 0026](adr/0026-signal-vault-catalog.md) for operation-specific lifetimes, size limits, transitions and troubleshooting.

## Concurrent device changes

A newly linked device may rotate its medium-term prekey while the approving device has a verification prompt open. The [client](../packages/core/src/protocol/pairing.ts) verifies the complete history and retries once for a prekey-only extension. If a different device joined, left or changed recovery access in the meantime, reload Devices, check the current roster and start the action again. A history mismatch requires investigation. Do not discard pins or clear storage to bypass that failure.

## Upgrade sequence and rollback

1. Inventory deployed client versions and bindings. Rehearse upgrades on disposable data through 0004 and 0006, including a pending prekey delivery. Preserve D1, R2 and Durable Object state and encrypted local records. Test restoration before changing readers. Never export production keys into a test environment.
2. Apply [0005](../services/relay/migrations/0005_signal_pairing.sql), [0006](../services/relay/migrations/0006_signal_vault_events.sql) and [0007](../services/relay/migrations/0007_signal_devices.sql) in order. The first Signal merge uses 0005 and 0006. Per-device delivery needs 0007 as well. Upgrade each relay and self-host adapter before clients. Keep existing object namespaces, shard placement and scheduled cleanup. No destructive edits to deployed migrations. Check the local assertion route, typed v2 invitations, vault event paging, expiry sweep, replay and cross-version Direct claim readers.
3. Release compatible readers before enabling writers. Each active device must publish its own signed hybrid association. Compare the active roster with the saved pairing pin. Exercise independent Inbox reads on two linked devices, one acknowledgment followed by a reconnect, a revocation and an old mailbox read. A missing association blocks a new stored send. Keep upgraded readers for all custodians before proposing a signed policy change, file patch or retirement. Earlier clients cannot review these operations. Older invitations with no signed offers require a replacement or an in-person ceremony. An old sender cannot produce new mutual confirmation proofs. Do not interpret a successful legacy acceptance as a contact. Verify each public association host, team, package and signing digest before testing app links. Do not publish the Android placeholder.
4. On first library access the client reads the original slots into a validated v2 catalog using compare-and-set. Preserve the originals. A conflict retries or surfaces an error. If migration stops, retain both sets of bytes, free storage, resolve an invalid legacy path in a controlled copy, then reopen with a compatible reader. Compare IDs, pending votes, expiry, history and decrypted fixture bytes. Never make simultaneous edits through the old and new repositories.
5. To pause, build the standard clients with `VITE_SIGNAL_HYBRID_WRITES=0` and `EXPO_PUBLIC_SIGNAL_HYBRID_WRITES=0` respectively. Check a previously encrypted file before and after pausing. Keep reader code available. Quiesce new invitations and decisions operationally and drain active Direct claims and pending events before reverting relay code. These flags do not cancel already-authorized transfers.
6. Roll clients back first only where compatible. Old clients cannot observe later v2 index edits. Preserve the newer catalog and keys for forward recovery. Keep the compatible relay serving outstanding claim wraps and signed requests. The earlier identity-wide acknowledgment can discard an unread sibling copy. Preserve device assignments and acknowledgment tombstones. A retired entry remains terminal, even on rollback. Recover the latest signed state before allowing edits. Never reopen a retired entry from an older catalog. Do not drop new columns, truncate logs, restore a stale grant or overwrite newer ciphertext. Reconcile deadlines and decisions after a restore. A stale backup of an entire device cannot provide global single-use guarantees. Escalate missing revisions to owner recovery and repeat the verification matrix before resuming writes.
