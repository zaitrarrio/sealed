/**
 * Share offline · Secure (Air-gap, spec §3.6, §6.5), as two turns of "one shows, the other films":
 *
 *   1. The receiver shows its key code; this phone films it (full frame, any angle — nothing to line up).
 *   2. Switch: this phone encrypts to that key and starts streaming at once; the receiver films this screen.
 *
 * Both screens show the same safety code as soon as the receiver reads the first frames. The files can be
 * chosen before or after filming the key code.
 */
import { compress, ctEqual, describeQrStream, prepareAirgapStream, qrStreamSetting, type FacetSender, type FrameSender, type OpticalNegotiation, type QrStreamSetting, type ParsedCode } from "@sealed/core";
import { FecField, PaletteField, streamLabel, useFecLevel, type PaletteChoice } from "../../src/components/fec-field";
import { router, useLocalSearchParams } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { View } from "react-native";
import { FacetStream } from "../../src/components/FacetStream";
import { FilePicker } from "../../src/components/FilePicker";
import { SendModePicker } from "../../src/components/send-mode-picker";
import { Scanner } from "../../src/components/Scanner";
import { Steps } from "../../src/components/Steps";
import { TorchWatcher } from "../../src/components/TorchWatcher";
import { useLiveRate } from "../../src/lib/rate-adapt";
import { takeCode } from "../../src/lib/code-stash";
import { acceptedOrigins } from "../../src/lib/config";
import { cachedChain, listContacts } from "../../src/lib/contacts-store";
import { toEnvelopeInputs, totalSize } from "../../src/lib/files";
import { expectCode, friendlyCodeError } from "../../src/lib/routing";
import { useSelection } from "../../src/lib/selection";
import { useSession } from "../../src/lib/session";
import { B, Button, Card, CheckCode, Notice, P, Row, Screen, Spinner, Title, errorMessage } from "../../src/ui/kit";

/** Above this, an optical transfer takes long enough that the UI warns before starting. */
const LARGE_OPTICAL_BYTES = 2 * 1024 * 1024;

/** Streaming time at the saved QR setting, assuming 30 % of codes are missed. */
function etaSeconds(bytes: number, qr: QrStreamSetting): number {
  return Math.ceil(bytes / (qr.symbolSize * qr.codesPerScreen * (60 / qr.holdRefreshes60) * 0.7));
}

function formatDuration(s: number): string {
  if (s < 90) return `${s} s`;
  if (s < 5400) return `${Math.round(s / 60)} min`;
  return `${(s / 3600).toFixed(1)} h`;
}

