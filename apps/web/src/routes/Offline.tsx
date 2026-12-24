/**
 * Share offline (spec §3.6–3.7, §6.5–6.6). Air-gap (secure): the receiver shows a reverse key code, the sender's
 * camera scans it, both show the Air-gap check code, and the sender's screen streams Facet frames that only the
 * receiver's device key can open. Broadcast (open): the sender loops the stream and anyone in view can decode it.
 */
import { ReceiverLink } from "./ReceiverLink";
import { receiverCheck } from "@sealed/core/protocol/receiver-check";
import { DEFAULT_FEC_LEVEL, DEFAULT_QR_STREAM, PALETTE_MASK_ALL, TIERS, applyReceiverFeedback, carriesOpenSend, compress, createReverseKeyOffer, ctEqual, cycleSendProtocol, describeQrStream, isTier, mergeHybridOfferFrames, parseCode, prepareAirgapStream, prepareBroadcastStream, resolveSendProtocol, symbolSizeFor, type FacetSender, type FrameSender, type HybridOfferFrame, type OpticalNegotiation, type ParsedCode, type SendProtocol, type Tier } from "@sealed/core";
import type { PublicDevice } from "@sealed/core/enterprise/crypto";
import { streamLabel } from "../components/fec-select";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { FacetStream } from "../components/FacetStream";
import { FilePicker } from "../components/FilePicker";
import { SendModePicker } from "../components/send-mode-picker";
import { OpticalCapture, type CaptureResult, type CaptureUpdate } from "../components/OpticalCapture";
import { HybridOfferQr } from "../components/hybrid-offer";
import { QrCode } from "../components/QrCode";
import { ReceivedFiles } from "../components/ReceivedFiles";
import { Scanner } from "../components/Scanner";
import { TorchBeacon } from "../components/TorchBeacon";
import { TorchWatcher } from "../components/TorchWatcher";
import { useLiveRate } from "../lib/rate-adapt";
import { useTorchSignal } from "../lib/torch-signal";
import { verifiedDecoderBytes } from "../lib/native-wasm";
import { CheckCode, Notice, PageTitle, Progress, Spinner, Steps, errorMessage } from "../components/ui";
import { formatBytes } from "../lib/bytes";
import { cameraAvailable } from "../lib/camera";
import { acceptedOrigins, codeOrigin } from "../lib/config";
import { kvGet } from "../lib/idb";
import { assistStreamId, assistedOpticalEnabled, postAssistedPace, readAssistedPace } from "../lib/assisted-optical";
import { cachedChain, listContacts } from "../lib/contacts-store";
import { toEnvelopeInputs, totalSize } from "../lib/files";
import { memoryFiles, type ReceivedFile } from "../lib/received";
import { codeFromLocation, expectCode, friendlyCodeError } from "../lib/routing";
import { useSelection } from "../lib/selection";
import { session, useSession } from "../lib/session";
import type { StoredDeviceKeys } from "../lib/webcrypto-keys";

/** Above this, an optical transfer takes long enough that the UI warns before starting. */
const LARGE_OPTICAL_BYTES = 2 * 1024 * 1024;

/** Streaming time for the tier this transfer will use, assuming 30 % of frames are missed. */
function etaSeconds(bytes: number, tier: number): number {
  if (!isTier(tier) || tier === 0) {
    const qr = DEFAULT_QR_STREAM;
    return Math.ceil(bytes / (qr.symbolSize * qr.codesPerScreen * (60 / qr.holdRefreshes60) * 0.7));
  }
  const spec = TIERS[tier];
  const symbol = spec.rsN > 0 ? symbolSizeFor(tier, DEFAULT_FEC_LEVEL) : spec.symbolSize;
  return Math.ceil(bytes / (symbol * spec.dataFps * 0.7));
}

function formatDuration(s: number): string {
  if (s < 90) return `${s} s`;
  if (s < 5400) return `${Math.round(s / 60)} min`;
  return `${(s / 3600).toFixed(1)} h`;
}

// --------------------------------------------------------------------------------------------- hub

