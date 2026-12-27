import { sendMethods, type DraftStep } from "@sealed/core/signal/send-draft";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Link, useBlocker, useNavigate, useSearchParams } from "react-router";
import { Carousel } from "../components/Carousel";
import { Drawer } from "../components/Drawer";
import { Notice, Progress, Spinner } from "../components/ui";
import { formatBytes } from "../lib/bytes";
import { fromDataTransfer, fromFileList } from "../lib/files";
import { privateSend } from "../lib/private-send";
import { useSession } from "../lib/session";
import { transferSessions } from "../lib/transfer-session-store";
import "./send.css";

const titles: Record<DraftStep, string> = {
  landing: "Send files", vault: "Choose from vault", edit: "Selected files",
  recipient: "Choose recipient", review: "Review transfer", sent: "Files sent",
};

export function SendPage() {
  const s = useSession();
  const draft = privateSend(s.profile.fingerprint);
  const state = useSyncExternalStore(draft.subscribe, draft.snapshot);
  const active = useSyncExternalStore(transferSessions.subscribe, transferSessions.getSnapshot);
  const { step, files, contact, contacts, method, progress, delivery, checked, available, busy, error } = state;
  const input = useRef<HTMLInputElement>(null);
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const [search, setSearch] = useState("");
  const [over, setOver] = useState(false);
  const blocker = useBlocker(({ historyAction }) => historyAction === "POP" && step !== "landing");
  useEffect(() => {
    if (blocker.state === "blocked") { draft.back(); blocker.reset(); }
  }, [blocker, draft]);
  const opened = useRef("");
  useEffect(() => {
    const fp = params.get("contact");
    const vault = params.get("vaultFile");
    const key = params.toString();
    if (key && opened.current === key) return;
    opened.current = key;
    void draft.loadContacts(fp ?? undefined);
    if (vault) void draft.openVault(vault);
    if (vault || fp) setParams({}, { replace: true });
  }, [params, draft, setParams]);

  const choose = <button className="btn primary" type="button" disabled={busy} onClick={() => input.current?.click()}>
    <span aria-hidden="true">＋</span> {step === "edit" ? "Add files" : "Choose files"}
  </button>;
  const vault = <button className="btn ghost" type="button" disabled={busy} onClick={() => void draft.openVault()}>
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
      <path d="M10 19H4Q2 19 2 17V6Q2 4 4 4H9L12 7H20Q22 7 22 9V10M16 16V14A2 2 0 1 1 20 14V16" />
      <rect x="14" y="16" width="8" height="6" rx="1.5" />
    </svg> Choose from vault
  </button>;
  const first = files[0];
  const summary = first && <button className="send-summary" type="button" onClick={draft.edit} disabled={busy}>
    <span className="send-doc" aria-hidden="true">▤</span>
    <span><strong>{first.path}</strong><small>{files.length === 1 ? formatBytes(first.size) : "and " + (files.length - 1) + " more"}</small></span>
    <strong>Edit</strong>
  </button>;
  const filtered = contacts?.filter(person => person.displayName.toLocaleLowerCase().includes(search.toLocaleLowerCase().trim()));
  const once = sendMethods.find(item => item.id === method);
  const drop = {
    onDragOver: (e: React.DragEvent) => { e.preventDefault(); setOver(true); },
    onDragLeave: () => setOver(false),
    onDrop: (e: React.DragEvent) => {
      e.preventDefault();
      setOver(false);
      if (step === "landing" || step === "edit") {
        void fromDataTransfer(e.dataTransfer).then(draft.add).catch(draft.report);
      }
    },
  };

  return <div className="send-workspace" data-over={over} {...drop}>
    <input hidden multiple type="file" ref={input} data-testid="file-input" onChange={e => {
      if (e.target.files) draft.add(fromFileList(e.target.files));
      e.target.value = "";
    }} />
    <div className="send-hero">
      <div className="send-illustration" aria-hidden="true"><img src="/signal/send.svg" alt="" /></div>
      <h1>Send files</h1>
      <p>{contact && step === "landing" ? "Sending to " + contact.displayName : "Choose files, then pick who receives them."}</p>
      {step === "landing" && error && <Notice tone="danger">{error}</Notice>}
      {!s.profile.fingerprint ? <Link className="btn primary" to="/welcome">Set up to send</Link>
        : !s.active ? <Notice tone="danger">This device is no longer active. Link an authorized device to send.</Notice>
        : <>
          {active && <Link to="/share" className="btn">Resume transfer</Link>}
          {first && <div className="row"><button className="btn" type="button" onClick={draft.proceed}>Continue with {files.length} selected</button>
            <button className="btn ghost" type="button" onClick={draft.reset}>Clear</button></div>}
          {choose}{vault}
        </>}
      <details>
        <summary>Other ways to send</summary>
        <div className="stack">
          <Link to="/share">Direct or Room</Link>
          <Link to="/offline/send">Private optical transfer</Link>
          <Link to="/acoustic">Sound transfer</Link>
          <Link to="/public-broadcast">Public broadcast · anyone watching can receive</Link>
        </div>
      </details>
    </div>
    {step !== "landing" && <Drawer title={titles[step]} onClose={step === "sent" ? draft.reset : draft.dismiss}
        onBack={step !== "recipient" && step !== "sent" ? draft.back : undefined}>
      <div className="send-content">
        {error && <Notice tone="danger">{error}</Notice>}
        {step === "edit" && <>
          {files.map((file, index) => <div key={file.path} className="send-item">
            <span><strong>{file.path}</strong><small>{formatBytes(file.size)}</small></span>
            <button type="button" className="btn ghost" aria-label={"Remove " + file.path} onClick={() => draft.remove(index)}>Remove</button>
          </div>)}
          {!first && <Notice>Select at least one file.</Notice>}
          <div className="row">{choose}{vault}</div>
          <button className="btn primary" disabled={!first} onClick={draft.proceed}>Continue</button>
        </>}
        {step === "vault" && <>
          <p className="muted">Personal · Read-only vault files cannot be sent.</p>
          {busy && <Spinner label="Checking file access…" />}
          {available?.length === 0 && <Notice>No files to send. Add files to Personal in Vaults.</Notice>}
          {available?.map(file => <label className="send-item" key={file.id}>
            <input type="checkbox" checked={checked.includes(file.id)} onChange={() => draft.toggle(file.id)} disabled={busy} />
            <span>{file.name}<small>{formatBytes(file.size)}</small></span>
          </label>)}
          <button className="btn primary" disabled={busy || !checked.length} onClick={() => void draft.addVault()}>Continue ({checked.length})</button>
        </>}
        {(step === "recipient" || step === "review") && summary}
        {step === "recipient" && <>
          <Carousel label="Send once" slides={sendMethods.map(item => ({
            ...item, content: <button type="button" className="send-slide" data-testid={"send-" + item.id} onClick={() => draft.choose(item.id)}>
              <img src={item.id === "qr" ? "/signal/scanner.svg" : "/signal/send.svg"} alt="" />
              <span><strong>{item.label}</strong><small>{item.detail}</small><b>Send once ›</b></span>
            </button>
          }))} />
          <div className="row between"><h3>Paired contacts</h3><Link to="/invite" onClick={draft.dismiss}>Invite to pair</Link></div>
          <input type="search" aria-label="Search contacts" placeholder="Search contacts" value={search} onChange={e => setSearch(e.target.value)} />
          {!contacts && !error && <Spinner label="Loading contacts…" />}
          {filtered?.length === 0 && <p className="muted">{contacts?.length ? "No matching contacts." : "Pair a contact for repeat transfers."}</p>}
          <div>{filtered?.map(person => <button type="button" className="send-item" key={person.id} onClick={() => draft.choose(person)}>
            <span className="send-avatar" aria-hidden="true">{person.displayName.trim().split(/\s+/).map(n => n[0]).slice(0, 2).join("").toUpperCase()}</span>
            <span>{person.displayName}{person.blocked && <small>Blocked</small>}</span><span aria-hidden="true">›</span>
          </button>)}</div>
        </>}
        {step === "review" && <>
          <h3>To</h3>
          <button type="button" className="send-item" disabled={busy} onClick={draft.changeRecipient}>
            <span>{contact?.displayName ?? "Someone new"}</span><span>Change ›</span>
          </button>
          {once && <p className="muted">{once.review}</p>}
          {contact?.blocked ? <Notice tone="danger">{contact.blocked.reason}</Notice> : contact && <fieldset className="stack" disabled={busy}>
            <legend>Delivery</legend>
            <label className="send-item"><input type="radio" name="delivery" checked={delivery === "inbox"} onChange={() => draft.setDelivery("inbox")} />
              <span>Inbox<small>Queue encrypted files on each active device for up to 30 days.</small></span></label>
            <label className="send-item"><input type="radio" name="delivery" checked={delivery === "auto"} onChange={() => draft.setDelivery("auto")} />
              <span>Live<small>Connect to one device. Use Inbox if offline, interrupted or over 64 MiB.</small></span></label>
          </fieldset>}
          {state.notice && <Notice live>{state.notice}</Notice>}
          {busy && progress && <Progress fraction={progress.total ? progress.bytes / progress.total : 0}
              label={progress.route === "live" ? "Connecting and sending live" : "Encrypting for Inbox"} />}
          <button className="btn primary send-submit" data-testid={once ? "start-share" : "send-contact"} type="button"
            onClick={() => void draft.submit(() => navigate("/share"))} disabled={!first || !s.active || busy || !!contact?.blocked}>
            {busy ? "Preparing…" : once?.action ?? "Send to " + contact?.displayName}
          </button>
          {busy && <button type="button" className="btn ghost" onClick={draft.cancel}>Cancel transfer</button>}
        </>}
        {step === "sent" && <>
          <div data-testid="send-contact-done"><Notice tone="ok" live>
            {progress?.route === "live" ? "Delivered directly to " + contact?.displayName + "." : "Queued for " + contact?.displayName + " in Inbox."}
          </Notice></div>
          {state.notice && <Notice>{state.notice}</Notice>}
          <button className="btn primary" onClick={draft.reset}>Done</button>
          <Link to="/inbox" onClick={draft.reset}>View Inbox</Link>
        </>}
      </div>
    </Drawer>}
  </div>;
}
