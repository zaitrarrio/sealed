import { useState } from "react";
import { card, checkCard, enroll, identifier, saveJSON, type Card, type Commit, type Profile } from "./workspace";

export function Devices({ profile, commit }: { profile: Profile; commit: Commit }) {
  const [pending, setPending] = useState<Card>();
  const [name, setName] = useState("");
  const [checked, setChecked] = useState(false);
  const [remove, setRemove] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const own = profile.device.public.id;
  async function run(job: () => Promise<void>) {
    setBusy(true); setError("");
    try { await job(); }
    catch (e) { setError(e instanceof Error ? e.message : "Unable to complete enrollment."); }
    finally { setBusy(false); }
  }
  async function load(file: File) {
    setPending(undefined); setChecked(false); setName("");
    try {
      if (file.size > 24000) throw new Error();
      const proof = JSON.parse(await file.text()) as Card;
      checkCard(proof);
      setPending(proof);
    } catch {
      await commit({}, "deny", identifier(), "invalid");
      throw new Error("Invalid or expired card. Export a new one and check both clocks.");
    }
  }
  async function pin() {
    if (!pending || !checked) return;
    const contacts = enroll(profile, pending, name);
    await commit({ contacts }, "enroll", pending.device.id);
    setPending(undefined); setChecked(false); setName("");
  }
  async function revoke(id: string) {
    const contacts = profile.contacts.map(c => c.card.device.id === id ? { ...c, revoked: true } : c);
    await commit({ contacts }, "revoke", id);
    setRemove("");
  }
  return <div className="split">
    <div className="stage"><div className="focus">
      <div className="eyebrow">This device · Software key</div>
      <h2>My fingerprint</h2>
      <code className="fingerprint" data-testid="my-id">{own}</code>
      <p>Share this public card. Confirm the entire fingerprint in person or over a separate trusted channel.</p>
      <button disabled={busy} className="secondary" onClick={() => run(async () => {
        const proof = card(profile.device);
        await commit({}, "export", own);
        saveJSON("sealed-device.json", proof);
      })}>Save my card</button>
      <small>Cards expire after 15 minutes.</small>
    </div></div>
    <section className="panel">
      <div className="eyebrow">Device trust</div><h1>Verify a device</h1>
      <p>Exchange cards in both directions. Each verification lasts 30 days on this browser.</p>
      <label>Import device card<input type="file" disabled={busy} onChange={e => {
        const file = e.target.files?.[0]; e.target.value = "";
        if (file) void run(() => load(file));
      }}/></label>
      {pending && <>
        <code className="fingerprint">{pending.device.id}</code>
        <label>Device name<input autoComplete="off" maxLength={40} value={name} onChange={e => setName(e.target.value)}/></label>
        <label className="check"><input type="checkbox" checked={checked} onChange={e => setChecked(e.target.checked)}/>
          I compared the full fingerprint with the other device.</label>
        <button disabled={busy || !checked || !name.trim()} onClick={() => run(pin)}>Verify device</button>
      </>}
      {error && <p role="alert" className="error">{error}</p>}
      <h2>Device list</h2>
      {!profile.contacts.length && <p>No other devices yet.</p>}
      {profile.contacts.map(c => {
        const id = c.card.device.id;
        return <div key={id} className="line">
          <div><strong>{c.name}</strong><small>{id.slice(0, 10)} · {c.revoked ? "Revoked" :
            c.until <= Date.now() ? "Expired" : "Verified until " + new Date(c.until).toLocaleDateString()}</small></div>
          {!c.revoked && (remove !== id ?
            <button className="link" onClick={() => setRemove(id)}>Revoke</button> :
            <div className="list"><p>Block this key here. Notify other devices and replace this holder in any vaults. Existing copies remain.</p>
              <div className="row"><button className="secondary" disabled={busy} onClick={() => run(() => revoke(id))}>Confirm revocation</button>
                <button className="link" onClick={() => setRemove("")}>Cancel</button></div></div>)}
        </div>;
      })}
    </section>
  </div>;
}
