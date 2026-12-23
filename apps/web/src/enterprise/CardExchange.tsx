import { useEffect, useRef, useState } from "react";
import { QrCode } from "../components/QrCode";
import { cameraAvailable, continuousFocus, openCamera, scanQr, stopStream } from "../lib/camera";
import { downloadCard, shareCard } from "./card-links";
import type { Card } from "./workspace";

interface Props {
  busy: boolean;
  run: (job: () => Promise<void>) => Promise<void>;
  create: () => Promise<Card>;
  receive: (data: Blob) => Promise<void>;
}

/** Connected preview only. Do not involve personal pairing, relay keys or origin enrollment. */
export default function CardExchange({ busy, run, create, receive }: Props) {
  const [incoming, setIncoming] = useState(() => location.hash.startsWith("#card=") ? location.href : "");
  const [mode, setMode] = useState<"show" | "scan" | undefined>(incoming ? "scan" : undefined);
  const [outgoing, setOutgoing] = useState<{ link: string; expires: number }>();
  const [copied, setCopied] = useState("");
  const [camera, setCamera] = useState(false);
  const [cameraError, setCameraError] = useState("");
  const video = useRef<HTMLVideoElement>(null);
  const current = useRef<AbortController | undefined>(undefined);
  useEffect(() => {
    if (location.hash.startsWith("#card=")) history.replaceState(history.state, "", location.pathname + location.search);
    return () => current.current?.abort();
  }, []);

  function change(next?: "show" | "scan") {
    setCamera(false); setCameraError(""); setCopied(""); setIncoming(""); setOutgoing(undefined); setMode(next);
  }
  async function publish() {
    const request = current.current = new AbortController();
    const proof = await create();
    if (request.signal.aborted) return;
    const result = await shareCard(proof, request.signal);
    if (!request.signal.aborted) setOutgoing(result);
  }
  async function review(link: string) {
    const request = current.current = new AbortController();
    const blob = await downloadCard(link.trim(), request.signal);
    if (!request.signal.aborted) await receive(blob);
  }
  // Reuse the camera decoder but never offer the standard client's "trust origin" prompt.
  const startReview = useRef((text: string) => { void run(() => review(text)); });
  startReview.current = text => { void run(() => review(text)); };
  useEffect(() => {
    if (!camera || busy) return;
    let stream: MediaStream | null = null;
    let stop: (() => void) | undefined;
    let cancelled = false;
    async function start() {
      stream = await openCamera();
      const node = video.current;
      if (cancelled || !node) { stopStream(stream); return; }
      node.srcObject = stream;
      await node.play();
      const track = stream.getVideoTracks()[0];
      if (track) await continuousFocus(track);
      if (!cancelled) stop = scanQr(node, text => {
        if (cancelled) return;
        cancelled = true;
        setCamera(false); setIncoming(text);
        startReview.current(text);
      });
    }
    void start().catch(() => {
      if (!cancelled) { setCamera(false); setCameraError("Camera unavailable. Paste a card link or import a file."); }
    });
    return () => { cancelled = true; stop?.(); stopStream(stream); };
  }, [camera, busy]);

  const expired = outgoing && Date.now() >= outgoing.expires;
  return <div className="dir-exchange">
    {!mode ? <div className="dir-actions">
      <button className="secondary" disabled={busy} onClick={() => change("show")}>Show card QR</button>
      <button className="secondary" disabled={busy} onClick={() => change("scan")}>Scan or paste QR</button>
    </div> : <>
      <div className="dir-bar">
        <strong>{mode === "show" ? "Share a public card" : "Receive a card"}</strong>
        <button className="dir-link" disabled={busy} onClick={() => change()}>Close</button>
      </div>
      {mode === "show" ? <>
        <p>Anyone with this code or link can download your signed public card from this preview for up to 15 minutes. Closing the code does not expire it.</p>
        {outgoing && !expired ? <>
          <QrCode text={outgoing.link} testId="workspace-card-qr" label="Public device card link"/>
          <small>Expires at {new Date(outgoing.expires).toLocaleTimeString()}. Compare the complete fingerprint above.</small>
          <label>Card link<input readOnly value={outgoing.link} onFocus={event => event.currentTarget.select()}/></label>
          <div className="dir-actions">
            <button className="secondary" onClick={async () => {
              try { await navigator.clipboard.writeText(outgoing.link); setCopied("Copied."); }
              catch { setCopied("Select the link and copy manually."); }
            }}>Copy link</button>
            {copied && <small role="status">{copied}</small>}
          </div>
        </> : <>
          {expired && <small role="status">This code expired.</small>}
          <button disabled={busy} onClick={() => run(publish)}>Create temporary QR</button>
        </>}
      </> : <>
        {camera && <video ref={video} playsInline muted aria-label="Scan a signed card link"/>}
        {cameraAvailable() && <button className="secondary" disabled={busy}
          onClick={() => { setCameraError(""); setCamera(!camera); }}>{camera ? "Stop camera" : "Start camera"}</button>}
        {cameraError && <small role="alert">{cameraError}</small>}
        <p>Scan or open a link from this site to fetch the public card. Check the fingerprint independently before verifying.</p>
        <label>Device card link<input value={incoming} type="url" inputMode="url" autoComplete="off" spellCheck={false}
          disabled={busy} onChange={event => setIncoming(event.target.value)} /></label>
        <button disabled={busy || !incoming.trim()} onClick={() => {
          setCamera(false); void run(() => review(incoming));
        }}>Review linked card</button>
      </>}
    </>}
  </div>;
}
