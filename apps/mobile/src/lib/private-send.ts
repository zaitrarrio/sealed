import { startShare, type ClaimStatus } from "@sealed/core";
import { SendDraft } from "@sealed/core/signal/send-draft";
import { recordSent } from "./activity";
import { codeOrigin } from "./config";
import { listContacts } from "./contacts-store";
import { toEnvelopeInputs, type PickedFile } from "./files";
import { loadOrCreateHybridDevice } from "./hybrid-store";
import { requireHybridWrites } from "./hybrid-writes";
import { requireStandardClient } from "./managed";
import { sendToPairedContact } from "./paired";
import { placeShare } from "./place-share";
import { session } from "./session";
import { transferSessions } from "./transfer-session-store";
import { listSendFiles, readSendFile } from "./vault-picker";

let owner: string | undefined;
let draft: SendDraft<PickedFile>;

/** Keep the private draft independent of the legacy selection used by advanced transports. */
export function privateSend(identity: string | undefined) {
  requireStandardClient();
  if (!draft || owner !== identity) {
    owner = identity;
    draft?.reset();
    draft = new SendDraft<PickedFile>({
      listContacts, listSendFiles, readSendFile, toEnvelopeInputs,
      paired: sendToPairedContact,
      async direct(method, selection, ctl) {
        requireHybridWrites();
        if (transferSessions.current) throw new Error("Resume the current share and stop it before starting another.");
        await session.refreshOwnChain();
        const s = session.getSnapshot();
        const checkRelease = async () => {
          requireHybridWrites();
          const current = session.getSnapshot();
          if (!current.active || !current.keys || current.client !== s.client || current.profile.fingerprint !== identity) {
            throw new Error("Your active device changed. Start again.");
          }
          if (ctl.signal.aborted) throw new Error("Send cancelled.");
          await selection.checkRelease();
        };
        if (!identity || !s.keys || !s.chain) throw new Error("Set up this device before sending.");
        if (!s.keys.hardware) throw new Error("This device needs a secure hardware key to approve a one-time transfer.");
        const hybridSender = await loadOrCreateHybridDevice();
        await checkRelease();
        const share = await startShare({
          client: s.client, origin: codeOrigin(), files: selection.inputs(), mode: "direct",
          sender: { keys: s.keys, label: s.profile.label, fingerprint: s.chain.fingerprint },
          hybridSender, signal: ctl.signal, checkRelease,
          onProgress: progress => transferSessions.update(ctl, { progress }),
        });
        if (ctl.signal.aborted) {
          await share.cancel();
          throw new Error("Send cancelled.");
        }
        transferSessions.adopt(share, ctl, identity, method);
        void recordSent(share.transferId, "queued", undefined, share.expiresAt).catch(() => undefined);
        void share.uploaded.then(async () => {
          if (ctl.signal.aborted) return;
          try { await placeShare(s.client, share.transferId); }
          catch (e) { transferSessions.update(ctl, { placementError: e instanceof Error ? e.message : "Recovery storage unavailable." }); }
        }, (e: unknown) => {
          if (ctl.signal.aborted) return;
          transferSessions.update(ctl, { uploadError: e instanceof Error ? e.message : "Upload interrupted." });
          void recordSent(share.transferId, "failed").catch(() => undefined);
        });
      },
    });
  }
  return draft;
}

export function recordClaim(transferId: string, status: ClaimStatus) {
  const active = transferSessions.current;
  if (!active || active.session.transferId !== transferId || active.session.mode !== "direct") return;
  const states = { pending: "claimed", approved: "released", downloaded: "delivered", denied: "failed", revoked: "cancelled", expired: "expired" } as const;
  void recordSent(transferId, states[status]).catch(() => undefined);
}
