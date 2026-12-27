/**
 * Offline acoustic transfer (ADR-0024): Air-gap and Broadcast over the speaker and microphone.
 * Reverse-key scan still uses the camera for strangers; the file then moves as audible tones.
 */
import { ReceiverLink } from "./ReceiverLink";
import { receiverCheck } from "@sealed/core/protocol/receiver-check";
import {
  ACOUSTIC_SIZE_WARN_BYTES,
  AcousticReceiver,
  airgapAcousticReceiverSas,
  createReverseKeyOffer,
  ctEqual,
  compress,
  estimateAcousticSeconds,
  openAcousticEnvelope,
  prepareAirgapAcousticStream,
  prepareBroadcastAcousticStream,
  type AcousticProfileId,
  type AcousticSender,
  mergeHybridOfferFrames,
  parseCode,
  type HybridOfferFrame,
  type ParsedCode,
} from "@sealed/core";
import type { PublicDevice } from "@sealed/core/enterprise/crypto";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { FilePicker } from "../components/FilePicker";
import { SendModePicker } from "../components/send-mode-picker";
import { HybridOfferQr } from "../components/hybrid-offer";
import { QrCode } from "../components/QrCode";
import { ReceivedFiles } from "../components/ReceivedFiles";
import { Scanner } from "../components/Scanner";
import { CheckCode, Notice, PageTitle, Progress, Spinner, Steps, errorMessage } from "../components/ui";
import { captureAcousticReceiver, playAcousticSender } from "../lib/acoustic-audio";
import { formatBytes } from "../lib/bytes";
import { cameraAvailable } from "../lib/camera";
import { acceptedOrigins, codeOrigin } from "../lib/config";
import { cachedChain, listContacts } from "../lib/contacts-store";
import { toEnvelopeInputs, totalSize } from "../lib/files";
import { memoryFiles, type ReceivedFile } from "../lib/received";
import { codeFromLocation, expectCode, friendlyCodeError } from "../lib/routing";
import { useSelection } from "../lib/selection";
import { useSession } from "../lib/session";

function formatDuration(s: number): string {
  if (s < 90) return `${s} s`;
  if (s < 5400) return `${Math.round(s / 60)} min`;
  return `${(s / 3600).toFixed(1)} h`;
}

// --------------------------------------------------------------------------------------------- hub

export function AcousticHubPage() {
  const [files] = useSelection();
  return (
    <div className="stack-lg">
      <PageTitle eyebrow="Share offline">Send through the speaker</PageTitle>
      <p className="muted">
        No network is needed. This device plays audible tones and the other listens with its microphone. Use the camera for larger files.
      </p>
      {files.length > 0 && (
        <p className="subtle">
          Using your selection: {files.length} {files.length === 1 ? "file" : "files"} · {formatBytes(totalSize(files))}
        </p>
      )}
      <div className="grid-2">
        <Link to="/acoustic/send" className="action-tile primary" data-testid="acoustic-airgap-send">
          <span className="title">Secure</span>
          <span className="desc">Scan their key code first. Only that device can open the tones, even if others listen.</span>
        </Link>
        <Link to="/acoustic/broadcast" className="action-tile" data-testid="acoustic-broadcast-send">
          <span className="title">Anyone listening</span>
          <span className="desc">Anyone who can hear this can receive it — including through an open door. Use only for material meant for all of them.</span>
        </Link>
      </div>
      <div className="row">
        <Link to="/acoustic/receive" className="btn">
          Receive privately
        </Link>
        <Link to="/acoustic/receive?audience=open" className="btn ghost">Listen for a public broadcast</Link>
        <Link to="/offline" className="btn ghost">
          Use the screen instead
        </Link>
      </div>
    </div>
  );
}

// --------------------------------------------------------------------------------------------- air-gap sender

