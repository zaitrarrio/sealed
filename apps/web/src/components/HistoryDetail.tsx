import type { FileActivity } from "@sealed/core";
import { useState } from "react";
import { Link } from "react-router";
import { archiveDelivery, recordReceived } from "../lib/activity";
import { reopenDelivery, removeLocalCopy } from "../lib/delivery-cache";
import type { ReceivedFile } from "../lib/received";
import { ReceivedFiles } from "./ReceivedFiles";
import { errorMessage } from "./ui";

export function HistoryDetail({ entry, reply }: { entry: FileActivity; reply: boolean }) {
  const [files, setFiles] = useState<ReceivedFile[]>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [remove, confirm] = useState(false);
  const perform = async (task: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try { await task(); } catch (e) { setError(errorMessage(e)); } finally { setBusy(false); }
  };
  const archive = <button className="btn" type="button" disabled={busy}
    onClick={() => void perform(() => archiveDelivery(entry.id, !entry.archived, entry.direction))}>
    {entry.archived ? (entry.direction === "sent" ? "Move to Sent" : "Move to Inbox") : "Archive delivery"}
  </button>;
  return <>
    <p>Transfer <code>{entry.id}</code></p>
    {entry.direction === "sent" ? <>
      <p>Sent from this device. Archiving only moves this history entry. It cannot cancel a transfer.</p>
      {entry.expiresAt && ["queued", "claimed", "released", "expired"].includes(entry.status) &&
        <p>Availability deadline · {new Date(entry.expiresAt).toLocaleString()}</p>}
      <p>Queued or released transfers may still be awaiting receipt.</p>
      <div className="iq-actions">{archive}</div>
    </> : <>
      {files ? <ReceivedFiles files={files} /> : entry.files?.length ?
        <button className="btn primary" type="button" disabled={busy} onClick={() => void perform(async () => {
          const data = await reopenDelivery(entry.id);
          await recordReceived(entry.id, entry.peer);
          setFiles(data);
        })}>Open local copy</button> : <p>No local copy. Check your downloads or ask the sender to share again.</p>}
      <div className="iq-actions">
        {reply && <Link className="btn" to={"/send?contact=" + entry.peer}>Reply</Link>}
        {archive}
        {!!entry.files?.length && <button className="btn ghost" disabled={busy} type="button" onClick={() => confirm(true)}>Remove local copy</button>}
      </div>
      {remove && <div className="stack">
        <p>Delete the encrypted copy from this browser? Delivery history and exported files will remain.</p>
        <button type="button" className="btn danger" disabled={busy} onClick={() => void perform(async () => {
          await removeLocalCopy(entry.id);
          await recordReceived(entry.id, entry.peer, false, []);
          setFiles(undefined);
          confirm(false);
        })}>Confirm removal</button>
        <button type="button" className="btn" onClick={() => confirm(false)}>Cancel</button>
      </div>}
    </>}
    {error && <p role="alert">{error}</p>}
  </>;
}
