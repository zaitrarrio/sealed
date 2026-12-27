import { unreadDeliveries } from "@sealed/core";
import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { NavItem } from "../components/workspace-nav";
import { Carousel } from "../components/Carousel";
import { initials } from "../components/signal-header";
import { useActivity } from "../lib/activity";
import { listContacts, type ContactRecord } from "../lib/contacts-store";
import { useInbox } from "../lib/inbox";
import { useSession } from "../lib/session";
import { vaultRepository } from "../lib/vault-picker";
import { useTasks } from "../lib/tasks";
import { TransferPage } from "./Transfer";

export function HomePage() {
  const [params] = useSearchParams();
  const { active } = useSession();
  if (params.has("direction") || params.has("method")) return <TransferPage />;
  if (!active) return <div className="signal-splash">
    <div className="signal-halo"><img alt="" src="/signal/splash.svg" /></div>
    <h1>Sealed</h1><p>Share files privately. Keep control of who can open them.</p>
    <Link to="/welcome" className="btn primary">Get started →</Link>
    <Link to="/receive?claim=1" data-testid="scan-qr">Scan to receive</Link>
    <Link to="/transfers">Transfer without an account</Link>
    <Link to="/invite">Resume invitation</Link>
    <Link to="/pair" data-testid="pair-contact">Pair a contact</Link>
  </div>;
  return <Dashboard />;
}