export default function SendOffline() {
  const s = useSession();
  const { ref } = useLocalSearchParams<{ ref?: string }>();
  const [files, setFiles] = useSelection();
  const [rk, setRk] = useState<Extract<ParsedCode, { kind: "reverse-key" }> | null>(null);
  const [prepared, setPrepared] = useState<{ sender: FrameSender; sas: string; negotiation: OpticalNegotiation } | null>(null);
  // Requested palette mode (default Auto = receiver's tier, current behaviour) and the persisted
  // FEC level (default FEC-1), negotiated against the receiver's reverse-key advertisement.
  const [palette, setPalette] = useState<PaletteChoice>("auto");
  const [fecLevel, setFecLevel] = useFecLevel();
  const [streaming, setStreaming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pinnedName, setPinnedName] = useState<string | null>(null);
  const landed = useRef(false);

  useEffect(() => {
    if (landed.current) return;
    landed.current = true;
    const text = takeCode(ref);
    if (!text) return;
    try {
      setRk(expectCode(text, "reverse-key", acceptedOrigins()));
    } catch (e) {
      setError(friendlyCodeError(e));
    }
  }, [ref]);

  // A receiver whose key belongs to a pinned contact device is named in the UI (it still uses the scanned key).
  useEffect(() => {
    if (!rk) return;
    void (async () => {
      for (const c of await listContacts()) {
        const chain = cachedChain(c);
        if (!chain) continue;
        for (const d of chain.devices.values()) {
          if (d.revokedSeq === undefined && ctEqual(compress(d.agreementPublicKey), compress(rk.receiverPublicKey))) {
            setPinnedName(`${c.displayName} (${d.label})`);
            return;
          }
        }
      }
    })();
  }, [rk]);

  const qrStream = useMemo(() => qrStreamSetting(s.settings.qrStream), [s.settings.qrStream]);
  const onDelivered = useCallback(() => setStreaming(false), []);
  const live = useLiveRate(prepared?.sender.tier === 0 ? (prepared.sender as FacetSender) : null, qrStream, onDelivered);

  const apriltag = s.settings.experimentalApriltagTracking ?? false;
  // AprilTag v3 cannot combine with palette/FEC v4: a palette request or FEC-0/2 makes v4 win in core.
  const apriltagBlocked = palette !== "auto" || fecLevel !== 1;
  const requestedTier = palette !== "auto" && rk && rk.tier !== 5 ? (Number(palette) as 6 | 7 | 8) : undefined;
  const preparedKey = useRef<string | null>(null);
  const prepareKey = `${apriltag}:${palette}:${fecLevel}`;

  // Turn 2 starts by itself: as soon as there is a key and files, encrypt and stream. Changing the
  // palette/FEC/AprilTag choice after preparing discards the stream and re-prepares with the new one.
  useEffect(() => {
    if (!rk || files.length === 0 || busy || error) return;
    if (prepared) {
      if (preparedKey.current !== prepareKey) setPrepared(null);
      return;
    }
    setBusy(true);
    const signedBy = s.keys && s.active ? s.keys : undefined;
    prepareAirgapStream({
      files: toEnvelopeInputs(files),
      reverseKey: rk,
      ...(signedBy ? { senderKeys: signedBy } : {}),
      senderLabel: s.profile.label || "Sealed sender",
      qr: qrStream,
      apriltag: apriltag && !apriltagBlocked,
      ...(requestedTier ? { tier: requestedTier } : {}),
      fecLevel,
    })
      .then((p) => {
        preparedKey.current = prepareKey;
        setPrepared({ sender: p.sender, sas: p.sas, negotiation: p.negotiation });
        setStreaming(true);
      })
      .catch((e: unknown) => setError(errorMessage(e)))
      .finally(() => setBusy(false));
  }, [rk, files, prepared, busy, error, s.keys, s.active, s.profile.label, qrStream, apriltag, apriltagBlocked, palette, fecLevel, prepareKey, requestedTier]);

  const bytes = totalSize(files);
  const step = !rk ? 1 : 2;

  if (prepared && live.delivered && !streaming) {
    return (
      <Screen>
        <Title eyebrow="Delivered">Their phone has the files</Title>
        <CheckCode value={prepared.sas} label="Safety code — their screen shows the same" testID="airgap-sender-sas" />
        <P tone="subtle">Their phone signalled that everything arrived. If the safety codes differ, tell them to delete what they received.</P>
        <Button title="Done" tone="primary" onPress={() => router.replace("/")} />
      </Screen>
    );
  }

  if (prepared && streaming) {
    return (
      <Screen>
        <Steps current={2} steps={["They show, you film", "Switch: you show, they film"]} />
        <Title eyebrow="Your turn to show">Turn your screen toward them</Title>
        <CheckCode value={prepared.sas} label="Safety code — their screen shows the same" testID="airgap-sender-sas" />
        {prepared.negotiation.fallback && prepared.negotiation.reason ? (
          <Notice>{`${prepared.negotiation.reason}. Showing ${streamLabel(prepared.negotiation.tier, prepared.negotiation.fecLevel)} instead.`}</Notice>
        ) : null}
        <FacetStream
          sender={prepared.sender}
          codesPerScreen={prepared.sender.tier === 0 ? live.rate.codesPerScreen : 1}
          caption={prepared.sender.tier === 5 ? "T5 learned · 64-byte symbols" : prepared.sender.tier === 0 ? describeQrStream({ ...qrStream, ...live.rate }) : streamLabel(prepared.negotiation.tier, prepared.negotiation.fecLevel)}
          onStop={() => setStreaming(false)}
          reduceMotion={s.settings.reduceMotion ?? false}
        />
        {rk && rk.tier !== 5 ? <P tone="subtle">Stop the stream to change the palette mode or FEC level.</P> : null}
        <TorchWatcher onMessage={live.onMessage} />
        <P tone="subtle">{live.last && live.last !== "done" ? `Their phone asked for ${live.last} · ` : ""}This phone stops by itself when theirs flashes that the files arrived. If the safety codes differ, stop: the key code was not theirs.</P>
      </Screen>
    );
  }

  return (
    <Screen>
      <Title eyebrow="Share offline · Secure">Send to one phone, through the screen</Title>
      <SendModePicker current="screen-secure" />
      <Steps current={step} steps={["They show, you film", "Switch: you show, they film"]} />
      {error ? <Notice tone="danger">{error}</Notice> : null}
      {files.length === 0 || !rk ? <FilePicker files={files} onChange={setFiles} disabled={busy} /> : null}
      {!rk ? (
        <>
          <P>On their phone: Sealed → Receive offline. Point your camera at the code it shows; anywhere in view is fine.</P>
          <Scanner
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
        </>
      ) : (
        <Card>
          <B>{`Got their key: ${pinnedName ?? rk.label}`}</B>
          {rk.tier === 5 ? <P tone="subtle">They asked for the T5 learned modem. This screen will show 4-level gray frames.</P> : null}
          {rk.tier !== 5 ? (
            <>
              <PaletteField value={palette} onChange={setPalette} />
              <FecField
                value={fecLevel}
                onChange={setFecLevel}
                hint="Your preferred FEC level. The receiver's advertised level wins for palette/grid streams; a receiver that did not advertise palette/FEC gets its grid tier at FEC-1."
              />
              {apriltagBlocked ? <P tone="subtle">AprilTag v3 cannot combine with palette/FEC v4, so it is off for this stream. Choose Auto palette and FEC-1 to re-enable it.</P> : null}
            </>
          ) : null}
          {prepared?.negotiation.fallback && prepared.negotiation.reason ? (
            <Notice>{`${prepared.negotiation.reason}. Showing ${streamLabel(prepared.negotiation.tier, prepared.negotiation.fecLevel)} instead.`}</Notice>
          ) : null}
          {files.length === 0 ? <P>Choose the files to send; streaming starts as soon as you do.</P> : null}
          {bytes > 0 ? (
            <P tone="subtle">{`About ${formatDuration(etaSeconds(bytes, qrStream))} of streaming at ${describeQrStream(qrStream)}${bytes > LARGE_OPTICAL_BYTES ? ". That is long for an offline transfer; share online if a network is allowed" : ""}.`}</P>
          ) : null}
          {busy ? <Spinner label="Encrypting for their phone…" /> : null}
          {prepared && !streaming ? (
            <View style={{ gap: 12 }}>
              <CheckCode value={prepared.sas} label="Safety code" />
              <Row>
                <Button title="Stream again" tone="primary" onPress={() => setStreaming(true)} testID="start-stream" />
                <Button
                  title="Different receiver"
                  tone="ghost"
                  onPress={() => {
                    setPrepared(null);
                    setRk(null);
                  }}
                />
              </Row>
            </View>
          ) : null}
          {error ? (
            <Button
              title="Try again"
              onPress={() => {
                setError(null);
                setPrepared(null);
              }}
            />
          ) : null}
        </Card>
      )}
    </Screen>
  );
}
