/** Stored contact deliveries and live transfers. Open broadcasts are a separate, explicit listener. */
import { activityFolder, type FileActivity, type MailboxItem, type Manifest } from "@sealed/core";
import { stagedReceive } from "@sealed/core/signal/receive-commit";
import { useEffect, useRef, useState } from "react";
import { Link, useLocation } from "react-router";
import { DirectReceive } from "../components/direct-receive";
import { InboxFacts, InboxSteps, InboxView, type InboxRow } from "../components/InboxView";
import { ReceivedFiles } from "../components/ReceivedFiles";
import { Notice, Progress, Spinner, errorMessage } from "../components/ui";
import { formatBytes } from "../lib/bytes";
import { getContact } from "../lib/contacts-store";
import { claimArrival, dismissLive, refreshInbox, removeInboxItem, useInbox } from "../lib/inbox";
import type { IncomingLive } from "../lib/live";
import { openInboxItem } from "../lib/paired";
import { ReceiveSink, type ReceivedFile } from "../lib/received";
import { session, useSession } from "../lib/session";
import { lastPlacementId } from "../lib/place-share";
import { kvGet } from "../lib/idb";
import { listContacts } from "../lib/contacts-store";
import { useTasks } from "../lib/tasks";
import { useActivity, archiveDelivery, recordReceived } from "../lib/activity";
import { persistDelivery } from "../lib/delivery-cache";
import { HistoryDetail } from "../components/HistoryDetail";

interface Opened {
  item: MailboxItem;
  manifest: Manifest | null;
  done: number;
  total: number;
  files?: ReceivedFile[];
  error?: string;
}
type Delivery = InboxRow & { needsAction: boolean } & (
  | { kind: "history"; entry: FileActivity }
  | { kind: "task"; url: string }
  | { kind: "live"; live: IncomingLive }
  | { kind: "stored"; item: MailboxItem; opened?: Opened; expired: boolean }
);
const timestamp = (seconds: number) => new Date(seconds * 1000).toLocaleString();
const fileLabel = (files: ReceivedFile[]) => files.length === 1 ? files[0]!.path : files.length + " files";

function LiveDetail({ live, files }: { live: IncomingLive; files?: ReceivedFile[] }) {
  return <>
    <InboxFacts rows={[
      ["Channel", "Direct device connection"],
      ["Sender fingerprint", live.fromFp],
      ["Received", formatBytes(live.bytesDone)],
    ]}/>
    {live.status === "failed" && <Notice tone="danger">The direct connection ended. {live.error} Check Stored for a fallback delivery.</Notice>}
    {(live.status === "connecting" || live.status === "receiving") &&
      <Progress fraction={live.totalBytes ? live.bytesDone / live.totalBytes : 0}
        label={live.status === "connecting" ? "Connecting" : "Receiving directly"} />}
    {live.status === "done" && files && <ReceivedFiles files={files}/>}
    {(live.status === "done" || live.status === "failed") &&
      <div className="iq-actions"><button type="button" className="btn ghost" onClick={() => dismissLive(live.id)}>Dismiss</button></div>}
  </>;
}

