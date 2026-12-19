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
import "./vault.css";

interface Props {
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
function Indicator({ caption, primary, progress }: { caption: string; primary: string; progress: number }) {
  return <div className="vault-indicator">
    <svg viewBox="0 0 220 220" aria-hidden="true">
      <circle cx="110" cy="110" r="96" fill="none" stroke="#344955" strokeWidth="5"/>
      <circle cx="110" cy="110" r="96" fill="none" stroke="#97efce" strokeWidth="5" strokeLinecap="round"
        transform="rotate(-90 110 110)" pathLength="100" strokeDasharray={Math.min(100, Math.max(0, 100 * progress)) + " 100"}/>
    </svg>
    <div><strong>{primary}</strong><small>{caption}</small></div>
  </div>;
}

/** Independent clients exchange signed files. No background broker or implied global revocation. */
export function VaultPanel({ device, trusted, state, commit, canExport, label }: Props) {
  const shelf = (state ?? []) as Shelf;
  const me = device.public.id;
  const [vaultId, selectVault] = useState(shelf[0]?.vault.id ?? "");
  const [requestId, selectRequest] = useState("");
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
  const selectedPeers = trusted.filter((d) => d.id !== me && selected.includes(d.id));
  const members = [device.public, ...selectedPeers];
  const minimum = (v?.circle ?? circle) ? 3 : 2;
  const quorum = v?.threshold ?? Math.max(minimum, Math.min(members.length, threshold));
  const expired = !!v?.leaseUntil && v.leaseUntil <= now;
  const yes = entry?.votes.filter((vote) => vote.approved) ?? [];
  const mine = entry?.votes.find((vote) => vote.voter === me);
  const withdrawn = entry?.withdrawals[0];
  const missingOwner = !!v && !!r && (v.circle || r.action !== "open") && !yes.some((vote) => vote.voter === v.owner.id);
  const missingOfficer = r?.action === "recover" && !yes.some((vote) => vote.voter === v?.emergency?.id);
  const ready = yes.length >= quorum && !missingOwner && !missingOfficer;
  const over = !!entry && (closed(entry) || entry.request.expiresAt <= now);
  const code = r ? short(hash(r)) : "";
  const trustedName = (id: string) => (id === me ? "This device" : label(id)) + " · " + short(id);
  const pin = (id: string) => {
    const pinned = trusted.find((d) => d.id === id);
    if (!pinned) throw new Error("Verify this device in Devices first. Revoked or expired devices cannot participate.");
    return pinned;
  };

  function focus(id: string, next = "") {
    selectVault(id); selectRequest(next); setAction("open"); setPurpose(""); setConfirmHold(false); setNotified(false);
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
    await apply(result, approved ? "approve" : "deny", "Decision signed. Return your decision file to the requester.");
  }

  async function complete() {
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
    {members.length < quorum && <p>Verify and select at least {quorum - 1} other custodians. Assign one device per person.</p>}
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
  const pending = !over && !leaseBlocked;
  const decision = withdrawn ? "Withdrawn" : entry?.completed ? (canExport ? "Released" : "Verified")
    : entry?.votes.some((vote) => !vote.approved) ? "Denied"
    : over || leaseBlocked ? "Expired" : ready ? "Approved" : "Awaiting approvals";
  const count = v?.holders.length ?? members.length;
  const primary = r ? yes.length + " / " + quorum : count < quorum ? String(count) : quorum + " of " + count;
  const caption = r ? decision : count < quorum ? "of " + quorum + " minimum" : "Approvals required";
  return <div className="split vault-panel">
    <div className="stage">
      <div className="vault-stage">
        <Indicator primary={primary} caption={caption} progress={r ? yes.length / quorum : count >= quorum ? quorum / count : 0}/>
        {v && <p>Revision {v.revision} · {v.hold ? "Legal hold active" : "No legal hold"}</p>}
        {v?.leaseUntil != null && <p>{expired ? "Lease ended " : "Lease ends "}{utc(v.leaseUntil)}</p>}
        {r && pending && <p>{missingOwner && "Owner approval required. "}{missingOfficer && "Emergency officer approval required."}</p>}
        {!v && <p>{circle ? "The owner must approve each release and renewal. The lease lasts four hours." :
          "Any quorum of custodians can approve an ordinary release. No lease applies."}</p>}
        {v && <details>
          <summary>View {count} custodians</summary>
          <ul>{v.holders.map((d) => <li key={d.id}>
            {trustedName(d.id)}{d.id === v.owner.id && " · owner"}{d.id === v.emergency?.id && " · emergency officer"}
            {entry?.votes.filter((x) => x.voter === d.id).map((x) => x.approved ? " · approved" : " · denied")}
          </li>)}</ul>
        </details>}
      </div>
    </div>
    <section className="panel">
      <div className="eyebrow">Vaults · Offline exchange</div>
      <h1>{!v ? "Create a vault" : r ? names[r.action] : v.circle ? "Circle Vault" : "Data Vault"}</h1>
      <fieldset disabled={busy} className="vault-controls">
        {shelf.length > 0 && <label>Vault
          <select value={v?.id ?? ""} onChange={(e) => focus(e.target.value)}>
            <option value="">Create a vault</option>
            {shelf.map((s) => <option key={s.vault.id} value={s.vault.id}>{title(s.vault)}</option>)}
          </select>
        </label>}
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
          {volume.cases.length > 0 && <label>Request
            <select value={r?.id ?? ""} onChange={(e) => focus(v.id, e.target.value)}>
              <option value="">New request</option>
              {volume.cases.map(({ request: q }) =>
                <option key={q.id} value={q.id}>{names[q.action]} · {short(q.id)}</option>)}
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
            <button disabled={!purpose.trim() || leaseBlocked || (action === "recover" && !notified) || (action === "rotate" && members.length < quorum)}
              onClick={() => void run(request)}>Sign {action === "recover" ? "5" : "30"}-minute request</button>
            {owner && <details>
              <summary>Manage legal hold</summary>
              <p>A hold preserves the record across lease expiry and key changes. Keep prior revisions in approved storage. Changing this policy closes outstanding requests. Disposal is disabled.</p>
              <label><input type="checkbox" checked={confirmHold} onChange={(e) => setConfirmHold(e.target.checked)}/>
                I have authority to {v.hold ? "release" : "apply"} this hold.</label>
              <button className="secondary" disabled={!confirmHold} onClick={() => void run(changeHold)}>
                {v.hold ? "Release legal hold" : "Apply legal hold"}
              </button>
            </details>}
          </>}
          {entry && r && <>
            <div className="vault-review">
              <strong>{trustedName(r.requester.id)}</strong>
              <p dir="auto">{r.purpose}</p>
              <p>{names[r.action]} · until {utc(r.expiresAt)}</p>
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
            {mine && !requester && !withdrawn && (!over || !mine.approved) && !leaseBlocked &&
              <button onClick={() => void run(() => sendPacket(mine))}>Download signed decision</button>}
            {requester && ready && pending &&
              <button onClick={() => void run(complete)}>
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
        <label className="vault-import">Import vault, request, decision or withdrawal
          <input type="file" accept=".json,application/json" onChange={(e) => {
            const input = e.target.files?.[0];
            e.target.value = "";
            if (input) void run(() => loadPacket(input));
          }}/>
        </label>
      </fieldset>
      {busy && <p role="status">Verifying and saving…</p>}
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      <details>
        <summary>How to exchange files</summary>
        <p>Verify the owner and requester first. Import the owner’s signed vault before the request. Send signed decisions to the requester using an approved channel.</p>
        <p>Check clocks and confirm the latest revision before voting. Share every revision in order. Decisions, withdrawals and replacements apply only where imported. They cannot recall released shares or downloaded files.</p>
      </details>
    </section>
  </div>;
}