export function AcousticSendPage() {
  const s = useSession();
  const location = useLocation();
  const [files, setFiles] = useSelection();
  const [rk, setRk] = useState<Extract<ParsedCode, { kind: "reverse-key" }> | null>(null);
  const [hybridRecipient, setHybridRecipient] = useState<PublicDevice | null>(null);
  const offerFrames = useRef<HybridOfferFrame[]>([]);
  const [candidate, setPrepared] = useState<{ key: typeof rk; selection: typeof files; sender: AcousticSender; sas: string; profile: AcousticProfileId } | null>(null);
  const prepared = candidate && candidate.key === rk && candidate.selection === files ? candidate : null;
  const [playing, setPlaying] = useState(false);
  const [packets, setPackets] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [pinnedName, setPinnedName] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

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
      } else throw new Error("Expected a sound key code or a post-quantum offer.");
      window.history.replaceState(window.history.state, "", location.pathname);
    } catch (e) {
      setError(friendlyCodeError(e));
    }
  }, [landing, location.pathname]);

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

  useEffect(() => {
    if (!rk || !hybridRecipient || files.length === 0 || prepared || busy || error) return;
    setBusy(true);
    const signedBy = s.keys && s.active ? s.keys : undefined;
    void (async () => {
      const { requireHybridWrites } = await import("../lib/hybrid-writes");
      requireHybridWrites();
      const hybridSender = await (await import("../lib/hybrid-store")).loadOrCreateHybridDevice();
      return prepareAirgapAcousticStream({
        files: toEnvelopeInputs(files),
        reverseKey: rk,
        ...(signedBy ? { senderKeys: signedBy } : {}),
        senderLabel: s.profile.label || "Sealed sender",
        profile: 0,
        hybrid: { sender: hybridSender, recipient: hybridRecipient },
      });
    })()
      .then((p) => setPrepared({ key: rk, selection: files, sender: p.sender, sas: p.sas, profile: p.profile }))
      .catch((e: unknown) => setError(errorMessage(e)))
      .finally(() => setBusy(false));
  }, [rk, hybridRecipient, files, prepared, busy, error, s.keys, s.active, s.profile.label]);

  const startPlay = useCallback(async () => {
    if (!prepared) return;
    abortRef.current?.abort();
    const ctl = new AbortController();
    abortRef.current = ctl;
    setPlaying(true);
    setPackets(0);
    setError(null);
    try {
      await playAcousticSender(prepared.sender, prepared.profile, {
        signal: ctl.signal,
        onPacket: (n) => setPackets(n),
      });
      if (!ctl.signal.aborted) setDone(true);
      else setPrepared(null);
    } catch (e) {
      // A partially played sender has already advanced. Prepare a fresh stream for a retry.
      setPrepared(null);
      if ((e as Error).name !== "AbortError") setError(errorMessage(e));
    } finally {
      setPlaying(false);
    }
  }, [prepared]);

  useEffect(() => () => abortRef.current?.abort(), []);

  const bytes = totalSize(files);
  const eta = estimateAcousticSeconds(bytes, 0);

  if (done && prepared) {
    return (
      <div className="stack-lg" data-testid="acoustic-airgap-done">
        <PageTitle eyebrow="Finished playing">Tones sent</PageTitle>
        <CheckCode value={prepared.sas} label="Safety code — their screen shows the same" testId="acoustic-sender-sas" />
        <p className="subtle">If the safety codes differ, tell them to delete what they received.</p>
        <Link className="btn primary" to="/">
          Done
        </Link>
      </div>
    );
  }

  if (prepared && rk) {
    return (
      <div className="stack-lg">
        <PageTitle eyebrow="Private · Sound">{playing ? "Playing tones" : "Compare receiver codes"}</PageTitle>
        <Steps current={2} steps={["Scan their QR", "Play tones"]} />
        <strong>{pinnedName ? "Matched contact" : "Receiver label"} · {pinnedName ?? rk.label}</strong>
        <p className="muted">{files.length} {files.length === 1 ? "file" : "files"} · {formatBytes(bytes)} · about {formatDuration(eta)}</p>
        {playing ? (
          <CheckCode value={prepared.sas} label="Safety code" testId="acoustic-sender-sas" />
        ) : (
          <CheckCode small value={receiverCheck(rk.receiverPublicKey, rk.nonce)} label="Receiver check" testId="sender-check" />
        )}
        <Notice tone="info">
          {playing ? "Keep both devices close. Compare this file code before saving." : "Compare all three groups before playing. If they match, ask the receiver to start listening."}
        </Notice>
        {playing ? (
          <p className="muted" data-testid="acoustic-playing">
            Playing… {packets} packets
          </p>
        ) : (
          <button type="button" className="btn primary" data-testid="acoustic-play" onClick={() => void startPlay()}>
            Codes match · Play tones
          </button>
        )}
        {playing ? (
          <button type="button" className="btn ghost" onClick={() => abortRef.current?.abort()}>Stop</button>
        ) : (
          <button type="button" className="btn ghost" onClick={() => { setRk(null); setPrepared(null); }}>Different receiver</button>
        )}
        {error && <Notice tone="danger">{error}</Notice>}
      </div>
    );
  }

  return (
    <div className="workspace-split handoff tx-send">
      <section className="workspace-panel">
        <PageTitle eyebrow="Private · Sound">Send a file</PageTitle>
        <SendModePicker current="sound-secure" />
        <FilePicker files={files} onChange={setFiles} disabled={busy} />
        {bytes > ACOUSTIC_SIZE_WARN_BYTES && (
          <Notice tone="info">
            About {formatBytes(bytes)} over sound takes roughly {formatDuration(eta)}. Prefer{" "}
            <Link to="/offline/send">the screen</Link> for large files.
          </Notice>
        )}
        <Link to="/?direction=send" className="tx-alternative">Other ways to send</Link>
      </section>
      <section className="workspace-panel camera-panel">
        <Steps current={rk ? 2 : 1} steps={["Scan their QR", "Play tones"]} />
        {error && <>
          <Notice tone="danger">{error}</Notice>
          <button type="button" className="btn" onClick={() => setError(null)}>Try again</button>
        </>}
        {!rk && (
          <div className="stack">
            <p className="muted">Ask the receiver to select Sound, then show their QR. Scan it with this device.</p>
            {!cameraAvailable() && <Notice tone="danger">Camera unavailable. Paste the receiver link below and check it with them in person.</Notice>}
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
        {rk && !hybridRecipient && (
          <div className="stack">
            <p className="muted">Keep filming the cycling post-quantum offer. A classical key alone cannot receive a new private file.</p>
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
        {rk && files.length > 0 && busy && <Spinner label="Encrypting…" />}
        {rk && <p className="subtle">{pinnedName ? "Matched contact" : "Receiver label"} · {pinnedName ?? rk.label}</p>}
        {rk && <button type="button" className="btn ghost" disabled={busy} onClick={() => { setRk(null); setHybridRecipient(null); offerFrames.current = []; setError(null); }}>Different receiver</button>}
      </section>
    </div>
  );
}

// --------------------------------------------------------------------------------------------- air-gap receive

export function AcousticReceivePage() {
  const [attempt, setAttempt] = useState(0);
  const open = new URLSearchParams(useLocation().search).get("audience") === "open";
  return <SoundAttempt key={String(open) + attempt} open={open} restart={() => setAttempt((n) => n + 1)} />;
}

function SoundAttempt({ open, restart }: { open: boolean; restart: () => void }) {
  const s = useSession();
  const [offer] = useState(() => !open && s.keys ? createReverseKeyOffer(codeOrigin(), s.keys, s.profile.label || "Sealed device", 0) : null);
  const [listening, setListening] = useState(false);
  const [fraction, setFraction] = useState(0);
  const [sas, setSas] = useState<string | null>(null);
  const [files, setFiles] = useState<ReceivedFile[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const startListen = async () => {
    if (!s.keys || (!open && !offer) || listening) return;
    const keys = s.keys;
    const ctl = new AbortController();
    abortRef.current = ctl;
    const receiver = new AcousticReceiver(0);
    setListening(true);
    setError(null);
    setSas(null);
    setFraction(0);
    try {
      await captureAcousticReceiver(receiver, 0, {
        signal: ctl.signal,
        onProgress: () => {
          setFraction(receiver.progress.fraction);
          const descriptor = receiver.streamDescriptor;
          if (descriptor && Boolean(descriptor.cek) !== open) {
            setError(open ? "This is a private transfer. Ask the sender to scan your sound QR first." : "This is a public broadcast. Choose public listening to receive it.");
            ctl.abort();
            return;
          }
          if (offer) setSas(airgapAcousticReceiverSas(receiver, offer.nonce, keys.agreement.publicKey));
        },
      });
      if (ctl.signal.aborted) return;
      const hybridRecipient = open ? undefined : await (await import("../lib/hybrid-store")).loadOrCreateHybridDevice();
      const opened = await openAcousticEnvelope(receiver, { device: keys, ...(hybridRecipient ? { hybridRecipient } : {}) });
      if (ctl.signal.aborted) return;
      if ((opened.mode === "broadcast") !== open) throw new Error("The sound source changed. Start a fresh transfer.");
      if (offer && !airgapAcousticReceiverSas(receiver, offer.nonce, keys.agreement.publicKey)) {
        throw new Error("Missing file check. Ask the sender to try again.");
      }
      setFiles(memoryFiles(opened.files));
    } catch (e) {
      if (!ctl.signal.aborted) {
        const reason = e instanceof DOMException ? e.name : "";
        if (reason === "NotAllowedError") setError("Microphone access is blocked. Allow it in your browser’s site settings, then try again.");
        else if (reason === "NotFoundError") setError("No microphone was found. Connect one or use the camera instead.");
        else setError(errorMessage(e));
      }
    } finally {
      setListening(false);
    }
  };
  useEffect(() => () => abortRef.current?.abort(), []);

  if (files) {
    return (
      <div className="stack-lg" data-testid="acoustic-airgap-received">
        <PageTitle eyebrow={open ? "Public broadcast" : "Private · Sound"}>Files arrived over sound</PageTitle>
        {sas && <CheckCode value={sas} label="Compare with sender before saving" testId="acoustic-receiver-sas" />}
        <ReceivedFiles files={files} />
        <button type="button" className="btn primary" onClick={restart} data-testid="sound-receive-another">Receive another</button>
        <Link to="/" className="btn ghost">Done</Link>
      </div>
    );
  }

  return (
    <div className={open || listening ? "stack-lg" : "workspace-split receive-offer tx-receive"}>
      {offer && !listening && (
        <div className="code-stage" data-testid="acoustic-reverse-key">
          <QrCode text={offer.code} label="Your sound QR" testId="sound-key-code" />
          {!open && <HybridOfferQr origin={codeOrigin()} />}
          <ReceiverLink code={offer.code} />
        </div>
      )}
      <section className={open || listening ? "stack" : "workspace-panel"}>
        <PageTitle eyebrow={open ? "Public broadcast · Sound" : "Private · Sound"}>{listening ? "Listening…" : "Receive over sound"}</PageTitle>
        {!listening && offer && s.keys && <>
          <Steps current={1} steps={["Show your code", "Listen for tones"]} />
          <p className="muted">Have the sender select Sound and scan this QR. Compare all three groups before you start the microphone.</p>
          <CheckCode small value={receiverCheck(s.keys.agreement.publicKey, offer.nonce)} label="Receiver check" testId="receiver-check" />
        </>}
        {open && <Notice>Anyone in hearing range can receive these files. Only use this for a public broadcast.</Notice>}
        {listening ? <>
          <Progress fraction={fraction} label="Listening…" />
          {sas && <CheckCode value={sas} label="Compare with the sender" testId="acoustic-receiver-sas" />}
          <button type="button" className="btn ghost" onClick={restart}>Stop</button>
        </> : <>
          {error && <Notice tone="danger">{error}</Notice>}
          <button type="button" className="btn primary" data-testid="acoustic-listen" disabled={!s.keys || (!open && !offer)} onClick={() => void startListen()}>
            {open ? "Listen to public tones" : "Codes match · Listen"}
          </button>
          {!open && <button type="button" className="btn ghost" onClick={restart} data-testid="new-sound-code">Show a new QR</button>}
          <Link className="tx-alternative" to={open ? "/acoustic/receive" : "/acoustic/receive?audience=open"}>
            {open ? "Receive a private transfer" : "Listen to a public broadcast"}
          </Link>
          <Link to="/offline/receive" className="btn ghost">Use the camera instead</Link>
        </>}
      </section>
    </div>
  );
}

// --------------------------------------------------------------------------------------------- broadcast

export function AcousticBroadcastSendPage() {
  const s = useSession();
  const [files, setFiles] = useSelection();
  const [prepared, setPrepared] = useState<{ sender: AcousticSender; profile: AcousticProfileId } | null>(null);
  const [playing, setPlaying] = useState(false);
  const [warned, setWarned] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const bytes = totalSize(files);

  const prepare = useCallback(async () => {
    if (files.length === 0) return;
    setError(null);
    try {
      const publisher =
        s.keys && s.active && s.chain
          ? { signing: s.keys.signing, fingerprint: s.chain.fingerprint, label: s.profile.label || "Sealed" }
          : undefined;
      const p = await prepareBroadcastAcousticStream({
        files: toEnvelopeInputs(files),
        ...(publisher ? { publisher } : {}),
        profile: 0,
      });
      setPrepared({ sender: p.sender, profile: p.profile });
    } catch (e) {
      setError(errorMessage(e));
    }
  }, [files, s.keys, s.active, s.chain, s.profile.label]);

  const startPlay = useCallback(async () => {
    if (!prepared) return;
    abortRef.current?.abort();
    const ctl = new AbortController();
    abortRef.current = ctl;
    setPlaying(true);
    try {
      // Looping sender never finishes — play until abort.
      await playAcousticSender(prepared.sender, prepared.profile, { signal: ctl.signal });
    } catch (e) {
      if ((e as Error).name !== "AbortError") setError(errorMessage(e));
    } finally {
      setPlaying(false);
    }
  }, [prepared]);

  useEffect(() => () => abortRef.current?.abort(), []);

  if (!warned) {
    return (
      <div className="stack-lg">
        <PageTitle eyebrow="Anyone listening">Open broadcast over sound</PageTitle>
        <SendModePicker current="sound-open" />
        <Notice tone="info">
          Anyone who can hear these tones can receive the files — including people in the next room. Sound travels further than a
          screen. Continue only for material meant for everyone present.
        </Notice>
        <FilePicker files={files} onChange={setFiles} />
        {bytes > ACOUSTIC_SIZE_WARN_BYTES && (
          <Notice tone="info">
            Large for sound (~{formatDuration(estimateAcousticSeconds(bytes, 0))}). Prefer <Link to="/broadcast">the screen</Link>.
          </Notice>
        )}
        <button type="button" className="btn primary" data-testid="acoustic-broadcast-warn-ok" disabled={files.length === 0} onClick={() => setWarned(true)}>
          I understand — continue
        </button>
      </div>
    );
  }

  return (
    <div className="stack-lg">
      <PageTitle eyebrow="Anyone listening">Broadcasting over sound</PageTitle>
      {!prepared ? (
        <button type="button" className="btn primary" data-testid="acoustic-broadcast-prepare" onClick={() => void prepare()}>
          Prepare stream
        </button>
      ) : playing ? (
        <button type="button" className="btn" data-testid="acoustic-broadcast-stop" onClick={() => abortRef.current?.abort()}>
          Stop
        </button>
      ) : (
        <button type="button" className="btn primary" data-testid="acoustic-broadcast-play" onClick={() => void startPlay()}>
          Play tones
        </button>
      )}
      {error && <Notice tone="danger">{error}</Notice>}
    </div>
  );
}

/** Preserve the legacy broadcast link without entering a private exchange. */
export function AcousticBroadcastReceivePage() {
  const navigate = useNavigate();
  useEffect(() => {
    navigate("/acoustic/receive?audience=open", { replace: true });
  }, [navigate]);
  return null;
}
