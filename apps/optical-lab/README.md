# Sealed Optical Lab

[Start a two-device transfer](https://sealed-optics.maximalize.workers.dev/) · [Experiment plan](../../docs/optical-iterations.md) · [Evidence and sources](../../docs/optical-research.md)

This browser experiment uses a screen as the forward channel and a camera as the receiver. The file, file name and authentication tag travel through the optical channel. Both devices need an internet connection to exchange control messages. For fully offline use, use Sealed’s existing Air-gap or Broadcast modes. This lab has its own wire format. It does not interoperate with Facet streams or the mobile app.

## Run a measurement

1. Open the lab in a foreground tab on the sending display. A fresh QR appears. Anyone who can see this QR could copy the session key, so keep it private.
2. Scan it with the receiving phone, or use **Copy private camera link** to open the receiver in a browser with a webcam. Tap **Start camera** and grant camera access. Only the receiving device processes the camera feed.
3. The sender now shows a stationary full-size target. Aim until the phone outlines the square in green and all eight circles fit. Start with **64 KiB test file** and **Fast · black & white**. Use **Auto · black & white** for the longer comparison. Tap **Start transfer** on the sending screen. The display will show rapidly changing patterns. Avoid this test if you are sensitive to flashing light. Use **Stop** to end it.
4. A green outline shows where the camera found the screen. Hold the devices still for the baseline. For a new trial, rotate the device or move the reflection across a corner. If the entire target is clipped, move the light or change angle. Data hidden in every exposure cannot be recovered.
5. On success, the receiver offers **Save verified file**. The sender reports verified file bytes per transfer second plus total elapsed time including tuning. **Save measurements** exports JSON locally. The report excludes the file, name, images, pairing link and secret. It includes display and available camera dimensions, timings, packet counts, profile selections and the input byte count. A failed initiated test also offers the report while the tab is open.
6. To repeat, choose **New session** on each device. The computer shows a new QR. On the phone, tap **Start camera** and point it at that QR. The phone pairs and moves straight to alignment. No need to leave Sealed or start the camera twice.

### Receiver and sender roles

Scanning the private link makes that browser a receiver. **New session**, the Sealed logo and reload keep it on the [receiver start page](https://sealed-optics.maximalize.workers.dev/?receive). The phone waits for a tap before using the camera. With browser storage enabled, a visit to the base address remembers the most recent role. Use **Send from this device** or **Receive on this device** to switch. The explicit [sender](https://sealed-optics.maximalize.workers.dev/?send) and receiver links work even if storage is blocked.

Only the role is saved. A new sender session creates a fresh room and key. The in-app scanner runs locally and accepts only private links for this exact origin. It never navigates to scanned text. Reloading a receiver clears its pairing, so scan the sender’s current QR again. To pair a different phone, start a new session on the sender.

**Fast · black & white** is the v4 default. It checks framing with a coarse 2×2 pattern, then immediately uses real file data to tune the connection. It chooses up to 8×8 at 30 fps if the camera and display can resolve that grid and at least 24 frames per second are being processed. It can reduce speed or density if delivery drops. The camera checks the static guide locally and sends no optical measurements before Start. Version 4 reports include time from camera readiness to Start separately from the measured setup and transfer phases.

**Quick · black & white** starts with file packets at up to 8×8 and 20 fps. It can fall back to larger tiles or try a faster setting after two healthy windows. **Auto · black & white** limits both discovery and later adaptation to two light levels. **Compare grayscale** adds locally calibrated four-level luminance. **Compare all** also allows quad and RGB. Comparison modes are for benchmarking and may spend a minute or longer scanning patterns. After an interruption they retest up to two eligible leaders and a robust baseline using fresh packets. Fixed modes bypass calibration and rate adaptation, retaining local correction and selective retransmission. They are useful for controlled comparisons. The camera selector requests 720p, 1080p or 4K, subject to the browser and camera. Dense modes need sufficient pixels on both devices.

The experimental file limit is 128 MiB. The current Web Crypto path buffers the whole file and intermediate data in memory. Try small files first, especially on phones. There is no resume across page refreshes. The camera stops on completion or cancellation. Keep both pages in the foreground. The relay times out a room after four hours. A stalled receive ends after 30 seconds without new packets.

## Automatic camera handling

The receiver reads capabilities after permission and requests continuous autofocus and auto exposure where available. A supported one-shot mode can substitute when continuous operation is unavailable. A browser may include zoom access in its camera permission prompt. There are no manual optics controls.

While framing, the receiver measures how much room remains around the four projected corners. It targets 82% of the centered field, changes zoom in small steps for stable targets and backs off if the target disappears. During file transfer it stops zooming in. Only poor packet recovery together with bright or dark reference marks triggers a bounded exposure compensation experiment. It reverses the adjustment on a failed comparison or loss of the target. Camera support varies, and a rejected change leaves the transfer usable. Keep the target visible even when automatic zoom is unavailable.

The sender stores a limited set of camera settings from browser readback in the local measurement report. This includes the camera capability mask and reported zoom, focus mode, focus distance, exposure mode, compensation and exposure time where exposed. The relay rejects other camera fields. Device names, identifiers, images and raw capabilities stay out of the report.

## Build and test

Use Node 24 and the workspace dependencies installed with pnpm. The build strips types from the GF(256) and Reed–Solomon sources, copies the web app’s pinned jsQR reader with its license, and bundles the public assets in a single-file Cloudflare Worker. Only the in-app QR scanner loads the reader. All scripts are served from the same origin.

```sh
cd apps/optical-lab
node build.mjs
node --test test/*.test.js
```

For a standalone toolchain without a workspace install, run these commands in the lab directory. They keep the monorepo lockfile unchanged.

```sh
TOOLS="$(mktemp -d)"
npm install --prefix "$TOOLS" --no-audit --no-fund jsqr@1.4.0 @napi-rs/canvas@0.1.100 playwright@1.56.0 wrangler@4.149.0
export NODE_PATH="$TOOLS/node_modules"
export PATH="$TOOLS/node_modules/.bin:$PATH"
node build.mjs
node --test test/*.test.js
node iterate.mjs
node iterate.mjs --full
```

For browser tests, set CHROME to a local Chrome executable or install the Playwright browser. Run the local Worker with `wrangler dev --local --port 8787`. With the same environment in a second terminal run `node e2e.mjs`. The camera fixture rotates the sender canvas by 90 degrees, covers part with white and sends it through a MediaStream and browser video element. No camera permission is required for this test. Set `FAST=only` to test the stationary guide, the new default and delayed acquisition with the 1 MiB fixture. To run five alternating pairs against the local Worker with the simulated camera and test adaptive delivery of 1 MiB, run the following. The comparison counts the time to prepare and authenticate the file.

```sh
PAIRED=1 EVIDENCE=local node e2e.mjs
node compare.mjs dist/local-mono dist/local-quick
```

Use a distinct evidence prefix per batch. Keep generated browser measurements separate from phone measurements. The [workflow](../../.github/workflows/optical-feedback.yml) checks local Wrangler and can test the live deployment with generated data.

## Wire and privacy boundaries

- A random 128-bit room ID identifies one screen and one camera. A separate random 256-bit AES key is embedded in the pairing URL fragment and removed from the receiver address bar on load. Fragments may live in scanner history or a clipboard. Keep the link private. A person who copies it can impersonate a receiver. This experimental protocol has no device identity check or independent audit.
- The file envelope is a 12-byte random IV followed by AES-GCM ciphertext with a 128-bit authentication tag. The cleartext contains a two-byte big-endian UTF-8 file name length, name and file bytes. Additional authenticated data binds the protocol version and random run number. The receiver does not expose bytes before successful authentication. The sender relies on the receiver’s completion signal. Use test data until there is a security review.
- Each optical tile carries 112 bytes. The first 12 encode the run, packet ID and total wire length in big-endian 32-bit fields. The following 80 bytes are data, padded in the last packet. CRC-32 covers those 92 bytes. Sixteen Reed–Solomon parity bytes protect the resulting 96 bytes. A direct CRC check avoids syndrome work on intact tiles. Corrupted tiles get hard correction and a bounded erasure retry. The final file authentication is separate from the CRC.
- A hibernating Durable Object forwards only validated messages between connected peers. The screen announces the run, phase, epoch and mode. The receiver sends readiness, the allowlisted camera settings, counters, frame dimensions, ACKs and completion. The relay can infer timing and approximate size. It has no file upload endpoint and does not persist measurements. An expiry alarm is its durable state. A 16 KiB ASCII cap and 60 messages per second per socket bound normal control traffic. There is no global abuse quota.
- WebSocket control is required for this experiment. The data plane never substitutes a network file transfer on a failed optical test. Destination links, keys and file names must stay out of logs, screenshots and reports.

## Deployment

The live Worker is **sealed-optics** in **Maximal**, bound to the SQLite-backed **PairRoom** class as **ROOMS**. The existing web app and relay use different Workers. Confirm the account’s Workers subdomain is **maximalize** before updating. Use the Worker module in `dist/worker.mjs` for API deployment. It contains the static responses and needs no ASSETS binding. The Wrangler configuration instead maps public through ASSETS with the same response policy. The initial v1 SQLite migration is applied only once. The workflow does not store Cloudflare credentials or publish on push.
