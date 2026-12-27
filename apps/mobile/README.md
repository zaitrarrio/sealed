# Sealed mobile (iOS and Android)

Expo SDK 58 / React Native 0.88, expo-router, TypeScript. The [Signal workspace](../../docs/signal-parity.md) uses native navigation, local Manrope and the device key module.

| Mode | Screens |
| --- | --- |
| Private Send | `app/send.tsx` → `app/share.tsx` or a paired contact. Public optical requires `app/public-broadcast.tsx`. |
| Remote pairing | `app/invite.tsx`, `app/i/[invitationId].tsx` and [association and install instructions](../../docs/signal-pairing.md) |
| Personal and shared vaults | `app/vaults.tsx` and the [vault request and reader limits](../../docs/signal-vaults.md) |
| Direct and Room share | `app/share.tsx` — code, live claims with check codes, approve each / in batches / auto-approve |
| Receive (claim) | `app/receive.tsx` → `app/c/[transferId].tsx` — scan, check code, download, files stored encrypted |
| Paired | `app/p.tsx` (pairing ceremony), `app/contacts/*` (send, live WebRTC with mailbox fallback), `app/inbox.tsx` |
| Identity | `app/welcome.tsx` (create / join / paper-key restore), `app/devices.tsx`, `app/d.tsx` (add a device) |
| Air-gap | `app/offline/send.tsx` (scan key code, stream), `app/offline/receive.tsx` (show key code, capture) |
| Broadcast | `app/broadcast/index.tsx`, `app/broadcast/receive.tsx` |

## How it differs from the web client

- **Device keys in hardware.** `modules/sealed-keystore` is a local Expo module (Swift: Secure Enclave via
  CryptoKit + LocalAuthentication; Kotlin: Android Keystore with StrongBox when present, BiometricPrompt).
  Keys are non-exportable P-256, gated by Face ID / fingerprint (or passcode, per policy). `src/lib/native-keys.ts`
  adapts them to core's `AgreementKey` / `SigningKey`. Signing reuses a 5-minute authenticated window;
  approvals, adding/revoking devices and paper keys always prompt (`fresh`).
- **Approvals use device UV.** The relay accepts `{kind:"device"}` user verification from hardware-protected
  keys, so a phone approves with Face ID instead of a passkey.
- **Files at rest are encrypted.** Each received file is re-encrypted as it arrives (AES-256-GCM, 1 MiB
  chunks) under a per-file key wrapped to the hardware agreement key (`src/lib/received.ts`). Opening one
  prompts once, decrypts into a temporary copy for the share sheet, and deletes the copy.
- **Local state is encrypted.** Profile, settings, contacts and prekeys live in AES-GCM-sealed files keyed
  from the Keychain / Keystore (`src/lib/storage.ts`).
- **Codes never enter navigation state.** Universal links / app links and in-app scans stash the code in
  memory (`src/lib/code-stash.ts`, `app/+native-intent.tsx`); routes carry only an opaque `?ref=`.
- **Optical.** VisionCamera 5 delivers raw RGB frames to a worklet, which copies the buffer to JS while a
  cross-runtime flag drops frames during decode (`src/components/OpticalCapture.tsx`). Streams are drawn with
  Skia, refresh-counted, at full brightness with the screen kept awake (`src/components/FacetStream.tsx`).
- **Push.** The relay sends silent APNs / FCM pushes with only a transfer id; a background task posts a
  local "Files are waiting" notification (`src/lib/push.ts`).

## Run

```sh
pnpm install                                     # from the repo root
cp apps/mobile/.env.example apps/mobile/.env     # set EXPO_PUBLIC_RELAY_URL to your relay
pnpm --filter @sealed/mobile build:eas:ios       # always build mobile with EAS (or: build:eas:android)
pnpm dev                                         # run relay (:8787), web (:5173), and Metro bundler (:8081)
```

A development build is required (Expo Go lacks the native modules). Always build the development client using EAS Build (`eas build`). Use a physical device: simulators have
no camera, and the iOS simulator has no Secure Enclave (keys fall back to software and cannot approve).

Universal links need the web origin to serve `/.well-known/apple-app-site-association` and
`/.well-known/assetlinks.json` naming this app's team / package and signing certificate (see
`apps/web/public/.well-known/`).

## Codes from a development web client

Every code names the web origin that made it, and each client accepts only origins it trusts. The phone app
trusts `EXPO_PUBLIC_WEB_ORIGIN` (default `https://sealed.gialabs.sh`) plus `EXPO_PUBLIC_ACCEPTED_CODE_ORIGINS`. A web
client on your LAN stamps codes with its own address (e.g. `http://192.168.1.10:5173`), so the first scan of
one of its codes shows "This code was made by … — Trust and continue". Trusted addresses are listed under
Settings → Trusted web clients and can be removed there. To skip the prompt, add the dev server's address to
`EXPO_PUBLIC_ACCEPTED_CODE_ORIGINS` (or set `VITE_PUBLIC_ORIGIN` on the web client to match the app).

## Checks

```sh
pnpm --filter @sealed/mobile typecheck
pnpm --filter @sealed/mobile test        # vitest: storage, at-rest encryption, keys, routing, optical decode
npx expo-doctor
npx expo export --platform ios --platform android   # full Metro/Hermes bundle of both platforms
```

The unit tests run in Node with in-memory stand-ins for Expo modules (`test/mocks`). The optical test feeds
Facet frames laid out the way the camera delivers them (BGRA, padded, upscaled) through the same conversion
and decoder the app uses.

## Known limitations

- The Swift and Kotlin keystore code has not been compiled in this repository's CI (no Xcode / Android SDK
  there); build it once on a Mac and on Android before shipping.
