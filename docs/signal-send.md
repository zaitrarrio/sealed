# Private file transfers in Signal

## Choose the right code

| Action | Who shows the code | What it authorizes |
| --- | --- | --- |
| Send by QR | The sender | One device can request the selected transfer. Only a subsequent approval releases the key. |
| Invite someone in Send | The sender shares a private link | Same one-time request. Switch between QR and message without paying for or approving another transfer. |
| Invite to pair in Contacts | The contact inviting you | A pairing ceremony. Both contacts still have to verify. No files or vault rights are included. |
| Private optical | The recipient shows the receiving key first | The sender can prepare a private optical stream for this receiver. |
| Public broadcast | The sender shows a public stream | Anyone who sees enough frames can receive it. Treat the screen like a public display. |

## S04 · Choose files and receive by QR

1. On an enrolled device, open **Send**. Choose local files, use a desktop drop, or choose files from **Personal**. In **Choose recipient**, select the file summary to edit the list, mix sources or remove a file. Duplicate names get a visible suffix before the extension. Confirm the edited list.
2. Select **Send by QR**, review the files, then **Show QR code**. Keep the sender page available. The sender can return via **Resume transfer** during this session. Upload and encryption run in the background.
3. On the receiving device, open **Scan to receive** on Home. Allow camera access or enter the complete pickup code or link. An anonymous browser can do this. A QR from pairing or device setup does not start a file request here.
4. Compare the six safety digits on **both** screens and check the recipient device. Use a channel you already trust if you are apart. Deny any unexpected or mismatched request. The digits cannot be used to pick up a file.
5. Approve the matching request with the sender device's supported verification. The receiver downloads and authenticates the selected files before offering them to open or save. Check names, sizes and contents. An interrupted download may require a fresh transfer. A sender cannot recall a copy the receiver has already decrypted.

## S05 · Invite someone once

1. In **Choose recipient**, swipe or use the arrow or dot buttons to reach **Invite someone**. On desktop you can also use the left and right arrow keys with focus on the slide. Select **Create invitation** after review.
2. Copy the link or use the system share sheet when supported. Choose a private destination. Dismissing a share sheet leaves the transfer active. **Show QR code** and **Share by message** change the presentation of the same transfer.
3. For manual entry, expand **Manual pickup code**. Send the entire case-sensitive value privately. It contains the transfer ID, a hash mark and the full secret. A partial value, the six safety digits or a different service's pairing code cannot authorize release.
4. To refuse the request use **Deny**. Test replay from a separate browser. A consumed Direct code cannot admit a second device. Cancel the transfer before delivery to stop further release. If the network drops during cancellation, retry until the sender can confirm the result. On expiry, start a new transfer and repeat the check.

## S06 · Send to a contact

Start at a verified contact or pick files first, then search **Paired contacts**. The existing contact shortcut starts on Live. File-first sends start on Inbox. Review the destination and select **Inbox** or **Live**. Paired sends and replies need no pickup code. Check the receiving Inbox after reconnecting, open the delivery, compare bytes, and reply from the verified contact. If the contact was removed, blocked, has no active devices or has a changed pinned device, resolve that before sending again.

**Inbox** requests stored delivery, with availability capped at 30 days and subject to relay policy. Each active recipient device gets its own encrypted key, and the sender's other active devices get separate copies. The originating device sees a Sent entry. Queued does not prove the recipient opened the file. Opening, archiving and acknowledging on one device leave the other devices' copies available. If your own secondary device misses a copy, check the warning before sending again. A second send creates a second delivery.

**Live** requests a direct WebRTC attempt to one online device. It uses the existing auto mode, which can fall back to Inbox when offline, unavailable, over 64 MiB, or interrupted before all data was sent. The Live path buffers the envelope. If the final acknowledgement is lost after sending all frames, ask the recipient to check before retrying. Automatically queueing a second copy in that state can cause duplicate delivery.

**Sent** keeps the availability deadline returned by the relay for new Direct and stored transfers. After the deadline, an outstanding entry shows **expired**, even if you closed the app. This means the availability window ended. The recipient might already have saved a copy. Delivery, cancellation and failure records keep their observed status. Older entries without a recorded deadline keep their previous labels.

