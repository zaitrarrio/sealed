# Sealed workspace preview

Use synthetic files in a fresh browser profile. The preview has its own origin and preview relay. Existing production passkeys, settings, vaults and device records stay on the production origin. Do not import production keys into the preview.

## Start with a handoff

Open Home on two devices. In **Send**, choose a file, **Send by QR**, then **Show QR code**. From the other Home select **Scan to receive**. Compare both displays before approving. **Invite someone** in Send shares the same single-use transfer by message. **Invite to pair** in Contacts creates a separate relationship after both sides verify. **Devices** adds another device to your own identity.

The identity menu keeps the advanced transfer workspace at `/transfers`. For private optical the receiving device shows a receiving key first. The sender scans it and compares the receiver check before streaming. The display flashes. Verify the file check before saving and issue a new code for the next transfer. Try a small sound transfer separately. Public broadcast at `/public-broadcast` requires an explicit choice. Legacy public broadcasts retain their own warning.

Standard Vaults opens Personal and the indexed shared catalog. See [Signal procedures](signal-parity.md) for setup, phone and desktop controls, supported requests and verification. Earlier workspace screenshots showing the transport chooser as Home document the advanced tools only.

The first Signal merge requires relay migrations through 0006. For linked-device Inbox and the updated vault manager follow the [0007 upgrade sequence](signal-release.md#upgrade-sequence-and-rollback). Version checks use **Identity and devices** in the standard app. The enterprise entry displays its own build in the footer. Staging an uploaded Worker version leaves the active deployment unchanged until traffic is assigned.

## Isolated workspace

Open the isolated enterprise workspace at `/enterprise`. Create a unique local passphrase of at least 12 characters for the enterprise workspace. Losing the passphrase or site data loses the corresponding key. Unlock is separate from [optional connected sign-in](../deploy/preview/identity.md). Switch to **Devices** and exchange signed public cards. Use independent people and browser profiles.

- The connected preview offers a short-lived QR link as an alternative to exchanging card files. Only the signed public device card is stored. Anyone with the link can read it until its signed 15-minute window ends. Compare the full fingerprints separately before accepting. Do not paste these links into issue reports. The managed build omits the link service and camera.
- Use **Transfer** to exchange signed private packets. Verify the recipient, compare codes and try declining before opening a new packet. A new recipient requires a new delivery. The standard preview permits clear exports. The default isolated evaluation discards verified bytes.
- **Data Vault** requires a selected threshold of at least two. **Circle Vault** requires three or more participants including the owner. Follow the [signed exchange and renewal exercises](enterprise.md) with five people. Try a missing owner, duplicate decision, withdrawal, hold, expiry and fresh renewal. The reader displays inert UTF-8 text up to 256 KiB when clear export is permitted. Viewing consumes that request even for unsupported content. A watermark cannot prevent screen capture.
- **Inbox** shows local requests and signed events. Import and distribute decisions independently. A participant can only see the records available in that workspace. Device counts reflect this roster. There is no central fleet service.
- **Review** verifies signed receipts and exports review packets. Give reviewers the expected checkpoint and authority keys independently. Record paired trials including failures. Checklist progress is separate from sponsor authorization, which remains an independent decision.

## Build, release and rollback

Run `pnpm install --frozen-lockfile` and `bash deploy/preview/build.sh` from a clean checkout with Node 22 and the Rust Wasm toolchain. Use the repository’s Wrangler installation with the explicit `deploy/preview/wrangler.jsonc` configuration. It targets only the preview. The connected client uses the existing preview relay. Do not use the production web configuration for this build.

Run the repository CI suites and the preview checks with the same revision. Validate all supported links with fresh and existing profiles. Confirm keyboard access, small-screen layouts, interruption recovery and auto-lock. Do a witnessed field trial with real cameras, microphones and five independently controlled devices before making operational claims. Roll back by restoring the prior compatible preview Worker version and associated assets while preserving its storage and authentication bindings. Leave production unchanged.

## Compatibility register

Keep these links from the original connected client available. The shell changes with the viewport. The same permissions and confirmation steps apply on every screen. The isolated build has its own entry point and permits only its managed workflows.

| Area and owner | Existing destinations | What to verify |
| --- | --- | --- |
| Transfer · recipient | `/`, `/receive`, `/welcome` | Receive before onboarding, scan or paste a code, restore with a paper key and resume a pending invitation after passkey setup. |
| Transfer · sender | `/send`, `/share`, `/c/:transferId` | Keep the selected method and files. Check Direct and Room approvals, decline, replay, stop and revocation. |
| Optical · both devices | `/offline`, `/offline/send`, `/offline/receive`, `/k` | Start in Receive. Check direction, autofocus, consent, receiver and file codes, cancellation and a fresh QR. |
| Broadcast · presenter | `/public-broadcast`, `/broadcast`, `/broadcast/receive` | Warn about public access, require explicit start and allow the presenter to stop. |
| Sound · both devices | `/acoustic`, `/acoustic/send`, `/acoustic/receive`, `/acoustic/broadcast`, `/acoustic/broadcast/receive` | Preserve private and open channels separately. Check denied microphone access, interrupted playback and retry. |
| Contacts · account holder | `/pair`, `/p`, `/contacts`, `/contacts/:fp/send`, `/contacts/:fp/call` | Compare before pairing. Verify names, incoming and outgoing calls, folder send, changed keys and removal. |
| My devices · account holder | `/devices`, `/devices/add`, `/d` | Check identity, add a browser, cancel enrollment and revoke access. |
| Inbox · recipient | `/inbox` | Check live and stored delivery, interruption, notifications and refresh. Complete one item without opening another. |
| Settings · device owner | `/settings`, `/security`, `/lab`, `/calibrate`, `/bench` | Retain the relay, sender preference, passkeys, trusted clients, alerts, reporting, diagnostics and calibration. |
| Workspace · custodians | `/enterprise`, `/enterprise/vaults` | Preserve local key custody, signed packets and quorum controls. Verify re-lock and links to the selected area. |

For each pilot task record the build, role, device, elapsed time, help, outcome and any residual files on both builds. Do not infer human task times from browser automation. The existing production client remains available for comparison.

## Hosted checks

The **Sealed preview checks** workflow uses no deployment credentials. It targets the fixed preview and creates synthetic identities and test deliveries on its separate relay. It checks the deployed commit and relay before running the Chromium transfer suite and device card exchange, then checks the commit again. Run it for the deployed revision through Actions once the workflow is on the default branch. The initial workflow change also runs on the V3 preview branch. Normal app edits do not start hosted tests.

For a local run from the repository root, use the following commands after installing the locked dependencies and Playwright Chromium.

```sh
export SEALED_E2E_APP_URL=https://sealed-preview.gialabs.sh
export SEALED_PREVIEW_URL="$SEALED_E2E_APP_URL"
export EXPECT_REV="$(git rev-parse HEAD)"
pnpm --filter @sealed/web exec node e2e/preview-ready.mjs --once
pnpm --filter @sealed/web exec playwright test -c e2e/playwright.config.ts sealed.e2e.ts --trace off
pnpm --filter @sealed/web exec node e2e/card-exchange.mjs
```