export function OfflineHubPage() {
  const [files] = useSelection();
  return (
    <div className="stack-lg">
      <PageTitle eyebrow="Share offline">Send through the screen</PageTitle>
      <p className="muted">No network is needed on either device. The file streams as a sequence of frames from this screen to the other device's camera.</p>
      {files.length > 0 && (
        <p className="subtle">
          Using your selection: {files.length} {files.length === 1 ? "file" : "files"} · {formatBytes(totalSize(files))}
        </p>
      )}
      <div className="grid-2">
        <Link to="/offline/send" className="action-tile primary" data-testid="airgap-send">
          <span className="title">Secure</span>
          <span className="desc">Scan the receiver's key code first. Only that device can open the stream, even if others film it.</span>
        </Link>
        <Link to="/broadcast" className="action-tile" data-testid="broadcast-send">
          <span className="title">Anyone watching</span>
          <span className="desc">Loop the file for everyone in view. Use only for material meant for all of them.</span>
        </Link>
      </div>
      <div className="row">
        <Link to="/offline/receive" className="btn">
          Only this phone
        </Link>
        <Link to="/acoustic" className="btn ghost" data-testid="open-acoustic">
          Use sound instead
        </Link>
      </div>
    </div>
  );
}

// --------------------------------------------------------------------------------------------- air-gap sender

