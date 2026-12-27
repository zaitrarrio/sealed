/**
 * Send to a paired contact (spec §3.5, §6.4). Refreshes and verifies the contact's chain first (a fork blocks
 * sending). If a device of the contact is online, the transfer runs live over WebRTC; after 15 s without
 * progress or on failure it switches to stored delivery through the mailbox without user action.
 */
import { useEffect, useRef, useState } from "react";
import { Link, Navigate, useParams } from "react-router";
import { FilePicker } from "../components/FilePicker";
import { Notice, PageTitle, Progress, errorMessage } from "../components/ui";
import { getContact, type ContactRecord } from "../lib/contacts-store";
import { toEnvelopeInputs } from "../lib/files";
import { ContactBlocked, sendToPairedContact, type SendProgress } from "../lib/paired";
import { selectionSource, useSelection } from "../lib/selection";
import { useSession } from "../lib/session";

export function SendToContactPage() {
  const s = useSession();
  const { fp = "" } = useParams();
  const [contact, setContact] = useState<ContactRecord | null | undefined>(undefined);
  const [files, setFiles] = useSelection();
  const [progress, setProgress] = useState<SendProgress | null>(null);
  const [notes, setNotes] = useState<string[]>([]);
  const [result, setResult] = useState<{ route: "live" | "stored" } | null>(null);
  const [error, setError] = useState<{ message: string; blocked: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [delivery, setDelivery] = useState<"auto" | "inbox">("auto");
  const abort = useRef<AbortController | null>(null);

  useEffect(() => {
    void getContact(fp).then((c) => setContact(c ?? null));
  }, [fp]);

  if (!s.profile.fingerprint) return <Navigate to="/welcome" replace />;
  if (contact === null) return <Navigate to="/contacts" replace />;
  if (contact === undefined) return null;

  const online = s.presence?.online.get(fp) ?? 0;

  const detail = delivery === "inbox"
    ? "Queue encrypted files on each active device for up to 30 days."
    : online > 0 ? "Connect to one device. Use Inbox if interrupted or over 64 MiB."
    : "Offline. Live will use Inbox unless a device connects.";
  return (
    <div className="stack-lg">
      <PageTitle eyebrow="Send to contact">To {contact.displayName}</PageTitle>
      {contact.blocked && <Notice tone="danger">{contact.blocked.reason}</Notice>}
      {!result && !contact.blocked && online > 0 && (
        <Link to={`/contacts/${fp}/call`} className="btn ghost" data-testid="open-call">
          Call instead
        </Link>
      )}
      {!result && <FilePicker files={files} onChange={setFiles} disabled={busy} />}
      {!result && !contact.blocked && (
        <>
          <fieldset className="stack" disabled={busy}>
            <legend>Delivery</legend>
            <label><input type="radio" name="delivery" checked={delivery === "auto"} onChange={() => setDelivery("auto")} /> Live</label>
            <label><input type="radio" name="delivery" checked={delivery === "inbox"} onChange={() => setDelivery("inbox")} /> Inbox</label>
            <p className="subtle">{detail}</p>
          </fieldset>
          <button
            type="button"
            className="btn primary block"
            disabled={busy || files.length === 0 || !s.active}
            data-testid="send-contact"
            onClick={() => {
              const ctl = abort.current = new AbortController();
              setBusy(true);
              setError(null);
              setNotes([]);
              const picked = files;
              sendToPairedContact(fp, () => toEnvelopeInputs(picked), {
                delivery,
                signal: ctl.signal,
                source: selectionSource(picked),
                onProgress: (p) => {
                  setProgress(p);
                  if (p.note) setNotes((n) => [...n, p.note!]);
                },
              })
                .then((r) => {
                  setResult({ route: r.route });
                  setFiles([]);
                })
                .catch((e: unknown) => setError({ message: errorMessage(e), blocked: e instanceof ContactBlocked }))
                .finally(() => setBusy(false));
            }}
          >
            {busy ? "Sending…" : "Send"}
          </button>
        </>
      )}
      {busy && <button type="button" className="btn ghost" onClick={() => abort.current?.abort()}>Cancel transfer</button>}
      {progress && !result && (
        <Progress
          fraction={progress.total ? progress.bytes / progress.total : 0}
          label={progress.phase === "connecting" ? "Connecting directly…" : progress.route === "live" ? "Sending directly" : "Encrypting and uploading to their inbox"}
        />
      )}
      {notes.map((n, i) => (
        <Notice key={i}>{n}</Notice>
      ))}
      {error && <Notice tone="danger">{error.message}</Notice>}
      {result && (
        <div className="stack" data-testid="send-contact-done">
          <Notice tone="ok">
            {result.route === "live" ? `Delivered directly to ${contact.displayName}'s device.` : `Queued in ${contact.displayName}'s inbox for up to 30 days.`}
          </Notice>
          <div className="row">
            <button type="button" className="btn" onClick={() => setResult(null)}>
              Send more
            </button>
            <Link to="/contacts" className="btn ghost">
              Contacts
            </Link>
          </div>
        </div>
      )}
    </div>
  );
}
