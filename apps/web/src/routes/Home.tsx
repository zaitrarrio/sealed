import { useEffect, useState } from "react";
import { Link } from "react-router";
import { PageTitle } from "../components/ui";
import { Glyph, Stage } from "../components/workspace";
import { listContacts } from "../lib/contacts-store";
import { useInbox } from "../lib/inbox";
import { sendModeChoice, sendModeHomeDesc, sendModePath } from "../lib/mode-resolution";
import { useSession } from "../lib/session";

export function HomePage() {
  const s = useSession();
  const inbox = useInbox();
  const [contacts, setContacts] = useState<number | null>(null);
  useEffect(() => {
    if (s.profile.fingerprint) void listContacts().then((items) => setContacts(items.length));
  }, [s.profile.fingerprint]);
  const devices = s.chain ? [...s.chain.devices.values()].filter((d) => d.revokedSeq === undefined).length : 0;
  const pending = inbox.items.length + inbox.live.filter((l) => l.status !== "failed").length;
  const mode = sendModeChoice(s.settings.sendMode);

  return (
    <div className="workspace-split transfer-home">
      <Stage label="Optical transfer" title="Screen to screen.">
        Send a file with a screen and a camera, even when both devices are offline.
      </Stage>
      <section className="workspace-panel">
        <PageTitle eyebrow={s.profile.label || "This device"}>Transfer files</PageTitle>
        <div className="transfer-actions">
          <Link to="/offline/receive" className="transfer-action receive" data-testid="action-receive">
            <Glyph name="receive" />
            <span><strong>Receive</strong><span>Show your QR code, then scan the sender’s screen.</span></span>
            <Glyph name="arrow" />
          </Link>
          <Link to={sendModePath(mode)} className="transfer-action" data-testid="action-share">
            <Glyph name="send" />
            <span><strong>Send</strong><span>{sendModeHomeDesc(mode)}</span></span>
            <Glyph name="arrow" />
          </Link>
        </div>
        <div className="action-links">
          <Link to="/receive" data-testid="scan-qr"><Glyph name="scan" />Scan a QR code</Link>
          <Link to="/pair" data-testid="pair-contact"><Glyph name="pair" />Pair a contact</Link>
          <Link to="/inbox" state={{ listen: true }}><Glyph name="broadcast" />Receive an open broadcast</Link>
        </div>
        {s.profile.fingerprint && (
          <div className="row subtle">
            <Link to="/contacts">Contacts · {contacts ?? "…"} paired</Link>
            <Link to="/devices">Devices · {devices} active</Link>
          </div>
        )}
        {pending > 0 && <Link to="/inbox">View inbox ({pending})</Link>}
      </section>
    </div>
  );
}