On the Sent archive branch, select an outgoing record and choose **Archive delivery**. Open **Archive**, search for **Sent**, then select **Move to Sent** to restore it. An incoming entry returns to Inbox. Each operation affects only that direction on this installation. Archiving cannot cancel the transfer, change its deadline or erase someone else's copy.

### Adding or removing devices

In **Contacts**, search by name, fingerprint or active device label. Open **Fingerprint and devices** on mobile or **Fingerprint, devices & activity** on web to check the full fingerprint, pairing date and device labels. Labels can repeat. Compare the fingerprint over a trusted channel before relying on it. Use **Add my device** for your own second installation and **Pair with someone** for a different person.

After linking a device, open the updated app online on that device so it publishes its signed delivery key. The sender can keep the original contact pin. On each receiving device, verify the sender as a contact before opening their files. A new browser profile has its own local contacts. Test an offline delivery by bringing the first receiver online, saving its file and then reconnecting the other device. The second device should still offer its own copy. A device added after delivery gets no copy of that earlier transfer.

If the sender sees a missing device key, open the updated app on each active recipient device or remove a lost device in **Devices**. If you removed the device used in the pairing ceremony, verify the remaining contact again. Removing a device stops future delivery. It cannot erase files already decrypted or exported there.

## Limits and recovery

- A draft lives in memory and is separate from the public and advanced transport selections. Edits, back navigation and recoverable send errors keep the selected sources. Closing the process or refreshing the tab loses the draft and the sender's in-memory Direct key. Stop active shares before closing the sender. A consumed pickup secret cannot be reused to reconstruct an interrupted claim.
- Selection supports at most 10,000 files and the highest relay plan's 50 GiB encrypted size bucket. Individual plans, quotas, storage, available memory and platform file permissions can impose lower limits. For a failed upload, stop the transfer, check connectivity, remove inaccessible files and retry from Send. A failed optional recovery or self-copy is separate from delivery to the contact.
- Private selection from a vault is limited to authorized Personal files. Read-only shared sessions have no export capability. The sender reopens each vault file, checks identity and content at encryption and rechecks before release. If a selection becomes stale, remove the stale file and select it again.
- **Other ways to send** retains Direct, Room and the separate optical and sound workflows. The explicit public path is `/public-broadcast`. An old bookmark to `/send` now opens private selection. Private transport failure never starts a public stream.
- Use a secure origin for passkeys, camera, clipboard and platform sharing. Accepted link origins must match the configured deployment. Do not paste credentials into tickets, diagnostics or public screenshots.

## Client and relay contracts

