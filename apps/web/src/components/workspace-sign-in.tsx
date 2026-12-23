import { useEffect, useState, useSyncExternalStore } from "react";
import { Link, useSearchParams } from "react-router";
import { useSession } from "../lib/session";
import { Glyph } from "./workspace";
import "./workspace-sign-in.css";

const enabled = import.meta.env.VITE_SEALED_SSO === "1";
type Identity = { email: string; expiresAt: number };
type Status = { user: Identity | null; state: "loading" | "ready" | "expired" | "offline" };

let status: Status = { user: null, state: enabled ? "loading" : "offline" };
const listeners = new Set<() => void>();
const subscribe = (notify: () => void) => {
  listeners.add(notify);
  return () => { listeners.delete(notify); };
};
const read = () => status;
const useIdentity = () => useSyncExternalStore(subscribe, read);
function publish(next: Status) {
  status = next;
  for (const notify of listeners) notify();
}

async function api(path: string, method = "GET") {
  const result = await fetch("/auth/" + path, {
    method, credentials: "same-origin", redirect: "error", cache: "no-store",
    headers: { "X-Sealed-SSO": "1" }, signal: AbortSignal.timeout(12000),
  });
  if (result.status === 401 && path === "session") return { expired: true };
  if (!result.ok || !result.headers.get("Content-Type")?.includes("application/json")) throw new Error("Unavailable");
  return result.json();
}

let revision = 0;
let refreshing = false;
async function refresh() {
  // The header and account route can mount together after a redirect.
  if (!enabled || refreshing) return;
  refreshing = true;
  const attempt = ++revision;
  try {
    const result = await api("session");
    if (attempt !== revision) return;
    if (result.expired) return publish({ state: "expired", user: null });
    if (result.configured !== true) throw new Error("Unavailable");
    const user = result.user;
    if (user !== null && (!user || typeof user.email !== "string" || !Number.isSafeInteger(user.expiresAt) || user.expiresAt <= Date.now())) {
      return publish({ state: "expired", user: null });
    }
    publish({ state: "ready", user });
  } catch {
    if (attempt === revision) publish({ state: "offline", user: null });
  } finally {
    refreshing = false;
  }
}

export function WorkspaceAccountLink() {
  const { user } = useIdentity();
  useEffect(() => {
    if (!enabled) return;
    function sync() {
      if (document.visibilityState !== "visible") return;
      // This hint contains no credentials. Only the server may confirm identity.
      try {
        const hint = document.cookie.split(";").some(c => c.trim() === "__Host-sealed-connected=1");
        if (hint || read().user) void refresh();
      } catch {
        publish({ state: "offline", user: null });
      }
    }
    sync();
    document.addEventListener("visibilitychange", sync);
    window.addEventListener("pageshow", sync);
    return () => {
      document.removeEventListener("visibilitychange", sync);
      window.removeEventListener("pageshow", sync);
    };
  }, []);
  useEffect(() => {
    if (!user) return;
    const timeout = window.setTimeout(() => {
      if (read().user === user) publish({ state: "expired", user: null });
    }, Math.max(0, user.expiresAt - Date.now()));
    return () => window.clearTimeout(timeout);
  }, [user]);
  if (!enabled) return null;
  const label = user ? "Account" : "Sign in";
  return (
    <Link to="/sign-in" className="sealed-account" aria-label={label} title={label}>
      <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
        <circle cx="12" cy="8" r="4" /><path d="M4 21v-1a8 6 0 0 1 16 0v1" />
      </svg>
      <span>{label}</span>
      {user && <i aria-hidden="true" />}
    </Link>
  );
}

