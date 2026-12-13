/**
 * One-button receive with no relay and no code. The camera reads a Send on the other screen;
 * the files appear here when the stream completes.
 */
import { opticalModemSetting, parseFecLevel } from "@sealed/core";
import { useEffect, useMemo, useState } from "react";
import { CaptureStatus } from "./CaptureStatus";
import { OpticalModemField } from "./optical-modem-field";
import { OpticalCapture } from "./OpticalCapture";
import { ReceivedFiles } from "./ReceivedFiles";
import type { DecodeProgress, DecodeSessionOptions } from "../lib/facet-decode";
import { ReceiveSink, type ReceivedFile } from "../lib/received";
import { useSession } from "../lib/session";
import { Button, Card, Notice, P } from "../ui/kit";

export function DirectReceive({ autoStart }: { autoStart: boolean }) {
  const s = useSession();
  const [capturing, setCapturing] = useState(autoStart);
  const [attempt, setAttempt] = useState(0);
  const [update, setUpdate] = useState<DecodeProgress | null>(null);
  const [batches, setBatches] = useState<ReceivedFile[][]>([]);
  const [error, setError] = useState<string | null>(null);
  const modem = opticalModemSetting(s.settings.opticalModem);
  // The sink owns completion storage: the session streams the Envelope straight into it, so the plaintext
  // never exists as a whole file in memory (iOS terminates the app if it does at completion).
  const sink = useMemo(() => (s.keys ? new ReceiveSink(s.keys.agreement) : null), [s.keys, attempt]); // eslint-disable-line react-hooks/exhaustive-deps
  const options = useMemo<DecodeSessionOptions>(
    () => ({
      mode: "broadcast",
      modem,
      ...(sink ? { sink } : {}),
      ...(s.settings.demod ? { demod: s.settings.demod } : {}),
      apriltag: (s.settings.experimentalApriltagTracking ?? false) && parseFecLevel(s.settings.fecLevel) === 1,
      fecLevel: parseFecLevel(s.settings.fecLevel),
    }),
    [modem, sink, s.settings.demod, s.settings.experimentalApriltagTracking, s.settings.fecLevel],
  );

  useEffect(() => {
    if (autoStart) setCapturing(true);
  }, [autoStart]);

  return (
    <>
      {batches.map((files, i) => (
        <Card key={i}>
          <ReceivedFiles files={files} />
        </Card>
      ))}
      {capturing ? (
        <>
          <OpticalModemField />
          <OpticalCapture
            key={`${attempt}-${modem}`}
            decode={modem === "t5" ? "pixels" : "codes"}
            options={options}
            onProgress={setUpdate}
            onComplete={() => {
              if (!sink) {
                setError("This phone's keys are not ready yet.");
                setCapturing(false);
                return;
              }
              // Files were streamed into the sink during open; the result carries no file bytes.
              setBatches((prev) => [[...sink.files], ...prev]);
              setCapturing(false);
              setUpdate(null);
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
      {!capturing && batches.length === 0 ? <P tone="subtle">Tap Receive and point the camera at their screen. The file shows up here. Nothing is uploaded.</P> : null}
    </>
  );
}
