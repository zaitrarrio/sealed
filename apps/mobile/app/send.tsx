/**
 * One-button send with no relay and no code. The screen shows the file; the receiver points a camera
 * at it and the files show up in their inbox. Anyone who can see the screen can receive the same stream.
 */
import { describeQrStream, opticalModemSetting, parseFecLevel, prepareBroadcastStream, qrStreamSetting, type FrameSender } from "@sealed/core";
import { useMemo, useState } from "react";
import { FacetStream } from "../src/components/FacetStream";
import { OpticalModemField } from "../src/components/optical-modem-field";
import { FilePicker } from "../src/components/FilePicker";
import { SendModePicker } from "../src/components/send-mode-picker";
import { toEnvelopeInputs } from "../src/lib/files";
import { useSelection } from "../src/lib/selection";
import { useSession } from "../src/lib/session";
import { Button, Notice, P, Screen, Stack, Title, errorMessage } from "../src/ui/kit";

export default function Send() {
  const s = useSession();
  const [files, setFiles] = useSelection();
  const [sender, setSender] = useState<FrameSender | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const qrStream = useMemo(() => qrStreamSetting(s.settings.qrStream), [s.settings.qrStream]);
  const modem = opticalModemSetting(s.settings.opticalModem);

  if (sender) {
    const caption = sender.tier === 5 ? "Send · T5 learned · 64-byte symbols" : `Send · ${describeQrStream(qrStream)}`;
    return (
      <Screen padded={false}>
        <FacetStream sender={sender} codesPerScreen={sender.tier === 0 ? qrStream.codesPerScreen : 1} caption={caption} onStop={() => setSender(null)} reduceMotion={s.settings.reduceMotion ?? false} />
      </Screen>
    );
  }

  return (
    <Screen>
      <Title eyebrow="Send">One button. Their inbox.</Title>
      <Notice>Anyone who can see this screen can receive these files. Nothing is uploaded.</Notice>
      <SendModePicker current="screen-open" />
      <OpticalModemField />
      <FilePicker files={files} onChange={setFiles} disabled={busy} />
      <Stack>
        <Button
          title={busy ? "Preparing…" : "Send"}
          tone="primary"
          busy={busy}
          disabled={files.length === 0}
          testID="send-direct"
          onPress={() => {
            setBusy(true);
            setError(null);
            const publisher = s.keys && s.active && s.chain ? { signing: s.keys.signing, fingerprint: s.chain.fingerprint, label: s.profile.label || "Sealed" } : undefined;
            prepareBroadcastStream({ files: toEnvelopeInputs(files), ...(publisher ? { publisher } : {}), tier: modem === "t5" ? 5 : 0, ...(modem === "qr" ? { qr: qrStream } : {}), fecLevel: parseFecLevel(s.settings.fecLevel) })
              .then((r) => setSender(r.sender))
              .catch((e: unknown) => setError(errorMessage(e)))
              .finally(() => setBusy(false));
          }}
        />
        <P tone="subtle">Their Receive button turns the camera on. Keep this screen in view until the file shows up in their inbox.</P>
        {error ? <Notice tone="danger">{error}</Notice> : null}
      </Stack>
    </Screen>
  );
}
