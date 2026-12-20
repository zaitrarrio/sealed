import { useState } from "react";
import { useSealedReader } from "./SealedReader";
import { comparison, inspect, maxFile, peer, prepare, receive, type Delivery } from "./delivery";
import { active, canExport, identifier, save, saveJSON, type Commit, type Profile } from "./workspace";

type Props = { profile: Profile; label: (id: string) => string; commit: Commit; devices: () => void; initialRecipient?: string; initialSending?: boolean };
export function Transfer({ profile, label, commit, devices, initialRecipient, initialSending }: Props) {
  const [sending, setSending] = useState(!!initialSending);
  const [recipient, setRecipient] = useState(initialRecipient ?? "");
  const [file, setFile] = useState<File>();
  const [item, setItem] = useState<Delivery>();
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState("");
  const [code, setCode] = useState("");
  const trusted = active(profile);
  const reader = useSealedReader(canExport, trusted);
  const peers = trusted.slice(1);
  const target = peers.find(d => d.id === recipient);

  function reset(send: boolean) {
    setSending(send); setRecipient(""); setFile(undefined); setItem(undefined);
    setConfirmed(false); setError(""); setResult(""); setCode("");
  }
  async function run(job: () => Promise<void>) {
    setBusy(true); setError("");
    try { await job(); }
    catch (e) { setError(e instanceof Error ? e.message : "Delivery failed. Try again."); }
    finally { setBusy(false); }
  }
  async function send() {
    if (!file || !confirmed) return;
    peer(profile, recipient);
    if (file.size > maxFile || !file.size) throw new Error("Choose a nonempty file up to 8 MiB.");
    const bytes = new Uint8Array(await file.arrayBuffer());
    try {
      const delivery = prepare(profile, recipient, bytes);
      await commit({}, "send", delivery.id);
      peer(profile, recipient);
      if (Date.now() >= delivery.expires) throw new Error("Time expired. Send again.");
      saveJSON("sealed-delivery.json", delivery);
      reset(true); setCode(comparison(delivery));
      setResult("Encrypted for " + label(recipient) + ". Pass the downloaded package through your approved channel. Compare this code within 30 minutes.");
    } finally { bytes.fill(0); }
  }
  async function load(input: File) {
    reset(false);
    try {
      if (input.size > 12 * 1024 * 1024) throw new Error();
      const delivery = JSON.parse(await input.text()) as Delivery;
      inspect(profile, delivery);
      setCode(comparison(delivery));
      setItem(delivery);
    } catch {
      await commit({}, "deny", identifier(), "invalid");
      throw new Error("Blocked. Verify both devices, then ask for a fresh package addressed to this device.");
    }
  }
  async function decide(allow: boolean, view = false) {
    if (!item) return;
    const used = [...profile.used, item.id];
    if (!allow) {
      await commit({ used }, "deny", item.id, "denied");
      reset(false); setResult("Declined. This workspace will refuse the same delivery again.");
      return;
    }
    if (!confirmed) return;
    let bytes: Uint8Array;
    try { bytes = receive(profile, item); }
    catch {
      await commit({}, "deny", item.id, "invalid"); reset(false);
      throw new Error("Verification failed. Check the sender, expiry and policy on both devices.");
    }
    try {
      await commit({ used }, "receive", item.id);
      inspect(profile, item);
      if (view && canExport) {
        reset(false);
        reader.open(bytes, { deviceId: profile.device.public.id, requestId: item.id, expiresAt: item.expires,
          requiredIds: [item.packet.sender] });
        setResult("Verified and opened in Sealed Reader. Ask the sender for a new package to open it again.");
        return;
      }
      if (canExport) {
        await commit({ used }, "export", item.id);
        inspect(profile, item);
        save("sealed-received.bin", new Blob([new Uint8Array(bytes)], { type: "application/octet-stream" }));
      }
      reset(false); setResult("Verified from " + label(item.packet.sender) + " · " + bytes.length + " bytes. " +
        (canExport ? "Download requested. Protect the clear copy." : "File discarded after verification. Export is disabled."));
    } finally { bytes.fill(0); }
  }
  if (reader.view) return reader.view;
  return <div className="split private-transfer">
    <div className="stage"><div className="focus">
      <div className="eyebrow">{code ? "Compare in person" : "Private delivery"}</div>
      {code ? <code className="big-code">{code}</code> :
        <div className="orbit" aria-hidden="true"><svg viewBox="0 0 80 80">
          <path d="M24 34V23a16 16 0 0 1 32 0v11M15 34h50v36H15zM40 49v8"/>
        </svg></div>}
      <h2>{code ? "Match both codes" : "One verified device"}</h2>
      <p>{code ? "If the codes differ, decline the package and contact the sender." :
        "Files stay off the relay. Only the selected key can open the package."}</p>
    </div></div>
    <section className="panel">
      <div className="eyebrow">Offline packet · Private delivery</div>
      <div className="row tabs" role="group" aria-label="Direction">{[false, true].map(value => <button key={String(value)}
        className="secondary" disabled={busy} aria-pressed={sending === value} onClick={() => { if (result || sending !== value) reset(value); }}>
        {value ? "Send" : "Receive"}</button>)}</div>
      {result ? <><h1>Delivery record</h1><p role="status">{result}</p>
        <button onClick={() => reset(false)}>New session</button></> : <>
        <h1>{sending ? "Send a file" : "Receive a file"}</h1>
        {!peers.length ? <>
          <p>Start by exchanging public device cards. You’ll need to verify each other before sending or receiving a file.</p>
          <button onClick={devices}>Add a device</button>
        </> : sending ? <>
          <label>Send to<select disabled={busy} value={recipient} onChange={e => { setRecipient(e.target.value); setFile(undefined); setConfirmed(false); }}>
            <option value="">Select a verified device</option>
            {peers.map(d => <option key={d.id} value={d.id}>{label(d.id)} · {d.id.slice(0, 10)}</option>)}
          </select></label>
          {target && <>
            <code className="fingerprint">{target.id}</code>
            <label>File · up to 8 MiB<input key={recipient} type="file" disabled={busy} onChange={e => {
              setConfirmed(false);
              try { peer(profile, recipient); setFile(e.target.files?.[0]); setError(""); }
              catch { e.target.value = ""; setFile(undefined); setError("Verify the recipient again before selecting a file."); }
            }}/></label>
            <label className="check"><input type="checkbox" disabled={busy} checked={confirmed} onChange={e => setConfirmed(e.target.checked)}/>
              I confirmed the recipient and fingerprint.</label>
            <button disabled={busy || !file || !confirmed} onClick={() => run(send)}>Seal for {label(recipient)}</button>
          </>}
        </> : item ? <>
          <p>Claimed sender · {label(item.packet.sender)}. The signature will be verified before release.</p>
          <label className="check"><input type="checkbox" disabled={busy} checked={confirmed} onChange={e => setConfirmed(e.target.checked)}/>
            The sender and I see the same code.</label>
          <button disabled={!confirmed || busy} onClick={() => run(() => decide(true))}>{canExport ? "Verify and save" : "Verify and discard"}</button>
          {canExport && <>
            <button className="secondary" disabled={!confirmed || busy} onClick={() => run(() => decide(true, true))}>Open in Sealed Reader</button>
            <small>Reader accepts UTF-8 text up to 256 KiB. This uses the delivery even if the file cannot be displayed.</small>
          </>}
          <button className="secondary" disabled={busy} onClick={() => run(() => decide(false))}>Decline</button>
        </> : <>
          <p>Choose the encrypted package you received. You can decline it before opening.</p>
          <label>Delivery package<input type="file" disabled={busy} onChange={e => {
            const input = e.target.files?.[0]; e.target.value = "";
            if (input) void run(() => load(input));
          }}/></label>
        </>}
      </>}
      {error && <p role="alert" className="error">{error}</p>}
      <div className="enterprise-policy"><span>Hybrid v2 · Software keys</span><strong>{canExport ? "Clear downloads allowed" : "Clear downloads blocked"}</strong></div>
      <details><summary>How this packet is protected</summary>
        <p>P-256 and ML-KEM-1024 protect the key. Sealed checks an ML-DSA-87 signature before releasing the content. Use the approved channel to exchange the signed package within 30 minutes.</p>
      </details>
    </section>
  </div>;
}
