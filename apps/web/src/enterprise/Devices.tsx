import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { MANAGED } from "../lib/managed";
import { DirectoryAvatar, Fingerprint } from "../components/directory";
import { filterFleet, fleet, inventory, type FleetFilter } from "./fleet";
import { card, checkCard, enroll, identifier, saveJSON, type Card, type Commit, type Profile } from "./workspace";

// Keep the env guard inline so even an accidentally enabled preview flag cannot
// make the isolated bundler emit the QR, network or camera chunk.
const Exchange = import.meta.env.VITE_SEALED_CARD_EXCHANGE === "1"
  && (import.meta.env.VITE_SEALED_MANAGED === undefined || import.meta.env.VITE_SEALED_MANAGED === "0")
  && !MANAGED
  ? lazy(() => import("./CardExchange").catch(() => ({
    default: () => <small>QR exchange unavailable. Use signed card files.</small>,
  }))) : null;

type Props = { profile: Profile; commit: Commit; onSend?: (id: string) => void };
const labels = { eligible: "Verified", revoked: "Revoked", expired: "Expired", blocked: "Blocked" };

export function Devices({ profile, commit, onSend }: Props) {
  const [pending, setPending] = useState<Card>();
  const [name, setName] = useState("");
  const [checked, setChecked] = useState(false);
  const [remove, setRemove] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState<FleetFilter>("all");
  const picker = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const expectedKey = useRef<string | undefined>(undefined);
  const comparison = useRef<HTMLHeadingElement>(null);
  const problem = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (error) problem.current?.focus();
    else if (pending) comparison.current?.focus();
  }, [pending, error]);
  function chooseCard(expected?: string) {
    expectedKey.current = expected;
    picker.current?.click();
  }
  const own = profile.device.public.id;
  const now = Date.now();
  const rows = fleet(profile, now);
  const visible = filterFleet(rows, filter);
  const eligible = rows.filter(row => row.state === "eligible").length;
  const flagged = rows.length - eligible;
  const pendingExpired = pending && (now < pending.issued || now - pending.issued >= 15 * 60_000);

  async function run(job: () => Promise<void>) {
    setBusy(true); setError("");
    try { await job(); }
    catch (e) { setError(e instanceof Error ? e.message : "Unable to complete enrollment."); }
    finally { setBusy(false); }
  }
  function reset() {
    setPending(undefined); setChecked(false); setName(""); setRemove(""); setError("");
  }
  async function exportCard() {
    const proof = card(profile.device);
    await commit({}, "export", own);
    return proof;
  }
  async function load(file: Blob, expected?: string) {
    reset();
    let proof: Card;
    try {
      if (file.size > 24000) throw new Error();
      proof = JSON.parse(await file.text()) as Card;
      checkCard(proof);
    } catch {
      await commit({}, "deny", identifier(), "invalid");
      throw new Error("Invalid or expired card. Export a new one and check both clocks.");
    }
    const id = proof.device.id;
    const prior = profile.contacts.find(c => c.card.device.id === id);
    if (expected && expected !== id) {
      await commit({}, "deny", identifier(), "invalid");
      throw new Error("This card has a different key. Verify the change independently before enrolling a new device.");
    }
    if (prior?.revoked || id === own || (prior && proof.issued <= prior.card.issued)) {
      await commit({}, "deny", identifier(), "invalid");
      throw new Error(prior?.revoked ? "Revoked keys cannot be restored. Ask for a new key." :
        id === own ? "This is your own card. Ask for the other device’s card." : "Ask for a more recent card from that device.");
    }
    setPending(proof); setName(prior?.name ?? "");
  }
  async function pin() {
    if (!pending || !checked) return;
    const contacts = enroll(profile, pending, name);
    await commit({ contacts }, "enroll", pending.device.id);
    reset(); setFilter("all");
  }
  async function revoke(id: string) {
    const contacts = profile.contacts.map(c => c.card.device.id === id ? { ...c, revoked: true } : c);
    await commit({ contacts }, "revoke", id);
    reset(); setFilter("all");
  }
  async function exportInventory() {
    const report = inventory(profile, filter, Date.now());
    if (!report.devices.length) throw new Error("No devices match this filter.");
    await commit({}, "export", identifier());
    saveJSON("sealed-inventory.json", report);
  }
  function show(next: FleetFilter) {
    setRemove(""); setFilter(next);
  }
  return <div className="directory">
    <div className="dir-pair">
      <section className="dir-card">
        <div className="dir-bar">
          <div className="dir-label">This device · Software key</div>
          <span className="dir-tag">Card valid for 15 min</span>
        </div>
        <h1>My verification card</h1>
        <Fingerprint value={own} testId="my-id" />
        <div className="dir-actions">
          <button disabled={busy} onClick={() => chooseCard()}>Import card</button>
          <input ref={picker} aria-label="Import device card" type="file" hidden disabled={busy} onChange={e => {
            const file = e.target.files?.[0]; e.target.value = "";
            const expected = expectedKey.current;
            if (file) void run(() => load(file, expected));
          }}/>
          <button disabled={busy} className="secondary" onClick={() => run(async () => {
            saveJSON("sealed-device.json", await exportCard());
          })}>Save my card</button>
        </div>
        {Exchange && !pending && <Suspense fallback={<small>Loading card exchange…</small>}>
          <Exchange busy={busy} run={run} receive={load} create={exportCard}/>
        </Suspense>}
        <p>Exchange signed cards. Compare both fingerprints independently.</p>
      </section>
      <section className="dir-card">
        <div className="dir-bar">
          <div className="dir-label">Local fleet · This browser</div>
          {flagged > 0 && <span className="dir-tag caution">{flagged} {flagged === 1 ? "needs" : "need"} help</span>}
        </div>
        <h2>{rows.length ? eligible + " of " + rows.length + " eligible" : "No other devices yet"}</h2>
        <p>Verified peers can receive files for 30 days. Revoked devices need new keys.</p>
        {rows.length > 0 && <div className="dir-actions">
          {flagged > 0 && <button className="dir-link" disabled={busy} onClick={() => {
            show("attention"); list.current?.focus();
          }}>View flagged devices</button>}
          <button disabled={busy || !visible.length} className="dir-link" onClick={() => run(exportInventory)}>Export inventory</button>
        </div>}
        {rows.length > 0 && <small>JSON includes only filtered peer IDs, trust status and workspace metadata.</small>}
      </section>
    </div>
    {error && <p ref={problem} tabIndex={-1} role="alert" className="error">{error}</p>}
    {pending && <section className="dir-card">
      <h2 ref={comparison} tabIndex={-1}>Compare both fingerprints</h2>
      <p>Read the full value on the other device or confirm it over a separate trusted channel.</p>
      <code className="fingerprint">{pending.device.id}</code>
      {pendingExpired && <p className="error" role="alert">This card is no longer valid. Import a fresh card and check both clocks.</p>}
      <label>Device name<input autoComplete="off" maxLength={40} disabled={busy} value={name} onChange={e => setName(e.target.value)}/></label>
      <label className="check"><input type="checkbox" disabled={busy || pendingExpired} checked={checked} onChange={e => setChecked(e.target.checked)}/>
        I compared the full fingerprint with the other device.</label>
      <div className="dir-actions">
        <button disabled={busy || pendingExpired || !checked || !name.trim()} onClick={() => run(pin)}>Verify device</button>
        <button className="secondary" disabled={busy} onClick={reset}>Cancel</button>
      </div>
    </section>}
    <section className="dir-list">
      <div ref={list} className="dir-bar" tabIndex={-1}>
        <h2>Workspace devices</h2>
        <div className="dir-tabs" role="group" aria-label="Filter workspace devices">
          {([["all", "All", rows.length], ["eligible", "Verified", eligible], ["attention", "Needs help", flagged]] as const)
            .map(([key, title, count]) => <button key={key} aria-pressed={filter === key} disabled={busy}
              onClick={() => show(key)}>{title} ({count})</button>)}
        </div>
      </div>
      {!visible.length && <p className="dir-empty">{rows.length ? "No devices match this filter." : "Import a signed card to verify your first device."}</p>}
      {visible.map(({ id, name, state, until }) => <div key={id} className="dir-item line">
        <DirectoryAvatar name={name} warning={state !== "eligible"}/>
        <div className="dir-info">
          <div className="dir-actions">
            <strong>{name}</strong>
            <span className={"dir-tag" + (state === "eligible" ? "" : " caution")}>{labels[state]}</span>
          </div>
          <small>{state === "eligible" ? "Verified until " + new Date(until).toLocaleString() :
            state === "revoked" ? "Request a new key and replace this holder in any vaults." :
            state === "expired" ? "Ask for a new signed card from this device." : "Check the device clocks and workspace policy."}</small>
          <details><summary>Fingerprint</summary><Fingerprint value={id} /></details>
        </div>
        {remove === id ? <div className="dir-confirm">
          <p>Block this key here permanently. Notify other devices and replace this holder in any vaults. Existing copies remain.</p>
          <div className="dir-actions">
            <button className="secondary" disabled={busy} onClick={() => run(() => revoke(id))}>Confirm revocation</button>
            <button className="dir-link" disabled={busy} onClick={() => setRemove("")}>Cancel</button>
          </div>
        </div> : <div className="dir-actions">
          {state === "eligible" && onSend && <button className="secondary" disabled={busy || !!pending} onClick={() => {
            if (fleet(profile, Date.now()).find(row => row.id === id)?.state === "eligible") onSend(id);
            else setError("Device trust changed. Review the current status before sending.");
          }}>Send file</button>}
          {state === "expired" && <button className="secondary" disabled={busy}
            onClick={() => chooseCard(id)}>Re-verify</button>}
          {state !== "revoked" && <button className="dir-link dir-danger" disabled={busy || !!pending} onClick={() => setRemove(id)}>Revoke</button>}
        </div>}
      </div>)}
    </section>
  </div>;
}
