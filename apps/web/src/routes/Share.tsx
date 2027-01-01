/**
 * Share — Direct and Room (spec §3.3–3.4, §6.1–6.2, ADR-0004).
 *
 * The code appears as soon as the transfer exists; encryption and upload continue in the background. Each claim
 * shows the claiming device's label, key protection and the six-digit check code. Approving wraps the content key
 * to that device and requires a passkey assertion bound to exactly this approval.
 *
 * Room approval modes on the web. The relay accepts an approval only with a WebAuthn assertion whose challenge
 * names that claim and the hash of its wrap, so a web sender cannot approve several devices with one prompt.
 *   - Approve each: one button per device.
 *   - Approve in batches: "Approve all waiting" walks the waiting devices in order, one passkey prompt each.
 *   - Auto-approve: devices are queued as they arrive and approved in order while this page stays open, one
 *     passkey prompt each; the queue is visible and can be paused. Native clients with hardware-gated keys
 *     approve without prompts (device UV); browser keys cannot.
 */
import { Limits, RelayError, startShare, type ClaimStatus, type ClaimSummary, type ShareSession } from "@sealed/core";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Link, Navigate, useNavigate } from "react-router";
import { FilePicker } from "../components/FilePicker";
import { SendModePicker } from "../components/send-mode-picker";
import { QrCode } from "../components/QrCode";
import { CheckCode, Notice, PageTitle, Progress, ProtectionBadge, errorMessage } from "../components/ui";
import { formatBytes } from "../lib/bytes";
import { codeOrigin } from "../lib/config";
import { toEnvelopeInputs, totalSize } from "../lib/files";
import { selectionSource, useSelection } from "../lib/selection";
import { openSenderEvents } from "../lib/sender-events";
import { session, useSession } from "../lib/session";
import { probeRelay, resolveSendMode } from "../lib/mode-resolution";
import { transferSessions } from "../lib/transfer-session-store";
import { describeWebAuthnError, ensurePasskeyThenVerify } from "../lib/webauthn";

import { manualPickup } from "@sealed/core/signal/send-draft";
import { recordSent } from "../lib/activity";
import { privateSend, recordClaim } from "../lib/private-send";

type Approval = "each" | "batch" | "auto";

interface ClaimView extends ClaimSummary {
  sas: string;
  busy?: boolean;
  error?: string;
}

const RELAY_TIMEOUT_MS = 5_000;

