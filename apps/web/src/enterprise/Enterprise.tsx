import { useEffect, useRef, useState, type FormEvent } from "react";
import { BrandMark as Mark } from "../components/brand-mark";
import { MANAGED } from "../lib/managed";
import { Devices } from "./Devices";
import { Review } from "./Review";
import { Transfer } from "./Transfer";
import { VaultPanel } from "./VaultPanel";
import {
  active, build, canExport, exists, identifier, policy, unlock, unsupported, write, type Commit, type Session,
} from "./workspace";

const pages = ["Transfer", "Vaults", "Devices", "Review"] as const;
const idle = 5 * 60_000;
// A route only selects the initial view. It cannot change the managed build policy.
const enterVaults = !MANAGED && /^\/enterprise\/vaults\/?$/.test(location.pathname);
function Welcome({ enter }: { enter: (s: Session) => void }) {
  const [known, setKnown] = useState<boolean>();
  const [error, fail] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!unsupported && window.isSecureContext) void exists().then(setKnown).catch(() => fail("Allow local browser storage and reload."));
  }, []);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (known === undefined || busy) return;
    const form = new FormData(event.currentTarget);
    const password = String(form.get("passphrase"));
    if (!known && password !== form.get("confirmation")) { fail("The passphrases differ. Try again."); return; }
    setBusy(true); fail("");
    try { enter(await unlock(password, !known)); }
    catch { fail("Unable to unlock. Check the passphrase, time and storage, then reload and try again."); }
    finally { setBusy(false); }
  }
  const ineligible = unsupported || !window.isSecureContext;
  return <div className="split welcome">
    <div className="stage"><div className="focus">
      <div className="orbit"><Mark/></div>
      <div className="eyebrow">Sealed Enterprise</div>
      <h2>{enterVaults ? "Share control of a file." : "Decide who can open it."}</h2>
      <p>{enterVaults ? "Use Data Vault for group approval or Circle Vault when the owner must also approve." :
        "Send a file to one device or require several people to approve access."}</p>
    </div></div>
    <section className="panel">
      <div className="eyebrow">{MANAGED ? "Isolated build" : "Preview"} · Software keys</div>
      {ineligible ? <><h1>Device blocked</h1><p role="alert">{unsupported ?
        "This installation requires verified hardware keys. This browser edition cannot qualify. Contact your administrator." :
        "Open this workspace over HTTPS or on localhost."}</p></> :
        <><h1>{known ? "Welcome back" : known === false ? (enterVaults ? "Set up your vaults" : "Set up this device") : "Checking storage"}</h1>
          {known !== undefined && <>
            <p>{known ? "Unlock the encrypted workspace stored in this browser." :
              "Use a unique passphrase of at least 12 characters. Losing this passphrase or clearing browser data loses your device key."}</p>
            <form onSubmit={submit} className="list">
              <label>Passphrase<input type="password" name="passphrase" required minLength={12} maxLength={512}
                autoComplete={known ? "current-password" : "new-password"}/></label>
              {!known && <label>Confirm passphrase<input type="password" name="confirmation" required minLength={12} maxLength={512} autoComplete="new-password"/></label>}
              <button disabled={busy}>{busy ? "Opening…" : known ? "Unlock workspace" : "Create workspace"}</button>
            </form>
          </>}
          {error && <p role="alert" className="error">{error}</p>}
        </>}
      <small>Evaluation only · Use synthetic files. Locks after five minutes of inactivity.</small>
      {!MANAGED && <a href="/">Back to Sealed</a>}
    </section>
  </div>;
}

