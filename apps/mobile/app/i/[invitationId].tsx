import { randomBytes, toB64url } from "@sealed/core";
import * as Clipboard from "expo-clipboard";
import { Directory, File, Paths } from "expo-file-system";
import { router, useLocalSearchParams } from "expo-router";
import * as Sharing from "expo-sharing";
import { useEffect, useRef, useState } from "react";
import { Linking, Platform, Share } from "react-native";
import { QrCode } from "../../src/components/QrCode";
import { fromStdB64 } from "../../src/lib/b64";
import { peekCode, takeCode } from "../../src/lib/code-stash";
import { openInvitationComposer } from "../../src/lib/invitation-composer";
import { useInvitation } from "../../src/lib/pairing-inbox";
import { useSession } from "../../src/lib/session";
import { Button, CheckCode, Notice, P, Screen, Segmented, Spinner, Title } from "../../src/ui/kit";

type QrRef = { toDataURL(callback: (value: string) => void): void };

async function shareQr(qr: QrRef | null) {
  if (!qr || !(await Sharing.isAvailableAsync())) throw new Error("QR image sharing is unavailable. Copy the pairing link instead.");
  const png = await new Promise<string>((resolve) => qr.toDataURL(resolve));
  const dir = new Directory(Paths.cache, "export", toB64url(randomBytes(12)));
  dir.create({ intermediates: true });
  const file = new File(dir, "Sealed-invitation.png");
  try {
    file.create();
    await file.write(fromStdB64(png));
    await Sharing.shareAsync(file.uri, { mimeType: "image/png", dialogTitle: "Share pairing QR" });
  } finally {
    // Some share targets read after the sheet closes. The startup export sweep covers interruptions.
    setTimeout(() => { try { if (dir.exists) dir.delete(); } catch { /* swept on next launch */ } }, 60_000);
  }
}

export default function InviteResume() {
  const { invitationId, ref } = useLocalSearchParams<{ invitationId: string; ref?: string }>();
  return <Review key={invitationId + (ref ?? "")} id={invitationId} reference={ref} />;
}

function Review({ id, reference }: { id: string; reference?: string }) {
  const s = useSession();
  const [code] = useState(() => peekCode(reference));
  useEffect(() => { takeCode(reference); }, [reference]);
  const { pair, view, busy, error, run, act, refresh } = useInvitation(id, code);
  const [format, setFormat] = useState<"link" | "qr">("link");
  const [status, setStatus] = useState("");
  const qr = useRef<QrRef | null>(null);
  const review = view?.review;
  const link = view?.link;
  const message = link ? "Pair with me in Sealed. Open this single-use link and compare the digits with me on a trusted call. " + link : "";
  return <Screen>
    <Title eyebrow="Pairing invitation">{review && (!review.isSender || review.phase !== "pending") ? "Pair with " + review.peer.label : "Invite to pair"}</Title>
    <P>Pairing never opens a vault or releases a file.</P>
    {error ? <Notice tone="danger">{error}</Notice> : null}
    {!view && !error ? <Spinner label="Checking invitation…" /> : null}
    {view ? <>
      {review && review.phase !== "paired" ? <P>Single use · Expires {new Date(view.exchange.record.expiresAt).toLocaleString()}</P> : null}
      {review?.phase === "pending" && review.isSender ? <>
        {link ? <>
          <Segmented label="Share format" value={format} onChange={setFormat} options={[["link", "Link"], ["qr", "QR code"]]} />
          {format === "qr" ? <>
            <QrCode text={link} label="Invitation QR" testID="invitation-qr" getRef={(ref) => { qr.current = ref; }} />
            <Button title="Save or share QR image" tone="primary" disabled={busy} onPress={() => void run(() => shareQr(qr.current))} />
          </> : <>
            <Button title="Share invitation" tone="primary" disabled={busy} onPress={() => void run(async () => {
              const result = await Share.share({ message });
              if (result.action === Share.dismissedAction) setStatus("Sharing cancelled.");
            })} />
            <Button title="Copy pairing link" disabled={busy} onPress={() => void run(async () => {
              await Clipboard.setStringAsync(link);
              setStatus("Link copied. Share it privately.");
            })} />
            <Button title="Text message" disabled={busy} onPress={() => void run(() => openInvitationComposer("sms", message, Platform.OS === "ios", (url) => Linking.openURL(url)))} />
            <Button title="Email" disabled={busy} onPress={() => void run(() => openInvitationComposer("email", message, Platform.OS === "ios", (url) => Linking.openURL(url)))} />
            {status ? <Notice>{status}</Notice> : null}
          </>}
          <P>Only share with the person you intend to pair with.</P>
        </> : <P>Return to the device that created this link to share it again.</P>}
        <Button title="Revoke invitation" disabled={busy} onPress={() => void act("cancel")} />
        <Button title="Close and replace" disabled={busy} onPress={() => void act("replace")} />
      </> : null}
      {review?.phase === "pending" && !review.isSender ? <>
        <P>Review the sender before accepting. If setup is interrupted, reopen the original message on this phone.</P>
        {!link ? <Notice>Reopen the original message or scan the original QR to continue.</Notice> :
          !s.active ? <Button title="Set up to review" tone="primary" onPress={() => router.replace({ pathname: "/welcome", params: { afterSetup: "/i/" + id } })} /> :
          <>
            <Button title="Accept and compare" tone="primary" testID="accept-invitation" busy={busy} onPress={() => void act("accept")} />
            <Button title="Decline" disabled={busy} onPress={() => void act("decline")} />
          </>}
        <Button title="Save for later" onPress={() => router.replace("/")} />
        <Button title="Forget on this device" tone="ghost" disabled={busy} onPress={() => void run(async () => { await pair?.forget(id); router.replace("/"); })} />
      </> : null}
      {review?.phase === "accepted" ? <>
        <P>Use a trusted call to compare all six digits. Never share the digits with the link.</P>
        <CheckCode label="Pairing check" value={review.digits} testID="remote-pair-sas" />
        {review.confirmed ? <Notice>Waiting for their confirmation. Refresh after they confirm.</Notice> :
          <Button title="The digits match" tone="primary" testID="confirm-invitation" busy={busy} onPress={() => void act("confirm")} />}
        <Button title="Mismatch or cancel pairing" disabled={busy} onPress={() => void act("cancel")} />
      </> : null}
      {review?.phase === "paired" ? <>
        <Notice>Both people confirmed the pairing.</Notice>
        <Button title="View contacts" tone="primary" onPress={() => router.replace("/contacts")} />
      </> : null}
      {!review ? <Notice>Invitation {view.exchange.state}. No contact was added.</Notice> : null}
    </> : null}
    {(!view || review?.phase === "pending" || review?.phase === "accepted") ? <Button title="Refresh status" disabled={busy} onPress={refresh} /> : null}
    <Button title={view?.exchange.state === "replaced" ? "Create replacement invitation" : "All invitations"} onPress={() => router.replace("/invite")} />
  </Screen>;
}
