/**
 * Receive a broadcast (spec §3.7, §6.6). The publisher is named only when its signature verifies against a
 * pinned contact's chain (or this identity); otherwise the files are labelled unsigned or unverified.
 */
import { compress, ctEqual, fromB64url, opticalModemSetting } from "@sealed/core";
import { router } from "expo-router";
import { useMemo, useState } from "react";
import { CaptureStatus } from "../../src/components/CaptureStatus";
import { OpticalModemField } from "../../src/components/optical-modem-field";
import { FecField, useFecLevel } from "../../src/components/fec-field";
import { OpticalCapture } from "../../src/components/OpticalCapture";
import { ReceivedFiles } from "../../src/components/ReceivedFiles";
import { cachedChain, listContacts } from "../../src/lib/contacts-store";
import type { DecodeProgress, DecodeResult, DecodeSessionOptions } from "../../src/lib/facet-decode";
import { ReceiveSink, setReceivedFrom, type ReceivedFile } from "../../src/lib/received";
import { useSession } from "../../src/lib/session";
import { Button, Notice, P, Screen, Segmented, Title, errorMessage } from "../../src/ui/kit";

interface PublisherView {
  verified: "pinned" | "self" | "signature-only" | "invalid" | "unsigned";
  name?: string;
}

export default function BroadcastReceive() {
  const s = useSession();
  const [capturing, setCapturing] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const [update, setUpdate] = useState<DecodeProgress | null>(null);
  const [result, setResult] = useState<{ files: ReceivedFile[]; publisher: PublisherView } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const modem = opticalModemSetting(s.settings.opticalModem);
  const [fecLevel, setFecLevel] = useFecLevel();
  // Palette broadcasts are read from camera pixels, not the QR detector; the header carries which
  // of Mono/Quad/Octal it is, so one palette choice covers all three.
  const [streamKind, setStreamKind] = useState<"modem" | "palette">("modem");
  // The sink owns completion storage: the session streams the Envelope straight into it, so the plaintext
  // never exists as a whole file in memory (iOS terminates the app if it does at completion).
  const sink = useMemo(() => (s.keys ? new ReceiveSink(s.keys.agreement) : null), [s.keys, attempt]); // eslint-disable-line react-hooks/exhaustive-deps
  const options = useMemo<DecodeSessionOptions>(
    () => ({
      mode: "broadcast",
      modem: streamKind === "palette" ? "qr" : modem,
      ...(sink ? { sink } : {}),
      ...(s.settings.demod ? { demod: s.settings.demod } : {}),
      apriltag: (s.settings.experimentalApriltagTracking ?? false) && fecLevel === 1,
      fecLevel,
    }),
    [modem, sink, streamKind, fecLevel, s.settings.demod, s.settings.experimentalApriltagTracking],
  );

  const classify = async (r: DecodeResult): Promise<PublisherView> => {
    const p = r.publisher;
    if (!p) return { verified: "unsigned" };
    if (!p.signatureValid) return { verified: "invalid" };
    const fp = p.fingerprint;
    if (s.chain && ctEqual(fp, s.chain.fingerprint)) {
      const own = [...s.chain.devices.values()].some((d) => d.revokedSeq === undefined && ctEqual(compress(d.signingPublicKey), compress(p.signingKey)));
      return own ? { verified: "self", name: "you" } : { verified: "invalid" };
    }
    for (const c of await listContacts()) {
      if (!ctEqual(fromB64url(c.id), fp) || c.blocked) continue;
      const chain = cachedChain(c);
      const signer = chain && [...chain.devices.values()].some((d) => d.revokedSeq === undefined && ctEqual(compress(d.signingPublicKey), compress(p.signingKey)));
      if (signer) return { verified: "pinned", name: c.displayName };
    }
    return { verified: "signature-only" };
  };

  if (result) {
    const v = result.publisher;
    return (
      <Screen>
        <Title eyebrow="Broadcast received">{result.files.length === 1 ? "Your file is here" : `${result.files.length} files are here`}</Title>
        {v.verified === "pinned" || v.verified === "self" ? (
          <Notice tone="ok">{`Signed by ${v.name}`}</Notice>
        ) : v.verified === "signature-only" ? (
          <Notice>Signature present, publisher not verified. You have not paired with this publisher.</Notice>
        ) : v.verified === "invalid" ? (
          <Notice tone="danger">The broadcast carries a signature that does not verify. Treat these files as unsigned and untrusted.</Notice>
        ) : (
          <Notice>Unsigned broadcast. Anyone could have produced it.</Notice>
        )}
        <ReceivedFiles files={result.files} />
        <Button title="Done" tone="ghost" onPress={() => router.replace("/")} />
      </Screen>
    );
  }

  return (
    <Screen>
      <Title eyebrow="Receive a broadcast">Point your camera at the screen</Title>
      <P>You can start at any moment; the stream repeats. Keep the whole pattern in view until the progress reaches 100%.</P>
      <OpticalModemField />
      <P tone="subtle">Stream type</P>
      <Segmented
        label="Stream type"
        value={streamKind}
        onChange={(v) => {
          setStreamKind(v);
          setAttempt((a) => a + 1);
        }}
        options={[
          ["modem", "QR / T5 (above)"],
          ["palette", "Palette — Mono/Quad/Octal"],
        ]}
      />
      <FecField
        value={fecLevel}
        onChange={(level) => {
          setFecLevel(level);
          setAttempt((a) => a + 1);
        }}
        label="FEC level — must match the broadcast"
        hint="For Mono/Quad/Octal palette broadcasts (and grid broadcasts at FEC-0/2), set this to the sender's FEC level. FEC-1 · parity 48 is the default."
      />
      {error ? <Notice tone="danger">{error}</Notice> : null}
      {capturing ? (
        <>
          <OpticalCapture
            key={`${attempt}-${modem}-${streamKind}-${fecLevel}`}
            decode={streamKind === "palette" || modem === "t5" ? "pixels" : "codes"}
            options={options}
            onProgress={setUpdate}
            onComplete={(r) => {
              if (!sink) return;
              void classify(r)
                .then(async (publisher) => {
                  // Files were streamed into the sink during open; the result carries no file bytes.
                  const files = [...sink.files];
                  await setReceivedFrom(files, publisher.name ?? "a broadcast");
                  setResult({ files, publisher });
                })
                .catch((e: unknown) => setError(errorMessage(e)));
            }}
            onError={setError}
          />
          <CaptureStatus update={update} />
          <Button title="Stop" tone="ghost" onPress={() => setCapturing(false)} />
        </>
      ) : (
        <Button
          title="Start camera"
          onPress={() => {
            setAttempt((a) => a + 1);
            setUpdate(null);
            setCapturing(true);
          }}
        />
      )}
    </Screen>
  );
}