export function Enterprise() {
  const [session, display] = useState<Session>();
  const current = useRef<Session | undefined>(undefined);
  const [page, setPage] = useState<typeof pages[number]>(enterVaults ? "Vaults" : "Transfer");
  const generation = useRef(0);
  const until = useRef(0);
  const updating = useRef(false);
  const [, tick] = useState(0);
  function lock() {
    generation.current++;
    current.current = undefined; display(undefined); setPage(enterVaults ? "Vaults" : "Transfer");
  }
  useEffect(() => {
    const touch = () => {
      if (!current.current) return;
      if (Date.now() >= until.current) lock();
      else until.current = Date.now() + idle;
    };
    const check = () => {
      if (!current.current) return;
      if (Date.now() >= until.current || !active(current.current.profile).length) lock();
      else tick(n => n + 1);
    };
    const timer = window.setInterval(check, 5000);
    window.addEventListener("pagehide", lock);
    window.addEventListener("pageshow", check);
    window.addEventListener("focus", check);
    window.addEventListener("pointerdown", touch);
    window.addEventListener("keydown", touch);
    return () => {
      clearInterval(timer);
      window.removeEventListener("pagehide", lock);
      window.removeEventListener("pageshow", check);
      window.removeEventListener("focus", check);
      window.removeEventListener("pointerdown", touch);
      window.removeEventListener("keydown", touch);
    };
  }, []);
  const epoch = generation.current;
  const enter = (s: Session) => {
    if (generation.current !== epoch) return;
    until.current = Date.now() + idle;
    current.current = s; display(s);
  };
  const profile = session?.profile;
  const trusted = profile ? active(profile) : [];
  const label = (id: string) => id === profile?.device.public.id ? "This device" :
    profile?.contacts.find(c => c.card.device.id === id)?.name ?? "Unknown";
  // A single handler may commit 'open' followed by 'export'. Invalidate its
  // continuation on navigation, concurrent changes, expiry, or manual lock.
  let expected = session;
  const commit: Commit = async (patch, action, id, reason) => {
    const valid = () => generation.current === epoch && expected && current.current === expected
      && Date.now() < until.current && trusted.length > 0 && active(expected.profile).length === trusted.length;
    if (updating.current || !expected || !valid()) throw new Error("Workspace changed. Check your devices and try again.");
    updating.current = true;
    try {
      const saved = await write(expected, { ...expected.profile, ...patch }, action, id, reason);
      if (!valid()) {
        if (current.current === expected) lock();
        throw new Error("Workspace locked or device expired.");
      }
      expected = saved; current.current = saved; display(saved);
    } finally { updating.current = false; }
  };
  const navigate = (next: typeof pages[number]) => {
    if (updating.current) return;
    if (page !== next) { generation.current++; setPage(next); }
  };
  return <div className="enterprise">
    <header>
      {MANAGED ? <div className="brand"><Mark/>Sealed</div> :
        <a className="brand" href="/" aria-label="Back to Sealed"><Mark/>Sealed</a>}
      {profile && <>
        <nav aria-label="Workspace">{pages.map(name =>
          <button key={name} className="link" aria-current={page === name ? "page" : undefined}
            onClick={() => navigate(name)}>{name}</button>)}</nav>
        <button className="secondary" onClick={lock}>Lock</button>
      </>}
    </header>
    <main>
      {!profile ? <Welcome enter={enter}/> : <>
        {profile.log.length >= 2000 && <p className="error">Archive your receipts now. At 2,048 events this workspace becomes read-only.</p>}
        {page === "Devices" && <Devices profile={profile} commit={commit}/>}
        {page === "Transfer" && <Transfer profile={profile} commit={commit} label={label} devices={() => navigate("Devices")}/>}
        {page === "Vaults" && <VaultPanel device={profile.device} trusted={trusted} state={profile.vaults} label={label}
          canExport={canExport} commit={(vaults, action, id, reason) => commit({ vaults }, action, id, reason)}/>}
        {page === "Review" && <Review log={profile.log} trusted={trusted} label={label} trials={profile.trials}
          build={build} policy={policy} record={trials => commit({ trials }, "trial", identifier())}/>}
      </>}
    </main>
    <footer>{!MANAGED && <a href="/">Back to transfers</a>}<span>Enterprise pilot · Synthetic data only</span><span>{policy} · {build.slice(0, 10)}</span></footer>
  </div>;
}
