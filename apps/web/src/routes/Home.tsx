import { useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { FilePicker } from "../components/FilePicker";
import { PageTitle } from "../components/ui";
import { Glyph } from "../components/workspace";
import { formatBytes } from "../lib/bytes";
import { totalSize } from "../lib/files";
import { listContacts } from "../lib/contacts-store";
import { useInbox } from "../lib/inbox";
import { sendModeOptionLabel, sendModePath } from "../lib/mode-resolution";
import { useSelection } from "../lib/selection";
import { session, useSession } from "../lib/session";
import { methodLabel, methods, transferPlan, type Direction, type Method } from "./transfer-plan";
import "./transfer.css";

const shapes: Record<Method, string> = {
  optical: "M3 8V5q0-2 2-2h3m8 0h3q2 0 2 2v3m0 8v3q0 2-2 2h-3M8 21H5q-2 0-2-2v-3M2 12h20M8 7v2m4-2v2m4-2v2m-8 6v2m4-2v2m4-2v2",
  sound: "M3 11v2m4-6v10m5-14v18m5-13v8m4-6v4",
  code: "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zm11 0h3v3h-3zM21 14v3m-7 4h3m4 0h.1",
  contact: "M14 20H3v-2a5 5 0 0 1 5-5h3a5 5 0 0 1 4 2M13 7a3.5 3.5 0 1 1-7 0 3.5 3.5 0 1 1 7 0m3 3 2 2 4-5",
  packet: "M3 4h18v4H3zm2 4v12h14V8m-9 5h4",
};

function MethodIcon({ method }: { method: Method }) {
  return <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.75" aria-hidden="true">
    <path d={shapes[method]} />
  </svg>;
}

function DirectionTabs({ direction, change }: { direction: Direction; change: (next: Direction) => void }) {
  const tabs = useRef<HTMLDivElement>(null);
  return (
    <div ref={tabs} className="tx-tabs" role="tablist" aria-label="Transfer direction"
      onKeyDown={(e) => {
        let next: Direction;
        if (e.key === "ArrowRight" || e.key === "ArrowLeft") next = direction === "receive" ? "send" : "receive";
        else if (e.key === "Home") next = "receive";
        else if (e.key === "End") next = "send";
        else return;
        e.preventDefault();
        change(next);
        tabs.current?.querySelector<HTMLButtonElement>("#tx-" + next)?.focus();
      }}>
      {(["receive", "send"] as const).map((value) => (
        <button key={value} type="button" role="tab" id={"tx-" + value} aria-selected={direction === value}
          aria-controls="tx-options" tabIndex={direction === value ? 0 : -1} onClick={() => change(value)}>
          {value === "receive" ? "Receive" : "Send"}
        </button>
      ))}
    </div>
  );
}

export function HomePage() {
  const s = useSession();
  const inbox = useInbox();
  const [params, setParams] = useSearchParams();
  const { direction, method, saved, details, step } = transferPlan(params, s.settings.sendMode);
  const sending = direction === "send";
  const [files, setFiles] = useSelection();
  const [contacts, setContacts] = useState<number | null>(null);
  useEffect(() => {
    if (!s.profile.fingerprint) return;
    let active = true;
    void listContacts().then((items) => { if (active) setContacts(items.length); }).catch(() => undefined);
    return () => { active = false; };
  }, [s.profile.fingerprint]);

  const devices = s.chain ? [...s.chain.devices.values()].filter((d) => d.revokedSeq === undefined).length : 0;
  const pending = inbox.items.filter(item => item.expires_at * 1000 > Date.now()).length + inbox.live.filter(l => l.status === "failed").length;
  const switchTo = (next: Direction, choice?: Method) => {
    const query = new URLSearchParams({ direction: next });
    if (choice) query.set("method", choice);
    setParams(query, { replace: true, preventScrollReset: true });
  };
  const setup = sending && (method === "code" || method === "contact") && !s.active;
  const primary = setup ? "Set up this device" : step.label;
  const offline = method === "optical" || method === "sound";
  const transferMode = offline ? "Private · Offline" : method === "packet" ? "Workspace · Pilot" : "Private · Online";
  const scanPrimary = !sending && method === "code";

  return (
    <section className="tx-home">
      <div className="tx-heading">
        <PageTitle eyebrow={transferMode}>Transfer files</PageTitle>
        <DirectionTabs direction={direction} change={(next) => {
          if (direction !== next) switchTo(next, params.has("method") ? method : undefined);
        }} />
      </div>

      <div className="tx-stage">
        <div className="tx-orbit"><MethodIcon method={method} /></div>
        <div>
          <div className="eyebrow">{details.route}</div>
          <h2>{details.title}</h2>
          <p>{step.instructions}</p>
        </div>
      </div>

      <div className="tx-options" role="tabpanel" id="tx-options" aria-labelledby={"tx-" + direction}>
        <fieldset className="tx-methods">
          <legend className="visually-hidden">Transfer method</legend>
          {methods.map((m) => (
            <label key={m}>
              <input type="radio" className="visually-hidden" name="method" value={m} checked={method === m}
                onChange={() => switchTo(direction, m)} />
              <MethodIcon method={m} />
              <span>{m === "packet" && <span className="tx-long">Offline </span>}{methodLabel(m)}</span>
            </label>
          ))}
        </fieldset>

        {sending && method !== "packet" && (
          files.length ? (
            <details className="tx-selection">
              <summary>
                <span>{files.length === 1 ? files[0]?.path : files.length + " files"} · {formatBytes(totalSize(files))}</span>
                <strong>Review files</strong>
              </summary>
              <FilePicker files={files} onChange={setFiles} />
            </details>
          ) : <FilePicker files={files} onChange={setFiles} />
        )}
        {method === "packet" && files.length > 0 && <p className="subtle">Opening the separate workspace clears this file selection.</p>}
        {setup && <p className="subtle">Online sending requires an active identity. Set up or restore this browser first.</p>}
        <dl className="tx-facts">
          <div><dt>Recipient</dt><dd>{details.audience}</dd></div>
          <div><dt>Verification</dt><dd>{details.check}</dd></div>
          <div><dt>Connection</dt><dd>{offline ? "No network needed" : method === "packet" ? "File exchange" : "Relay required"}</dd></div>
        </dl>

        <div className="tx-actions">
          {method === "packet" ? (
            <a className="btn primary" href={step.path}><MethodIcon method={method} />{primary}</a>
          ) : (
            <Link className="btn primary" to={setup ? "/welcome" : step.path}
              onClick={() => {
                if (step.preference && step.preference !== saved) void session.updateSettings({ sendMode: step.preference });
              }}
              data-testid={sending ? "action-share" : scanPrimary ? "scan-qr" : "action-receive"}>
              <MethodIcon method={method} />{primary}
            </Link>
          )}
          <Link className="btn" to="/pair" data-testid="pair-contact"><Glyph name="pair" />Pair a contact</Link>
        </div>

        <div className="tx-links">
          {!scanPrimary && <Link to="/receive" data-testid="scan-qr"><Glyph name="scan" />Scan a QR code</Link>}
          {!sending && <Link to={sendModePath(saved)} data-testid="action-share">
            <Glyph name="send" />{saved === "code" ? "Send a code" : "Send · " + sendModeOptionLabel(saved)}
          </Link>}
          {sending && <Link to="/offline/receive" data-testid="action-receive"><Glyph name="receive" />Receive by screen</Link>}
        </div>

        <details className="tx-open" key={direction}>
          <summary><Glyph name="broadcast" />Open broadcast <span>Public</span></summary>
          <p>Anyone who can see the screen or hear the tones can receive a copy. Use only for public material.</p>
          <div className="tx-actions">
            <Link className="btn" to={sending ? "/broadcast" : "/inbox?listen=1"}>
              {sending ? "Broadcast on screen" : "Receive an open broadcast"}
            </Link>
            <Link className="btn" to={sending ? "/acoustic/broadcast" : "/acoustic/receive?audience=open"}>
              {sending ? "Broadcast sound" : "Listen for public tones"}
            </Link>
          </div>
        </details>
      </div>

      <div className="tx-inbox">
        <Link to="/inbox">Inbox <span>{pending ? pending + (pending === 1 ? " delivery" : " deliveries") : "View deliveries"} <Glyph name="arrow" /></span></Link>
        {s.profile.fingerprint && <Link to="/contacts">Contacts <span>{contacts ?? "…"} paired <Glyph name="arrow" /></span></Link>}
      </div>
      <div className="tx-device">
        <Link to="/settings">Local key <span>{s.keys ? "Browser" : s.status === "error" ? "Unavailable" : "Preparing"}</span></Link>
        <Link to={s.profile.fingerprint ? "/devices" : "/welcome"}>
          {s.profile.fingerprint ? "Devices" : "Identity"} <span>{s.profile.fingerprint ? devices + " active" : "Set up"}</span>
        </Link>
      </div>
    </section>
  );
}
