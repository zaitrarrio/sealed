/**
 * Inbox (spec §6.4.2–6.4.3): stored deliveries from pinned contacts (and copies from this identity's other
 * devices), plus live transfers received over WebRTC. Opening a delivery verifies the sender against the pinned
 * chain, unwraps with the matching prekey (deleting one-time prekeys after use), decrypts and verifies, and
 * stores the files encrypted at rest on this phone.
 */
import { activityFolder, type FileActivity, type MailboxItem, type Manifest } from "@sealed/core";
import { router, useLocalSearchParams } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { View } from "react-native";
import { DirectReceive } from "../src/components/direct-receive";
import { ReceivedFiles } from "../src/components/ReceivedFiles";
import { formatBytes } from "../src/lib/bytes";
import { getContact, listContacts } from "../src/lib/contacts-store";
import { useUnmountSignal } from "../src/lib/hooks";
import { claimArrival, dismissLive, refreshInbox, removeInboxItem, useInbox } from "../src/lib/inbox";
import { openInboxItem } from "../src/lib/paired";
import { ReceiveSink, type ReceivedFile } from "../src/lib/received";
import { session, useSession } from "../src/lib/session";
import { archiveDelivery, recordReceived, useActivity } from "../src/lib/activity";
import { useTasks } from "../src/lib/tasks";
import { listReceived } from "../src/lib/received";
import { lastPlacementId } from "../src/lib/place-share";
import { kvGet } from "../src/lib/storage";
import { B, Badge, Button, Card, Field, Notice, P, Progress, Row, Screen, Spinner, Title, errorMessage } from "../src/ui/kit";

interface Opened {
  manifest: Manifest | null;
  done: number;
  total: number;
  files?: ReceivedFile[];
  error?: string;
}