export function SendOfflinePage() {
  const s = useSession();
  const location = useLocation();
  const [files, setFiles] = useSelection();
  const [rk, setRk] = useState<Extract<ParsedCode, { kind: "reverse-key" }> | null>(null);
  const [hybridRecipient, setHybridRecipient] = useState<PublicDevice | null>(null);
  const offerFrames = useRef<HybridOfferFrame[]>([]);
  const [candidate, setPrepared] = useState<{ key: typeof rk; selection: typeof files; sender: FrameSender; sas: string; negotiation: OpticalNegotiation } | null>(null);
  const prepared = candidate && candidate.key === rk && candidate.selection === files ? candidate : null;
  // A new file selection or key invalidates the release, even on a resumed screen.
  const [released, setReleased] = useState<FrameSender | null>(null);
  useEffect(() => {
    const pause = () => { if (document.hidden) setReleased(null); };
    document.addEventListener("visibilitychange", pause);
    return () => document.removeEventListener("visibilitychange", pause);
  }, []);
  const confirmed = prepared !== null && released === prepared.sender;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pinnedName, setPinnedName] = useState<string | null>(null);

  const landing = useMemo(() => codeFromLocation(window.location.origin, location.pathname, location.hash), [location.pathname, location.hash]);
  useEffect(() => {
    if (!landing) return;
    try {
      const parsed = parseCode(landing, acceptedOrigins());
      if (parsed.kind === "reverse-key") setRk(parsed);
      else if (parsed.kind === "hybrid-offer") {
        const next = mergeHybridOfferFrames(offerFrames.current, parsed.frame);
        offerFrames.current = next.frames;
        if (next.device) setHybridRecipient(next.device);
      } else throw new Error("Expected an offline key code or a post-quantum offer.");
      window.history.replaceState(window.history.state, "", location.pathname);
    } catch (e) {
      setError(friendlyCodeError(e));
    }
  }, [landing, location.pathname]);

  // A receiver whose key belongs to a pinned contact device is named in the UI (it still uses the scanned key).
  useEffect(() => {
    setPinnedName(null);
    if (!rk) return;
    let current = true;
    void (async () => {
      for (const c of await listContacts()) {
        const chain = cachedChain(c);
        if (!chain) continue;
        for (const d of chain.devices.values()) {
          if (d.revokedSeq === undefined && ctEqual(compress(d.agreementPublicKey), compress(rk.receiverPublicKey))) {
            if (current) setPinnedName(`${c.displayName} (${d.label})`);
            return;
          }
        }
      }
    })().catch(() => undefined);
    return () => { current = false; };
  }, [rk]);

  const qrStream = DEFAULT_QR_STREAM;
  const onDelivered = useCallback(() => setReleased(null), []);
  const live = useLiveRate(prepared?.sender.tier === 0 ? (prepared.sender as FacetSender) : null, qrStream, onDelivered);

  useEffect(() => {
    if (!confirmed || !rk) return;
    let stop = false;
    const timer = window.setInterval(() => {
      void (async () => {
        if (stop || !(await assistedOpticalEnabled())) return;
        const msg = await readAssistedPace(assistStreamId(rk.nonce)).catch(() => null);
        if (!msg) return;
        if (msg.kind === "complete") live.onMessage("done");
        else if (msg.kind === "pace" && msg.window > 8) live.onMessage("slower");
        else if (msg.kind === "pace") live.onMessage("faster");
      })();
    }, 1000);
    return () => {
      stop = true;
      window.clearInterval(timer);
    };
  }, [confirmed, rk, live]);

  // Prepare locally. Never mount the stream until the sender confirms this exact receiver and file selection.
  // Everyday sends use QR at the default rate, FEC-1, and no palette, dual-code, or AprilTag experiment.
  // A receiver that advertised a colour grid still gets that grid; the codec experiments live in Lab.
  useEffect(() => {
    if (!rk || !hybridRecipient || files.length === 0 || busy || error || prepared) return;
    setBusy(true);
    const signedBy = s.keys && s.active ? s.keys : undefined;
    void (async () => {
      const { requireHybridWrites } = await import("../lib/hybrid-writes");
      requireHybridWrites();
      const hybridSender = await (await import("../lib/hybrid-store")).loadOrCreateHybridDevice();
      return prepareAirgapStream({
        files: toEnvelopeInputs(files),
        reverseKey: rk,
        ...(signedBy ? { senderKeys: signedBy } : {}),
        senderLabel: s.profile.label || "Sealed sender",
        qr: qrStream,
        apriltag: false,
        fecLevel: DEFAULT_FEC_LEVEL,
        hybrid: { sender: hybridSender, recipient: hybridRecipient },
      });
    })()
      .then((p) => {
        setPrepared({ key: rk, selection: files, sender: p.sender, sas: p.sas, negotiation: p.negotiation });
      })
      .catch((e: unknown) => setError(errorMessage(e)))
      .finally(() => setBusy(false));
  }, [rk, hybridRecipient, files, prepared, busy, error, s.keys, s.active, s.profile.label, qrStream]);

  const bytes = totalSize(files);

  if (prepared && live.delivered && !confirmed) {
    return (
      <div className="stack-lg" data-testid="airgap-delivered">
        <PageTitle eyebrow="Stream paused">Check with the receiver</PageTitle>
        <CheckCode value={prepared.sas} label="Safety code — their screen shows the same" testId="airgap-sender-sas" />
        <p className="subtle">A light signal stopped the stream. Confirm the files arrived and compare the safety code. If it differs, ask them to delete the files.</p>
        <Link className="btn primary" to="/">
          Done
        </Link>
      </div>
    );
  }

  if (prepared && confirmed) {
    return (
      <div className="stack-lg">
        <Steps current={2} steps={["They show, you film", "Switch: you show, they film"]} />
        <CheckCode value={prepared.sas} label="Safety code — their screen shows the same" testId="airgap-sender-sas" />
        {prepared.negotiation.fallback && prepared.negotiation.reason && (
          <Notice>
            {prepared.negotiation.reason}. Showing {streamLabel(prepared.negotiation.tier, prepared.negotiation.fecLevel)} instead.
          </Notice>
        )}
        <FacetStream
          sender={prepared.sender}
          codesPerScreen={prepared.sender.tier === 0 ? live.rate.codesPerScreen : 1}
          caption={prepared.sender.tier === 0 ? describeQrStream({ ...qrStream, ...live.rate }) : streamLabel(prepared.negotiation.tier, prepared.negotiation.fecLevel)}
          onStop={() => setReleased(null)}
        />
        <TorchWatcher onMessage={live.onMessage} />
        <p className="subtle">
          {live.last && live.last !== "done" ? `Their device asked for ${live.last} · ` : ""}
          This device stops by itself when theirs flashes that the files arrived.
        </p>
      </div>
    );
  }

  return (
    <div className="workspace-split handoff tx-send">
      <section className="workspace-panel">
        <PageTitle eyebrow="Private · Optical transfer">Send a file</PageTitle>
        <SendModePicker current="screen-secure" />
        {(files.length === 0 || !rk) && <FilePicker files={files} onChange={setFiles} disabled={busy} />}
        {files.length > 0 && rk && (
          <>
            <p className="muted">{files.length} {files.length === 1 ? "file" : "files"} selected · {formatBytes(bytes)}</p>
            <ul className="list" aria-label="Files to send">{files.slice(0, 10).map((f) => <li key={f.path}>{f.path}</li>)}</ul>
            {files.length > 10 && <p className="subtle">and {files.length - 10} more</p>}
            <button type="button" className="btn ghost" disabled={busy} onClick={() => { setPrepared(null); setRk(null); setError(null); }}>
              Change files and rescan
            </button>
          </>
        )}
        <Link to="/?direction=send" className="tx-alternative">Other ways to send</Link>
      </section>
      <section className="workspace-panel camera-panel">
        <Steps current={rk ? 2 : 1} steps={["Scan their code", "Show your screen"]} />
        {error && (
          <div className="stack">
            <Notice tone="danger">{error}</Notice>
            <button
              type="button"
              className="btn"
              onClick={() => {
                setError(null);
                setPrepared(null);
              }}
            >
              Try again
            </button>
          </div>
        )}
        {!rk && (
          <div className="stack">
            <p className="muted">Ask the other person to select Receive. Scan their QR code, then compare the codes on both screens.</p>
            {!cameraAvailable() && <Notice tone="danger">Camera unavailable. Paste their code below and check it with them in person.</Notice>}
            <Scanner
              autoStart={false}
              label="Film their key code"
              onCode={(text) => {
                try {
                  setRk(expectCode(text, "reverse-key", acceptedOrigins()));
                  setError(null);
                  return null;
                } catch (e) {
                  return friendlyCodeError(e);
                }
              }}
            />
          </div>
        )}
        {rk && (
          <div className="card stack">
            <strong>{pinnedName ? "Matched contact" : "Receiver label"} · {pinnedName ?? rk.label}</strong>
            {!hybridRecipient && (
              <div className="stack">
                <p className="muted">Keep filming the cycling post-quantum offer until every frame is read. A classical key alone cannot receive a new private file.</p>
                <Scanner
                  autoStart={false}
                  label="Film their post-quantum offer"
                  onCode={(text) => {
                    try {
                      const parsed = expectCode(text, "hybrid-offer", acceptedOrigins());
                      const next = mergeHybridOfferFrames(offerFrames.current, parsed.frame);
                      offerFrames.current = next.frames;
                      if (next.device) {
                        setHybridRecipient(next.device);
                        setError(null);
                        return null;
                      }
                      return `Read ${next.frames.length} of ${parsed.frame.total} post-quantum frames`;
                    } catch (e) {
                      return friendlyCodeError(e);
                    }
                  }}
                />
              </div>
            )}
            {!prepared && <button type="button" className="btn ghost" onClick={() => { setRk(null); setHybridRecipient(null); offerFrames.current = []; setPrepared(null); setError(null); }}>Different receiver</button>}
            {prepared?.negotiation.fallback && prepared.negotiation.reason && (
              <Notice>
                {prepared.negotiation.reason}. Showing {streamLabel(prepared.negotiation.tier, prepared.negotiation.fecLevel)} instead.
              </Notice>
            )}
            {files.length === 0 && <p className="muted" style={{ margin: 0 }}>Choose files, then compare the receiver check before starting.</p>}
            {bytes > 0 && (
              <p className="subtle" style={{ margin: 0 }}>
                About {formatDuration(etaSeconds(bytes, rk.tier))} of streaming
                {bytes > LARGE_OPTICAL_BYTES ? ". That is long for an offline transfer; share online if a network is allowed." : "."}
              </p>
            )}
            {busy && <Spinner label="Encrypting for their device…" />}
            <label className="row">
              <input type="checkbox" disabled />
              Assisted transfer stays off for Air-gap. Files remain optical, with zero network feedback.
            </label>
            {prepared && !confirmed && (
              <div className="row">
                <CheckCode small value={receiverCheck(rk.receiverPublicKey, rk.nonce)} label="Receiver check" testId="sender-check" />
                <p className="subtle">Compare all three groups on their screen. If any differ, choose a different receiver. The stream uses flashing light.</p>
                <button type="button" className="btn primary" onClick={() => setReleased(prepared.sender)} data-testid="start-stream">
                  Codes match · Start stream
                </button>
                <button
                  type="button"
                  className="btn ghost"
                  onClick={() => {
                    setPrepared(null);
                    setRk(null);
                  }}
                >
                  Different receiver
                </button>
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
}

// --------------------------------------------------------------------------------------------- air-gap receiver

export function ReceiveOfflinePage() {
  const [attempt, setAttempt] = useState(0);
  return <ReceiveAttempt key={attempt} restart={() => setAttempt((n) => n + 1)} />;
}

function ReceiveAttempt({ restart }: { restart: () => void }) {
  const s = useSession();
  const [offer, setOffer] = useState<{ code: string; nonce: Uint8Array; tier: Tier; nativeWasm: ArrayBuffer | null } | null>(null);
  const [capturing, setCapturing] = useState(false);
  const [update, setUpdate] = useState<CaptureUpdate | null>(null);
  const [result, setResult] = useState<{ files: ReceivedFile[]; sender: CaptureResult["sender"] } | null>(null);
  const signal = useTorchSignal();
  const [error, setError] = useState<string | null>(null);
  const [stored, setStored] = useState<StoredDeviceKeys | null>(null);
  const [hybridRecipient, setHybridRecipient] = useState<import("@sealed/core/enterprise/crypto").Device | null>(null);

  useEffect(() => {
    void kvGet<StoredDeviceKeys>("device-keys").then((k) => {
      if (!k) setError("This browser’s key is missing. Reopen Sealed to try again.");
      setStored(k ?? null);
    }).catch((e: unknown) => setError(errorMessage(e)));
    void import("../lib/hybrid-store").then(({ loadOrCreateHybridDevice }) => loadOrCreateHybridDevice()).then(setHybridRecipient).catch((e: unknown) => setError(errorMessage(e)));
  }, [s.keys]);

  // The tier offered is what this browser can decode: grid tier 1 with the native decoder (ADR-0023), else T0
  // QR frames read by the browser's QR detector (ADR-0018). Everyday receive does not advertise T5, AprilTag, or a lab FEC level.
  const makeOffer = async () => {
    if (!s.keys) return;
    const nativeWasm = await verifiedDecoderBytes();
    const tier: Tier = nativeWasm ? 1 : 0;
    const o = createReverseKeyOffer(codeOrigin(), s.keys, s.profile.label || "Sealed receiver", tier, {
      apriltag: false,
      fecLevel: DEFAULT_FEC_LEVEL,
      paletteMask: PALETTE_MASK_ALL,
    });
    setOffer({ ...o, tier, nativeWasm });
  };

  // One offer while not capturing: the nonce shown in the code must be the one kept for the check code.
  // Re-issue only before filming starts — never once the sender may already have filmed it.
  const offeredKey = useRef<string | null>(null);
  useEffect(() => {
    if (!s.keys || capturing) return;
    if (offeredKey.current === "ready") return;
    offeredKey.current = "ready";
    void makeOffer().catch((e: unknown) => setError(errorMessage(e)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s.keys, capturing]);

  if (result) {
    return (
      <div className="stack-lg" data-testid="airgap-done" data-native={update?.nativeDecoder ? "1" : "0"}>
        <PageTitle eyebrow="Received offline">{result.files.length === 1 ? "Your file is here" : `${result.files.length} files are here`}</PageTitle>
        <TorchBeacon on={signal.torch} active={signal.busy} />
        {signal.busy && <p className="subtle">Telling the sender it arrived (torch).</p>}
        {result.sender && <p className="muted">The sender calls themselves “{result.sender.label}”. Sealed cannot confirm that name; the check code is what tells you the stream came from the person in front of you.</p>}
        {update?.sas && <CheckCode value={update.sas} label="Compare with sender before saving" testId="airgap-receiver-sas" />}
        <ReceivedFiles files={result.files} />
        <button type="button" className="btn primary" onClick={restart} data-testid="receive-another">Receive another</button>
        <Link to="/" className="btn ghost">
          Done
        </Link>
      </div>
    );
  }

  if (!capturing) {
    return (
      <div className="workspace-split receive-offer tx-receive">
        <div className="code-stage">
          {offer ? <>
            <QrCode text={offer.code} label="Offline key code" testId="reverse-key-code" />
            <HybridOfferQr origin={codeOrigin()} />
            <ReceiverLink code={offer.code} />
          </> : !error && <Spinner label="Preparing…" />}
        </div>
        <section className="workspace-panel">
          <PageTitle eyebrow="Private · Optical transfer">Receive a file</PageTitle>
          <Steps current={1} steps={["Show your code", "Scan their screen"]} />
          <p className="muted">Have the sender scan your QR code. Compare all three groups before you start the camera.</p>
          {offer && s.keys && <CheckCode small value={receiverCheck(s.keys.agreement.publicKey, offer.nonce)} label="Receiver check" testId="receiver-check" />}
          {error && <Notice tone="danger">{error}</Notice>}
          {offer && <p className="subtle" data-testid="offer-tier" data-tier={offer.tier}>
            If the codes differ, get a new QR. The sender’s screen will flash during transfer.
          </p>}
          <button type="button" className="btn primary block" disabled={!offer || !stored} onClick={() => setCapturing(true)} data-testid="start-capture">
            Codes match · Start camera
          </button>
          <button type="button" className="btn ghost" onClick={restart} data-testid="replace-receiver-code">
            {error ? "Retry with a new QR" : "Show a new QR"}
          </button>
        </section>
      </div>
    );
  }
  return (
    <div className="stack-lg">
      <PageTitle eyebrow="Receive offline">Scan their screen</PageTitle>
      <Steps current={2} steps={["Show your code", "Scan their screen"]} />
      {error && <Notice tone="danger">{error}</Notice>}
      {offer && stored && (
        <div className="stack">
          <OpticalCapture
            init={{
              type: "init",
              mode: "airgap",
              nativeWasm: offer.nativeWasm,
              tiers: [0, 1, 2, 3, 6, 7, 8],
              fecLevel: DEFAULT_FEC_LEVEL,
              demod: "sealed",
              apriltag: false,
              airgap: { agreementPrivate: stored.agreementPrivate, agreementPublic: stored.agreementPublic, signingPrivate: stored.signingPrivate, signingPublic: stored.signingPublic, nonce: offer.nonce },
              ...(hybridRecipient ? { hybridRecipient } : {}),
            }}
            torch={signal.torch}
            onProgress={(u) => {
              setUpdate(u);
              signal.report(u.progress);
              if (offer) {
                const missing = Math.max(0, u.progress.symbolsNeeded - u.progress.symbolsReceived);
                void postAssistedPace(assistStreamId(offer.nonce), u.progress.complete
                  ? { kind: "complete", digest: "verified" }
                  : { kind: "pace", missing: missing ? [missing] : [], window: missing }).catch(() => undefined);
              }
            }}
            onComplete={(r) => {
              signal.done();
              setResult({
                files: memoryFiles(r.files.map((f) => ({ entry: { path: f.path, size: f.size, mediaType: f.mediaType, sha256: new Uint8Array(32), ...(f.mtime !== undefined ? { mtime: f.mtime } : {}) }, data: f.data }))),
                sender: r.sender,
              });
            }}
            onError={setError}
          />
          <CaptureStatus update={update} />
          {update?.sas && (
            <div className="card stack">
              <CheckCode value={update.sas} label="Check code — must match the sender's screen" testId="airgap-receiver-sas" />
              <p className="subtle">If it does not match, stop: you are not receiving from the person in front of you.</p>
            </div>
          )}
          <button type="button" className="btn ghost tx-stop" onClick={restart}>
            Stop and show a new code
          </button>
        </div>
      )}
    </div>
  );
}

function CaptureStatus({ update }: { update: CaptureUpdate | null }) {
  if (!update) return <p className="subtle">Looking for the stream…</p>;
  const p = update.progress;
  return (
    <div className="stack">
      <Progress fraction={p.fraction} label={p.blockCount ? `Block ${Math.min(p.blocksComplete + 1, p.blockCount)} of ${p.blockCount}` : "Coverage"} />
      <p className="subtle mono">
        {p.tier !== null ? `T${p.tier} · ` : ""}
        {p.framesDecoded} frames read of {p.framesSeen} · {update.measurement.captureFps.toFixed(0)} fps
        {p.calibrated ? " · calibrated" : ""}
      </p>
      {update.files && (
        <ul className="list" aria-label="Incoming files">
          {update.files.map((f) => (
            <li key={f.path}>
              <span className="grow truncate">{f.path}</span>
              <span className="subtle mono">{formatBytes(f.size)}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// --------------------------------------------------------------------------------------------- broadcast

export function BroadcastSendPage() {
  const s = useSession();
  const [files, setFiles] = useSelection();
  const [sign, setSign] = useState(Boolean(s.active));
  const [acknowledged, setAcknowledged] = useState(false);
  const [sender, setSender] = useState<FrameSender | null>(null);
  const [protocol, setProtocol] = useState<SendProtocol | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const start = (next: SendProtocol) => {
    if (!carriesOpenSend(next)) {
      setError(`${next.label} cannot carry an open send. Choose a grid, palette, or QR protocol.`);
      return;
    }
    setBusy(true);
    setError(null);
    const publisher = sign && s.keys && s.chain ? { signing: s.keys.signing, fingerprint: s.chain.fingerprint, label: s.profile.label } : undefined;
    prepareBroadcastStream({ files: toEnvelopeInputs(files), ...(publisher ? { publisher } : {}), tier: next.tier, fecLevel: next.fecLevel })
      .then((r) => {
        setProtocol(next);
        setSender(r.sender);
      })
      .catch((e: unknown) => setError(errorMessage(e)))
      .finally(() => setBusy(false));
  };

  if (sender && protocol) {
    return (
      <FacetStream
        sender={sender}
        caption={`Broadcast · ${protocol.label}`}
        calibrateBusy={busy}
        onStop={() => {
          setSender(null);
          setProtocol(null);
        }}
        onCalibrate={() => {
          const next = cycleSendProtocol(protocol.id, s.settings.protocolRanking);
          start(next);
          void session.updateSettings({ sendProtocolId: next.id });
        }}
        onProtocolWorks={() => {
          const ranking = applyReceiverFeedback(s.settings.protocolRanking, protocol.id, "working");
          void session.updateSettings({ protocolRanking: ranking, sendProtocolId: protocol.id });
        }}
      />
    );
  }

  return (
    <div className="stack-lg">
      <PageTitle eyebrow="Share offline · Anyone watching">Broadcast to everyone in view</PageTitle>
      <SendModePicker current="screen-open" />
      <div className="card danger stack" role="note">
        <strong>Anyone who can see this screen can receive these files.</strong>
        <p style={{ margin: 0 }}>The stream loops and is not encrypted to anyone. Cameras across the room, recordings and reflections all work. Use it only for material meant for everyone present.</p>
      </div>
      <FilePicker files={files} onChange={(next) => { setAcknowledged(false); setFiles(next); }} disabled={busy} />
      <label className="toggle">
        <input type="checkbox" checked={sign} disabled={!s.active} onChange={(e) => setSign(e.target.checked)} />
        <span>
          Sign as me <span className="subtle">— receivers who paired with you see "Signed by" your name</span>
        </span>
      </label>
      <label className="toggle">
        <input type="checkbox" checked={acknowledged} onChange={(e) => setAcknowledged(e.target.checked)} data-testid="broadcast-ack" />
        <span>I understand anyone in view can receive these files</span>
      </label>
      {error && <Notice tone="danger">{error}</Notice>}
      <button
        type="button"
        className="btn primary block"
        disabled={busy || !acknowledged || files.length === 0}
        data-testid="start-broadcast"
        onClick={() => start(resolveSendProtocol(s.settings))}
      >
        {busy ? "Preparing…" : "Start broadcast"}
      </button>
    </div>
  );
}

/** Old route. Open screen streams are read by Receive, which detects the format. */
export function BroadcastReceivePage() {
  const navigate = useNavigate();
  useEffect(() => {
    navigate("/inbox?listen=1", { replace: true });
  }, [navigate]);
  return null;
}
