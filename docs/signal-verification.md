# Signal verification record

This local review build has open release gates. See the [control register](signal-parity.md), [commands and rollback](signal-release.md) and [device lab](../apps/mobile/README.md#signal-device-lab).

## Baseline

The workspace had no assigned checkout. The local branch `feat/signal-workspace` starts at `68672e91b957e2a1fbf63009dad9c04e2a7db39f`, PR 8 and the latest main observed at checkout. The initial tree was clean with no applicable repository AGENTS instructions. The design branch at `2d927dd` supplied the archived handoff. Its demo code, roles and sample data stay out of the clients.

An unmodified worktree passed typechecking. Three recording replay cases in `record-decode.test.ts` exceeded their time limits. That run was interrupted, so there is no full passing baseline. Checks used Node 24.22.3, pnpm 10.28.0, Rust release builds, Chromium with virtual WebAuthn and disposable local Wrangler storage. Uploads and accounts were synthetic. No public deployment, outgoing mail, production credentials or remote migration was involved.

## Journey evidence

See [browser tests](../apps/web/e2e) and [relay integration](../services/relay/test/signal.test.ts). These assertions cover parts of each journey. A virtual authenticator cannot attest a physical key.

| ID | Exercised locally | Remaining checks |
| --- | --- | --- |
| S01 | [First use](../apps/web/e2e/workspace.e2e.ts) cancels before registration, enrolls, reloads, locks and unlocks. [Second device](../apps/web/e2e/optical.e2e.ts) uses a camera fixture and actual authorization. | Secure Enclave, Android hardware, large text, background timing, biometric changes and recovery on hardware |
| S02 | [Two profiles](../apps/web/e2e/pairing.e2e.ts) preserve an invitation through setup and reload. Both confirmations are required. Each contact persists once. | SMS and email, installation, OS handoff and app association |
| S03 | In-person pairing and revoked links. Relay tests exercise competing acceptances, cancellation, decline, replacement, expiry and replay. | Full mismatch and interruption matrix on phones |
| S04 | [QR](../apps/web/e2e/send.e2e.ts) selects local and Personal files, checks digits, prevents early release and compares downloads through a synthetic camera. | Camera focus, app interruptions, iCloud and Android file providers |
| S05 | Same suite switches method without changing session, uses manual pickup, refuses a claim, checks reuse and cancels. | Share sheet dismissal and long real-time expiry on each client |
| S06–07 | [Independent profiles](../apps/web/e2e/sealed.e2e.ts) exercise offline mailbox, Live, fallback and history. Compare multiple files, reopen encrypted bytes, save to Personal, archive, search, restore, and reply with a verified byte-for-byte return transfer. | Simultaneous push and vault reviews on actual devices |
| S08 | [Vault browser](../apps/web/e2e/vaults.e2e.ts) creates folders, uploads, reloads, searches, previews, compares bytes, sorts, filters, edits a bulk selection and deletes. [Core](../packages/core/test/signal/vault-index.test.ts) exercises interrupted upgrades, concurrency, invalid selections, drafts and restricted deletion. | Imports from real phones, near-quota devices and larger rosters |
| S09 | Core uses separate devices with a three-of-five policy, owner checks, revocation, retry, single use, denial, withdrawal, stale events and holds. See execution results for the smaller two-person browser flow. | Five independent UI clients, renewal, hold and expiry after backgrounding and restart |
| S10 | Private Send stays separate on reload. Public and private optical, self-host, preview identity and isolated profiles have separate checks. | Deployment-specific provisioning and mixed-version fleet rehearsal |

## Visual evidence

The separate `Signal-review.zip` contains a local HTML comparison viewer with 48 paired screen sizes, nine additional browser frames and original-size PNGs. Open `Signal-review/index.html` after extraction. The reference uses the offline, script-enabled prototype without its scenario controls. All six scenarios were exercised, including both people, the requester, the custodian and the one-time recipient. The offline walkthrough was rerun with a longer click wait. Thirty reference frames were captured from the prototype and eighteen came from its walkthroughs at matching dimensions.

The paired sizes are 1360 × 930, 393 × 852, 320 × 615 and 820 × 1040. Signal uses sparse local data, so the number of contacts, requests and files differs. It exposes explicit security prompts, an optional address, limited capabilities and the advanced transports. The empty Personal view and a 320 × 350 reduced-motion form with a focused long name add edge cases. That reduced viewport approximates a keyboard. The tests check page widths and selected drawer bounds. Visual review and those assertions do not establish pixel parity, every focus and hit target, OS keyboard avoidance, assistive technology support or native rendering.

### Visual checks by scenario

| Scenario | What to inspect in the gallery |
| --- | --- |
| Returning user | The phone view starts with Scan. The empty unread area and missing request arrows reflect the test account. Desktop adds paired contacts and shortcuts. |
| First launch | The 320-wide first Home continues below the fold. The short form capture shows the focused long device name and the reachable create action. The first-pairing card uses the local envelope art. |
| Invite someone | The sender can supply a directory handle. The security drawer has its own scrolling area. |
| Incoming invitation | Review names the synthetic sender and shows the actual expiry. A new profile must explicitly return after setup. |
| Sending | The outgoing carousel retains two file selections, and review shows the one-time action. Personal and local files are independent sources. |
| Request vault access | The short form scrolls to reach the final controls. Narrow screens replace the rail with a selector. The browser and checkbox drawer use real files with different names from the handoff. |
| One-time recipient within Send | S04 drives the camera path and S05 uses manual input. No live code, comparison digits, personal keys or active QR are included in the gallery. Check a physical camera and real keyboard separately. |

The [web styles](../apps/web/src/styles/signal.css) give the identity buttons and carousel controls 44 × 44 CSS pixels, main buttons a minimum height of 48 and [vault toolbar controls](../apps/web/src/styles/vaults.css) 50. [Expo carousel](../apps/mobile/src/ui/Carousel.tsx) targets have a 44-point minimum. Calculating sRGB relative luminance from the [shared tokens](../packages/tokens/src/index.ts) gives 17.76 to 1 for primary text on the background, 16.29 to 1 on the panel, 9.31 to 1 for muted text on the panel and 12.96 to 1 for mint on the panel. These checks cover solid token pairs. Gradients, disabled states, native font scaling and actual hit areas still require inspection.

## Execution ledger

| Check | Result |
| --- | --- |
| Frozen dependency install | Passed with the existing lockfile. |
| Wasm build and size | Passed at 230,872 bytes gzip against a 1,572,864-byte limit. |
| Rust release tests | 111 passed. After generating grid captures, native receiver and parity suites passed 13 tests. The separate Vitest timing, self-test and FEC smoke filter passed 5. |
| Enterprise, migrations and preview | Seven enterprise tool tests, the migration upgrade test and 16 preview identity tests passed. The enterprise workspace also imports identity tests, so the combined Node command reports 40 including 16 duplicates. The Playwright harness applied 0001–0006 locally on a fresh database. The self-host smoke test passed against local Wrangler. |
| Builds | Standard web, preview and Expo iOS and Android exports passed. Separate managed builds passed verify, hardware and export. Two unsigned verify manifests compared byte-for-byte. These are local build and isolation checks. |
| Browser setup | `pnpm --filter @sealed/web exec playwright install --with-deps chromium` could not elevate via su. The plain Chromium install succeeded with host libraries. Discovery listed 30 tests from seven files. |
| Browser suite | The first run passed 20. Two optical benchmarks timed out and an enrollment request lost its Wrangler connection. The dependent seven serial tests did not run. A clean rerun of all eight serial tests passed, including verified Room, WebRTC and fallback. Independently the focused S01, S02, S03, S08 and S10 tests passed. S09 initially hit an enrollment timeout, then passed on the provisioned relay and again on a separate local instance. It demonstrated one-of-two insufficient, two-of-two read-only, no export, no second open after reload and a subsequent denial. |
| Package suite | The combined pnpm invocation stopped after core with 465 passed and 7 failed. Three native decoder tests ran before fixtures were ready. Three CPU-intensive tests exceeded time limits. One activity test loaded a module without the newly added export. After fixture generation the filtered rerun passed eight cases, including all native cases, activity, AprilTag and recording replay. The wrong-FEC test still exceeded 180 seconds in that run. Initial web tests passed 91 and the additional cache tests passed 3. Mobile passed 62 of 63, with the encrypted multi-chunk test over 120 seconds. See follow-up runs below. |
| Review regressions | 22 tests across the candidate pairing, receive, vault and activity files passed. They include concurrent confirmation, replay commit failure, lost acknowledgment, staged sink ownership, late denial, invalid roster changes and interrupted release. |

A filtered pass is evidence for the named cases only. The counts above overlap with focused reruns and should not be summed.

## Follow-up runs

- Recursive TypeScript checks passed in all five workspace packages. Updated suites passed 96 web tests, 64 mobile tests, and all 42 tests under `packages/core/test/signal`. A separate run of the original wrong-FEC assertion passed in 119.75 seconds under its unchanged 180-second cap. Every failure from the combined core run was subsequently exercised successfully. The entire combined command was not run again from start to finish.
- The initial relay suite passed 62 of 63. A paired self-copy assertion exceeded 60 seconds. That case passed separately, as did the additional commit-failure check inside hybrid delivery. The full rerun passed 63 of 63 with a 180-second test budget.
- The two slow camera benchmarks passed with more time. All 30 discovered browser cases have a passing result across runs. Following the review changes, 11 browser tests passed together on another fresh relay. This included both invitation cases, a return transfer through Reply and contact search with exact byte comparison, the Live and fallback paths, Room and S09. Neither the initial full run nor the reruns cover every required variant of every journey.
- The managed manifest tool rejected a dirty tree during the final rebuild. After committing the outstanding documentation, the two clean verify manifests matched, and verify, hardware and export each passed on its corresponding build. The hardware profile verifies browser policy behavior. It cannot certify an actual hardware key.

```sh
pnpm --filter @sealed/core exec vitest run test/signal --maxWorkers=1
pnpm --filter @sealed/core exec vitest run test/facet/quad-fec.test.ts -t 'a receiver set to the wrong FEC level' --maxWorkers=1
pnpm --filter @sealed/relay exec vitest run --maxWorkers=2 --testTimeout=180000
pnpm --filter @sealed/web exec vitest run --maxWorkers=2
pnpm --filter @sealed/mobile exec vitest run --maxWorkers=1
pnpm --filter @sealed/web e2e optical.e2e.ts -g 'filming a test stream|QR version 30' --trace=off --timeout=420000
pnpm --filter @sealed/web e2e sealed.e2e.ts pairing.e2e.ts vaults.e2e.ts -g 'Sealed web client against|S02 |S03 |S09 ' --trace=off
```

## Device revocation follow-up

With other builds stopped, a second full run passed 29 of 30. In the remaining case the original device received a conflicting link at sequence 3 when revoking the just-enrolled browser. The new browser can publish a signed medium-term prekey while an approval prompt is open.

The [device operation](../packages/core/src/protocol/pairing.ts) now retries once after a verified prekey-only extension. A full snapshot must contain the previously verified head. Membership, recovery and inconsistent history changes prevent automatic retry. Two deterministic [relay tests](../services/relay/test/paired.test.ts) exercise both outcomes, and the [identity tests](../packages/core/test/identity/sigchain.test.ts) exercise an old snapshot after revocation.

After this change all three consecutive runs of the previously failing browser test passed, including the reload and denial of access on the revoked browser. There was no further all-in-one browser run. The managed and preview checks described above preceded this last device change.

On the final code, recursive typechecking passed, all 45 Signal and identity tests passed, all 65 relay tests passed including the two new regressions, and both complete package suites passed with 96 web and 64 mobile tests. Vite rebuilt the standard entry with localhost origins. Expo exported both Android and iOS bundles. The build logged existing warnings about modules imported both dynamically and statically. No physical device, simulator or installed app was exercised.

```sh
pnpm --filter @sealed/web e2e --trace=off --timeout=420000
pnpm --filter @sealed/web e2e optical.e2e.ts -g 'add a device' --repeat-each=3 --trace=off
pnpm --filter @sealed/core exec vitest run test/identity/sigchain.test.ts test/signal --maxWorkers=1
```

## Native and external gates

Attempted from the repository root. Each command exited at the prerequisite check, `Install Maestro and connect dedicated Signal test devices.`

```sh
pnpm --filter @sealed/mobile e2e:native
pnpm --filter @sealed/mobile e2e:cross web-native
pnpm --filter @sealed/mobile e2e:cross native-web
pnpm --filter @sealed/mobile e2e:cross native-native
```

There was no Maestro, adb, xcrun, Java compiler or attached phone in this Linux environment. The [device workflow](../.github/workflows/signal-devices.yml) needs a dedicated runner with the local test build, two resettable devices and the synthetic fixture. The driver checks exact downloaded bytes when the receiver is web. The native recipient assertion uses the authenticated text preview and filename. It does not compare a separate exported binary. The automated device scripts target smoke and Direct, leaving the rest of the hardware checklist manual. Hardware-bound keys, Face ID, push delivery, app installation, VoiceOver, TalkBack, physical QR and share sheets remain unverified.

The [association preflight](../apps/mobile/scripts/check-links.mjs) rejected the checked-in Android placeholder and passed with disposable association data. Supply the actual release signing digest, verified domain files and matching platform entitlements through the release process. Do not ship the placeholder or substitute a test credential.

## Product decisions and open limits

- The desktop and mobile primary routes use private Send. Public optical remains explicit. A one-time recipient and a new contact have different proofs. In-person legacy contacts can require re-pairing before hybrid transfer. The relay currently advertises a single hybrid device per identity. Another device publication can invalidate a prior pin.
- The browser retains encrypted deliveries up to 8 MiB and 99 files. Larger transfers require saving while available. Local activity metadata is visible to the same origin. Journal status reflects observed events and cannot imply a remote open. The optional workspace lock on supported devices is a screen privacy control. Software-only keys cannot satisfy a hardware requirement.
- Standard requests are owner-initiated and cover one read of an entire signed revision. Review packets are limited to 480 KiB. Protected content and threshold are fixed. Configure the draft first. Only an empty local draft can be deleted. There is no signed retirement for a protected vault and no claim of erasing remote copies. See [ADR 0026](adr/0026-signal-vault-catalog.md).
- A successful reconciliation checks the latest received decisions. It cannot provide global ordering against a delayed event arriving later. A complete rollback of a device backup or missing signed revisions needs separate recovery. Keep original migration slots and the current index. Follow [release and rollback](signal-release.md) before any rollout.
