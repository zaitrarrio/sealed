import { useEffect, useState } from "react";
import { Link } from "react-router";
import { PageTitle } from "../components/ui";
import { listContacts } from "../lib/contacts-store";
import { useInbox } from "../lib/inbox";
import { sendModeChoice, sendModeHomeDesc, sendModePath } from "../lib/mode-resolution";
import { useSession } from "../lib/session";

/**
 * Home: one Send and one Receive. The file moves by light, with no relay and no code to scan.
 * Other ways to send — only their phone, the speaker, a code — live on the send screen.
 */
export function HomePage() {
  const s = useSession();
  const inbox = useInbox();
  const [contacts, setContacts] = useState<number | null>(null);

  useEffect(() => {
    void listContacts().then((c) => setContacts(c.length));
  }, []);

  const devices = s.chain ? [...s.chain.devices.values()].filter((d) => d.revokedSeq === undefined).length : 0;
  const pending = inbox.items.length + inbox.live.filter((l) => l.status !== "failed").length;
  const sendMode = sendModeChoice(s.settings.sendMode);

  return (
    <div className="stack-lg">
      <PageTitle eyebrow={s.profile.label || "Sealed"}>Send or receive a file.</PageTitle>
      <div className="grid-2">
        <Link to={sendModePath(sendMode)} className="action-tile primary" data-testid="action-share">
          <span className="title">Send</span>
          <span className="desc">{sendModeHomeDesc(sendMode)}</span>
        </Link>
        <Link to="/offline/receive" className="action-tile" data-testid="action-receive">
          <span className="title">Receive</span>
          <span className="desc">Show your code to the sender. Compare both screens before streaming.</span>
        </Link>
      </div>
      <Link to="/inbox" state={{ listen: true }} className="subtle">
        Receive an open broadcast{pending ? " · " + pending + " waiting" : ""}
      </Link>
      <Link to="/receive" className="subtle">
        Scan a code instead
      </Link>
      <nav className="link-tiles" aria-label="More">
        <Link to="/contacts" className="link-tile">
          <strong>Contacts</strong>
          <span className="count">{contacts === null ? "…" : `${contacts} paired`}</span>
        </Link>
        <Link to="/devices" className="link-tile">
          <strong>Devices</strong>
          <span className="count">{devices} active</span>
        </Link>
        <a href="/enterprise" className="link-tile">
          <strong>Enterprise</strong>
          <span className="count">private vaults</span>
        </a>
        <Link to="/settings" className="link-tile">
          <strong>Settings</strong>
          <span className="count">security</span>
        </Link>
      </nav>
    </div>
  );
}
