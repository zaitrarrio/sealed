/** Stored contact deliveries and live transfers. Open broadcasts are a separate, explicit listener. */
import type { MailboxItem, Manifest } from "@sealed/core";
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
import { useSession } from "../lib/session";
import { lastPlacementId } from "../lib/place-share";
import { listInvitations } from "../lib/hybrid-store";
import { kvGet, kvSet } from "../lib/idb";

interface Opened {
  item: MailboxItem;
  manifest: Manifest | null;
  done: number;
  total: number;
  files?: ReceivedFile[];
  error?: string;
}
type Delivery = InboxRow & { needsAction: boolean } & (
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
  const [sinks] = useState(() => new Map<string, ReceiveSink>());
  const [now, setNow] = useState(Date.now);
  const [folder, setFolder] = useState<"inbox" | "sent" | "archive">("inbox");
  const [sent, setSent] = useState<string[]>([]);
  const [archived, setArchived] = useState<string[]>([]);
  useEffect(() => {
    void refreshInbox();
    void Promise.all([listInvitations(), lastPlacementId(), kvGet<string[]>("signal-inbox-archive")]).then(([invites, placement, archive]) => {
      setSent([
        ...invites.map((i) => `Invitation ${i.record.toAddress ?? i.id}`),
        ...(placement ? [`Placed ciphertext ${placement}`] : []),
      ]);
      setArchived(archive ?? []);
    });
    const timer = window.setInterval(() => setNow(Date.now()), 5000);
    return () => {
      clearInterval(timer);
      for (const sink of sinks.values()) void sink.discard();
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
    sinks.set(id, sink);
    let manifest: Manifest | null = null;
    function update(done: number, total: number, extra?: Partial<Opened>) {
      if (sinks.get(id) === sink) setOpened(o => ({ ...o, [id]: { item, manifest, done, total, ...extra } }));
    }
    update(0, 0);
    openInboxItem(item, sink, update, m => {
      manifest = m;
      update(0, m.files.reduce((a, f) => a + f.size, 0));
    }).then(m => {
      if (sinks.get(id) !== sink) { void sink.discard(); return; }
      update(1, 1, { manifest: m, files: [...sink.files] });
      removeInboxItem(id);
      void kvGet<string[]>("signal-inbox-archive").then(async (cur) => {
        const next = [...new Set([...(cur ?? []), id])];
        await kvSet("signal-inbox-archive", next);
        setArchived(next);
      });
    }).catch((e: unknown) => {
      update(0, 0, { error: errorMessage(e) });
      sinks.delete(id);
      void sink.discard();
    });
  };
  openRef.current = open;

  const stored = [...inbox.items];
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

  if (folder !== "inbox") {
    const items = folder === "sent" ? sent : archived;
    return <div className="stack-lg">
      <div className="row">
        <button className="btn" type="button" onClick={() => setFolder("inbox")}>Inbox</button>
        <button className="btn" type="button" onClick={() => setFolder("sent")}>Sent</button>
        <button className="btn" type="button" onClick={() => setFolder("archive")}>Archive</button>
      </div>
      <h1>{folder === "sent" ? "Sent" : "Archive"}</h1>
      {items.length === 0 ? <p>{folder === "sent" ? "No invitations or placements from this device yet." : "Opened deliveries appear here."}</p> : <ul>{items.map((item) => <li key={item}>{item}</li>)}</ul>}
    </div>;
  }

  return <>
    <div className="row">
      <button className="btn" type="button" onClick={() => setFolder("inbox")}>Inbox</button>
      <button className="btn" type="button" onClick={() => setFolder("sent")}>Sent</button>
      <button className="btn" type="button" onClick={() => setFolder("archive")}>Archive</button>
    </div>
    <InboxView<Delivery> description={<>Live and stored deliveries to this device. <a href="/enterprise/inbox">Vault requests and receipts</a></>} items={rows}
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
      {listenNow && listener}
    </>}
    empty={inbox.loading && s.active ? <Spinner label="Loading…"/> : <>
      <h2>No deliveries yet</h2>
      <p>Start a private handoff or scan an invitation from the sender.</p>
      <div className="iq-actions"><Link className="btn primary" to="/offline/receive">Receive a file</Link>
        <Link className="btn" to="/receive">Scan a code</Link></div>
    </>}
    detail={(row, follow) => {
      if (row.kind === "live") return <LiveDetail live={row.live} files={inbox.liveFiles[row.live.id]}/>;
      const { item, opened: result, expired } = row;
      return <>
        <InboxFacts rows={[
          ["Sender fingerprint", item.sender_fp],
          ["Sender device", item.sender_device],
          [result?.files ? "Mailbox expiry" : "Expires", timestamp(item.expires_at)],
        ]}/>
        {result?.files ? <ReceivedFiles files={result.files}/> :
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
    {!listenNow && listener}
  </InboxView>
  </>;
}
