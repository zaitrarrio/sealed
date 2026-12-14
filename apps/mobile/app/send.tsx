/**
 * One-button send with no relay and no code. The screen shows the file; the receiver points a camera
 * at it and the files show up in their inbox. Anyone who can see the screen can receive the same stream.
 */
import { applyReceiverFeedback, carriesOpenSend, cycleSendProtocol, prepareBroadcastStream, resolveSendProtocol, type FrameSender, type SendProtocol } from "@sealed/core";
import { useState } from "react";
import { FacetStream } from "../src/components/FacetStream";
import { FilePicker } from "../src/components/FilePicker";
import { SendModePicker } from "../src/components/send-mode-picker";
import { toEnvelopeInputs } from "../src/lib/files";
import { useSelection } from "../src/lib/selection";
import { session, useSession } from "../src/lib/session";
import { Button, Notice, P, Screen, Stack, Title, errorMessage } from "../src/ui/kit";

export default function Send() {
  const s = useSession();
  const [files, setFiles] = useSelection();
  const [sender, setSender] = useState<FrameSender | null>(null);
  const [protocol, setProtocol] = useState<SendProtocol | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const publisher = s.keys && s.active && s.chain ? { signing: s.keys.signing, fingerprint: s.chain.fingerprint, label: s.profile.label || "Sealed" } : undefined;

  const start = (next: SendProtocol) => {
    if (!carriesOpenSend(next)) {
      setError(`${next.label} cannot carry an open send. Choose a grid, palette, or QR protocol.`);
      return;
    }
    setBusy(true);
    setError(null);
    prepareBroadcastStream({ files: toEnvelopeInputs(files), ...(publisher ? { publisher } : {}), tier: next.tier, fecLevel: next.fecLevel })
      .then((r) => {
        setProtocol(next);
        setSender(r.sender);
      })
      .catch((e: unknown) => setError(errorMessage(e)))
      .finally(() => setBusy(false));
  };

  if (sender && protocol) {
    return (
      <Screen padded={false}>
        <FacetStream
          sender={sender}
          caption={`Send · ${protocol.label}`}
          reduceMotion={s.settings.reduceMotion ?? false}
          calibrateBusy={busy}
          onStop={() => {
            setSender(null);
            setProtocol(null);
          }}
          onCalibrate={() => {
            const next = cycleSendProtocol(protocol.id, s.settings.protocolRanking);
            start(next);
            void session.updateSettings({ sendProtocolId: next.id });
          }}
          onProtocolWorks={() => {
            const ranking = applyReceiverFeedback(s.settings.protocolRanking, protocol.id, "working");
            void session.updateSettings({ protocolRanking: ranking, sendProtocolId: protocol.id });
          }}
        />
      </Screen>
    );
  }

  return (
    <Screen>
      <Title eyebrow="Send">One button. Their inbox.</Title>
      <Notice>Anyone who can see this screen can receive these files. Nothing is uploaded.</Notice>
      <SendModePicker current="screen-open" />
      <FilePicker files={files} onChange={setFiles} disabled={busy} />
      <Stack>
        <Button
          title={busy ? "Preparing…" : "Send"}
          tone="primary"
          busy={busy}
          disabled={files.length === 0}
          testID="send-direct"
          onPress={() => start(resolveSendProtocol(s.settings))}
        />
        <P tone="subtle">Their Receive button turns the camera on. Keep this screen in view until the file shows up in their inbox.</P>
        {error ? <Notice tone="danger">{error}</Notice> : null}
      </Stack>
    </Screen>
  );
}
