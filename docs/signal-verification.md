# Signal verification record

The [connected preview](https://sealed-preview.gialabs.sh) runs the merged Signal follow-up. See the [control register](signal-parity.md), [commands and rollback](signal-release.md) and [device lab](../apps/mobile/README.md#signal-device-lab).

## Sent archive verification

[bd7b7a2](https://github.com/zaitrarrio/sealed/commit/bd7b7a2d88cab3bf77fdf6194e441f3cea013d2b) on `feat/signal-sent-archive` extends the deployed code. The web and Expo clients can archive outgoing history, search by direction and restore an entry to Sent. Incoming transfers with the same ID retain their own folder, read status and controls.

All 34 optimized Chromium tests passed in 2.1 minutes across nine source files with three workers, zero skips and zero retries. The [S07 journey](../apps/web/e2e/send.e2e.ts) now archives a queued Direct transfer, reloads, searches, restores and checks expiry on focus. The disposable relay logged five socket disconnects plus interrupted device and prekey publication requests. The run does not establish network reliability. The commands below use local endpoints only for browser journeys.

All five workspaces typechecked. The [six activity tests](../packages/core/test/signal/activity.test.ts) passed, including direction isolation and late delivery status after archiving. The web and mobile unit suites passed 97 and 65 tests respectively.

## Signal review deployment

[de9d214](https://github.com/zaitrarrio/sealed/commit/de9d2143ca82e7fe5b0e38d4bef346bb01c815a0) merged `feat/signal-review` into main. All seven [CI jobs](https://github.com/zaitrarrio/sealed/actions/runs/53198590177) passed. Web Worker version `ab05ff9b-c21c-4b05-8d9e-a0c8113429d6` received 100% of preview traffic and retained all five bindings. The hosted Chromium readiness check matched the full revision, visible version and preview relay. Apple association JSON and relay health returned HTTP 200. Relay code and D1 were unchanged. Production was untouched.

On retry, the [hosted sign-in page](https://sealed-preview.gialabs.sh/sign-in) offered Google and Gia Auth. The provider prompt was declined before authentication. All 16 local identity tests passed. A real callback, session persistence and disconnect remain unverified.

The [internal mobile profile](../apps/mobile/eas.json) targets the same preview. The local EAS CLI required login. The connected Expo project had no linked GitHub repository, so the remote build requests for both platforms stopped before queuing. Local iOS and Android exports succeeded with both preview URLs verified in each Hermes bundle. These bundles require a compatible native runtime. No signed install or store release was made.

## Contact search and Sent deadlines

The [device search and expiry changes](https://github.com/zaitrarrio/sealed/commit/8e9db7005fd6ed8115cae32c6ca7b4d9f96edc88) were verified on `feat/signal-review` before merging. The results below describe that earlier run.

- **Hosted sign-in** — Chrome opened [Sign in to Sealed](https://sealed-preview.gialabs.sh/sign-in) and displayed both Google and Gia Auth. Provider selection was declined before credentials or callback. The authenticated account, session persistence and disconnect still need a hosted check. The 16 [local identity checks](../deploy/preview/identity.test.mjs) passed, including signed callback, expiration, cancellation handling and disconnect.
- **Contacts** — The [four-profile test](../apps/web/e2e/multi-device.e2e.ts) searches for a mixed-case laptop label and checks that the result disappears after revocation. The original recipient still receives a second delivery. The Expo directory also exposes full fingerprint and device details and a separate enrollment shortcut.
- **Sent** — The [browser test](../apps/web/e2e/send.e2e.ts) creates a real local Direct share, navigates to Inbox, verifies queued history and advances the viewer clock past the deadline before refreshing on focus. Advancing every timer in an earlier test also activated the idle lock. The final test isolates the clock change from the inactivity timer. [Core tests](../packages/core/test/signal/activity.test.ts) cover a 30-day deadline, timer cleanup, old entries and late delivery evidence.
- **Local checks** — All five workspaces typechecked. All 53 Signal core tests, 97 web tests and 65 mobile tests passed. Expo exported iOS and Android bundles. Physical device checks remain open.
- **Optimized Chromium** — All 34 tests passed in 2.4 minutes across nine source files, using three workers with zero skips or retries. The disposable Worker logged six socket disconnects. No test failed. This run preceded the archive changes.

Run from the repository root with the E2E URL overrides unset.

```sh
pnpm -r --workspace-concurrency=1 typecheck
pnpm --filter @sealed/core exec vitest run test/signal --maxWorkers=1
pnpm --filter @sealed/mobile exec vitest run --maxWorkers=1
pnpm --filter @sealed/web exec vitest run --maxWorkers=1
node --test deploy/preview/identity.test.mjs
pnpm --filter @sealed/mobile export --max-workers 1
pnpm --filter @sealed/web e2e:built --trace=off --timeout=420000 --workers=3
```

## Preview deployment

On 2026-12-27, [a2c1e28](https://github.com/zaitrarrio/sealed/commit/a2c1e2896bab0a5837a295f02433d591d4f9c1b3) merged `feat/signal-followup` into `main`. Both preview Workers initially served 100% of their traffic on that revision. The deployment retained all 18 relay bindings and five web bindings. Production was unchanged.

| UTC | Preview change | Verification |
| --- | --- | --- |
| 14:16:43 | Applied [0007_signal_devices.sql](../services/relay/migrations/0007_signal_devices.sql) to `sealed-meta-preview` after recording a D1 recovery point. The ledger already included 0005 and 0006. | One entry for 0007. Verified `hybrid_associations`, `claimed_by`, both mailbox device columns, `acknowledged` with default 0 and all four indexes. D1 `quick_check` returned `ok`. Both [local upgrade tests](../tools/signal/migrations.test.mjs) passed. |
| 14:16:58 | Activated `sealed-relay-preview` version `468f94b0-1dbb-4912-bf6e-fe02987e2ab5`. | Health returned HTTP 200 with the preview origin allowed. Unsigned device roster, invitation feed and vault event reads returned HTTP 401 for a missing device signature. |
| 14:17:14 | Activated `sealed-workspace-preview` version `90e421bf-c98d-4341-859f-6295a6a515a8`. | [Chromium](../apps/web/e2e/preview-ready.mjs) verified the full commit and preview relay in the scripts and the short revision in Security & devices. Both `/` and `/invite` served the built entry point. The anonymous session was configured, signed out and marked private with caching disabled. |

The Apple association served JSON with the invitation path. Android served an empty list pending the release signing digest. The hosted checks used anonymous reads. Sign-in, transfers and push delivery on the hosted service remain unverified.

## Linked delivery and protected management

The [first merge](https://github.com/zaitrarrio/sealed/commit/0b5b0846f0c2f75aeb9764798078105609ed3b1b) passed [all seven jobs](https://github.com/zaitrarrio/sealed/actions/runs/52110208819). Opening those optimized preview assets locally exposed a blank page. The session instantiated its relay client before the shared chunk finished loading. [3c1416f](https://github.com/zaitrarrio/sealed/commit/3c1416fd9547b1847724ba60b87fff5d3c375238) defers that construction and adds an [offline Chromium startup gate](../apps/web/e2e/built-web.mjs). The rebuilt app reached onboarding and displayed the expected revision. The preview asset check also matched the full SHA and preview relay in the JavaScript. [Release CI](https://github.com/zaitrarrio/sealed/actions/runs/52112379442) passed all seven jobs on that release revision.

The [merge CI run](https://github.com/zaitrarrio/sealed/actions/runs/52121170337) passed all seven jobs, including Chromium and simulated camera checks. The follow-up tests use disposable local accounts, virtual authenticators and relay databases. Physical devices, OS message delivery and hardware keys require the [device lab](#native-and-external-gates).

| Check | Evidence |
| --- | --- |
| Multi-device Inbox | [Four profiles](../apps/web/e2e/multi-device.e2e.ts) link one device on each side. The sender preserves the original pairing pin across a later device addition. Both receiving devices verify identical bytes, with the second coming online only after the first acknowledges. A sender sibling opens its copy without a Reply action. Revoking the added recipient blocks it on reload while the original recipient opens a second file. |
| Vault management | The [five-profile workflow](../apps/web/e2e/vault-policy.e2e.ts) keeps a proposed two-of-four policy blocked at two approvals, applies it after the third, then reopens the original file under the new policy with two fresh approvals. The [two-profile workflow](../apps/web/e2e/vaults.e2e.ts) blocks retirement while nonempty, requires independent approvals to remove the last file, then requires another signed request, quorum and owner confirmation to retire it. Both profiles retain history after reload. [Core checks](../packages/core/test/signal/vault-index.test.ts) cover changing a three-person policy under the old threshold, adding files, patch mismatches, interrupted commits, expiring access and retirement blockers. |
| TypeScript and local suites | All five workspaces typechecked. The Signal, identity and enterprise vault selection passed 59 tests. The complete web and mobile suites passed 97 and 65. JavaScript tools passed 41 tests across migrations, enterprise and preview identity. |
| Relay and self-host | All 69 relay tests passed. The [self-hosted HTTP smoke test](../services/relay/test-selfhost/direct.e2e.ts) transferred a synthetic 3 MB file on an isolated loopback Worker with all seven migrations. Upgrade tests retain earlier mail, ciphertext and keys and reject hybrid key aliasing. |
| Web and Expo | The Expo export produced both iOS and Android bundles. Separately built managed verify, hardware and export profiles passed. Two verify manifests compared byte-for-byte. Hardware policy refusal is a software check. |
| Optimized browser suite | **33 of 33 passed in 6.8 minutes** on a2c1e28 after preview activation. Three Chromium workers ran all nine source files against a fresh local relay with migrations through 0007. No skips, retries or failures. This is the earlier preview baseline. |
| Earlier browser runs | All 33 development tests passed in 9.6 minutes. The earlier optimized run passed 31 of 32 because the optical send test loaded a development-only `/@fs` path. The [independent receiver](../apps/web/e2e/optical-receiver.ts) now runs from a test-only module. Both the focused rerun and the full optimized suite verified the bytes, filename and check code. |

### Follow-up commands

Use the prerequisites in the [release guide](signal-release.md). The two Chromium commands provision separate databases. E2E output and synthetic screenshots were written outside the checkout. The optimized run logged six local Worker socket disconnects. All browser assertions passed, including independent reads, acknowledgments and revocation. A prior parallel run also logged an interrupted identity PUT. These tests do not establish reliability on unstable networks. Keep traces and raw relay logs private.

```sh
pnpm -r --workspace-concurrency=1 typecheck
pnpm --filter @sealed/core exec vitest run test/signal test/identity test/enterprise/vault.test.ts --maxWorkers=1 --testTimeout=180000
pnpm --filter @sealed/web exec vitest run --maxWorkers=1 --testTimeout=180000
pnpm --filter @sealed/mobile exec vitest run --maxWorkers=1 --testTimeout=240000
pnpm --filter @sealed/relay exec vitest run --maxWorkers=1 --testTimeout=180000
node --test tools/signal/*.test.mjs tools/enterprise/*.test.mjs deploy/preview/identity.test.mjs
pnpm --filter @sealed/mobile export --max-workers 1
pnpm --filter @sealed/web e2e --trace=off --timeout=420000 --workers=3
pnpm --filter @sealed/web e2e:built --trace=off --timeout=420000 --workers=3
bash deploy/preview/build.sh
pnpm --filter @sealed/web exec node e2e/built-web.mjs
```

The earlier baseline and run notes below document development history. The preview deployment and follow-up results above supersede their limits on migration status, device count, policy changes, retirement and browser coverage.

## Original review baseline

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
| S06–07 | [Independent profiles](../apps/web/e2e/sealed.e2e.ts) exercise offline mailbox, Live, fallback and history. Compare multiple files, reopen encrypted bytes, save to Personal, archive, search, restore, and reply with a verified byte-for-byte return transfer. [Four profiles](../apps/web/e2e/multi-device.e2e.ts) cover independent acknowledgment, a sender copy, reload, revocation and another delivery. | Simultaneous push and vault reviews on actual devices |
| S08 | [Vault browser](../apps/web/e2e/vaults.e2e.ts) creates folders, uploads, reloads, searches, previews, compares bytes, sorts, filters, edits a bulk selection and deletes. [Core](../packages/core/test/signal/vault-index.test.ts) exercises interrupted upgrades, concurrency, invalid selections, drafts, rotation, old-quorum enforcement, staged edits and retirement blockers. The protected browser journey uses separate approvals for removal and retirement and checks retained history on both installations. | Imports from real phones, near-quota devices and larger rosters |
| S09 | Core uses separate devices with a three-of-five policy, owner checks, revocation, retry, single use, denial, withdrawal, stale events and holds. [Five independent browser profiles](../apps/web/e2e/vault-policy.e2e.ts) change a three-of-five policy and vote from Inbox. A separate two-profile workflow uses signed read-only approvals. | Renewal, hold and expiry after backgrounding and restart on phones |
| S10 | Private Send stays separate on reload. Public and private optical, self-host, preview identity and isolated profiles have separate checks. See [hosted verification](#preview-deployment) for preview activation. | Physical app links, interactive hosted sign-in and mixed-version fleet rehearsal |

## Visual evidence

The separate `Signal-0007-review.zip` contains the results and 28 selected screenshots from the full optimized run on a2c1e28. Open `Signal-0007-review/index.html` after extraction to compare file selection, recipient choice, send review, Personal, deletion, creation and protected file changes at 320, 393, 820 and 1360 pixels. These are browser viewport sizes. The earlier `Signal-followup-review.zip` covers the development build.

The earlier `Signal-review.zip` contains a local HTML comparison viewer with 48 paired screen sizes, nine additional browser frames and original-size PNGs. Open `Signal-review/index.html` after extraction. The reference uses the offline, script-enabled prototype without its scenario controls. All six scenarios were exercised, including both people, the requester, the custodian and the one-time recipient. The offline walkthrough was rerun with a longer click wait. Thirty reference frames were captured from the prototype and eighteen came from its walkthroughs at matching dimensions.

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

## Execution ledger before the first merge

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

## Follow-up checks on the original branch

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

## Device revocation before the first merge

With other builds stopped, a second full run passed 29 of 30. In the remaining case the original device received a conflicting link at sequence 3 when revoking the just-enrolled browser. The new browser can publish a signed medium-term prekey while an approval prompt is open.

The [device operation](../packages/core/src/protocol/pairing.ts) now retries once after a verified prekey-only extension. A full snapshot must contain the previously verified head. Membership, recovery and inconsistent history changes prevent automatic retry. Two deterministic [relay tests](../services/relay/test/paired.test.ts) exercise both outcomes, and the [identity tests](../packages/core/test/identity/sigchain.test.ts) exercise an old snapshot after revocation.

After this change all three consecutive runs of the previously failing browser test passed, including the reload and denial of access on the revoked browser. The initial branch did not receive another full browser run before that merge. The managed and preview checks described above preceded this last device change.

On the initial branch, recursive typechecking passed, all 45 Signal and identity tests passed, all 65 relay tests passed including the two new regressions, and both complete package suites passed with 96 web and 64 mobile tests. Vite rebuilt the standard entry with localhost origins. Expo exported both Android and iOS bundles. The build logged existing warnings about modules imported both dynamically and statically. No physical device, simulator or installed app was exercised.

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

- The desktop and mobile primary routes use private Send. Public optical remains explicit. A one-time recipient and a new contact have different proofs. In-person legacy contacts can require re-pairing before hybrid transfer. The [device-aware relay](../services/relay/src/hybrid-delivery.ts) requires each active device to republish a signed association. Original pins stay in force. A revoked pin needs fresh verification. Contacts and local vaults do not synchronize at enrollment. Live serves one device. Stored sends use a separate best-effort batch for sender siblings.
- The browser retains encrypted deliveries up to 8 MiB and 99 files. Larger transfers require saving while available. Local activity metadata is visible to the same origin. Journal status reflects observed events and cannot imply a remote open. The optional workspace lock on supported devices is a screen privacy control. Software-only keys cannot satisfy a hardware requirement.
- Standard requests are owner-initiated and cover one read of an entire signed revision. Review packets are limited to 480 KiB. Changes to protected files, roster or threshold need the owner and original quorum. The owner supplies exact paths for removals. An empty draft can be deleted locally. A protected vault can be retired only after a separately signed empty revision. History and previous copies survive. See [ADR 0026](adr/0026-signal-vault-catalog.md).
- A successful reconciliation checks the latest received decisions. It cannot provide global ordering against a delayed event arriving later. A complete rollback of a device backup or missing signed revisions needs separate recovery. Keep original migration slots and the current index. Follow [release and rollback](signal-release.md) before any rollout.
