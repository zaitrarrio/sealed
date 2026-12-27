import { useLayoutEffect, useState } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router";
import { toDataURL } from "qrcode";
import { QrCode } from "../components/QrCode";
import { Scanner } from "../components/Scanner";
import { CheckCode, Notice, PageTitle, Spinner, errorMessage } from "../components/ui";
import { useInvitation, usePairingInbox, usePairingWorkspace } from "../lib/pairing-inbox";
import { loadOrCreateHybridDevice } from "../lib/hybrid-store";
import { useSession } from "../lib/session";

export function InvitePage() {
  const { invitationId } = useParams();
  const { pathname, hash, key } = useLocation();
  useLayoutEffect(() => {
    if (invitationId && hash) history.replaceState(history.state, "", pathname);
  }, [invitationId, hash, pathname]);
  return (
    <div className="workspace-split pairing">
      <section className="workspace-panel stack">
        <PageTitle eyebrow="Contacts">{invitationId ? "Pairing invitation" : "Invite to pair"}</PageTitle>
        <p className="muted">Pair once to send files from anywhere. A single-use link lets both people compare digits before saving a contact. It never releases files or opens a vault.</p>
        <Link to="/contacts">Back to contacts</Link>
        <Link to="/pair">Pair in person</Link>
      </section>
      <section className="workspace-panel stack-lg">
        {invitationId
          ? <Review key={key} id={invitationId} code={hash ? window.location.origin + pathname + hash : null} />
          : <Create />}
      </section>
    </div>
  );
}

function Create() {
  const s = useSession();
  const pair = usePairingWorkspace();
  const inbox = usePairingInbox();
  const navigate = useNavigate();
  const [address, setAddress] = useState("");
  const [mine, setMine] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");

  async function run(task: () => Promise<void>) {
    setBusy(true);
    setError("");
    setStatus("");
    try { await task(); } catch (e) { setError(errorMessage(e)); }
    finally { setBusy(false); }
  }
  async function capture(link: string) {
    if (!pair) throw new Error("Unlock this browser first.");
    navigate("/i/" + await pair.capture(link));
    return null;
  }
  async function loadImage(file: File) {
    if (file.size > 8 * 1024 * 1024) throw new Error("Choose a QR image up to 8 MiB.");
    const image = await createImageBitmap(file);
    try {
      const scale = Math.min(1, 1600 / Math.max(image.width, image.height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.ceil(image.width * scale);
      canvas.height = Math.ceil(image.height * scale);
      const context = canvas.getContext("2d");
      if (!context) throw new Error("This browser cannot read QR images. Paste the invitation link.");
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      const { default: decode } = await import("jsqr");
      const { data, width, height } = context.getImageData(0, 0, canvas.width, canvas.height);
      const qr = decode(data, width, height);
      if (!qr) throw new Error("No QR code found. Try a clearer image or paste the link.");
      await capture(qr.data);
    } finally { image.close(); }
  }
  async function discover(discoverable: boolean) {
    const device = await loadOrCreateHybridDevice();
    await s.client.registerDirectory(mine, discoverable, device.public);
    setStatus(discoverable ? "Your address is discoverable by exact match." : "Your address is hidden.");
  }
  return (
    <>
      <h2>Share a pairing invitation</h2>
      {error && <Notice tone="danger">{error}</Notice>}
      {s.active ? (
        <form className="stack" onSubmit={(e) => {
          e.preventDefault();
          if (pair) void run(async () => { navigate("/i/" + await pair.create(address)); });
        }}>
          <label className="field">Recipient’s Sealed address (optional)
            <input value={address} onChange={(e) => setAddress(e.target.value)} placeholder="@address" autoComplete="off" />
            <span className="hint">Leave blank to share privately by link or QR. A discoverable address restricts who can accept.</span>
          </label>
          <button className="btn primary" type="submit" disabled={busy || !pair} data-testid="create-invitation">Create invitation</button>
        </form>
      ) : <Link className="btn primary" to="/welcome" state={{ afterSetup: "/invite" }}>Set up to invite someone</Link>}
      <details>
        <summary>Open an invitation</summary>
        <div className="stack">
          <Scanner label="Scan a pairing invitation" autoStart={false} onCode={capture} />
          <label className="field">Choose QR image
            <input type="file" accept="image/png,image/jpeg,image/webp" onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) void run(() => loadImage(file));
            }} />
          </label>
        </div>
      </details>
      {s.active && <details>
        <summary>My opt-in address</summary>
        <div className="stack">
          <p>Register only your own address. People who know it can find your public device and identity.</p>
          <label className="field">My address<input value={mine} onChange={(e) => setMine(e.target.value)} placeholder="@yourname" /></label>
          <div className="row">
            <button className="btn" disabled={busy || !mine.trim()} onClick={() => void run(() => discover(true))}>Make discoverable</button>
            <button className="btn" disabled={busy || !mine.trim()} onClick={() => void run(() => discover(false))}>Hide address</button>
          </div>
          <span role="status">{status}</span>
        </div>
      </details>}
      {inbox.error && <Notice tone="danger">{inbox.error}</Notice>}
      {inbox.items.length > 0 && <div className="stack"><h2>Invitations</h2>{inbox.items.map((i) => (
        <Link key={i.id} to={"/i/" + i.id}>{i.title} · {i.detail}</Link>
      ))}</div>}
    </>
  );
}