export function SharePage() {
  const s = useSession();
  const navigate = useNavigate();
  const [files, setFiles] = useSelection();
  const [room, setRoom] = useState(false);
  const [windowMin, setWindowMin] = useState(Limits.roomDefaultWindowSeconds / 60);
  const [cap, setCap] = useState<number>(Limits.roomDefaultCap);
  const [approval, setApproval] = useState<Approval>("each");
  const active = useSyncExternalStore(transferSessions.subscribe, transferSessions.getSnapshot);
  const share = active?.owner === s.profile.fingerprint ? active?.session ?? null : null;
  const mode = share?.mode ?? "direct";
  const message = active?.presentation === "message";
  const [sharingNote, setSharingNote] = useState("");
  const [stopError, setStopError] = useState("");
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<{ message: string; offline: boolean } | null>(null);
  const [upload, setUpload] = useState<{ done: number; total: number; finished: boolean; error?: string }>({ done: 0, total: 0, finished: false });
  const [claims, setClaims] = useState<Map<string, ClaimView>>(new Map());
  const [socketOpen, setSocketOpen] = useState(false);
  const [expired, setExpired] = useState(false);
  const [autoPaused, setAutoPaused] = useState(false);
  const [capNote, setCapNote] = useState<string | null>(null);
  const abort = useRef<AbortController | null>(null);
  const approving = useRef(false);

  useEffect(() => {
    if (!share) return;
    let alive = true;
    const deadline = setTimeout(() => {
      setExpired(true);
      recordClaim(share.transferId, "expired");
    }, Math.max(0, share.expiresAt - Date.now()));
    void share.uploaded.then(() => {
      if (alive) setUpload(u => ({ ...u, finished: true }));
    }, e => {
      if (alive) setUpload(u => ({ ...u, error: errorMessage(e) }));
    });
    return () => { alive = false; clearTimeout(deadline); };
  }, [share]);

  useEffect(() => {
    if ([...claims.values()].some((c) => c.status === "approved" || c.status === "downloaded")) {
      transferSessions.markApproved();
    }
  }, [claims]);

  useEffect(() => {
    if (!share) return;
    return openSenderEvents(
      share.eventsUrl,
      (ev) => {
        if (ev.type === "claim") {
          recordClaim(share.transferId, ev.claim.status);
          setClaims((prev) => {
            const next = new Map(prev);
            const existing = prev.get(ev.claim.claim_id);
            next.set(ev.claim.claim_id, { ...ev.claim, sas: share.sasFor(ev.claim), ...(existing?.busy ? { busy: true } : {}) });
            return next;
          });
        } else if (ev.type === "claim_update") {
          recordClaim(share.transferId, ev.status);
          setClaims((prev) => {
            const c = prev.get(ev.claim_id);
            if (!c) return prev;
            const next = new Map(prev);
            next.set(ev.claim_id, { ...c, status: ev.status });
            return next;
          });
        } else if (ev.type === "uploaded") {
          setUpload((u) => ({ ...u, finished: true }));
        } else if (ev.type === "expired") {
          recordClaim(share.transferId, "expired");
          setExpired(true);
        }
      },
      setSocketOpen,
    );
  }, [share]);

  const list = useMemo(() => [...claims.values()].sort((a, b) => a.created_at - b.created_at), [claims]);
  const waiting = list.filter((c) => c.status === "pending");
  const awaitingDelivery = list.some(c => c.status === "approved");

  // A receiver can finish while the approve response is still in flight.
  // Reconcile missed terminal socket events against the signed sender endpoint.
  useEffect(() => {
    if (!share || !awaitingDelivery || expired || !s.active) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const sync = async () => {
      try {
        const snapshot = await s.client.transferStatus(share.transferId);
        if (stopped) return;
        for (const row of snapshot.claims) {
          if (row.status !== "downloaded" && row.status !== "revoked" && row.status !== "expired") continue;
          recordClaim(share.transferId, row.status);
          setClaims(previous => {
            const existing = previous.get(row.claim_id);
            if (existing?.status !== "approved") return previous;
            return new Map(previous).set(row.claim_id, { ...existing, status: row.status });
          });
        }
      } catch {
        // A lost connection does not confirm or deny delivery.
      } finally {
        if (!stopped) timer = setTimeout(sync, 10_000);
      }
    };
    timer = setTimeout(sync, 4_000);
    return () => { stopped = true; clearTimeout(timer); };
  }, [share, awaitingDelivery, expired, s.active, s.client]);

  const patchClaim = (id: string, patch: Partial<ClaimView>) =>
    setClaims((prev) => {
      const c = prev.get(id);
      if (!c) return prev;
      const next = new Map(prev);
      if (patch.status === "approved" && c.status !== "pending") {
        next.set(id, { ...c, busy: false });
      } else next.set(id, { ...c, ...patch });
      return next;
    });

  const approveOne = async (c: ClaimView): Promise<boolean> => {
    if (!share || !s.active || expired || active?.abort.signal.aborted) return false;
    patchClaim(c.claim_id, { busy: true, error: undefined as unknown as string });
    try {
      await share.uploaded;
      await share.approve(c, (action) =>
        ensurePasskeyThenVerify(s.client, action, {
          alreadyRegistered: Boolean(s.profile.passkeyRegistered),
          onRegistered: () => session.updateProfile({ passkeyRegistered: true }),
        }),
      );
      patchClaim(c.claim_id, { busy: false, status: "approved" });
      transferSessions.markApproved();
      return true;
    } catch (e) {
      const msg = e instanceof RelayError ? e.message : describeWebAuthnError(e);
      patchClaim(c.claim_id, { busy: false, error: msg });
      return false;
    }
  };

  const approveQueue = async (queue: ClaimView[]) => {
    if (approving.current) return;
    approving.current = true;
    try {
      for (const c of queue) {
        const ok = await approveOne(c);
        if (!ok) break;
      }
    } finally {
      approving.current = false;
    }
  };

  // Auto-approve: process waiting claims in arrival order while the page is open and not paused.
  useEffect(() => {
    if (!share || mode !== "room" || approval !== "auto" || autoPaused || approving.current) return;
    const queue = waiting.filter((c) => !c.busy && !c.error);
    if (queue.length > 0) void approveQueue(queue);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [share, mode, approval, autoPaused, waiting.length]);

  if (!s.profile.fingerprint) return <Navigate to="/welcome" replace />;

  const begin = async (asRoom: boolean, capOverride?: number): Promise<void> => {
    if (!s.active || !s.profile.fingerprint || !s.keys || files.length === 0 || active) return;
    const roomCap = capOverride ?? cap;
    setStarting(true);
    setStartError(null);
    setClaims(new Map());
    setExpired(false);
    const total = totalSize(files);
    setUpload({ done: 0, total, finished: false });

    // Auto-resolve: if the relay is unreachable, offer the offline path instead of a dead share.
    const online = await probeRelay(s.relayUrl, RELAY_TIMEOUT_MS);
    const resolved = resolveSendMode({ online, allowRoom: asRoom, preferOffline: false, anyoneWatching: false });
    if (resolved === "airgap" || resolved === "broadcast") {
      setStarting(false);
      setStartError({ message: "Sealed could not reach the relay.", offline: true });
      return;
    }

    const ctl = new AbortController();
    abort.current = ctl;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("timeout")), RELAY_TIMEOUT_MS);
    });
    let started: Promise<ShareSession> | null = null;
    try {
      const { requireHybridWrites } = await import("../lib/hybrid-writes");
      requireHybridWrites();
      const hybridSender = await (await import("../lib/hybrid-store")).loadOrCreateHybridDevice();
      started = startShare({
        client: s.client,
        origin: codeOrigin(),
        files: toEnvelopeInputs(files),
        mode: asRoom ? "room" : "direct",
        ...(asRoom ? { room: { windowSeconds: Math.round(windowMin * 60), cap: roomCap, approval } } : {}),
        sender: { keys: s.keys, label: s.profile.label, fingerprint: s.chain!.fingerprint },
        hybridSender,
        source: selectionSource(files),
        onProgress: (p) => setUpload((u) => ({ ...u, done: p.bytesProcessed, total: p.totalBytes, finished: p.phase === "done" })),
        signal: ctl.signal,
      });
      const shareSession = await Promise.race([started, timeout]);
      transferSessions.adopt(shareSession, ctl, s.profile.fingerprint);
      if (!asRoom) void recordSent(shareSession.transferId, "queued", undefined, shareSession.expiresAt).catch(() => undefined);
      shareSession.uploaded.then(
        () => {
          setUpload((u) => ({ ...u, done: u.total, finished: true }));
          void import("../lib/place-share").then(({ placeShare }) => placeShare(s.client, shareSession.transferId)).catch((e: unknown) => {
            transferSessions.update(ctl, { placementError: errorMessage(e) });
          });
        },
        (e: unknown) => {
          if (!ctl.signal.aborted) setUpload((u) => ({ ...u, error: errorMessage(e) }));
        },
      );
    } catch (e) {
      // A share that lost the race may still start later: stop its upload and cancel it, so nothing is left behind.
      if (started) {
        ctl.abort();
        void started.then((sh) => sh.cancel()).catch(() => undefined);
      }
      // New accounts have a lower room cap (ADR-0015); the relay names the limit. Retry once at that cap.
      const limit = e instanceof RelayError && e.status === 403 ? /room cap exceeds your plan limit of (\d+)/.exec(e.message) : null;
      if (asRoom && limit && capOverride === undefined) {
        const allowed = Number(limit[1]);
        setCap(allowed);
        setCapNote(`Your account can admit up to ${allowed} devices per room for now, so the room is capped at ${allowed}.`);
        setStarting(false);
        return begin(true, allowed);
      }
      const offline = e instanceof TypeError || (e instanceof Error && e.message === "timeout");
      setStartError({
        message: offline ? "Sealed could not reach the relay." : errorMessage(e),
        offline,
      });
    } finally {
      clearTimeout(timer);
      setStarting(false);
    }
  };

  const stop = async () => {
    if (!active || !share || active.cancelling) return false;
    setStopError("");
    try {
      if (expired) transferSessions.release();
      else await transferSessions.cancel();
    } catch (e) {
      if (e instanceof RelayError && (e.status === 404 || e.status === 410)) transferSessions.release();
      else {
        setStopError("Could not confirm cancellation. Retry when connected. " + errorMessage(e));
        return false;
      }
    }
    if (mode === "direct" && !expired && !list.some(c => c.status === "downloaded")) void recordSent(share.transferId, "cancelled").catch(() => undefined);
    setClaims(new Map());
    setSharingNote("");
    if (active.fromSend) {
      if (list.some(c => c.status === "downloaded")) privateSend(active.owner).reset();
      navigate("/send", { replace: true });
    }
    return true;
  };

  const changeMethod = () => {
    setSharingNote("");
    if (active) transferSessions.update(active.abort, { presentation: message ? "qr" : "message" });
  };
  const shareLink = async (copy: boolean) => {
    if (!share || expired) return;
    try {
      if (copy) {
        await navigator.clipboard.writeText(share.code);
        setSharingNote("One-time link copied.");
      } else {
        await navigator.share({ title: "Sealed", text: "Request these files with this private link.", url: share.code });
        setSharingNote("Keep this screen open for their request.");
      }
    } catch (e) {
      setSharingNote(e instanceof Error && e.name === "AbortError" ? "Sharing cancelled." : "Sharing unavailable. Select the link and copy it manually.");
    }
  };

  if (!share) {
    return (
      <div className="stack-lg">
        <PageTitle eyebrow="Send">Choose files</PageTitle>
        <SendModePicker current="code" />
        {!s.active && <Notice tone="danger">This browser is not an active device of your identity, so it cannot send.</Notice>}
        <FilePicker files={files} onChange={setFiles} disabled={starting} />
        <fieldset className="stack">
          <legend>Who can receive</legend>
          <label className="toggle">
            <input type="checkbox" checked={room} onChange={(e) => setRoom(e.target.checked)} data-testid="room-toggle" />
            <span>
              <strong>Allow multiple people</strong>
              <br />
              <span className="subtle">Keep the code on screen so many people can scan it. Each device gets its own encrypted copy.</span>
            </span>
          </label>
          {room && (
            <div className="stack">
              <div className="grid-2">
                <label className="field">
                  Window (minutes)
                  <input type="number" min={1} max={60} value={windowMin} onChange={(e) => setWindowMin(Math.max(1, Math.min(60, Number(e.target.value) || 1)))} />
                </label>
                <label className="field">
                  Up to this many devices
                  <input type="number" min={2} max={5000} value={cap} onChange={(e) => setCap(Math.max(2, Math.min(5000, Number(e.target.value) || 2)))} />
                </label>
              </div>
              <div className="radio-row" role="radiogroup" aria-label="Approval">
                {(
                  [
                    ["each", "Approve each"],
                    ["batch", "Approve in batches"],
                    ["auto", "Auto-approve"],
                  ] as const
                ).map(([v, l]) => (
                  <label key={v}>
                    <input type="radio" name="approval" value={v} checked={approval === v} onChange={() => setApproval(v)} />
                    {l}
                  </label>
                ))}
              </div>
              {approval === "auto" && <p className="subtle">Auto-approve asks for your passkey once per device as each one joins, while this page is open.</p>}
            </div>
          )}
        </fieldset>
        {!s.profile.passkeyRegistered && (
          <Notice>
            The first time you approve a receiver, this browser will create a passkey so only you can unlock the share. You can also{" "}
            <Link to="/settings">add one in Settings</Link> ahead of time.
          </Notice>
        )}
        {startError && (
          <div className="card danger stack" role="alert">
            <p>{startError.message}</p>
            {startError.offline && (
              <div className="row">
                <button type="button" className="btn primary" onClick={() => navigate("/offline")}>
                  Share offline instead
                </button>
                <span className="subtle">Your selection is kept.</span>
              </div>
            )}
          </div>
        )}
        <button type="button" className="btn primary block" disabled={files.length === 0 || starting || !s.active} onClick={() => void begin(room)} data-testid="start-share">
          {starting ? "Preparing code…" : `Show code${files.length ? ` for ${files.length} ${files.length === 1 ? "file" : "files"} · ${formatBytes(totalSize(files))}` : ""}`}
        </button>
      </div>
    );
  }

  return (
    <div className="stack-lg">
      <PageTitle eyebrow={mode === "room" ? "Room" : "One-time transfer"}>
        {mode === "room" ? "Anyone here can scan this" : message ? "Share the invitation" : "Have them scan this code"}
      </PageTitle>
      <div className="grid-2" style={{ alignItems: "start" }}>
        <div className="stack" style={{ display: "flex", flexDirection: "column", alignItems: "center" }}>
          {!s.active && <Notice tone="danger">This device is inactive. Release is blocked.</Notice>}
          {s.active && !expired && !upload.error && !active?.abort.signal.aborted && <>
            {!message && <QrCode text={share.code} label="Share code. Scan it with the receiving device's camera." testId="share-code" />}
            <p className="subtle">Only share with the intended recipient. The link lets a device ask. You must approve it before it can receive the files.</p>
            <p className="subtle">Expires {new Date(share.expiresAt).toLocaleString()}</p>
            {message && <>
              <input type="text" readOnly value={share.code} className="mono" onFocus={e => e.currentTarget.select()} aria-label="Share link" data-testid="share-link" />
              {typeof navigator.share === "function" && <button type="button" className="btn primary" onClick={() => void shareLink(false)}>Share invitation</button>}
              <button type="button" className="btn" onClick={() => void shareLink(true)}>Copy link</button>
            </>}
            {mode === "direct" ? <button type="button" className="btn" onClick={changeMethod}>{message ? "Show QR code" : "Share by message"}</button>
              : <button type="button" className="btn" onClick={() => void shareLink(true)}>Copy link</button>}
            <details style={{ width: "100%" }}>
              <summary>Manual pickup code</summary>
              <p>Enter the entire code in Scan to receive. Keep it private. Compare the separate safety digits after requesting.</p>
              <code style={{ overflowWrap: "anywhere", userSelect: "all" }} data-testid="manual-pickup">{manualPickup(share.code)}</code>
            </details>
            {sharingNote && <Notice live>{sharingNote}</Notice>}
          </>}
        </div>
        <div className="stack">
          {stopError && <Notice tone="danger">{stopError}</Notice>}
          {active?.placementError && <Notice>Recovery copy unavailable. {active.placementError}</Notice>}
          {upload.error ? (
            <Notice tone="danger">Upload failed: {upload.error}</Notice>
          ) : (
            <Progress fraction={upload.finished ? 1 : active?.progress?.totalBytes ? active.progress.bytesProcessed / active.progress.totalBytes : upload.total ? upload.done / upload.total : 0} label={upload.finished ? "Encrypted and uploaded" : "Encrypting and uploading"} />
          )}
          {expired && <Notice tone="danger">This share has expired. Start a new one to share again.</Notice>}
          {capNote && mode === "room" && <Notice>{capNote}</Notice>}
          {!socketOpen && !expired && <p className="subtle">Connecting to the relay…</p>}
          {mode === "room" && approval === "batch" && waiting.length > 0 && (
            <button type="button" className="btn primary" onClick={() => void approveQueue(waiting.filter((c) => !c.busy))} data-testid="approve-all">
              Approve all waiting ({waiting.length}) — one passkey prompt each
            </button>
          )}
          {mode === "room" && approval === "auto" && (
            <div className="row between">
              <span className="subtle">{autoPaused ? "Auto-approve paused" : `Auto-approving · ${waiting.length} in queue`}</span>
              <button type="button" className="btn small" onClick={() => setAutoPaused((p) => !p)}>
                {autoPaused ? "Resume" : "Pause"}
              </button>
            </div>
          )}
          {list.length === 0 ? (
            <div className="card sunken">
              <p className="muted" style={{ margin: 0 }}>
                Waiting for a request…
              </p>
            </div>
          ) : (
            <ul className="list" aria-label={mode === "room" ? "Joined devices" : "Requests"} aria-live="polite">
              {list.map((c) => (
                <ClaimRow
                  key={c.claim_id}
                  c={{ ...c, busy: c.busy || expired || !s.active || !!active?.abort.signal.aborted || !!upload.error }}
                  room={mode === "room"}
                  onApprove={() => void approveQueue([c])}
                  onDeny={() => void share.deny(c.claim_id).then(() => patchClaim(c.claim_id, { status: "denied" }), (e: unknown) => patchClaim(c.claim_id, { error: errorMessage(e) }))}
                  onRevoke={() => void share.revoke(c.claim_id).then(() => patchClaim(c.claim_id, { status: "revoked" }), (e: unknown) => patchClaim(c.claim_id, { error: errorMessage(e) }))}
                />
              ))}
            </ul>
          )}
          <div className="row">
            {mode === "direct" && !active?.fromSend && (
              <button
                type="button"
                className="btn"
                onClick={() => {
                  void stop().then(stopped => {
                    if (!stopped) return;
                    setRoom(true);
                    void begin(true);
                  });
                }}
              >
                Allow multiple people instead
              </button>
            )}
            <button type="button" className="btn ghost" disabled={active?.cancelling} onClick={() => void stop()} data-testid="stop-share">
              {mode === "direct" && list.some(c => c.status === "downloaded") ? "Done" : expired ? "Close" : active?.fromSend ? "Cancel transfer" : "Stop sharing"}
            </button>
          </div>
          <p className="subtle">Approved copies already decrypted on a device cannot be recalled; revoking stops downloads that have not finished.</p>
        </div>
      </div>
    </div>
  );
}