- Facet decoding runs in JavaScript on the JS thread (~0.5–0.8 s per frame in Node, slower on Hermes), so a
  phone receives optical streams far below the spec's target rates. The app reports T1 until it has measured
  itself, then picks the tier from the measurement. A native decoder is the planned fix (ADR-0016).
- Expo pins a newer TypeScript for SDK 58; the monorepo stays on 5.9.3 (`expo.install.exclude`).

### Linked devices and protected vaults

Use the [relay upgrade sequence](../../docs/signal-release.md#upgrade-sequence-and-rollback) through 0007 before testing. After linking, open each installation online and verify contacts on that installation. Leave two receiving devices offline, send once by Inbox, acknowledge on one, then open the other. Check that each download matches the original. Repeat after revoking the second device. Live targets a single answering device. Sender copies appear as **You, from another device**.

In Vault settings, try a policy change and a file change separately. Completing either needs the current quorum including the owner. Use **Retire vault** only after a separately approved empty revision. Check that the history survives a restart. The [vault guide](../../docs/signal-vaults.md) lists packet limits, retention and recovery behavior.

## Signal device lab

The app targets iOS 16.4+ and Android API 31+. Use an installed Expo SDK 58 native build with the keystore, WebRTC and prepared Facet libraries described above. Expo Go cannot attest these keys. Use two disposable enrolled lab devices with a screen credential, Maestro, Android SDK and JDK or Xcode, Chromium and a fresh synthetic profile. Do not install a production app with the same URL scheme alongside the test build. The runner resets application data only for `to.sealed.signaltest`. On iOS use a fresh simulator or remove obsolete credentials from the lab keychain separately. A real prompt may need an operator.

From the repository root, build Wasm and install dependencies as in the [release guide](../../docs/signal-release.md), then set these variables **before generating or building** the test app.

```sh
export SEALED_IOS_BUNDLE_ID=to.sealed.signaltest
export SEALED_ANDROID_PACKAGE=to.sealed.signaltest
export EXPO_PUBLIC_WEB_ORIGIN=http://localhost:5173
export EXPO_PUBLIC_RELAY_URL=http://127.0.0.1:8787
export SIGNAL_DEVICE='<connected serial or simulator UDID>'
export SIGNAL_SECOND_DEVICE='<second serial or UDID>'
# Android example. Repeat reverse mappings on the second Android device.
adb -s "$SIGNAL_DEVICE" reverse tcp:8787 tcp:8787
adb -s "$SIGNAL_DEVICE" reverse tcp:5173 tcp:5173
adb -s "$SIGNAL_DEVICE" push apps/mobile/e2e/signal-proof.txt /sdcard/Download/signal-proof.txt
pnpm --filter @sealed/mobile exec expo run:android --variant release --device "$SIGNAL_DEVICE"
# iOS simulator alternative on macOS
pnpm --filter @sealed/mobile exec expo run:ios --configuration Release --device "$SIGNAL_DEVICE"
xcrun simctl openurl "$SIGNAL_DEVICE" 'sealed:///receive?claim=1'
```

Use a local lab signing configuration only. The matching synthetic configuration disables Expo Updates and permits HTTP for local testing. The iOS simulator shares host loopback. A physical iPhone requires a private loopback tunnel or a separate trusted lab origin and matching configuration. Open Files or Downloads once on the sending phone and ensure the system picker can see the exact fixture. Use Files on iOS to copy the fixture. Select the fixture when the provider asks. Grant OS authentication only on the intended device. Simulator-only smoke checks cannot establish hardware approval.

```sh
pnpm --filter @sealed/web e2e:devices
# Or with your own already-running local relay and Vite on 8787 and 5173
pnpm --filter @sealed/mobile e2e:native
pnpm --filter @sealed/mobile e2e:cross web-native
pnpm --filter @sealed/mobile e2e:cross native-web
pnpm --filter @sealed/mobile e2e:cross native-native
maestro --device "$SIGNAL_DEVICE" test apps/mobile/e2e/pairing.yaml
```

The wrapper provisions local D1 and Wrangler, then runs the app reset and smoke flow followed by all three Direct directions. It reads a manual pickup code through the on-screen controls, compares both device checks and refuses release on mismatch. It compares downloaded bytes in Chromium and the verified fixture text on phones. UI hierarchies and codes stay in the temporary run directory. Retain only the JSON pass summaries under `apps/mobile/e2e/artifacts`. Keep Maestro's own logs and screenshots private, including after failures. Check the UI language, fixture name, keyboard, selected document provider, default deep-link handler, tunnel and OS prompts when a flow stalls. The [device workflow](../../.github/workflows/signal-devices.yml) is a manual main-branch job for a preprovisioned `signal-lab` runner with two test builds installed at the revision under review and device IDs supplied as repository variables.

### Hardware sign-off

- Verify hardware-backed enrollment, Face ID or BiometricPrompt consent, denial, cancellation, manual lock, five-minute inactivity, backgrounding, cold launch, revoked identity and recovery. Check the fallback warning when hardware is unavailable.
- Scan Direct and pairing QRs in both directions on small phones, test denied camera permission and manual entry, cancel sharing and inspect the Downloads/Files cleanup. Repeat with large text, VoiceOver/TalkBack and the keyboard open.
- Test foreground, background, cold-start notification taps and duplicate delivery. Verify that resumed links return to the intended invitation without exposing a code in route parameters. Test installing between receiving and opening both a link and an emailed QR using synthetic messages.
- On signed staging builds validate the [association files](../../docs/signal-pairing.md). Check Android application-link verification with `adb shell pm get-app-links <package>` and iOS Universal Links from a different origin. Exercise the full [S01–S10 matrix](../../docs/signal-parity.md) with independent identities and physical devices before release.