function Dashboard() {
  const { profile } = useSession();
  const [vaults, setVaults] = useState<{ id: string; title: string; detail: string }[]>([]);
  const [people, setPeople] = useState<ContactRecord[] | null>(null);
  const [now, setNow] = useState(Date.now);
  const inbox = useInbox();
  const tasks = useTasks();
  const { history, error } = useActivity();
  const unread = unreadDeliveries(inbox.items, history, now);
  const pending = tasks.items.filter(i => i.actionable);
  const [contactError, setContactError] = useState("");
  const taskIds = tasks.items.map(t => t.id + t.detail).join("|");
  useEffect(() => {
    let current = true;
    void vaultRepository().then(repo => repo.read()).then(index => {
      if (current) setVaults([
        { id: "", title: "Personal", detail: (index.personal?.library.entries.length ?? 0) + " files" },
        ...index.items.filter(item => !item.state?.vault.retired).map(item => ({ id: item.id, title: item.name, detail: item.state ? item.kind + " · " + item.threshold + " approvals" : "Draft" })),
      ]);
    }).catch(() => { if (current) setContactError("Open Vaults to check the library index."); });
    void listContacts().then(list => { if (current) setPeople(list); }, () => { if (current) setContactError("Could not load contacts."); });
    const timer = window.setInterval(() => setNow(Date.now()), 5000);
    return () => { current = false; clearInterval(timer); };
  }, [taskIds, inbox.updatedAt]);
  const name = (profile.displayName || profile.label).split(" ")[0];
  const first = people?.length === 0 && !history.length && !unread.length && !pending.length && vaults.length <= 1;
  if (first) return <div className="signal-new">
    <div className="signal-hello">
      <div><strong className="wide-only">Your workspace</strong><h1>Welcome, {name}</h1></div>
      <Link to="/settings"><NavItem name="Review" />{profile.passkeyRegistered ? "Passkey ready" : "Set up a passkey"}</Link>
    </div>
    {(contactError || error || tasks.error || inbox.error) && <p role="alert">{contactError || error || tasks.error || inbox.error}</p>}
    <div className="signal-start">
      <Link to="/send" data-testid="action-share"><i><NavItem name="Send" /></i><span>Send once<small>No pairing required</small></span>›</Link>
      <Link to="/vaults"><i><NavItem name="Vaults" /></i><span>Personal vault<small>Add a file or folder</small></span>›</Link>
      <Link to="/inbox"><i><NavItem name="Inbox" /></i><span>Inbox<small>No transfers yet</small></span>›</Link>
    </div>
    <section className="signal-intro">
      <div className="signal-halo"><img src="/signal/welcome.svg" alt="" /></div>
      <div><h2>Pair your first contact</h2>
        <p>Share a private link or QR code. Compare numbers on a trusted call, then confirm on both devices.</p>
        <Link className="btn primary" to="/invite">Invite a contact</Link>
        <Link to="/pair" data-testid="pair-contact">Pair in person</Link>
      </div>
    </section>
    <Link to="/receive?claim=1" data-testid="scan-qr">Scan to receive</Link>
  </div>;
  const slides = [
    { id: "receive", label: "Scan to receive", content: <Link className="signal-slide" to="/receive?claim=1" data-testid="scan-qr">
      <img src="/signal/scanner.svg" alt="" /><span><strong>Scan to receive</strong><small>Receive a one-time transfer</small></span>›</Link> },
    ...pending.map(item => ({ id: item.id, label: item.title, content:
      <Link className="signal-slide" to={item.url}><img src="/signal/ready.svg" alt="" /><span><strong>{item.title}</strong><small>{item.detail}</small></span>›</Link> })),
  ];
  const recent = [...unread, ...history.filter(r => r.direction === "received" && !r.archived && r.status === "opened")].slice(0, 3);
  return <div className="signal-home">
    <div className="signal-hello">
      <div><h1>Welcome back, {name}</h1>
        <p aria-live="polite">{unread.length} unread {unread.length === 1 ? "file" : "files"}　·　{pending.length} pending {pending.length === 1 ? "request" : "requests"}</p></div>
      <Link className="btn primary" to="/send" data-testid="action-share">Send files</Link>
    </div>
    {(contactError || error || tasks.error || inbox.error) && <p role="alert">{contactError || error || tasks.error || inbox.error}</p>}
    <div className="signal-grid">
      <Carousel label="Receive and requests" slides={slides} />
      <section className="signal-card signal-people">
        <div><h2>Paired contacts</h2><Link to="/contacts">All contacts ›</Link></div>
        {people === null ? <p role="status">Loading contacts…</p> : people.length ? <div className="signal-faces">
          {people.slice(0, 5).map(c => <Link key={c.id} to={"/contacts?person=" + c.id} title={c.displayName}>
            <span>{initials(c.displayName)}</span>{c.displayName.split(" ")[0]}</Link>)}
        </div> : <>
          <p>Share a private invitation and compare numbers on a trusted call.</p>
          <div className="row"><Link to="/invite" className="btn primary">Invite a contact</Link>
          <Link to="/pair" data-testid="pair-contact">Pair in person</Link></div>
        </>}
      </section>
      <section className="signal-card signal-recent">
        <div><h2><span className="wide-only">Inbox</span><span className="phone-only">Unread files</span></h2><Link to="/inbox">View all ›</Link></div>
        {!unread.length && <p className="phone-only">No unread files</p>}
        {!recent.length && <p className="wide-only">No files yet</p>}
        {recent.map((row, n) => {
          const isNew = n < unread.length;
          return <Link key={row.id} className={"signal-row" + (!isNew || n >= 2 ? " wide-only" : "")} to={"/inbox?item=" + encodeURIComponent(row.id)}>
            <span className="file-icon">▤</span><span><strong>{row.peer && row.peer === profile.fingerprint
              ? "You, from another device" : people?.find(c => c.id === row.peer)?.displayName ?? (row.peer ? "Paired delivery" : "One-time transfer")}</strong>
            <small>{isNew ? "Unread" : "Opened"}</small></span><time>{new Date(row.at).toLocaleDateString()}</time></Link>;
        })}
      </section>
      <section className="signal-card wide-only">
        <div><h2>Vaults</h2><Link to="/vaults">View all ›</Link></div>
        {vaults.slice(0, 3).map(item =>
          <Link key={item.id} to={item.id ? "/vaults?id=" + encodeURIComponent(item.id) : "/vaults"} className="signal-row">
            <span className="folder-icon"/><span><strong>{item.title}</strong><small>{item.detail}</small></span>›</Link>)}
      </section>
    </div>
  </div>;
}