export function WorkspaceSignIn() {
  const device = useSession();
  const { user, state } = useIdentity();
  const [params, setParams] = useSearchParams();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(params.get("error") === "identity"
    ? "Sign-in was canceled or could not be verified. Try again with a verified email address." : "");
  useEffect(() => { void refresh(); }, []);

  async function connect(provider: "gia" | "google" | "logout") {
    setError("");
    setBusy(true);
    if (params.has("error")) setParams({}, { replace: true });
    try {
      if (provider === "logout") {
        const result = await api("logout", "POST");
        if (result.user !== null) throw new Error("Unavailable");
        revision++;
        publish({ state: "ready", user: null });
      } else {
        const { authorize } = await api("start?provider=" + provider, "POST");
        const target = new URL(authorize);
        if (target.origin !== "https://auth.gia.sh" || target.pathname !== "/oauth/authorize") throw new Error("Unavailable");
        window.location.assign(target.href);
      }
    } catch {
      setError(provider === "logout" ? "Could not disconnect. Reconnect to the network and try again." :
        "Could not reach the sign-in service. Check your connection or continue locally.");
    } finally {
      setBusy(false);
    }
  }

  const enrolled = !!device.profile.fingerprint;
  return (
    <div className="sealed-sso">
      <section className="sso-panel" aria-labelledby="account-title">
        <div className="eyebrow">Workspace access</div>
        <h1 id="account-title">{user ? "Your account" : "Sign in to Sealed"}</h1>
        {error && <p role="alert" className="notice danger">{error}</p>}
        {user ? (
          <>
            <p className="sso-user" role="status">{user.email}</p>
            <p>Verified by Gia Auth. Your session ends at <time dateTime={new Date(user.expiresAt).toISOString()}>
              {new Date(user.expiresAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}</time>.</p>
            <Link className="btn primary block" to="/">Continue to transfers <Glyph name="arrow" /></Link>
            <button className="btn block" disabled={busy} onClick={() => void connect("logout")}>Disconnect this account</button>
            <p className="subtle">Disconnecting ends this Sealed session. Your Gia session and local device keys stay in place.</p>
          </>
        ) : (
          <>
            <p className="muted">Connect your account, or skip sign-in to receive a file on this device.</p>
            {state === "offline" ? (
              <div role="status" className="notice">
                {enabled ? "Sign-in is unavailable. You can still use local transfers." : "Connected sign-in is disabled for this installation."}
                {enabled && <button className="btn small" onClick={() => void refresh()}>Retry</button>}
              </div>
            ) : state === "loading" ? <p role="status">Checking account availability…</p> : (
              <>
                {state === "expired" && <p role="alert">Please sign in again to verify your account.</p>}
                <button type="button" className="btn block" disabled={busy} onClick={() => void connect("google")}>Continue with Google</button>
                <button type="button" className="btn primary block" disabled={busy} onClick={() => void connect("gia")}>Continue with Gia Auth <Glyph name="arrow" /></button>
                <p className="subtle">Gia Auth checks your email address. You’ll return here after signing in.</p>
              </>
            )}
          </>
        )}
        <div className="sso-divider">On this device</div>
        <Link className="btn block" to="/offline/receive"><Glyph name="receive" />{user ? "Receive a file" : "Receive without signing in"}</Link>
        <Link className="btn ghost block" to={enrolled ? "/settings" : "/welcome"}>
          {enrolled ? "Device settings and passkeys" : "Set up, join or recover a device"}
        </Link>
      </section>
      <section className="sso-panel" aria-labelledby="sso-explain">
        <div className="eyebrow">Identity and access</div>
        <div className="sso-explain">
          <svg width="52" height="52" viewBox="0 0 32 32" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
            <path d="M16 3 5 7v8q0 9 11 14 11-5 11-14V7Z" /><path d="M13 15v-2a3 3 0 1 1 6 0v2m-8 0h10v7H11Z" />
          </svg>
          <div>
            <h2 id="sso-explain">Your device holds the keys</h2>
            <p className="muted">Signing in confirms your account. You still need to pair devices and unlock vaults separately.</p>
          </div>
        </div>
        <dl className="sso-facts">
          <div><dt>Account</dt><dd>{user ? "Verified" : "Optional"}</dd></div>
          <div><dt>Device identity</dt><dd>{enrolled ? "Set up" : "Not set up"}</dd></div>
          <div><dt>Passkey</dt><dd>{device.profile.passkeyRegistered ? "Registered" : "Not registered"}</dd></div>
          <div><dt>Vault access</dt><dd>Separate unlock</dd></div>
        </dl>
        <p className="subtle">Account sign-in can’t restore lost keys. Use a paper key or an existing device to recover your identity.</p>
      </section>
    </div>
  );
}
