/**
 * One-button receive with no relay and no code. The camera reads whatever the other screen is
 * showing — QR, colour grid, palette, or the T5 modem — and the files appear here when the stream completes.
 */
import { compress, ctEqual, fromB64url, parseFecLevel } from "@sealed/core";
import { router } from "expo-router";
import { useEffect, useMemo, useState } from "react";
import { CaptureStatus } from "./CaptureStatus";
import { OpticalCapture } from "./OpticalCapture";
import { ReceivedFiles } from "./ReceivedFiles";
import type { DecodeProgress, DecodeResult, DecodeSessionOptions } from "../lib/facet-decode";
import { cachedChain, listContacts } from "../lib/contacts-store";
import { ReceiveSink, type ReceivedFile } from "../lib/received";
import { useSession } from "../lib/session";
import { Button, Card, Notice, P, Row } from "../ui/kit";

export function DirectReceive({ autoStart }: { autoStart: boolean }) {
  const s = useSession();
  const [capturing, setCapturing] = useState(autoStart);
  const [attempt, setAttempt] = useState(0);
  const [update, setUpdate] = useState<DecodeProgress | null>(null);
  const [batches, setBatches] = useState<{ files: ReceivedFile[]; note: string }[]>([]);
  const [error, setError] = useState<string | null>(null);
  const fecLevel = parseFecLevel(s.settings.fecLevel);
  // The sink owns completion storage: the session streams the Envelope straight into it, so the plaintext
  // never exists as a whole file in memory (iOS terminates the app if it does at completion).
  const sink = useMemo(() => (s.keys ? new ReceiveSink(s.keys.agreement) : null), [s.keys, attempt]); // eslint-disable-line react-hooks/exhaustive-deps
  const options = useMemo<DecodeSessionOptions>(
    () => ({
      mode: "broadcast",
      ...(sink ? { sink } : {}),
      ...(s.settings.demod ? { demod: s.settings.demod } : {}),
      apriltag: (s.settings.experimentalApriltagTracking ?? false) && fecLevel === 1,
      fecLevel,
    }),
    [sink, s.settings.demod, s.settings.experimentalApriltagTracking, fecLevel],
  );

  useEffect(() => {
    if (autoStart) setCapturing(true);
  }, [autoStart]);

  return (
    <>
      {batches.map((batch, i) => (
        <Card key={i}>
          <Notice tone={batch.note.startsWith("Signed by") ? "ok" : undefined}>{batch.note}</Notice>
          <ReceivedFiles files={batch.files} />
        </Card>
      ))}
      {capturing ? (
        <>
          <OpticalCapture
            key={attempt}
            decode="auto"
            options={options}
            onProgress={setUpdate}
            onComplete={(r) => {
              if (!sink) {
                setError("This phone's keys are not ready yet.");
                setCapturing(false);
                return;
              }
              const files = [...sink.files];
              void publisherNote(r, s)
                .then((note) => {
                  setBatches((prev) => [{ files, note }, ...prev]);
                })
                .catch(() => {
                  setBatches((prev) => [{ files, note: "Received." }, ...prev]);
                })
                .finally(() => {
                  setCapturing(false);
                  setUpdate(null);
                });
            }}
            onError={setError}
          />
          <CaptureStatus update={update} />
          <Button title="Stop" tone="ghost" onPress={() => setCapturing(false)} />
        </>
      ) : (
        <Button
          title={batches.length > 0 ? "Receive another" : "Receive"}
          tone="primary"
          testID="direct-listen"
          onPress={() => {
            setError(null);
            setUpdate(null);
            setAttempt((n) => n + 1);
            setCapturing(true);
          }}
        />
      )}
      {error ? <Notice tone="danger">{error}</Notice> : null}
      {!capturing && batches.length === 0 ? <P tone="subtle">Point the camera at their screen. A QR stream, a colour grid, or palette frames are read on their own. Nothing is uploaded.</P> : null}
      {!capturing ? (
        <Row>
          <Button title="Only this phone" tone="ghost" onPress={() => router.push("/offline/receive")} />
          <Button title="Listen for sound" tone="ghost" onPress={() => router.push("/acoustic/receive")} />
        </Row>
      ) : null}
    </>
  );
}

/** What to say about an open stream's signature. Unsigned is the ordinary case. */
async function publisherNote(r: DecodeResult, s: ReturnType<typeof useSession>): Promise<string> {
  const p = r.publisher;
  if (!p) return "Unsigned. Anyone who could see their screen can open this.";
  if (!p.signatureValid) return "The stream carries a signature that does not verify. Treat these files as unsigned.";
  const fp = p.fingerprint;
  if (s.chain && ctEqual(fp, s.chain.fingerprint)) {
    const own = [...s.chain.devices.values()].some((d) => d.revokedSeq === undefined && ctEqual(compress(d.signingPublicKey), compress(p.signingKey)));
    return own ? "Signed by you" : "The stream carries a signature that does not verify. Treat these files as unsigned.";
  }
  for (const c of await listContacts()) {
    if (!ctEqual(fromB64url(c.id), fp) || c.blocked) continue;
    const chain = cachedChain(c);
    const signer = chain && [...chain.devices.values()].some((d) => d.revokedSeq === undefined && ctEqual(compress(d.signingPublicKey), compress(p.signingKey)));
    if (signer) return `Signed by ${c.displayName}`;
  }
  return "Signature present. You have not paired with this publisher.";
}
