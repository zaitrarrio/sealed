# Client policy and offline transfer

## Choose a build

Signal opens Home and uses private file selection at `/send`. The advanced transfer workspace defaults missing or invalid preferences to private screen transfer. Explicit public modes remain available and existing valid preferences are honored. Operators must install a restricted build for enterprise controls. Opening an enterprise URL in a standard client leaves the other routes available.

| Build flag | Effect |
| --- | --- |
| `VITE_SEALED_MANAGED=1` | Load only the enterprise entry on every path, including old links. |
| `EXPO_PUBLIC_SEALED_MANAGED=1` | Show a refusal directing users to the organization’s enterprise site. No native workflow is approved yet. Disable Expo updates for this build. |
| Absent or literal `0` | Standard client. Every other value, including empty or misspelled values, restricts the build. |

Set the flag during compilation. For Expo, set it during both native configuration and JS bundling, then rebuild the binary. Verify the packaged environment and install on a separate managed origin or app identity. Clear previous installations through the organization’s normal migration process. Do not rely on a query parameter, user preference, cached standard service worker or update channel. A restricted installation cannot prevent someone opening another installation or contacting a relay directly. Require service-side authorization and managed distribution.

The standard selection, file conversion, paired delivery, inbox opening and receipt/export paths reject restricted builds independently. Refusal occurs before a legacy live send or mailbox fallback. A restricted native build cannot enroll a phone, use a software key as proof of hardware protection, export files or authorize a post-quantum transfer. Existing device labels and claimed protection values are insufficient for hardware qualification. Standard web receipt seals staged files with a per-session AES-256-GCM key. A verified small delivery may also be retained using the signed encrypted Personal library format for local Inbox history. Preview, encrypted rewrapping, Personal save and download can decrypt local content. See [retention and boundaries](signal-release.md). Standard mobile export may create a clear temporary copy. Cleanup runs after sharing and retries stale export directory removal on cold start. OS, sharing destinations and backups are outside this cleanup.

## Private offline handoff

1. Choose **Receive** on the destination. Show the code. On the sender choose **Send**, add files and scan or paste the destination code.
2. Compare the three groups of the receiver check directly on both screens before releasing anything. Stop on a mismatch. This display compares a digest of the compressed receiver key and fresh offer nonce. A matching label alone is insufficient.
3. Start the receiving camera and confirm on the sender. A new receiver or changed file selection requires fresh confirmation. The separate safety code identifies the resulting stream. Compare it before keeping files. A torch stop signal is advisory and cannot prove receipt.
4. Choose **Receive another** for a fresh code. Stop returns to Receive with a new offer. For private sound, compare the receiver check before playing and the stream safety code after receiving.

Camera tuning uses existing automatic capabilities. Web capture locks supported settings after decoding begins. Native capture applies exposure bias and releases lost focus when supported. A software camera run cannot establish physical reliability.

## Signal workflows

Standard clients invite, pair, place ciphertext on independent sites, recover 2 of 3 shards, and show storage and approval counts separately. Restricted builds still refuse these workflows. Air-gap keeps network feedback off. Assisted optical pacing is opt-in and is not used for Air-gap.

The standard Inbox reads signed device associations. A new device on the same account receives no inherited custodian vote. Connected vault management uses a distinct signed `sealed-library-change-v1` request. Managed clients retain their offline packet workflow and do not import these requests. Recheck the verify, hardware and export variants independently when changing shared vault code.

## Qualification still required

Record the build, device model, OS, key provenance, allowed storage and export class, input digest, elapsed time, outcome, recovered digest and network observation for each attempt. Keep these evidence sets separate.

| Test | Required checks |
| --- | --- |
| Connected | Fresh and old preferences, wrong recipient, revoked and replacement device, launch and resume links, relay loss. Inspect the relay for forbidden stored objects. |
| Isolated optical | Preload, disable external networking, monitor interfaces, vary distance, angle and glare, obstruct the view, then recover. Require byte equality and zero false completions. |
| Acoustic | Test independently with noise, interruptions and a second receiver. Check the same digests and record duration and failures. |
| Storage | Interrupt receipt, export and sharing. Restart and inspect OPFS, caches and destination copies on real browsers, iOS and Android. |
| Enrollment | Independently validate key origin, challenge freshness, revocation and device binding before enabling hardware-only operations. Unknown states must remain blocked. |

The tests in this change cover software paths. Physical qualification, independently verified device attestation and isolated network evidence remain outstanding. Managed native builds still refuse Signal workflows. Standard clients keep managed browser isolation.
