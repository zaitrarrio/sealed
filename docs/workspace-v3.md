# Sealed workspace preview

Use synthetic files in a fresh browser profile. The preview has its own origin and preview relay. Existing production passkeys, settings, vaults and device records stay on the production origin. Do not import production keys into the preview.

## Start with a handoff

1. Open the preview on two devices. On the receiving device choose **Show my receive QR**. For private optical transfer the sender scans the receiver’s code. For an invitation the scanning device becomes the recipient.
2. On the sender choose **Send**, **Optical**, then **Scan receiver code**. Choose a synthetic file. Compare the receiver check on both screens. Try a mismatch and start over before allowing the camera and starting the stream. The display flashes while transmitting.
3. Match the file check before saving. Confirm that **Receive another** makes a fresh code. Test sound separately, starting with a small file in a quiet room.
4. For a relay transfer choose **Code** to use Direct or Room. Pair a person through **Contacts**, and add your own browser under **My devices**. Public broadcasts remain explicit choices. Settings includes relay selection, recovery, alerts, reporting, camera calibration and diagnostic tools.

## Local workspace

Open **Vaults** or **Review**. Create a unique local passphrase of at least 12 characters. Losing the passphrase or site data loses the corresponding key. Unlock is separate from [optional connected sign-in](../deploy/preview/identity.md). Switch to **Devices** and exchange signed public cards. Use independent people and browser profiles.

- The connected preview offers a short-lived QR link as an alternative to exchanging card files. Only the signed public device card is stored. Anyone with the link can read it until its signed 15-minute window ends. Compare the full fingerprints separately before accepting. Do not paste these links into issue reports. The managed build omits the link service and camera.
- Use **Transfer** to exchange signed private packets. Verify the recipient, compare codes and try declining before opening a new packet. A new recipient requires a new delivery. The standard preview permits clear exports. The default isolated evaluation discards verified bytes.
- **Data Vault** requires a selected threshold of at least two. **Circle Vault** requires three or more participants including the owner. Follow the [signed exchange and renewal exercises](enterprise.md) with five people. Try a missing owner, duplicate decision, withdrawal, hold, expiry and fresh renewal. The reader displays inert UTF-8 text up to 256 KiB when clear export is permitted. Viewing consumes that request even for unsupported content. A watermark cannot prevent screen capture.
- **Inbox** shows local requests and signed events. Import and distribute decisions independently. A participant can only see the records available in that workspace. Device counts reflect this roster. There is no central fleet service.
- **Review** verifies signed receipts and exports review packets. Give reviewers the expected checkpoint and authority keys independently. Record paired trials including failures. Checklist progress is separate from sponsor authorization, which remains an independent decision.

## Build, release and rollback

Run `pnpm install --frozen-lockfile` and `bash deploy/preview/build.sh` from a clean checkout with Node 22 and the Rust Wasm toolchain. Use the repository’s Wrangler installation with the explicit `deploy/preview/wrangler.jsonc` configuration. It targets only the preview. The connected client uses the existing preview relay. Do not use the production web configuration for this build.

Run the repository CI suites and the preview checks with the same revision. Validate all supported links with fresh and existing profiles. Confirm keyboard access, small-screen layouts, interruption recovery and auto-lock. Do a witnessed field trial with real cameras, microphones and five independently controlled devices before making operational claims. Roll back by restoring the prior compatible preview Worker version and associated assets while preserving its storage and authentication bindings. Leave production unchanged.
