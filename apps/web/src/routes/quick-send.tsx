/**
 * One-button send with no relay and no code. The screen shows the file; the receiver points a camera
 * at it and the files show up in their inbox. Anyone who can see the screen can receive the same stream.
 */
import { applyReceiverFeedback, carriesOpenSend, cycleSendProtocol, prepareBroadcastStream, resolveSendProtocol, type FrameSender, type SendProtocol } from "@sealed/core";
import { useState } from "react";
import { Link } from "react-router";
import { FacetStream } from "../components/FacetStream";
import { FilePicker } from "../components/FilePicker";
import { SendModePicker } from "../components/send-mode-picker";
import { Notice, PageTitle, errorMessage } from "../components/ui";
import { toEnvelopeInputs } from "../lib/files";
import { useSelection } from "../lib/selection";
import { session, useSession } from "../lib/session";

export function QuickSendPage() {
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
      <FacetStream
        sender={sender}
        caption={`Send · ${protocol.label}`}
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
    );
  }

  return (
    <div className="stack-lg">
      <PageTitle eyebrow="Send">Open broadcast</PageTitle>
      <Notice>Anyone who can see this screen can receive these files. Nothing is uploaded.</Notice>
      <SendModePicker current="screen-open" />
      <FilePicker files={files} onChange={setFiles} disabled={busy} />
      <button
        type="button"
        className="btn primary block"
        data-testid="send-direct"
        disabled={busy || files.length === 0}
        onClick={() => start(resolveSendProtocol(s.settings))}
      >
        {busy ? "Preparing…" : "Broadcast to anyone watching"}
      </button>
      <p className="subtle">Have them choose Receive an open broadcast. Keep this screen in view until the file arrives.</p>
      {error && <Notice tone="danger">{error}</Notice>}
      <Link to="/" className="btn ghost">
        Home
      </Link>
    </div>
  );
}