function Review({ id, code }: { id: string; code: string | null }) {
  const s = useSession();
  const navigate = useNavigate();
  const { pair, view, busy, error, run, act, refresh } = useInvitation(id, code);
  const [qr, setQr] = useState(false);
  const [status, setStatus] = useState("");
  const review = view?.review;
  const link = view?.link;
  const message = link ? "Pair with me in Sealed. Open this single-use link and compare the digits with me on a trusted call. " + link : "";
  return <>
    {error && <Notice tone="danger">{error}</Notice>}
    {!view && !error && <Spinner label="Checking invitation…" />}
    {view && <>
      {review && <h2>{review.phase === "pending" && review.isSender ? "Share a pairing invitation" : "Pair with " + review.peer.label}</h2>}
      {review && review.phase !== "paired" && <p className="subtle">Single use · Expires {new Date(view.exchange.record.expiresAt).toLocaleString()}</p>}
      {review?.phase === "pending" && review.isSender && <>
        {link ? <>
          <div className="radio-row" role="group" aria-label="Share format">
            <button className="btn" aria-pressed={!qr} onClick={() => setQr(false)}>Link</button>
            <button className="btn" aria-pressed={qr} onClick={() => setQr(true)}>QR code</button>
          </div>
          {qr ? <>
            <QrCode text={link} label="Invitation QR" testId="invitation-qr" />
            <button className="btn" disabled={busy} onClick={() => void run(async () => {
              const a = document.createElement("a");
              a.href = await toDataURL(link, { width: 768, margin: 4 });
              a.download = "Sealed-invitation.png";
              a.click();
            })}>Save QR image</button>
            <p className="hint">Attach the saved image in your messaging app. Anyone with a copy can request pairing.</p>
          </> : <>
            <button className="btn primary" disabled={busy} onClick={() => void run(async () => {
              if (!navigator.clipboard) throw new Error("Clipboard unavailable. Share by email, text or QR instead.");
              await navigator.clipboard.writeText(link);
              setStatus("Pairing link copied. Share it privately.");
            })}>Copy pairing link</button>
            <div className="row">
              {typeof navigator.share === "function" && <button className="btn" onClick={() => void run(async () => {
                try { await navigator.share({ text: message }); }
                catch (e) { if (!(e instanceof DOMException && e.name === "AbortError")) throw e; }
              })}>Share</button>}
              <a className="btn" href={"sms:?body=" + encodeURIComponent(message)}>Text message</a>
              <a className="btn" href={"mailto:?subject=Pair%20in%20Sealed&body=" + encodeURIComponent(message)}>Email</a>
            </div>
            <span role="status">{status}</span>
          </>}
        </> : <p>Return to the device that created the link to share it again.</p>}
        <div className="row">
          <button className="btn" disabled={busy} onClick={() => void act("cancel")}>Revoke invitation</button>
          <button className="btn" disabled={busy} onClick={() => void act("replace")}>Close and replace</button>
        </div>
      </>}
      {review?.phase === "pending" && !review.isSender && <>
        <p>Confirm who sent this link before accepting. If you install Sealed, reopen the original link on your phone or return to this tab.</p>
        {!link ? <Notice>Reopen the original message or scan the original QR to continue.</Notice> :
          !s.active ? <Link className="btn primary" to="/welcome" state={{ afterSetup: "/i/" + id }}>Set up to review</Link> :
          <div className="row">
            <button className="btn primary" data-testid="accept-invitation" disabled={busy} onClick={() => void act("accept")}>Accept and compare</button>
            <button className="btn" disabled={busy} onClick={() => void act("decline")}>Decline</button>
          </div>}
        <Link to="/">Save for later</Link>
        <button className="btn ghost" disabled={busy} onClick={() => void run(async () => { await pair?.forget(id); navigate("/", { replace: true }); })}>Forget on this device</button>
      </>}
      {review?.phase === "accepted" && <>
        <p>Call this person using a number you already trust. Compare all six digits aloud. Do not send the digits with the link.</p>
        <CheckCode label="Pairing check" testId="remote-pair-sas" value={review.digits} />
        {review.confirmed ? <Notice>Waiting for their confirmation.</Notice> :
          <button className="btn primary" disabled={busy} data-testid="confirm-invitation" onClick={() => void act("confirm")}>The digits match</button>}
        <button className="btn" disabled={busy} onClick={() => void act("cancel")}>Mismatch or cancel pairing</button>
      </>}
      {review?.phase === "paired" && <>
        <Notice>Both people confirmed the pairing.</Notice>
        <Link to="/contacts" className="btn primary">View contacts</Link>
      </>}
      {!review && <Notice>Invitation {view.exchange.state}. No contact was added.</Notice>}
    </>}
    {(!view || review?.phase === "pending" || review?.phase === "accepted") && <button disabled={busy} className="btn" onClick={refresh}>Refresh status</button>}
    <Link to="/invite">{view?.exchange.state === "replaced" ? "Create replacement invitation" : "All invitations"}</Link>
  </>;
}
