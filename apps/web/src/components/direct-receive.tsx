/**
 * One-button receive with no relay and no code. The camera reads whatever the other screen is
 * showing — QR, colour grid, palette, or the T5 modem — and the files appear here.
 */
import { compress, ctEqual, fromB64url, parseFecLevel, type Tier } from "@sealed/core";
import { useEffect, useState } from "react";
import { Link } from "react-router";
import { OpticalCapture, type CaptureResult, type CaptureUpdate } from "./OpticalCapture";
import { useSession } from "../lib/session";
import { ReceivedFiles } from "./ReceivedFiles";
import { Notice, Progress } from "./ui";
import { cachedChain, listContacts } from "../lib/contacts-store";
import { memoryFiles, type ReceivedFile } from "../lib/received";

export function DirectReceive({ autoStart }: { autoStart: boolean }) {
  const s = useSession();
  const fecLevel = parseFecLevel(s.settings.fecLevel);
  const [capturing, setCapturing] = useState(autoStart);
  const [attempt, setAttempt] = useState(0);
  const [update, setUpdate] = useState<CaptureUpdate | null>(null);
  const [batches, setBatches] = useState<{ files: ReceivedFile[]; note: string }[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (autoStart) setCapturing(true);
  }, [autoStart]);

  const fraction = update?.progress.fraction ?? 0;

  return (
    <div className="stack" data-testid="direct-receive">
      {batches.map((batch, i) => (
        <div key={i} className="card stack" data-testid="direct-received">
          <strong>Received</strong>
          <Notice tone={batch.note.startsWith("Signed by") ? "ok" : undefined}>{batch.note}</Notice>
          <ReceivedFiles files={batch.files} />
        </div>
      ))}
      {capturing ? (
        <>
          <OpticalCapture
            key={attempt}
            init={{
              type: "init",
              mode: "broadcast",
              tiers: [0, 1, 2, 3, 6, 7, 8] as Tier[],
              demod: s.settings.demod ?? "sealed",
              apriltag: (s.settings.experimentalApriltagTracking ?? false) && fecLevel === 1,
              fecLevel,
            }}
            onProgress={setUpdate}
            onComplete={(r) => {
              const files = memoryFiles(
                r.files.map((f) => ({
                  entry: { path: f.path, size: f.size, mediaType: f.mediaType, sha256: new Uint8Array(32), ...(f.mtime !== undefined ? { mtime: f.mtime } : {}) },
                  data: f.data,
                })),
              );
              void publisherNote(r, s)
                .then((note) => {
                  setBatches((prev) => [{ note, files }, ...prev]);
                })
                .catch(() => {
                  setBatches((prev) => [{ note: "Received.", files }, ...prev]);
                })
                .finally(() => {
                  setCapturing(false);
                  setUpdate(null);
                });
            }}
            onError={setError}
          />
          <Progress fraction={fraction} label={fraction > 0 ? "Reading the screen" : "Point the camera at their screen"} />
          <button type="button" className="btn ghost" onClick={() => setCapturing(false)}>
            Stop
          </button>
        </>
      ) : (
        <button
          type="button"
          className="btn primary"
          data-testid="direct-listen"
          onClick={() => {
            setError(null);
            setUpdate(null);
            setAttempt((n) => n + 1);
            setCapturing(true);
          }}
        >
          {batches.length > 0 ? "Receive another" : "Receive"}
        </button>
      )}
      {error && <Notice tone="danger">{error}</Notice>}
      {!capturing && batches.length === 0 && <p className="subtle">Point the camera at their screen. A QR stream, a colour grid, or palette frames are read on their own. Nothing is uploaded.</p>}
      {!capturing && (
        <div className="row">
          <Link to="/offline/receive" className="btn ghost">
            Only this phone
          </Link>
          <Link to="/acoustic/receive" className="btn ghost">
            Listen for sound
          </Link>
        </div>
      )}
    </div>
  );
}

async function publisherNote(r: CaptureResult, s: ReturnType<typeof useSession>): Promise<string> {
  const p = r.publisher;
  if (!p) return "Unsigned broadcast. Anyone who could see their screen can open this.";
  if (!p.signatureValid) return "The stream carries a signature that does not verify. Treat these files as unsigned.";
  if (s.chain && ctEqual(p.fingerprint, s.chain.fingerprint)) {
    const own = [...s.chain.devices.values()].some((d) => d.revokedSeq === undefined && ctEqual(compress(d.signingPublicKey), compress(p.signingKey)));
    return own ? "Signed by you" : "The stream carries a signature that does not verify. Treat these files as unsigned.";
  }
  for (const c of await listContacts()) {
    if (!ctEqual(fromB64url(c.id), p.fingerprint) || c.blocked) continue;
    const chain = cachedChain(c);
    const signer = chain && [...chain.devices.values()].some((d) => d.revokedSeq === undefined && ctEqual(compress(d.signingPublicKey), compress(p.signingKey)));
    if (signer) return `Signed by ${c.displayName}`;
  }
  return "Signature present. You have not paired with this publisher.";
}
