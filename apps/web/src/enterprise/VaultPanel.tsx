import { useEffect, useRef, useState } from "react";
import type { AuditAction, AuditReason } from "@sealed/core/enterprise/audit";
import { hash, type Device, type PublicDevice } from "@sealed/core/enterprise/crypto";
import {
  createVault, openVault, renewVault, requestVault, rotateVault, setVaultHold,
  verifyRequest, verifyVault, voteVault, withdrawVault,
  type Vault, type VaultRequest,
} from "@sealed/core/enterprise/vault";
import { closed, receivePacket, replaceCase, type Shelf, type VaultPacket } from "./vault-book";
import { identifier, save, saveJSON } from "./workspace";
import { timeLeft, vaultStatus } from "./vault-status";
import { useSealedReader } from "./SealedReader";
import "./vault.css";

interface Props {
  devices?: () => void;
  initialSelection?: { vaultId: string; requestId?: string };
  device: Device;
  trusted: PublicDevice[];
  state: unknown;
  commit: (state: unknown, action: AuditAction, requestId: string, reason?: AuditReason) => Promise<void>;
  canExport: boolean;
  label: (id: string) => string;
}

const names = { open: "Open file", renew: "Renew access", rotate: "Replace custodians", recover: "Emergency recovery" };
const mib = 1024 * 1024;
const short = (id: string) => id.slice(0, 10);
const title = (v: Vault) => (v.circle ? "Circle Vault" : "Data Vault") + " · " + short(v.id);
const utc = (at: number) => new Date(at).toISOString().slice(0, 16).replace("T", " ") + " UTC";
const ref = (p: VaultPacket) => p.type === "sealed-vault" || p.type === "sealed-request" ? p.id : p.requestId;
function Indicator({ caption, primary, progress, tone }: { caption: string; primary: string; progress: number; tone: string }) {
  return <div className="vault-indicator" data-tone={tone}>
    <svg viewBox="0 0 220 220" aria-hidden="true">
      <circle cx="110" cy="110" r="96" fill="none" stroke="#344955" strokeWidth="5"/>
      <circle cx="110" cy="110" r="96" fill="none" stroke="currentColor" strokeWidth="5" strokeLinecap="round"
        transform="rotate(-90 110 110)" pathLength="100" strokeDasharray={Math.min(100, Math.max(0, 100 * progress)) + " 100"}/>
    </svg>
    <div><strong>{primary}</strong><small>{caption}</small></div>
  </div>;
}