- Web `routes/Send.tsx` and native `app/send.tsx` delegate to `src/lib/private-send.ts` and the shared [draft](../packages/core/src/signal/send-draft.ts). `/send?contact=<fingerprint>` and `/send?vaultFile=<personal-entry-id>` preselect a target or file. The links carry no file bytes. Both platforms use the [in-memory transfer store](../packages/core/src/signal/transfer-store.ts) and `/share`. File scanning uses `/receive?claim=1`. The general `/receive` scanner also handles pairing and other supported code types.
- The existing `/c/<transfer-id>#<secret>` link contract is unchanged. The 128-bit secret belongs in the fragment. A Direct pickup uses `startShare`, `claimTransfer`, `waitForApproval` and `downloadTransfer`. Before releasing a hybrid key the sender validates current access and the relay verifies the authenticated approval for that claim and wrap. Each approval is bound to its actual wrap. The v2 fetch requires the claim's bearer token and approved state.
- Direct approval stores the complete hybrid wrap atomically in the Transfer Durable Object's existing claim row. Classical readers receive the compatibility marker and never the hybrid wrap. The v2 reader still understands earlier marker rows with a separate wrap in D1. This change needs no new schema. Deploy the updated relay first. Preserve the Durable Object state and the previous D1 rows. Drain active hybrid Direct transfers before rolling the relay back, since older readers cannot recover new wraps from the claim row. Set `VITE_SIGNAL_HYBRID_WRITES=0` or `EXPO_PUBLIC_SIGNAL_HYBRID_WRITES=0` in the corresponding build environment and rebuild to pause new writes while keeping readers enabled. Verify previously sent files open before resuming writes.
- For new paired writes, the active chain signing key signs the identity fingerprint, its own public key and the hybrid public ID. The ID commits to the full hybrid public key. Both clients fetch the signed device list at `GET /v2/identities/:fp/devices`. The shared [target verifier](../packages/core/src/protocol/hybrid-targets.ts) validates the bindings against the refreshed, pinned chain and rejects duplicates, revoked signers and a missing saved pin. New devices can join alongside the original pin. Legacy contacts without a hybrid pin still require signed associations on the verified chain for new writes.
- [Stored delivery](../packages/core/src/protocol/paired.ts) uploads one encrypted envelope. Each device receives its own wrap, routed by its long-term hybrid ID. The sender claims an individual prekey for that ID, verifies its signature and binds its ID to the wrap. An empty pool permits wrapping to that same device's long-term hybrid key. A malformed, expired or mismatched prekey fails the transfer. All wraps for the recipient are committed together after membership and release checks. A separate batch handles other devices of the sender. Optional placement follows the original transfer's settings. Live verifies the answering chain signer before selecting its associated key and checks the signed offer, wrap and manifest against the same sending device.
- The signed mailbox response identifies the sender's chain signing key separately from the target hybrid ID. The receiver checks the active signer, identity, signed envelope and payload, then records replay protection before acknowledging. A lost acknowledgement can be retried without decrypting again. Each acknowledgment applies to one authenticated chain device. Pending classical and pre-association hybrid rows remain readable using their original key material and checks. A missing signature on legacy data cannot authorize a new unsigned write.
- Local prekey rows use their existing format. Only unexpired public prekeys are offered for new claims. Opening keys for outstanding messages are retained for at most one mailbox lifetime after the claim window, then pruned during maintenance. Acknowledged prekeys are removed during replenishment. The pool uses compare-and-set writes across simultaneous refreshes. A browser or phone cannot decrypt a package addressed to another device's key. Re-uploading public prekeys cannot make a claimed key available again.

### Deployment and rollback

Apply `services/relay/migrations/0007_signal_devices.sql` after the earlier migrations. Deploy the updated relay and Durable Objects before the clients. Keep the original mailbox and key rows. A legacy singleton cannot supply a chain signature, so every active device must come online once with the updated client. New stored sends stop if any active recipient lacks an authenticated binding. Older clients that only understand one device may still retrieve earlier deliveries, but cannot target every linked device.

To roll back, pause new private writes with the build flags above. Keep the device-aware relay and migration in place while active deliveries drain. An older relay may acknowledge by identity and transfer ID alone, deleting a sibling's pending copy. Preserve acknowledged tombstones, consumed prekey records and device assignments. Check independent reads and acknowledgements on two linked clients before resuming writes.

## Local verification

Run from the repository root after the workspace and browser prerequisites in the README.

```sh
pnpm --filter @sealed/core exec vitest run test/signal/send-draft.test.ts test/signal/hybrid-targets.test.ts test/signal/receive-commit.test.ts
pnpm --filter @sealed/web exec vitest run test/hybrid-device.test.ts
pnpm --filter @sealed/mobile exec vitest run test/hybrid-device.test.ts
pnpm --filter @sealed/relay exec vitest run test/signal.test.ts test/direct.test.ts test/paired.test.ts
pnpm --filter @sealed/web e2e send.e2e.ts multi-device.e2e.ts
```

Set `SIGNAL_CAPTURES` to a local output directory to capture the file-first landing, recipient drawer and review at 1360×930, 393×852, 320×615 and 820×1040. These captures stop before any private credential appears.

The [browser suite](../apps/web/e2e/send.e2e.ts) uses a virtual browser authenticator and separate local contexts. The synthetic camera receives a screenshot of the actual transfer QR. Enrollment, the relay, claim, approval, encryption, verification and downloaded bytes use ordinary application paths. Playwright traces can contain complete synthetic credentials. Keep traces private. Use redacted illustrations for shared review.

On iOS and Android also check camera denial, backgrounding, system share cancellation, correct link association, hardware-protected release, short screens, keyboard and large text. Inspect paired transfers after disconnecting during upload and just after the final Live frame. Test the read-only and public-mode boundaries separately in isolated builds. These device and disconnect checks require their own evidence.
