/** Share offline · Anyone watching (Broadcast, spec §3.7, §6.6): a looping, unencrypted-to-anyone stream. */
import { describeQrStream, opticalModemSetting, prepareBroadcastStream, qrStreamSetting, type FrameSender } from "@sealed/core";
import { useMemo, useState } from "react";
import { FacetStream } from "../../src/components/FacetStream";
import { OpticalModemField } from "../../src/components/optical-modem-field";
import { FecField, PaletteField, streamLabel, useFecLevel, type PaletteChoice } from "../../src/components/fec-field";
import { FilePicker } from "../../src/components/FilePicker";
import { SendModePicker } from "../../src/components/send-mode-picker";
import { toEnvelopeInputs } from "../../src/lib/files";
import { useSelection } from "../../src/lib/selection";
import { useSession } from "../../src/lib/session";
import { B, Button, Card, Notice, P, Screen, Title, Toggle, errorMessage } from "../../src/ui/kit";

export default function BroadcastSend() {
  const s = useSession();
  const [files, setFiles] = useSelection();
  const [sign, setSign] = useState(Boolean(s.active));
  const [acknowledged, setAcknowledged] = useState(false);
  const [sender, setSender] = useState<FrameSender | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const qrStream = useMemo(() => qrStreamSetting(s.settings.qrStream), [s.settings.qrStream]);
  const modem = opticalModemSetting(s.settings.opticalModem);
  const [palette, setPalette] = useState<PaletteChoice>("auto");
  const [fecLevel, setFecLevel] = useFecLevel();

  if (sender) {
    const caption = sender.tier === 5 ? "broadcast · T5 learned · 64-byte symbols" : sender.tier === 0 ? `broadcast · ${describeQrStream(qrStream)}` : `broadcast · ${streamLabel(sender.tier, fecLevel)}`;
    return (
      <Screen padded={false}>
        <FacetStream sender={sender} codesPerScreen={sender.tier === 0 ? qrStream.codesPerScreen : 1} caption={caption} onStop={() => setSender(null)} reduceMotion={s.settings.reduceMotion ?? false} />
      </Screen>
    );
  }

  return (
    <Screen>
      <Title eyebrow="Share offline · Anyone watching">Broadcast to everyone in view</Title>
      <SendModePicker current="screen-open" />
      <Card tone="danger">
        <B>Anyone who can see this screen can receive these files.</B>
        <P>The stream loops and is not encrypted to anyone. Cameras across the room, recordings and reflections all work. Use it only for material meant for everyone present.</P>
      </Card>
      <OpticalModemField />
      <PaletteField value={palette} onChange={setPalette} />
      {palette !== "auto" ? <P tone="subtle">Palette mode overrides the screen modem above for this broadcast.</P> : null}
      {palette !== "auto" ? (
        <FecField value={fecLevel} onChange={setFecLevel} hint="Broadcast has no negotiation: every receiver must be set to this same FEC level to read a palette stream." />
      ) : null}
      <FilePicker files={files} onChange={setFiles} disabled={busy} />
      <Toggle label="Sign as me" detail="Receivers who paired with you see “Signed by” your name." value={sign && s.active} onChange={(v) => setSign(v && s.active)} />
      <Toggle label="I understand anyone in view can receive these files" value={acknowledged} onChange={setAcknowledged} testID="broadcast-ack" />
      {error ? <Notice tone="danger">{error}</Notice> : null}
      <Button
        title={busy ? "Preparing…" : "Start broadcast"}
        tone="primary"
        busy={busy}
        disabled={!acknowledged || files.length === 0}
        testID="start-broadcast"
        onPress={() => {
          setBusy(true);
          setError(null);
          const publisher = sign && s.keys && s.chain ? { signing: s.keys.signing, fingerprint: s.chain.fingerprint, label: s.profile.label } : undefined;
          prepareBroadcastStream({ files: toEnvelopeInputs(files), ...(publisher ? { publisher } : {}), tier: palette !== "auto" ? (Number(palette) as 6 | 7 | 8) : modem === "t5" ? 5 : 0, ...(palette === "auto" && modem === "qr" ? { qr: qrStream } : {}), fecLevel })
            .then((r) => setSender(r.sender))
            .catch((e: unknown) => setError(errorMessage(e)))
            .finally(() => setBusy(false));
        }}
      />
    </Screen>
  );
}