export default function Inbox() {
  const s = useSession();
  const { listen, item: selected } = useLocalSearchParams<{ listen?: string; item?: string }>();
  const inbox = useInbox();
  const [names, setNames] = useState<Record<string, string>>({});
  const [opened, setOpened] = useState<Record<string, Opened>>({});
  const [sinks] = useState(() => new Map<string, ReceiveSink>());
  const unmounted = useUnmountSignal();
  const [folder, setFolder] = useState<"inbox" | "sent" | "archive">("inbox");
  const [query, search] = useState("");
  const [peers, setPeers] = useState<Record<string, string>>({});
  const [failure, setFailure] = useState("");
  const [legacy, setLegacy] = useState<string[]>([]);
  const [placement, setPlacement] = useState<string | null>(null);
  const { history, error } = useActivity();
  const tasks = useTasks();
  const [reopened, setReopened] = useState<Record<string, ReceivedFile[]>>({});
  const matches = (text: string) => text.toLowerCase().includes(query.trim().toLowerCase());
  const report = (e: unknown) => setFailure(errorMessage(e));
  const peerName = (peer?: string) => !peer ? "One-time transfer" : peer === s.profile.fingerprint
    ? "You, from another device" : peers[peer] ?? "Former contact";
  const reply = (peer?: string) => peer && peer !== s.profile.fingerprint && peers[peer] ?
    <Button title="Reply" onPress={() => router.push({ pathname: "/send", params: { contact: peer } })} /> : null;
  const archive = (id: string, archived: boolean, direction: FileActivity["direction"] = "received") =>
    <Button title={archived ? (direction === "sent" ? "Move to Sent" : "Move to Inbox") : "Archive delivery"} onPress={() => {
      void archiveDelivery(id, !archived, direction).catch(report);
    }} />;
  useEffect(() => {
    void Promise.all([listContacts(), lastPlacementId(), kvGet<string[]>("signal-inbox-archive")]).then(([contacts, last, ids]) => {
      setPeers(Object.fromEntries(contacts.filter(c => !c.blocked).map(c => [c.id, c.displayName])));
      setPlacement(last ?? null);
      setLegacy(ids ?? []);
    }).catch(report);
  }, []);

  useEffect(() => {
    void refreshInbox();
  }, []);

  useEffect(() => {
    void (async () => {
      const out: Record<string, string> = {};
      for (const i of inbox.items) {
        if (out[i.sender_fp]) continue;
        if (i.sender_fp === s.profile.fingerprint) out[i.sender_fp] = "You, from another device";
        else out[i.sender_fp] = (await getContact(i.sender_fp))?.displayName ?? "Unknown sender";
      }
      setNames(out);
    })();
  }, [inbox.items, s.profile.fingerprint]);

  const openRef = useRef<(item: MailboxItem) => void>(() => undefined);
  useEffect(() => {
    const timers: ReturnType<typeof setTimeout>[] = [];
    for (const arrival of inbox.arrivals) {
      const item = inbox.items.find((i) => i.transfer_id === arrival.id);
      if (!item) continue;
      timers.push(
        setTimeout(() => {
          if (claimArrival(item.transfer_id)) openRef.current(item);
        }, 0),
      );
    }
    return () => {
      for (const timer of timers) clearTimeout(timer);
    };
  }, [inbox.arrivals, inbox.items]);

  const open = (item: MailboxItem) => {
    if (!s.keys || sinks.has(item.transfer_id)) return;
    if (item.expires_at * 1000 <= Date.now()) { setFailure("This delivery expired. Ask for a new copy."); return; }
    const sink = new ReceiveSink(s.keys.agreement, names[item.sender_fp]);
    sinks.set(item.transfer_id, sink);
    const sameOwner = () => session.getSnapshot().profile.fingerprint === s.profile.fingerprint &&
      session.getSnapshot().keys === s.keys && session.getSnapshot().active;
    const checkActive = () => {
      if (unmounted.aborted || !sameOwner()) throw new Error("Receive cancelled.");
    };
    let manifest: Manifest | null = null;
    setOpened((o) => ({ ...o, [item.transfer_id]: { manifest: null, done: 0, total: 0 } }));
    openInboxItem(
      item,
      sink,
      (done, total) => {
        checkActive();
        setOpened((o) => ({ ...o, [item.transfer_id]: { manifest, done, total } }));
      },
      (m) => {
        checkActive();
        manifest = m;
        setOpened((o) => ({ ...o, [item.transfer_id]: { manifest: m, done: 0, total: m.files.reduce((a, f) => a + f.size, 0) } }));
      },
    )
      .then((m) => {
        // Native files were encrypted and indexed before ACK. Changing screens
        // during ACK must not revoke those files or lose their history entry.
        if (!sameOwner()) return;
        removeInboxItem(item.transfer_id);
        if (!unmounted.aborted) setOpened((o) => ({ ...o, [item.transfer_id]: { manifest: m, done: 1, total: 1, files: [...sink.files] } }));
        void recordReceived(item.transfer_id, item.sender_fp, unmounted.aborted, sink.files.map(file => file.id)).catch(report);
      }, (e: unknown) => {
        sinks.delete(item.transfer_id);
        void sink.discard().catch(report);
        if (!unmounted.aborted) setOpened((o) => ({ ...o, [item.transfer_id]: { manifest, done: 0, total: 0, error: errorMessage(e) } }));
      });
  };
  openRef.current = open;

  return (
    <Screen>
      <Title eyebrow="Inbox">Files sent to you</Title>
      <Field label="Search Inbox" value={query} onChangeText={search} />
      <Row>
        {(["inbox", "sent", "archive"] as const).map(tab =>
          <Button small key={tab} title={tab[0]!.toUpperCase() + tab.slice(1)} tone={folder === tab ? "primary" : "default"} onPress={() => setFolder(tab)} />)}
      </Row>
      {error || failure || (s.active && tasks.error) ? <Notice tone="danger">{error || failure || tasks.error}</Notice> : null}
      {folder === "sent" && placement && <P>Last ciphertext placement · {placement}</P>}
      {folder === "archive" && legacy.filter(id => !history.some(r => r.direction === "received" && r.id === id) && matches(id)).map(id =>
        <P key={id}>Earlier delivery · {id}</P>)}
      {folder === "inbox" && tasks.items.filter(task => matches(task.title + task.detail)).map(task =>
        <Card key={task.id}><P>{task.detail}</P><Button title={task.title} onPress={() => router.push(task.url as never)} /></Card>)}
      {history.filter(entry => folder === activityFolder(entry))
        .filter(entry => matches([entry.direction, entry.id, entry.status, peerName(entry.peer)].join(" ")))
        .filter(entry => folder !== "inbox" || (!opened[entry.id] && !inbox.live.some(l => l.id === entry.id)))
        .sort((a,b) => Number(b.id === selected) - Number(a.id === selected))
        .map(entry => <Card key={entry.direction + entry.id}>
          <B>{peerName(entry.peer)}</B>
          <P>{entry.direction === "sent" ? "Sent" : "Received"} · {entry.status} · {new Date(entry.at).toLocaleString()}</P>
          {entry.direction === "received" && <>
            {reopened[entry.id] ? <ReceivedFiles files={reopened[entry.id]!}/> :
              <Button title="Open local copy" onPress={() => {
                void listReceived().then(async list => {
                  const files = list.filter(f => entry.files?.includes(f.id));
                  if (!files.length) throw new Error("No local copy. Check Received files or ask the sender to share again.");
                  await recordReceived(entry.id, entry.peer);
                  setReopened(current => ({ ...current, [entry.id]: files }));
                }).catch(report);
              }} />}
            {reply(entry.peer)}
          </>}
          {entry.direction === "sent" && <>
            {entry.expiresAt && ["queued", "claimed", "released", "expired"].includes(entry.status) &&
              <P>Availability deadline · {new Date(entry.expiresAt).toLocaleString()}</P>}
            <P tone="subtle">Archiving only moves this history entry. It cannot cancel a transfer.</P>
          </>}
          {archive(entry.id, !!entry.archived, entry.direction)}
        </Card>)}
      {folder === "inbox" && !history.length && !inbox.items.length && !tasks.items.length && !inbox.live.length && !inbox.loading && <P>No deliveries yet.</P>}
      {folder !== "inbox" ? null : <>
      <DirectReceive autoStart={listen === "1"} />
      {inbox.error && !/fetch|network|Failed to fetch/i.test(inbox.error) ? <Notice tone="danger">{`Could not load saved deliveries: ${inbox.error}`}</Notice> : null}
      <Row between>
        <P tone="subtle">{s.presence?.status === "open" ? "Connected — new deliveries appear here automatically." : "No server. Point the camera at their screen and the file shows up here."}</P>
        {s.presence?.status === "open" ? <Button small title={inbox.loading ? "Refreshing…" : "Refresh"} onPress={() => void refreshInbox()} disabled={inbox.loading} /> : null}
      </Row>

      {inbox.live.filter(l => matches(l.senderLabel) && !history.some(r => r.direction === "received" && r.id === l.id && r.archived)).map((l) => (
        <Card key={l.id}>
          <Row between>
            <B>{`Direct from ${l.senderLabel}`}</B>
            <Badge>{l.status === "done" ? "received" : l.status === "failed" ? "interrupted" : "live"}</Badge>
          </Row>
          {l.status === "failed" ? <Notice tone="danger">{`The direct connection ended: ${l.error}. If the sender's app switched to stored delivery, the files appear below.`}</Notice> : null}
          {l.status === "connecting" || l.status === "receiving" ? <Progress fraction={l.totalBytes ? l.bytesDone / l.totalBytes : 0} label={l.status === "connecting" ? "Connecting" : "Receiving directly"} /> : null}
          {l.status === "done" && inbox.liveFiles[l.id] ? <ReceivedFiles files={inbox.liveFiles[l.id]!} /> : null}
          {l.status === "done" && <>
            {reply(l.fromFp)}{archive(l.id, false)}
            <Button title="Mark read" onPress={() => void recordReceived(l.id, l.fromFp).catch(report)} />
          </>}
          {l.status === "done" || l.status === "failed" ? <Button small tone="ghost" title="Dismiss" onPress={() => dismissLive(l.id)} /> : null}
        </Card>
      ))}

      {inbox.items.filter(i => matches(names[i.sender_fp] ?? "") && !history.some(r => r.direction === "received" && r.id === i.transfer_id))
        .sort((a,b) => Number(b.transfer_id === selected) - Number(a.transfer_id === selected)).map((item) => {
        const o = opened[item.transfer_id];
        return (
          <Card key={item.transfer_id}>
            <B>{`From ${names[item.sender_fp] ?? "…"}`}</B>
            <P tone="subtle">
              {new Date(item.created_at * 1000).toLocaleString()} · expires {new Date(item.expires_at * 1000).toLocaleDateString()}
            </P>
            {!o && !inbox.arrivals.some((a) => a.id === item.transfer_id) ? <Button title="Open" tone="primary" onPress={() => open(item)} testID="open-inbox-item" /> : null}
            {!o && inbox.arrivals.some((a) => a.id === item.transfer_id) ? <Progress fraction={0} label="Opening" /> : null}
            {o && !o.files && !o.error ? <Progress fraction={o.total ? o.done / o.total : 0} label={o.manifest ? `${o.manifest.files.length} files · ${formatBytes(o.total)}` : "Verifying sender and unwrapping"} /> : null}
            {o?.error ? <><Notice tone="danger">{o.error}</Notice><Button title="Retry" onPress={() => open(item)} /></> : null}
          </Card>
        );
      })}

      {Object.entries(opened)
        .filter(([id, o]) => o.files && !inbox.items.some((i) => i.transfer_id === id) && !history.some(r => r.direction === "received" && r.id === id && r.archived) && matches(o.files.map(f => f.path).join(" ")))
        .map(([id, o]) => (
          <Card key={id}>
            <Row between>
              <B>{o.manifest?.sender?.label ? `From ${o.manifest.sender.label}` : "Received"}</B>
              <Badge tone="ok">verified</Badge>
            </Row>
            <ReceivedFiles files={o.files!} />
            {reply(history.find(r => r.id === id && r.direction === "received")?.peer)}
            {history.some(r => r.id === id && r.direction === "received") && archive(id, false)}
          </Card>
        ))}

      {inbox.loading && inbox.items.length === 0 && s.presence?.status === "open" ? <Spinner label="Loading…" /> : null}
      </>}
      <View />
    </Screen>
  );
}
