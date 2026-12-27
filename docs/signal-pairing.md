# Signal pairing

## Invite a contact

These flows are available on the standard web, iOS and Android clients. Managed readers stay isolated.

1. In **Contacts**, choose **Share invitation**. Leave the recipient blank for a private message or enter their exact discoverable Sealed address. Create the invitation. You can opt into discovery separately under **My opt-in address**. Register only your own address.
2. Choose **Link** to copy it or open a text or email composer. A supported device can open its system share sheet. **QR code** displays the same invitation. Save the QR image or share it from your device. Owning a copy lets a person ask to pair. Keep the link, QR and clipboard private. Sealed cannot retract a sent message or restore a dismissed composer.
3. The recipient can open the original HTTPS link or choose **Open an invitation** to paste the link, scan or select a QR image. Check the displayed sender label and expiry. Labels alone do not authenticate a person. On first use, choose **Set up to review**, create or join an identity, then return to the same invitation. **Save for later** leaves a protected reference on that device. Return via **Invite** or **Inbox**. To move from a browser to a newly installed app, reopen the original link there. If app links are unavailable, return to the original browser tab. Setup cannot accept a pairing.
4. Choose **Accept and compare** or **Decline**. The sender opens **Compare pairing digits** from Inbox. Both people should call a number they independently trust and read the six digits aloud. Never send the digits alongside the invitation. Each person selects **The digits match** and verifies with their own registered passkey or hardware-protected user verification. A mismatch must stop the ceremony. Use **Mismatch or cancel pairing**. On interruption open the same invitation and refresh.
5. Check **Contacts** on both original devices after both confirmations. Pairing permits code-free contact delivery. Vault permissions and file release require their own authorization. Contact lists are device-local. Removing a contact does not erase peer copies.

In person, use **Pair in person** on both devices. Show your code, scan theirs, compare the six digits and save separately. **Add my device** joins an existing identity. **Send by QR** opens a Direct file claim. These codes have distinct purposes and routes.

## What an address does

An address is an optional relay-local handle. Use 3–32 letters, digits or underscores, starting with a letter. Sealed lowercases the handle and adds a leading `@`. Directory lookup needs an authenticated device and an exact match. The first identity to register an address owns that directory entry. Any active device of the same identity can update it. **Hide address** keeps the reservation, including when used on a previously unregistered address. There is no global name registry, ownership transfer or proof of a person's legal name.

An addressed invitation records the recipient identity found at creation. Changing discovery later does not redirect or cancel an issued invitation. The addressed recipient can see a pending entry in Inbox, but still needs the original message or QR to accept or decline. With the address blank, the first eligible signed acceptance or decline consumes the link. A forwarded copy can therefore interrupt pairing. Revoke and replace it if in doubt.

## States and recovery

| What you see | What to do |
| --- | --- |
| Link missing or secret mismatch | Use the original message, including its fragment. A bare invitation ID cannot accept a request. |
| Waiting for their confirmation | Ask the other person to verify on their original device. Refresh status after reconnecting. |
| Expired, closed or already used | Request a fresh link. The original cannot be reopened for a second acceptance. |
| Revoke invitation or close and replace | Close the old link first. Select **Create replacement invitation** and issue a new one. Previously delivered files are unaffected. |
| Missing passkey or unavailable hardware | Register a passkey on web or use the supported hardware device. Cancel this ceremony to restart on different devices. |
| Changed or blocked keys | Investigate the identity change independently before removing or pairing a contact again. |
| Older invitation without proof | Request a new invitation from an updated sender. Existing contact pins remain readable. |

## Implementation and trust boundary

[PairingWorkspace](../packages/core/src/signal/pairing-workspace.ts) connects the [signed exchange](../packages/core/src/signal/remote-pairing.ts) to device storage, verification and contact persistence through the web and native `src/lib/pairing-inbox.ts` adapters. [Web](../apps/web/src/routes/invite.tsx) and [native](../apps/mobile/app/invite.tsx) use `/invite` and `/i/:invitationId`. The [native landing](../apps/mobile/app/i/%5BinvitationId%5D.tsx) takes only an opaque navigation reference. The invitation secret is protected using existing HPKE to the local agreement key with the invitation ID as context. The browser removes the fragment from the address bar. A pending pointer stores the most recently opened incoming ID and expiry. A different invitation cannot consume that ID's secret. The protected record is removed on use, explicit local dismissal or observed expiry.

The [relay](../services/relay/src/invitations.ts) receives an immutable signed invitation, a signed pairing code and an optional exact address. It sees public device data, the identity relationship, timestamps, state, confirmations and the secret in the authenticated action body during acceptance or decline. It stores the secret hash. User-authored text remains in the recipient's messaging app. Never collect links, QR images, request bodies, comparison values or credentials in diagnostics.