/** Independent clients exchange signed files. No background broker or implied global revocation. */
export function VaultPanel({ device, trusted, state, commit, canExport, label, devices, initialSelection }: Props) {
  const shelf = (state ?? []) as Shelf;
  const me = device.public.id;
  const reader = useSealedReader(canExport, trusted);
  const [vaultId, selectVault] = useState(initialSelection?.vaultId ?? shelf[0]?.vault.id ?? "");
  const [requestId, selectRequest] = useState(initialSelection?.requestId ?? "");
  const [stale, setStale] = useState(() => initialSelection !== undefined && !shelf.some(
    x => x.vault.id === initialSelection.vaultId && (!initialSelection.requestId ||
      x.cases.some(c => c.request.id === initialSelection.requestId))));
  const [circle, setCircle] = useState(false);
  const [selected, choose] = useState<string[]>([]);
  const [officer, chooseOfficer] = useState("");
  const [threshold, setThreshold] = useState(3);
  const [file, setFile] = useState<File>();
  const [action, setAction] = useState<VaultRequest["action"]>("open");
  const [purpose, setPurpose] = useState("");
  const [notified, setNotified] = useState(false);
  const [confirmHold, setConfirmHold] = useState(false);
  const [confirmed, confirm] = useState("");
  const [now, setNow] = useState(Date.now);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const lock = useRef(false);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(timer);
  }, []);
  const volume = shelf.find((s) => s.vault.id === vaultId);
  const v = volume?.vault;
  const entry = volume?.cases.find((e) => e.request.id === requestId);
  const r = entry?.request;
  const owner = v?.owner.id === me;
  const requester = r?.requester.id === me;
  const holder = v?.holders.some((h) => h.id === me);
  const others = trusted.filter(d => d.id !== me);
  const selectedPeers = others.filter(d => selected.includes(d.id));
  const members = [device.public, ...selectedPeers];
  const minimum = (v?.circle ?? circle) ? 3 : 2;
  const quorum = v?.threshold ?? Math.max(minimum, Math.min(members.length, threshold));
  const expired = !!v?.leaseUntil && v.leaseUntil <= now;
  const status = v && entry ? vaultStatus(v, entry, now) : undefined;
  const mine = entry?.votes.find((vote) => vote.voter === me);
  const withdrawn = entry?.withdrawals[0];
  const requiredIds = v ? [v.owner.id, ...(r ? [r.requester.id] : []), ...(entry?.votes.map(vote => vote.voter) ?? [])] : [];
  const needsTrust = requiredIds.some(id => !trusted.some(d => d.id === id));
  const ready = status?.ready && !needsTrust;
  const over = !!status?.stopped;
  const code = r ? short(hash(r)) : "";
  const trustedName = (id: string) => (id === me ? "This device" : label(id)) + " · " + short(id);
  const pin = (id: string) => {
    const pinned = trusted.find((d) => d.id === id);
    if (!pinned) throw new Error("Verify this device in Devices first. Revoked or expired devices cannot participate.");
    return pinned;
  };

  function focus(id: string, next = "") {
    setStale(false); selectVault(id); selectRequest(next); setAction("open"); setPurpose(""); setConfirmHold(false); setNotified(false);
    setFile(undefined); choose([]); chooseOfficer(""); confirm(""); setError(""); setNotice("");
  }

  async function run(job: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true; setBusy(true); setError(""); setNotice("");
    try {
      pin(me);
      await job();
    } catch (e) {
      setError(e instanceof Error ? e.message : "The operation could not be completed.");
    } finally { lock.current = false; setBusy(false); setNow(Date.now()); }
  }

  async function apply(packet: VaultPacket, event: AuditAction, message: string) {
    let updated: Shelf;
    try { updated = receivePacket(shelf, packet, pin); }
    catch (e) {
      if (event === "verify") await commit(shelf, "deny", identifier(), "invalid");
      throw e;
    }
    if (JSON.stringify(updated).length > 38 * mib) throw new Error("The encrypted workspace has reached its size limit.");
    const id = ref(packet);
    await commit(updated, event, id, event === "deny" ? "denied" : "ok");
    if (packet.type === "sealed-vault") focus(packet.id);
    else focus(packet.vaultId, id);
    setNotice(message);
  }

  async function loadPacket(input: File) {
    let packet: VaultPacket;
    try {
      if (!input.size || input.size > 18 * mib) throw new Error();
      packet = JSON.parse(await input.text()) as VaultPacket;
    } catch {
      await commit(shelf, "deny", identifier(), "invalid");
      throw new Error("Choose a signed JSON packet up to 18 MiB.");
    }
    await apply(packet, "verify", "Signature verified. Packet recorded on this device.");
  }

  async function sendPacket(packet: VaultPacket) {
    await commit(shelf, "export", ref(packet));
    const suffix = packet.type === "sealed-vote" ? "-" + short(packet.voter) : "";
    saveJSON(packet.type + "-" + short(ref(packet)) + suffix + ".json", packet);
    setNotice("Download requested. Share this signed file through an approved channel.");
  }

  async function create() {
    if (!file || file.size > 8 * mib || !file.size) throw new Error("Choose a nonempty file up to 8 MiB.");
    const bytes = new Uint8Array(await file.arrayBuffer());
    try {
      const result = await createVault(device, members, quorum, bytes, { circle, emergency: officer ? pin(officer) : undefined });
      await apply(result, "create", "Vault created. Send the signed vault to the requester and each custodian.");
    } finally { bytes.fill(0); }
  }

  async function request() {
    if (!v) return;
    verifyVault(v, pin(v.owner.id));
    if (action === "recover" && !notified) throw new Error("Notify the records lead before requesting access.");
    const rotation = action === "rotate" ? { holders: members, emergency: officer ? pin(officer) : null } : undefined;
    const result = requestVault(v, device, purpose.trim(), action, rotation);
    await apply(result, "request", "Send this request to your custodians. Import their signed decisions here.");
  }

  async function vote(approved: boolean) {
    if (!v || !r || !entry || closed(entry) || mine) return;
    verifyVault(v, pin(v.owner.id));
    if (approved && confirmed !== code) throw new Error("Compare the request code before approving.");
    const result = voteVault(v, r, pin(r.requester.id), device, approved);
    await apply(result, approved ? "approve" : "deny", requester ? "Your decision is recorded on this device." : "Decision signed. Return your decision file to the requester.");
  }

  async function complete(view = false) {
    if (!v || !r || !entry || !volume || closed(entry) || !requester || !ready) return;
    verifyVault(v, pin(v.owner.id));
    verifyRequest(v, r, pin(me));
    for (const vote of entry.votes) pin(vote.voter);
    if (r.action === "renew" || r.action === "rotate") {
      if (r.rotation) for (const d of r.rotation.holders) pin(d.id);
      const updated = r.action === "renew"
        ? await renewVault(v, r, device, entry.votes, entry.withdrawals)
        : await rotateVault(v, r, device, entry.votes, r.rotation!.holders, entry.withdrawals);
      return apply(updated, r.action, "Revision signed. Distribute the new vault to all remaining participants.");
    }
    const bytes = await openVault(v, r, device, entry.votes, entry.withdrawals);
    try {
      const next = replaceCase(shelf, volume, { ...entry, completed: true });
      await commit(next, r.action, r.id);
      if (!canExport) {
        verifyRequest(v, r, pin(me));
        setNotice("Verified " + bytes.length + " bytes. Plaintext discarded under workspace policy.");
        return;
      }
      if (view && status) {
        verifyRequest(v, r, pin(me));
        reader.open(bytes, { deviceId: me, requestId: r.id, expiresAt: status.expiresAt, requiredIds });
        setNotice(r.action === "recover" ? "Emergency viewing recorded. Send your receipt for independent review."
          : "Viewing recorded. Sign a new request to reopen the file.");
        return;
      }
      await commit(next, "export", r.id);
      verifyRequest(v, r, pin(me));
      save("vault-" + short(v.id) + ".bin", new Blob([Uint8Array.from(bytes)], { type: "application/octet-stream" }));
      setNotice(r.action === "recover" ? "Emergency access recorded. Send your signed receipt for independent review."
        : "Verified file released. Keep the downloaded copy in approved storage.");
    } finally { bytes.fill(0); }
  }

  async function changeHold() {
    if (!v || !owner || !confirmHold) return;
    verifyVault(v, pin(v.owner.id));
    await apply(setVaultHold(v, device, !v.hold), v.hold ? "release" : "hold",
      "Updated preservation policy. Send the new revision to every participant.");
  }

  function changeAction(next: VaultRequest["action"]) {
    setAction(next); setNotified(false);
    if (v && next === "rotate") {
      choose(v.holders.map((h) => h.id).filter((id) => id !== me));
      chooseOfficer(trusted.some((d) => d.id === v.emergency?.id) ? v.emergency?.id ?? "" : "");
    }
  }
  const roster = <>
    <fieldset className="vault-roster">
      <legend>{v ? "New custodians" : "Custodians"}</legend>
      <label><input type="checkbox" checked disabled/>This device · owner</label>
      {trusted.filter((d) => d.id !== me).map((d) =>
        <label key={d.id}>
          <input type="checkbox" checked={selected.includes(d.id)}
            disabled={members.length >= 30 && !selected.includes(d.id)}
            onChange={(e) => {
              if (e.target.checked) choose([...selected, d.id]);
              else {
                choose(selected.filter((id) => id !== d.id));
                if (d.id === officer) chooseOfficer("");
              }
            }}/>
          {trustedName(d.id)}
        </label>)}
    </fieldset>
    {members.length < quorum && <div className="vault-guidance">
      <p>Verify and select at least {quorum - 1} other {quorum === 2 ? "custodian" : "custodians"}. Use a separate device for each person.</p>
      {devices && others.length < quorum - 1 && <button className="secondary" onClick={devices}>Verify a device</button>}
    </div>}
    {!v && <label>Approvals required
      <select value={quorum} disabled={members.length <= minimum}
        onChange={(e) => setThreshold(Number(e.target.value))}>
        {Array.from({ length: Math.max(1, members.length - minimum + 1) }, (_, i) =>
          <option key={i} value={i + minimum}>{i + minimum}</option>)}
      </select>
    </label>}
    <label>Emergency officer
      <select value={officer} onChange={(e) => chooseOfficer(e.target.value)}>
        <option value="">Emergency recovery disabled</option>
        {selectedPeers.map((d) => <option key={d.id} value={d.id}>{trustedName(d.id)}</option>)}
      </select>
    </label>
  </>;

  const intent = r?.action ?? action;
  const leaseBlocked = expired && (intent === "open" || intent === "rotate");
  const exportBlocked = !canExport && (intent === "open" || intent === "recover");
  const pending = !over && !leaseBlocked && !needsTrust;
  const decision = entry?.completed ? (canExport ? "Released" : "Verified") : status?.stopped || (needsTrust ? "Check trust" : status?.caption);
  const count = v?.holders.length ?? members.length;
  const primary = status ? status.approvals + " / " + quorum : count < quorum ? String(count) : quorum + " of " + count;
  const caption = decision || (count < quorum ? "of " + quorum + " minimum" : "Approvals required");
  const tone = entry?.completed || ready ? "success" : over || needsTrust ? "closed" : status ? "waiting" : "setup";
  const activity = v && [
    { label: v.revision === 1 ? "Vault created" : "Revision " + v.revision + " signed", at: v.updatedAt },
    ...(r ? [{ label: names[r.action] + " requested", at: r.createdAt }] : []),
    ...(entry?.votes.map(vote => ({ label: (vote.approved ? "Approved by " : "Denied by ") + trustedName(vote.voter), at: vote.at })) ?? []),
    ...(withdrawn ? [{ label: "Request withdrawn", at: withdrawn.at }] : []),
  ].sort((a, b) => b.at - a.at);

  if (reader.view) return reader.view;
  return <div className="vault-panel">
    <div className="vault-toolbar">
      <div><h1>Vaults</h1><p>Protect a file with shared approvals or a renewable owner-controlled lease.</p></div>
      <div className="vault-tools">
        {v && <button disabled={busy} onClick={() => focus("")}>+ Create vault</button>}
        <label className="vault-import">Import packet
          <input type="file" disabled={busy} accept=".json,application/json"
            aria-label="Import vault, request, decision or withdrawal" onChange={(e) => {
              const input = e.target.files?.[0];
              e.target.value = "";
              if (input) void run(() => loadPacket(input));
            }}/>
        </label>
      </div>
    </div>
    {stale && <p role="alert">That request is no longer available. Select a current vault or import the latest signed revision.</p>}
    {busy && <p role="status">Verifying and saving…</p>}
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    <div className="vault-workspace">
      {shelf.length ? <aside className="vault-library" aria-label="Vaults on this device">
        <label className="vault-picker">Vault
          <select disabled={busy} value={v?.id ?? ""} onChange={e => focus(e.target.value)}>
            <option value="">Create a vault</option>
            {shelf.map(s => <option key={s.vault.id} value={s.vault.id}>{title(s.vault)}</option>)}
          </select>
        </label>
        <div className="vault-shelf">{shelf.map(({ vault: item, cases }) => {
          const active = item.id === v?.id;
          const latest = cases[0];
          const summary = latest && vaultStatus(item, latest, now);
          return <button key={item.id} disabled={busy} aria-pressed={active}
            onClick={() => focus(item.id, latest?.request.id)}>
            <span><strong>{title(item)}</strong>
              <small>Rev {item.revision} · {item.leaseUntil ? timeLeft(item.leaseUntil, now) : "No lease"}{item.hold ? " · Legal hold" : ""}</small>
            </span>
            <span className="vault-badge">{summary ? summary.stopped || summary.approvals + "/" + item.threshold + " signed" :
              item.threshold + " of " + item.holders.length}</span>
          </button>;
        })}</div>
      </aside> : <aside className="vault-library vault-empty">
        <div className="eyebrow">Choose a policy</div>
        <div className="vault-options">{[false, true].map(isCircle =>
          <button key={String(isCircle)} aria-pressed={circle === isCircle} disabled={busy} onClick={() => setCircle(isCircle)}>
            <svg width="25" height="25" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
              {isCircle ? <><circle cx="12" cy="12" r="9"/><path d="M12 6v6l4 2"/></> :
                <><rect x="3" y="3" width="18" height="18" rx="4"/><circle cx="12" cy="12" r="4"/><path d="M12 5v3m0 8v3M5 12h3m8 0h3"/></>}
            </svg>
            <span><strong>{isCircle ? "Circle Vault" : "Data Vault"}</strong>
              <small>{isCircle ? "Owner + two or more · 4h lease" : "Two or more approvals · no lease"}</small></span>
          </button>)}</div>
        <p>Already have a vault? Import the owner’s signed JSON file, then the request and decisions.</p>
      </aside>}
      <section className="vault-detail" data-request={!!r} aria-label="Vault details">
        <div className="vault-overview">
          <Indicator primary={primary} caption={caption} tone={tone}
            progress={status?.progress ?? Math.min(1, count / quorum)}/>
          <div className="vault-heading">
            <div className="eyebrow">{v ? title(v) : "Offline exchange"}</div>
            <h2>{!v ? "Create a vault" : r ? names[r.action] : "New request"}</h2>
            {v && <p>Revision {v.revision} · {v.hold ? "Legal hold active" : "No legal hold"}</p>}
            {v?.leaseUntil != null && <p>{expired ? "Lease ended " : "Lease ends "}{utc(v.leaseUntil)} · {timeLeft(v.leaseUntil, now)}</p>}
            {v && !v.circle && <p>No lease · {quorum} approvals required</p>}
            {!v && <p>{circle ? "The owner must approve each release and renewal. The lease lasts four hours." :
              "Any quorum of custodians can approve an ordinary release. No lease applies."}</p>}
            {r && status && pending && !ready && <p>{status.remaining} more required.
              {status.missingOwner && " Include the owner."}{status.missingOfficer && " Include the emergency officer."}</p>}
            {needsTrust && <p className="error">Verify the owner, requester and signing devices before proceeding.</p>}
          </div>
        </div>
        <fieldset disabled={busy} className="vault-controls">
        {v && <details key={r?.id ?? v.id} className="vault-holders" open={!!entry}>
          <summary>{count} custodians · {quorum} required{v.circle ? " including owner" : ""}</summary>
          <ul>{v.holders.map(d => {
            const ballot = entry?.votes.find(x => x.voter === d.id);
            return <li key={d.id}>
              <span>{trustedName(d.id)}{d.id === v.owner.id && " · Owner"}{d.id === v.emergency?.id && " · Emergency officer"}</span>
              <small>{ballot ? ballot.approved ? "Signed" : "Declined" : entry ? over ? "No vote" : "Waiting" : "Custodian"}</small>
            </li>;
          })}</ul>
        </details>}
        <div className="vault-task">
        {!v && <>
          <label>Vault type
            <select value={circle ? "circle" : "data"} onChange={(e) => setCircle(e.target.value === "circle")}>
              <option value="data">Data Vault</option>
              <option value="circle">Circle Vault</option>
            </select>
          </label>
          <label>File to protect · up to 8 MiB
            <input type="file" onChange={(e) => setFile(e.target.files?.[0])}/>
          </label>
          {roster}
          <button disabled={!file || members.length < quorum} onClick={() => void run(create)}>Create vault</button>
        </>}
        {volume && v && <>
          {(volume.cases.length > 1 || (!r && volume.cases.length > 0)) && <label>Request
            <select value={r?.id ?? ""} onChange={(e) => focus(v.id, e.target.value)}>
              <option value="">New request</option>
              {volume.cases.map(({ request: q }) =>
                <option key={q.id} value={q.id}>{names[q.action]} · {short(q.id)} · {utc(q.createdAt)}</option>)}
            </select>
          </label>}
          {!r && <>
            <button className="secondary" onClick={() => void run(() => sendPacket(v))}>Download signed vault</button>
            {expired && <p>The file is preserved. {owner ? "Request a renewal to resume access." : "Ask the owner to renew the lease."}</p>}
            <label>Requested action
              <select value={action} onChange={(e) => changeAction(e.target.value as VaultRequest["action"])}>
                <option value="open">{names.open}</option>
                {owner && v.circle && <option value="renew">{names.renew}</option>}
                {owner && <option value="rotate">{names.rotate}</option>}
                {owner && v.emergency && <option value="recover">{names.recover}</option>}
              </select>
            </label>
            {action === "rotate" && roster}
            {action === "renew" && <p>Fresh approvals including yours start a new four-hour lease and replace the keys.</p>}
            {action === "recover" && <>
              <p>The owner and emergency officer must approve within five minutes, even when the lease has expired. Sealed cannot send notifications offline.</p>
              <label><input type="checkbox" checked={notified} onChange={(e) => setNotified(e.target.checked)}/>
                I notified the records lead and arranged independent review.</label>
            </>}
            <label>Purpose · visible to participants
              <input type="text" maxLength={160} value={purpose} onChange={(e) => setPurpose(e.target.value)}
                placeholder="Use a non-sensitive reference"/>
            </label>
            <button disabled={!purpose.trim() || needsTrust || leaseBlocked || (action === "recover" && !notified) || (action === "rotate" && members.length < quorum)}
              onClick={() => void run(request)}>Sign {action === "recover" ? "5" : "30"}-minute request</button>
            {owner && <details>
              <summary>Manage legal hold</summary>
              <p>A hold preserves the record across lease expiry and key changes. Keep prior revisions in approved storage. Changing this policy closes outstanding requests. Disposal is disabled.</p>
              <label><input type="checkbox" checked={confirmHold} onChange={(e) => setConfirmHold(e.target.checked)}/>
                I have authority to {v.hold ? "release" : "apply"} this hold.</label>
              <button className="secondary" disabled={!confirmHold || needsTrust} onClick={() => void run(changeHold)}>
                {v.hold ? "Release legal hold" : "Apply legal hold"}
              </button>
            </details>}
          </>}
          {entry && r && <>
            <div className="vault-review">
              <small>Requested by</small>
              <strong>{trustedName(r.requester.id)}</strong>
              <p dir="auto">{r.purpose}</p>
              <p>Request ends {utc(r.expiresAt)} · {timeLeft(r.expiresAt, now)}</p>
              {r.rotation && <>
                <strong>Proposed custodians</strong>
                <ul>{r.rotation.holders.map((d) => <li key={d.id}>{trustedName(d.id)}</li>)}</ul>
                <p>Emergency officer · {r.rotation.emergency ? trustedName(r.rotation.emergency.id) : "Disabled"}</p>
              </>}
              <p>Request code <code>{code}</code></p>
            </div>
            {r.action === "recover" && <p>Emergency access requires notification and independent review. Share the receipt with your records lead.</p>}
            {requester && pending && !ready &&
              <button className="secondary" onClick={() => void run(() => sendPacket(r))}>Download request</button>}
            {holder && pending && !mine && !(requester && ready) && <>
              <label><input type="checkbox" checked={confirmed === code} onChange={(e) => confirm(e.target.checked ? code : "")}/>
                I verified the requester, purpose and code through a trusted channel.
                {r.action === "recover" && " I reviewed and authorized emergency access."}</label>
              <button disabled={confirmed !== code} onClick={() => void run(() => vote(true))}>Approve request</button>
              <button className="secondary" onClick={() => void run(() => vote(false))}>Deny request</button>
            </>}
            {mine && !requester && !withdrawn && !needsTrust && (!over || !mine.approved) && !leaseBlocked &&
              <button onClick={() => void run(() => sendPacket(mine))}>Download signed decision</button>}
            {requester && ready && pending && canExport && (r.action === "open" || r.action === "recover") && <>
              <button onClick={() => void run(() => complete(true))}>Open in Sealed Reader</button>
              <small>Plain UTF-8 text up to 256 KiB. Opening uses this request even if the format is unsupported. For other files use download.</small>
            </>}
            {requester && ready && pending &&
              <button className={canExport && (r.action === "open" || r.action === "recover") ? "secondary" : ""}
                onClick={() => void run(() => complete())}>
                {r.action === "renew" || r.action === "rotate" ? names[r.action] : canExport ? "Open and download plaintext" : "Verify and discard"}
              </button>}
            {requester && pending &&
              <button className="link" onClick={() => void run(() => apply(withdrawVault(v, r, device), "withdraw",
                "Request withdrawn locally. Send the withdrawal to every custodian."))}>Withdraw request</button>}
            {requester && withdrawn &&
              <button className="secondary" onClick={() => void run(() => sendPacket(withdrawn))}>Download withdrawal</button>}
            <button className="link" onClick={() => focus(v.id)}>Back to vault</button>
          </>}
          {exportBlocked && (!r || requester) && <p>This workspace verifies and discards plaintext. Downloads are blocked.</p>}
        </>}
        </div>
      </fieldset>
      {activity && <div className="vault-activity">
        <h3>Recent activity · {r ? "selected request" : "this revision"}</h3>
        <ul>{activity.slice(0, 4).map((a, i) => <li key={i}><span>{a.label}</span><small>{utc(a.at)}</small></li>)}</ul>
      </div>}
      <details>
        <summary>How to exchange files</summary>
        <p>Verify the owner and requester first. Import the owner’s signed vault before the request. Send signed decisions to the requester using an approved channel.</p>
        <p>Check clocks and confirm the latest revision before voting. Share every revision in order. Decisions, withdrawals and replacements apply only where imported. They cannot recall released shares or downloaded files.</p>
      </details>
    </section>
    </div>
  </div>;
}