function statusText(s: ClaimStatus): string {
  switch (s) {
    case "pending":
      return "wants these files";
    case "approved":
      return "approved — downloading";
    case "downloaded":
      return "received";
    case "denied":
      return "denied";
    case "expired":
      return "request expired";
    case "revoked":
      return "revoked";
  }
}

function ClaimRow({ c, room, onApprove, onDeny, onRevoke }: { c: ClaimView; room: boolean; onApprove: () => void; onDeny: () => void; onRevoke: () => void }) {
  return (
    <li data-testid="claim-row" data-claim-status={c.status}>
      <div className="grow stack" style={{ gap: 4 }}>
        <div className="row">
          <strong>{c.label}</strong>
          <ProtectionBadge protection={c.key_protection} />
        </div>
        <span className="subtle">{statusText(c.status)}</span>
        {c.status === "pending" ? <CheckCode value={c.sas} label="Matches their screen?" testId="sender-sas" /> : <span className="mono subtle">Check code {c.sas}</span>}
        {c.error && <span className="badge bad">{c.error}</span>}
      </div>
      {c.status === "pending" && (
        <div className="row">
          <button type="button" className="btn primary" disabled={c.busy} onClick={onApprove} data-testid="approve">
            {c.busy ? "Approving…" : "Approve"}
          </button>
          <button type="button" className="btn ghost" disabled={c.busy} onClick={onDeny} data-testid="deny">
            Deny
          </button>
        </div>
      )}
      {(c.status === "approved" || (room && c.status === "downloaded")) && (
        <button type="button" className="btn small danger" onClick={onRevoke}>
          Revoke
        </button>
      )}
    </li>
  );
}
