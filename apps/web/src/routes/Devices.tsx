/**
 * Devices (spec §6.3.4–6.3.5): this identity's verified device list, adding a device (scan its new-device code,
 * compare the check code, append add_device, then show this device's pairing code for it to join), revoking
 * devices, and paper keys.
 */
import { activeDevices, addDeviceCheckCode, compress, createPairingOffer, ctEqual, toB64url, type ParsedCode } from "@sealed/core";
import { useEffect, useMemo, useState } from "react";
import { Link, useLocation } from "react-router";
import { DirectoryAvatar, Fingerprint } from "../components/directory";
import { DirectoryNav, NewDirectory } from "./directory-nav";
import { PaperKeyCard } from "../components/PaperKeyCard";
import { QrCode } from "../components/QrCode";
import { Scanner } from "../components/Scanner";
import { CheckCode, Notice, PageTitle, ProtectionBadge, Spinner, errorMessage } from "../components/ui";
import { acceptedOrigins, codeOrigin } from "../lib/config";
import { approveScannedDevice, revokeOwnDevice } from "../lib/identity";
import { codeFromLocation, expectCode, friendlyCodeError } from "../lib/routing";
import { session, useSession } from "../lib/session";

export function DevicesPage() {
  const s = useSession();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirming, setConfirming] = useState("");
  const [paper, setPaper] = useState(false);
  const [poolCount, setPoolCount] = useState<number | null>(null);

  useEffect(() => {
    if (!s.profile.fingerprint) return;
    void session.refreshOwnChain().catch((e: unknown) => setError(errorMessage(e)));
    if (s.active) void session.prekeyCount().then(setPoolCount, () => undefined);
  }, [s.profile.fingerprint, s.active]);

  if (!s.profile.fingerprint) return <NewDirectory personal />;
  if (!s.chain || !s.keys) return <Spinner label="Loading devices…" />;

  const mine = compress(s.keys.signing.publicKey);
  const devices = [...s.chain.devices.values()].sort((a, b) => a.addedSeq - b.addedSeq);
  const paperKeys = [...s.chain.paperKeys.values()].filter(p => !p.revoked);
  const activeCount = activeDevices(s.chain).length;
  return <div className="directory">
    <DirectoryNav />
    {error && <Notice tone="danger">{error}</Notice>}
    <div className="dir-pair">
      <section className="dir-card">
        <div className="dir-label">My identity · {s.profile.label}</div>
        <h2>{activeCount} active {activeCount === 1 ? "device" : "devices"}</h2>
        <Fingerprint value={s.profile.fingerprint} />
        <div className="dir-actions">
          <Link to="/devices/add" className="btn primary" data-testid="add-device">Add a device</Link>
          <Link to="/pair" className="btn">Show my pairing code</Link>
        </div>
      </section>
      <section className="dir-card">
        <div className="dir-label">Recovery</div>
        <h2>Paper keys</h2>
        <p>{!paperKeys.length ? "No paper key. Without one, losing every device means losing this identity." :
          paperKeys.length + (paperKeys.length === 1 ? " active paper key." : " active paper keys.")}</p>
        {!paper && <div className="dir-actions">
          <button type="button" className="btn" onClick={() => setPaper(true)}>Create a paper key</button>
        </div>}
      </section>
    </div>
    {paper && <PaperKeyCard onDone={() => setPaper(false)} skipLabel="Cancel" />}
    <section className="dir-list">
      <div className="dir-bar">
        <h2>My devices</h2><small>Contacts check changes against your paired identity.</small>
      </div>
      <ul aria-label="Devices">
        {devices.map(d => {
          const id = toB64url(compress(d.signingPublicKey));
          const self = ctEqual(compress(d.signingPublicKey), mine);
          const revoked = d.revokedSeq !== undefined;
          return <li className="dir-item" key={id} data-testid="device-row">
            <DirectoryAvatar name={d.label} warning={revoked} />
            <div className="dir-info">
              <div className="dir-actions">
                <strong>{d.label}</strong>
                {self && <span className="dir-tag">This browser</span>}
                {revoked && <span className="dir-tag caution">Revoked</span>}
              </div>
              <div className="dir-actions">
                <small>Reported protection</small><ProtectionBadge protection={d.protection} />
              </div>
              {self && poolCount !== null && <small>{poolCount} one-time prekeys on the relay</small>}
              <details><summary>Public signing key</summary><code>{id}</code></details>
            </div>
            {!revoked && !self && (confirming === id ? <div className="dir-confirm">
              <p>Revoke {d.label}? It will stop receiving files. Existing copies stay on the device.</p>
              <div className="dir-actions">
                <button type="button" className="btn danger" disabled={busy !== null} onClick={() => {
                  setBusy(id);
                  setError(null);
                  void revokeOwnDevice(d.signingPublicKey, "revoked by owner")
                    .then(() => setConfirming(""))
                    .catch((e: unknown) => setError(errorMessage(e)))
                    .finally(() => setBusy(null));
                }}>{busy === id ? "Revoking…" : "Confirm revocation"}</button>
                <button type="button" className="dir-link" disabled={busy !== null} onClick={() => setConfirming("")}>Cancel</button>
              </div>
            </div> : <button type="button" className="dir-link dir-danger" disabled={busy !== null}
              onClick={() => setConfirming(id)}>Revoke</button>)}
          </li>;
        })}
      </ul>
    </section>
  </div>;
}