Both [web](../apps/web/src/lib/session.ts) and [mobile](../apps/mobile/src/lib/session.ts) load a device agreement key before identity setup. Creating or joining an identity reuses that key. The setup return route carries only the invitation ID. Clearing app data, deleting browser storage, changing devices or installing the app in a different profile requires reopening the original message. Canceling setup leaves the invitation unaccepted and resumable. Use **Forget on this device** to discard the saved reference. A cold start can lose the setup screen, so look for **Resume invitation** under Invite. Each device offers a shortcut to the most recent incoming invitation. Older links may need to be reopened. Cleanup runs on access, refresh or expiry observed by the client. An offline device can retain expired ciphertext until then.

The pairing offer version is 1. The identity signing key signs the contact-domain transcript containing the invitation ID, invitation signature, previous offer signature if present and the new pairing code. Optional pairing-code CBOR fields 6 and 7 carry the hybrid public device ID and its active chain-key proof. Legacy QR codes without these fields still work. Both clients fetch both chains, verify the advertised heads and active signers, reject self-pairing and compute the existing pairing check. A role-specific confirmation covers both ordered offers. The relay requires an active device signature on every transition. Passkey or native user verification gates signing in the standard client. A client saves a peer only after verifying both confirmations and finding its own locally recorded confirmation. The marker is consumed after saving. Replaying a completed invitation cannot recreate a removed pin.

Conditional D1 updates serialize pending acceptance, decline, replacement, cancellation and either order of confirmations. The first valid acceptance consumes the secret. Open comparisons expire with the link, normally one hour. Completed exchanges remain recoverable during the relay's 30-day retention window after expiry. Presence sockets receive an opaque Inbox invalidation. The authenticated feed lists the latest 100 relevant records. Reopen the original invitation for older entries. A failed notification does not reverse a committed transition. The clients refresh on reconnect and offer manual status refresh. This flow does not send an external message or a dedicated mobile push notification.

## Local checks and release order

Point `VITE_RELAY_URL` and `EXPO_PUBLIC_RELAY_URL` at the same relay and database. A link never silently selects a relay. Set `VITE_PUBLIC_ORIGIN` and `EXPO_PUBLIC_WEB_ORIGIN` to the HTTPS site serving the browser app and the two association files. Additional exact code origins belong in the comma-separated `VITE_ACCEPTED_CODE_ORIGINS` and `EXPO_PUBLIC_ACCEPTED_CODE_ORIGINS` settings. Those lists allow parsing a code without giving the OS a new verified link domain. Native cold-start routing may run before runtime trust preferences load. Use the configured HTTPS domain for install tests. HTTP on localhost or a private LAN is limited to development. A phone's localhost points to that phone.

1. Back up metadata, then apply [0005_signal_pairing.sql](../services/relay/migrations/0005_signal_pairing.sql) after 0004, before enabling new relay routes. It adds nullable columns and an expiry index. Older rows and existing encrypted mailbox data remain intact. The self-host adapter applies migrations in order. No changes to R2 are required.
2. Upgrade the relay first, then both clients. An older relay cannot authenticate these exchanges. A legacy signed invitation lacks the chain-key proof and must be replaced to pair remotely. For rollback, stop issuing invitations and keep the updated relay enforcing conditional writes while rolling clients back. Leave the columns and signed rows in place. Reverting to a relay that accepts unauthenticated mutations is unsafe. In-person pairing remains available.
3. Configure the same HTTPS origin on web and native. Validate `/.well-known/apple-app-site-association` as JSON with no redirects and `/.well-known/assetlinks.json` against the actual release signing certificate. Run `node apps/mobile/scripts/check-links.mjs [association-directory]` with `SEALED_ANDROID_CERT_SHA256`, `SEALED_ANDROID_PACKAGE`, `SEALED_APPLE_TEAM_ID` and `SEALED_IOS_BUNDLE_ID` matching the build. The tracked Android certificate placeholder intentionally fails preflight. No release credential is provided.
4. On real devices test a verified link from a closed app, background and foreground, both before and after installation. Check camera denial, image import, QR visibility, copy and share cancellation, passkey or biometric refusal, expiry, return after lock, revocation and reopening the original message. Confirm no pairing until both decisions. Test device-local removal and reopen to check that contacts stay removed.

Run from the repository root with installed dependencies and the local browser prerequisites.

```sh
node --test tools/signal/*.test.mjs
pnpm --filter @sealed/core exec vitest run test/signal/remote-pairing.test.ts
pnpm --filter @sealed/relay exec vitest run test/signal.test.ts
pnpm --filter @sealed/mobile exec vitest run test/invitation-links.test.ts
pnpm --filter @sealed/web e2e pairing.e2e.ts
```

The Chromium suite uses two independent contexts and local virtual authenticators. Test data stays local. It cannot attest hardware-bound keys, OS association verification or actual message delivery.

On an isolated mobile test build with a local relay, run `maestro test apps/mobile/e2e/pairing.yaml` to enroll the test device, create and revoke a link without an address, restart and check the closed status. The flow resets the dedicated `to.sealed.signaltest` build and keychain. Keep Maestro artifacts private. This flow never opens the QR or composers. Real-device install handoff and reciprocal approval remain separate checks.
