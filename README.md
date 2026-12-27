# Sealed

Show a code. Hand over a file. End-to-end encrypted file transfer between people in the same room, between
paired contacts anywhere, and — with no network at all — through a screen and a camera.

**Signal** · New private files use hybrid post-quantum wraps. A recipient can recover ciphertext after a storage site goes offline, see whose approval is still needed, and verify a signed receipt after opening it. Storage recovery and custodian approval are shown as separate counts.

**Get started** · Create a device identity or join your own existing identity. **Send** accepts files or items from Personal. Show a one-time QR, share a one-time message, or choose a verified contact. On Home **Scan to receive** reads a sender's QR. Private optical reverses that direction. The open stream moved to **Public broadcast** at `/public-broadcast`. Keep it off public displays unless everyone in view is an intended recipient.

**Linked devices** · Open the updated app once on each device to publish its delivery key. An Inbox send reaches each active device independently. Live connects to one device. The linked device needs its own verified contact to open a contact delivery. Protected vault changes require the owner and the current approval threshold. A separate vote retires a verified-empty vault and preserves its history.

See the [Signal journey register](docs/signal-parity.md), [pairing and install handoff](docs/signal-pairing.md), [private Send](docs/signal-send.md), [vaults](docs/signal-vaults.md), [release and rollback](docs/signal-release.md) and [verification status](docs/signal-verification.md). Some workflows still need device verification or a later protocol revision. Review the limits before use.

**Enterprise pilot** · [Run the isolated browser evaluation](docs/enterprise.md) for the managed workspace. Use synthetic files. The standard modes below are excluded from managed delivery.

| Mode | What it is for |
| --- | --- |
| **Direct** | Hand files to the person in front of you: they scan your code, you both see the same check code, you approve. |
| **Room** | The same code on a projector; everyone in the room gets their own copy, encrypted to their device. |
| **Paired** | Verify in person or confirm a private invitation on both devices, then send from anywhere — live over WebRTC, or stored in their inbox. |
| **Air-gap** | No network: the receiver shows a key code, the sender's screen streams the file as coloured frames only that device can open. |
| **Broadcast** | No network, open by design: a looping stream anyone in view can receive, optionally signed. |

Standard clients use WebCrypto in browsers and support Secure Enclave or Android Keystore on eligible phones.
Check key origin on each device. Software fallback does not establish hardware protection. The enterprise pilot uses
separate software keys in a passphrase-encrypted browser workspace and has no relay.

## Live optical feedback experiment

Open the [optical lab](https://sealed-optics.maximalize.workers.dev/) on a sending screen and scan its QR on a second device. The default tests black-and-white patterns and verifies an encrypted 64 KiB file. The new experiment is separate from the offline protocols. It requires a network return channel for measurements and acknowledgments. See [setup and limitations](apps/optical-lab/README.md), [measurements and iteration plan](docs/optical-iterations.md) and the [research review](docs/optical-research.md).

## Repository

```
packages/core      @sealed/core — crypto (HPKE RFC 9180, P-256, AES-GCM STREAM), Envelope, identity sigchain,
                   protocols (claim/approve, pairing, prekeys, live signaling), RaptorQ + Reed–Solomon,
                   Facet optical codec. Isomorphic TypeScript, used by everything below.
packages/tokens    Design tokens shared by web and mobile.
services/relay     Cloudflare Workers relay (Hono, Durable Objects, R2, D1) + Docker self-host (Miniflare).
apps/web           Web client (Vite, React 19): every mode, passkeys, WebRTC, optical send/receive.
apps/mobile        iOS + Android (Expo SDK 58): every mode, hardware keys, encrypted storage, push.
docs/spec          Technical specification.
docs/adr           Architecture decision records (0016 lists where the implementation departs from the spec).
docs/whitepaper    White paper.
deploy/selfhost    Self-hosted relay (docker compose).
tools/fec-vectors  Rust harness that produces RaptorQ parity vectors.
```

## Quick start

Requirements: Node ≥ 22, pnpm 10 (`corepack enable`). Optional: [go-task](https://taskfile.dev).

```sh
pnpm install
pnpm --filter @sealed/relay dev        # relay on http://localhost:8787 (local D1/R2/DO via wrangler)
pnpm --filter @sealed/web dev          # web client on http://localhost:5173
```

Open the web client in two browsers (or a browser and a phone on the same network) to try Direct, Room,
Paired and the offline modes. For the phone app see [`apps/mobile/README.md`](apps/mobile/README.md); it needs a
development build on a physical device.

Self-hosting the relay:

```sh
cp deploy/selfhost/.env.example deploy/selfhost/.env
docker compose -f deploy/selfhost/docker-compose.yml up -d --build
curl http://localhost:8787/v1/health
```

## Checks

```sh
pnpm -r typecheck
pnpm -r test                            # core, relay, web and mobile unit tests
pnpm --filter @sealed/web e2e           # Playwright: every mode across two browser contexts
cd apps/mobile && npx expo export --platform ios --platform android
```

or `task check`.

## Status and limitations

This is a first, complete implementation of the specification, not yet production-hardened. Read
[ADR-0016](docs/adr/0016-implementation-deviations.md) before relying on it. In short:

- **Optical modes are slow.** Facet decoding runs in JavaScript on the CPU (~0.5–0.8 s per captured frame in
  Node, slower on phones). Air-gap and Broadcast work end to end, but at a fraction of the spec's data rates
  until a native or GPU decoder replaces it.
- **Acoustic transfer** (speaker → mic) is available as an offline channel beside the screen (ADR-0024). Design
  targets are ~0.4–1.5 KB/s before FEC; do not quote product rates until a two-phone bench passes A0. Paired
  calls encrypt Opus frames under an HPKE call key and refuse browsers without encoded-frame encryption.
- **Native keystore code is unbuilt here.** The Swift and Kotlin modules were written without Xcode or the
  Android SDK available; build and test them on real devices first.
- **No independent security audit yet.** The cryptography uses audited libraries and passes published test
  vectors, but the protocol composition has only been reviewed internally.
- Contacts do not sync between a person's devices yet; paper keys are base32 text rather than words.

## Licence

Proprietary — all rights reserved, until a licence is chosen.