/**
 * Existing-device side of adding a device: scan the new device's code (or arrive via /d#code from a camera),
 * show the check code, append the link, then show this device's pairing code so the new device can join.
 */
export function AddDevicePage() {
  const s = useSession();
  const location = useLocation();
  const [code, setCode] = useState<Extract<ParsedCode, { kind: "add-device" }> | null>(null);
  const [phase, setPhase] = useState<"scan" | "confirm" | "added">("scan");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const landing = useMemo(() => codeFromLocation(window.location.origin, location.pathname, location.hash), [location.pathname, location.hash]);
  useEffect(() => {
    if (!landing) return;
    try {
      setCode(expectCode(landing, "add-device", acceptedOrigins()));
      setPhase("confirm");
      window.history.replaceState(window.history.state, "", location.pathname);
    } catch (e) {
      setError(friendlyCodeError(e));
    }
  }, [landing, location.pathname]);

  const pairing = useMemo(() => (phase === "added" && s.chain ? createPairingOffer(codeOrigin(), s.chain, s.profile.label) : null), [phase, s.chain, s.profile.label]);

  if (!s.profile.fingerprint) {
    return (
      <div className="stack-lg">
        <PageTitle eyebrow="Add a device">This browser has no identity yet</PageTitle>
        <p className="muted">That code adds a new device to an identity. Open it on a device that already uses Sealed.</p>
        <Link to="/welcome" className="btn">
          Set up this browser
        </Link>
      </div>
    );
  }
  if (!s.chain) return <Spinner label="Loading your identity…" />;
  const alreadyIn = code ? activeDevices(s.chain).some((d) => ctEqual(compress(d.signingPublicKey), compress(code.signingPublicKey))) : false;

  return (
    <div className="stack-lg">
      <PageTitle eyebrow="My devices">Add a device</PageTitle>
      <p className="muted">Adding to the identity of {s.profile.label}. Only approve a device you control.</p>
      <details><summary>Identity fingerprint</summary><span className="mono">{s.profile.fingerprint}</span></details>
      {error && <Notice tone="danger">{error}</Notice>}
      {phase === "scan" && (
        <div className="stack">
          <p className="muted">On the new device, choose "Add this browser to my identity" (or the app's "Add to my identity"), then scan the code it shows.</p>
          <Scanner
            label="Scan the new device's code"
            onCode={(text) => {
              try {
                setCode(expectCode(text, "add-device", acceptedOrigins()));
                setPhase("confirm");
                return null;
              } catch (e) {
                return friendlyCodeError(e);
              }
            }}
          />
        </div>
      )}
      {phase === "confirm" && code && (
        <div className="stack-lg">
          <div className="card stack">
            <div className="row">
              <strong>{code.label}</strong>
              <ProtectionBadge protection={code.protection} />
            </div>
            <CheckCode value={addDeviceCheckCode(code)} testId="add-device-confirm-sas" />
            <p className="muted">The new device shows a check code. Approve only if the digits match.</p>
          </div>
          {alreadyIn && <Notice>This device is already part of your identity.</Notice>}
          <div className="row">
            <button
              type="button"
              className="btn primary"
              disabled={busy || alreadyIn}
              data-testid="approve-device"
              onClick={() => {
                setBusy(true);
                setError(null);
                approveScannedDevice(code)
                  .then(() => setPhase("added"))
                  .catch((e: unknown) => setError(errorMessage(e)))
                  .finally(() => setBusy(false));
              }}
            >
              {busy ? "Adding…" : "The codes match — add it"}
            </button>
            <button
              type="button"
              className="btn ghost"
              onClick={() => {
                setCode(null);
                setPhase("scan");
              }}
            >
              They do not match
            </button>
          </div>
        </div>
      )}
      {phase === "added" && pairing && (
        <div className="stack-lg" style={{ display: "flex", flexDirection: "column", alignItems: "center" }}>
          <Notice tone="ok">Added {code?.label}. Finish on the new device by scanning this code.</Notice>
          <QrCode text={pairing.code} label="This device's pairing code" testId="join-pairing-code" />
          <details style={{ width: "100%" }}>
            <summary className="subtle">Copy as text</summary>
            <input type="text" readOnly value={pairing.code} className="mono" onFocus={(e) => e.currentTarget.select()} aria-label="Pairing code" data-testid="join-pairing-link" />
          </details>
          <Link to="/devices" className="btn">
            Done
          </Link>
        </div>
      )}
    </div>
  );
}