export function InboxPage() {
  const s = useSession();
  const location = useLocation();
  const listenNow = Boolean((location.state as { listen?: boolean } | null)?.listen) || new URLSearchParams(location.search).get("listen") === "1";
  const inbox = useInbox();
  const [names, setNames] = useState<Record<string, string>>({});
  const [opened, setOpened] = useState<Record<string, Opened>>({});
  const [sinks] = useState(() => new Map<string, ReturnType<typeof stagedReceive>>());
  const [now, setNow] = useState(Date.now);
  const [folder, setFolder] = useState<"inbox" | "sent" | "archive">("inbox");
  const { history, error } = useActivity();
  const tasks = useTasks();
  const [message, setMessage] = useState("");
  const [query, search] = useState("");
  const [legacy, setLegacy] = useState<string[]>([]);
  const [placement, setPlacement] = useState<string | null>(null);
  const [contacts, setContacts] = useState<Record<string, string>>({});
  const selected = new URLSearchParams(location.search).get("item");
  const canReply = (peer?: string) => !!peer && peer !== s.profile.fingerprint && !!contacts[peer];
  useEffect(() => {
    void refreshInbox();
    void Promise.all([listContacts(), lastPlacementId(), kvGet<string[]>("signal-inbox-archive")])
      .then(([peers, last, archive]) => {
        setContacts(Object.fromEntries(peers.filter(p => !p.blocked).map(p => [p.id, p.displayName])));
        setPlacement(last ?? null);
        setLegacy(archive ?? []);
      }).catch(e => setMessage(errorMessage(e)));
    const timer = window.setInterval(() => setNow(Date.now()), 5000);
    return () => {
      clearInterval(timer);
      for (const job of sinks.values()) job.detach();
      sinks.clear();
    };
  }, [sinks]);

  useEffect(() => {
    let stale = false;
    void (async () => {
      const out: Record<string, string> = {};
      for (const i of inbox.items) {
        if (stale) return;
        if (out[i.sender_fp]) continue;
        if (i.sender_fp === s.profile.fingerprint) out[i.sender_fp] = "You, from another device";
        else out[i.sender_fp] = (await getContact(i.sender_fp))?.displayName ?? "Unknown sender";
      }
      if (!stale) setNames(out);
    })();
    return () => { stale = true; };
  }, [inbox.items, s.profile.fingerprint]);

  const openRef = useRef<(item: MailboxItem) => void>(() => undefined);
  useEffect(() => {
    const timers: ReturnType<typeof setTimeout>[] = [];
    for (const arrival of inbox.arrivals) {
      const item = inbox.items.find((i) => i.transfer_id === arrival.id);
      if (item) timers.push(setTimeout(() => {
        if (claimArrival(item.transfer_id)) openRef.current(item);
      }, 0));
    }
    return () => { for (const timer of timers) clearTimeout(timer); };
  }, [inbox.arrivals, inbox.items]);

  const open = (item: MailboxItem) => {
    const id = item.transfer_id;
    if (sinks.has(id) || !inbox.items.includes(item)) return;
    if (item.expires_at * 1000 <= Date.now()) { setNow(Date.now()); return; }
    const sink = new ReceiveSink();
    const job = stagedReceive(sink);
    sinks.set(id, job);
    const sameOwner = () => session.getSnapshot().profile.fingerprint === s.profile.fingerprint &&
      session.getSnapshot().keys === s.keys && session.getSnapshot().active;
    let manifest: Manifest | null = null;
    function update(done: number, total: number, extra?: Partial<Opened>) {
      if (job.attached) setOpened(o => ({ ...o, [id]: { item, manifest, done, total, ...extra } }));
    }
    update(0, 0);
    function progress(done: number, total: number) {
      // Until verification completes it is safe to abort, leaving the mailbox intact.
      job.assertAttached();
      if (!sameOwner()) throw new Error("Device changed.");
      update(done, total);
    }
    openInboxItem(item, sink, progress, m => {
      manifest = m;
      progress(0, m.files.reduce((a, f) => a + f.size, 0));
    }).then(async m => {
      // The relay may already have deleted its copy. Finish retention even if
      // navigation occurred while the acknowledgment was in flight.
      if (!sameOwner()) return;
      const files = [...sink.files];
      update(1, 1, { manifest: m, files });
      removeInboxItem(id);
      try {
        const cached = await persistDelivery(id, files, item.sender_fp, !job.attached);
        if (job.attached && !cached) setMessage("Save these files before leaving. Local history keeps copies up to 8 MiB and 99 files per transfer.");
      } catch {
        if (job.attached) setMessage("Could not retain a local copy. Save the files before leaving.");
      }
    }, (e: unknown) => {
      update(0, 0, { error: errorMessage(e) });
      if (sinks.get(id) === job) sinks.delete(id);
      job.detach();
    }).finally(job.finish);
  };
  openRef.current = open;

  const archive = (id: string) => void archiveDelivery(id, true).catch(e => setMessage(errorMessage(e)));
  const stored = inbox.items.filter(i => !history.some(r => r.id === i.transfer_id && r.direction === "received"));
  for (const entry of Object.values(opened)) {
    if (!entry.error && !stored.some(item => item.transfer_id === entry.item.transfer_id)) stored.unshift(entry.item);
  }
  const rows: Delivery[] = stored.map(item => {
    const result = opened[item.transfer_id];
    const files = result?.files;
    const expired = !files && item.expires_at * 1000 <= now;
    const busy = (result && !result.error && !files) || inbox.arrivals.some(a => a.id === item.transfer_id);
    const sender = names[item.sender_fp] ?? result?.manifest?.sender?.label ?? "Paired delivery";
    return {
      kind: "stored", key: "stored:" + item.transfer_id, item, opened: result, expired, at: item.created_at * 1000,
      title: files ? fileLabel(files) : "From " + sender,
      context: files ? "From " + sender + " · Stored delivery" : "Stored delivery · " + timestamp(item.created_at),
      status: files ? "Verified" : expired ? "Expired" : result?.error ? "Interrupted" : busy ? "Opening" : "Needs action",
      tone: files ? "ready" : expired || result?.error ? "blocked" : busy ? "quiet" : "attention",
      needsAction: !files && !expired && !busy, testId: files ? "inbox-opened" : "inbox-item",
    };
  });
  for (const live of inbox.live) {
    const files = inbox.liveFiles[live.id];
    rows.push({
      kind: "live", key: "live:" + live.id, live, title: files ? fileLabel(files) : "Direct from " + live.senderLabel,
      context: "From " + live.senderLabel + " · Live connection", testId: "live-item",
      tone: live.status === "failed" ? "blocked" : "ready", needsAction: live.status === "failed",
      status: live.status === "done" ? "Files received" : live.status === "failed" ? "Interrupted" : "Live",
    });
  }
  const listener = <section className="iq-listener">
    <div><h2>Receive an open broadcast</h2><p className="subtle">Anyone who sees the stream can receive it. For a private handoff, choose Only this phone.</p></div>
    <DirectReceive autoStart={listenNow}/>
  </section>;

  const displayed = folder === "inbox" ? rows.filter(row => !history.some(r => r.archived && r.direction === "received" &&
      (row.kind === "stored" ? row.item.transfer_id === r.id : row.kind === "live" && row.live.id === r.id))) : [];
  if (folder === "inbox") for (const task of tasks.items) displayed.push({
    key: task.id, title: task.title, context: task.detail, status: task.actionable ? "Review" : "Activity",
    tone: task.actionable ? "attention" : "quiet", kind: "task", url: task.url, needsAction: task.actionable,
  });
  for (const entry of history) {
    if (folder !== activityFolder(entry)) continue;
    if (folder === "inbox" && rows.some(r => r.key === "stored:" + entry.id || r.key === "live:" + entry.id)) continue;
    const peer = !entry.peer ? "One-time transfer" : entry.peer === s.profile.fingerprint
      ? "You, from another device" : contacts[entry.peer] ?? "Former contact";
    displayed.push({ key: "history:" + entry.direction + ":" + entry.id, title: peer, context: (entry.direction === "sent" ? "Sent" : "Received") + " · " + timestamp(entry.at / 1000),
      status: entry.status, at: entry.at, tone: entry.status === "failed" ? "blocked" : "quiet",
      kind: "history", entry, needsAction: entry.status === "unread", testId: "delivery-history" });
  }
  const matches = displayed.filter(row => [row.title, row.context, row.status, row.key].some(value =>
    value.toLowerCase().includes(query.trim().toLowerCase())));
  if (selected) matches.sort((a,b) => Number(b.key.endsWith(":" + selected)) - Number(a.key.endsWith(":" + selected)));
  return <>
    <div className="row">
      {(["inbox", "sent", "archive"] as const).map(tab => <button className="btn" type="button" key={tab}
        aria-pressed={folder === tab} onClick={() => setFolder(tab)}>{tab[0]!.toUpperCase() + tab.slice(1)}</button>)}
      <input className="signal-search" type="search" aria-label="Search Inbox" placeholder="Search Inbox" value={query} onChange={e => search(e.target.value)} />
    </div>
    {(message || error || (s.active && tasks.error)) && <p role="alert">{message || error || tasks.error}</p>}
    {folder === "sent" && placement && <p>Last ciphertext placement · {placement}</p>}
    {folder === "archive" && legacy.filter(id => !history.some(r => r.direction === "received" && r.id === id) && id.includes(query)).map(id =>
      <p key={id}>Earlier delivery · {id}</p>)}
    <InboxView<Delivery> key={folder} description={<>Live and stored deliveries to this device. <a href="/enterprise/inbox">Vault requests and receipts</a></>} items={matches}
    filters={[
      { label: "Needs action", matches: row => row.needsAction },
      { label: "Stored", matches: row => row.kind === "stored" },
      { label: "Live", matches: row => row.kind === "live" },
    ]}
    tools={<>
      <div className="iq-tools">
        <span>{s.presence?.status === "open" ? "Connected — new deliveries appear here automatically." :
          s.active ? "Offline. Saved deliveries refresh when you reconnect." : "Receive without an account or set up this device to pair."}</span>
        {s.active ? <button type="button" className="btn small" onClick={() => void refreshInbox()} disabled={inbox.loading}>
          {inbox.loading ? "Refreshing…" : "Refresh"}
        </button> : <Link className="btn small" to="/welcome">Set up this device</Link>}
      </div>
      {inbox.error && s.active && <Notice tone="danger">Could not refresh deliveries. {inbox.error}</Notice>}
      {listenNow && folder === "inbox" && listener}
    </>}
    empty={query || folder !== "inbox" ? <p>No matching activity</p> : inbox.loading && s.active ? <Spinner label="Loading…"/> : <>
      <h2>No deliveries yet</h2>
      <p>Start a private handoff or scan an invitation from the sender.</p>
      <div className="iq-actions"><Link className="btn primary" to="/offline/receive">Receive a file</Link>
        <Link className="btn" to="/receive">Scan a code</Link></div>
    </>}
    detail={(row, follow) => {
      if (row.kind === "task") return <Link className="btn primary" to={row.url}>{row.title}</Link>;
      if (row.kind === "history") return <HistoryDetail entry={row.entry} reply={canReply(row.entry.peer)} />;
      if (row.kind === "live") return <>
        <LiveDetail live={row.live} files={inbox.liveFiles[row.live.id]}/>
        {row.live.status === "done" && <div className="iq-actions">
          <button className="btn" onClick={() => void recordReceived(row.live.id, row.live.fromFp).catch(e => setMessage(errorMessage(e)))}>Mark read</button>
          {canReply(row.live.fromFp) && <Link className="btn" to={"/send?contact=" + row.live.fromFp}>Reply</Link>}
          <button className="btn" onClick={() => archive(row.live.id)}>Archive delivery</button>
        </div>}
      </>;
      const { item, opened: result, expired } = row;
      return <>
        <InboxFacts rows={[
          ["Sender fingerprint", item.sender_fp],
          ["Sender device", item.sender_device],
          [result?.files ? "Mailbox expiry" : "Expires", timestamp(item.expires_at)],
        ]}/>
        {result?.files ? <><ReceivedFiles files={result.files}/>
          <div className="iq-actions">
            {canReply(item.sender_fp) && <Link className="btn" to={"/send?contact=" + item.sender_fp}>Reply</Link>}
            <button className="btn" disabled={!history.some(r => r.direction === "received" && r.id === item.transfer_id)}
              onClick={() => archive(item.transfer_id)}>Archive delivery</button>
          </div></> :
          expired ? <Notice tone="danger">The delivery expired. Ask the sender to send a fresh copy.</Notice> :
          (result && !result.error) || inbox.arrivals.some(a => a.id === item.transfer_id) ?
            <Progress fraction={result?.total ? result.done / result.total : 0}
              label={result?.manifest ? result.manifest.files.length + " files · " + formatBytes(result.total) : "Verifying sender and unwrapping"}/> :
            <>
              {result?.error && <Notice tone="danger">{result.error} If retry fails, ask for a fresh delivery.</Notice>}
              <div className="iq-actions"><button type="button" className="btn primary" onClick={() => { follow(); open(item); }} data-testid="open-inbox-item">
                {result?.error ? "Retry delivery" : "Verify and open"}
              </button></div>
            </>}
        <InboxSteps steps={[
          ["Mailbox", result?.files ? "Received" : expired ? "Expired" : "Stored"],
          ["Verification", result?.files ? "Passed" : result?.error ? "Interrupted" : result ? "In progress" : "Pending"],
          ["Files", result?.files ? "Ready to save" : "Unavailable"],
        ]}/>
      </>;
    }}>
    {!listenNow && folder === "inbox" && listener}
  </InboxView>
  </>;
}
