import { unreadDeliveries } from "@sealed/core";
import { useCallback, useEffect, useState } from "react";
import { Link, NavLink, useLocation } from "react-router";
import { useActivity } from "../lib/activity";
import { versionLine } from "../lib/config";
import { useInbox } from "../lib/inbox";
import { setSelection } from "../lib/selection";
import { session, useSession } from "../lib/session";
import { verifyOperation } from "../lib/verify-operation";
import { describeWebAuthnError } from "../lib/webauthn";
import { Drawer } from "./Drawer";
import { FontNotices } from "./font-notices";
import { BrandMark } from "./ui";
import { NavItem } from "./workspace-nav";
import { WorkspaceAccountLink } from "./workspace-sign-in";

const LOCK = "sealed-screen-locked";
const TIMEOUT = 5 * 60_000;

/** Screen privacy only. A workspace unlock never grants access to a transfer or vault. */
export function useWorkspaceLock() {
  const s = useSession();
  const [locked, setLocked] = useState(() => {
    try { return localStorage.getItem(LOCK) === "1"; } catch { return false; }
  });
  const lock = useCallback(() => {
    setLocked(true);
    setSelection([]);
    localStorage.setItem(LOCK, "1");
  }, []);
  const enabled = !!s.profile.passkeyRegistered && s.active;
  useEffect(() => {
    if (!enabled || locked) return;
    let last = Date.now();
    const check = () => { if (Date.now() - last >= TIMEOUT) lock(); };
    const interact = () => { check(); last = Date.now(); };
    const sync = (event: StorageEvent) => { if (event.key === LOCK && event.newValue === "1") lock(); };
    const timer = setInterval(check, 5000);
    window.addEventListener("storage", sync);
    document.addEventListener("visibilitychange", check);
    for (const name of ["pointerdown", "keydown", "scroll"]) window.addEventListener(name, interact, true);
    return () => {
      clearInterval(timer);
      window.removeEventListener("storage", sync);
      document.removeEventListener("visibilitychange", check);
      for (const name of ["pointerdown", "keydown", "scroll"]) window.removeEventListener(name, interact, true);
    };
  }, [enabled, locked, lock]);
  return { locked: locked && enabled, lock, unlock: async () => {
    await session.refreshOwnChain();
    await verifyOperation("unlock-workspace");
    localStorage.removeItem(LOCK);
    setLocked(false);
  } };
}

export function LockScreen({ unlock }: { unlock: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return <main className="signal-splash">
    <img src="/signal/passkey.svg" alt="" />
    <h1>Sealed is locked</h1>
    <p>Use your registered passkey to return to this workspace. A connection to your relay is required.</p>
    {error && <p role="alert">{error}</p>}
    <button className="btn primary" disabled={busy} onClick={() => {
      setBusy(true);
      unlock().catch(e => { setError(describeWebAuthnError(e)); setBusy(false); });
    }}>{busy ? "Checking…" : "Unlock with passkey"}</button>
  </main>;
}

export function initials(name: string) {
  return name.trim().split(/\s+/).slice(0, 2).map(word => word[0]).join("").toUpperCase();
}

export function SignalHeader({ lock }: { lock: () => void }) {
  const s = useSession();
  const inbox = useInbox();
  const { history } = useActivity();
  const [menu, showMenu] = useState(false);
  const location = useLocation();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(tick);
  }, []);
  useEffect(() => { showMenu(false); }, [location.key]);
  const count = unreadDeliveries(inbox.items, history, now).length;
  const name = s.profile.displayName || s.profile.label || "Device";
  return <header className="signal-bar">
    <Link to="/" className="signal-brand" aria-label="Sealed home"><BrandMark /> Sealed</Link>
    <nav className="signal-nav" aria-label="Main">
      <NavLink to="/" end><NavItem name="Home" /></NavLink>
      <NavLink to="/send"><NavItem name="Send" /></NavLink>
      <NavLink to="/inbox" aria-label={count ? `Inbox, ${count} unread` : "Inbox"}><NavItem name="Inbox" count={count} /></NavLink>
      <NavLink to="/contacts"><NavItem name="Contacts" /></NavLink>
      <NavLink to="/vaults" data-testid="open-vaults"><NavItem name="Vaults" /></NavLink>
    </nav>
    <div className="signal-tools">
      <Link to="/security" aria-label="Security" className="signal-security"><NavItem name="Review" /></Link>
      <button className="signal-avatar" aria-label="Identity and devices" aria-haspopup="dialog" onClick={() => showMenu(true)}>{initials(name)}</button>
    </div>
    {menu && <Drawer title="Security & devices" onClose={() => showMenu(false)}>
      <strong>{name}</strong>
      <small>{s.profile.label} · {s.active ? "Active device" : "Local only"}</small>
      {!s.active && <Link className="btn primary" to="/welcome">Set up or restore</Link>}
      <Link to="/settings">Settings & verification methods</Link>
      {s.active && (s.profile.passkeyRegistered ?
        <button className="btn" onClick={() => { showMenu(false); lock(); }}>Lock workspace</button> :
        <p className="muted">Register a passkey in Settings to enable locking.</p>)}
      {s.profile.passkeyRegistered && <small>Screen locks after five minutes of inactivity. Unlock needs the relay.</small>}
      <Link to="/devices">My devices & recovery</Link>
      <Link to="/devices/add">Add my device</Link>
      <Link to="/pair">Pair a contact in person</Link>
      <Link to="/invite">Share invitation</Link>
      <Link to="/review">Review receipts</Link>
      <WorkspaceAccountLink />
      <h3>More ways to transfer</h3>
      <Link to="/transfers">Advanced transfers</Link>
      <Link to="/share">Direct & Room</Link>
      <Link to="/offline">Private optical transfer</Link>
      <Link to="/acoustic">Sound transfer</Link>
      <Link to="/public-broadcast">Public broadcast · visible to anyone watching</Link>
      <Link to="/lab">Lab & diagnostics</Link>
      <a href="/enterprise">Isolated workspace</a>
      <a href="/enterprise/inbox">Workspace inbox</a>
      <a href="https://sealed-optics.maximalize.workers.dev/" rel="noreferrer" target="_blank">Optical lab ↗</a>
      <a href="/signal/manrope.txt">Manrope license</a>
      <FontNotices /><small>{versionLine}</small>
    </Drawer>}
  </header>;
}
