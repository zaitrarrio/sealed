/**
 * Share offline · Secure (Air-gap, spec §3.6, §6.5), as two turns of "one shows, the other films":
 *
 *   1. The receiver shows its key code; this phone films it (full frame, any angle — nothing to line up).
 *   2. Switch: this phone encrypts to that key and waits for confirmation; the receiver films this screen.
 *
 * Both screens show the same safety code as soon as the receiver reads the first frames. The files can be
 * chosen before or after filming the key code.
 */
import { receiverCheck } from "@sealed/core/protocol/receiver-check";
import { DEFAULT_FEC_LEVEL, DEFAULT_QR_STREAM, TIERS, compress, ctEqual, describeQrStream, isTier, mergeHybridOfferFrames, parseCode, prepareAirgapStream, symbolSizeFor, type FacetSender, type FrameSender, type HybridOfferFrame, type OpticalNegotiation, type ParsedCode } from "@sealed/core";
import type { PublicDevice } from "@sealed/core/enterprise/crypto";
import { streamLabel } from "../../src/components/fec-field";
import { useAppActive } from "../../src/lib/app-state";
import { router, useIsFocused, useLocalSearchParams } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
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
import { B, Button, Card, CheckCode, Notice, P, Screen, Spinner, Title, errorMessage } from "../../src/ui/kit";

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

export default function SendOffline() {
  const s = useSession();
  const { ref } = useLocalSearchParams<{ ref?: string }>();
  const [files, setFiles] = useSelection();
  const [rk, setRk] = useState<Extract<ParsedCode, { kind: "reverse-key" }> | null>(null);
  const [hybridRecipient, setHybridRecipient] = useState<PublicDevice | null>(null);
  const offerFrames = useRef<HybridOfferFrame[]>([]);
  const [candidate, setPrepared] = useState<{ key: typeof rk; selection: typeof files; sender: FrameSender; sas: string; negotiation: OpticalNegotiation } | null>(null);
  const prepared = candidate && candidate.key === rk && candidate.selection === files ? candidate : null;
  // A new file selection or key invalidates the release, even on a resumed screen.
  const [released, setReleased] = useState<FrameSender | null>(null);
  const active = useAppActive();
  const focused = useIsFocused();
  useEffect(() => {
    if (!active || !focused) setReleased(null);
  }, [active, focused]);
  const streaming = prepared !== null && released === prepared.sender;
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
      const parsed = parseCode(text, acceptedOrigins());
      if (parsed.kind === "reverse-key") setRk(parsed);
      else if (parsed.kind === "hybrid-offer") {
        const next = mergeHybridOfferFrames(offerFrames.current, parsed.frame);
        offerFrames.current = next.frames;
        if (next.device) setHybridRecipient(next.device);
      } else throw new Error("Expected an offline key code or a post-quantum offer.");
    } catch (e) {
      setError(friendlyCodeError(e));
    }
  }, [ref]);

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
    if (!released || !rk) return;
    let stop = false;
    const timer = setInterval(() => {
      void import("../../src/lib/assisted-optical").then(async ({ assistStreamId, assistedOpticalEnabled, readAssistedPace }) => {
        if (stop || !(await assistedOpticalEnabled())) return;
        const msg = await readAssistedPace(assistStreamId(rk.nonce)).catch(() => null);
        if (!msg) return;
        if (msg.kind === "complete") live.onMessage("done");
        else if (msg.kind === "pace" && msg.window > 8) live.onMessage("slower");
        else if (msg.kind === "pace") live.onMessage("faster");
      });
    }, 1000);
    return () => {
      stop = true;
      clearInterval(timer);
    };
  }, [released, rk, live]);

  // Prepare locally. Never mount the stream until the sender confirms this exact receiver and file selection.
  // Everyday sends use QR at the default rate, FEC-1, and no palette or AprilTag experiment.
  useEffect(() => {
    if (!rk || !hybridRecipient || files.length === 0 || busy || error || prepared) return;
    setBusy(true);
    const signedBy = s.keys && s.active ? s.keys : undefined;
    void (async () => {
      const { requireHybridWrites } = await import("../../src/lib/hybrid-writes");
      requireHybridWrites();
      const hybridSender = await (await import("../../src/lib/hybrid-store")).loadOrCreateHybridDevice();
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
  const step = !rk ? 1 : 2;

  if (prepared && live.delivered && !streaming) {
    return (
      <Screen>
        <Title eyebrow="Stream paused">Check with the receiver</Title>
        <CheckCode value={prepared.sas} label="Safety code — their screen shows the same" testID="airgap-sender-sas" />
        <P tone="subtle">A light signal stopped the stream. Confirm the files arrived and compare the safety code. If it differs, ask them to delete the files.</P>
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
          caption={prepared.sender.tier === 0 ? describeQrStream({ ...qrStream, ...live.rate }) : streamLabel(prepared.negotiation.tier, prepared.negotiation.fecLevel)}
          onStop={() => setReleased(null)}
          reduceMotion={s.settings.reduceMotion ?? false}
        />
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
          <P>On their phone: Sealed → Receive. Scan their code, then compare the receiver check on both screens.</P>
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
        </>
      ) : (
        <Card>
          <B>{`Receiver label · ${pinnedName ?? rk.label}`}</B>
          {!hybridRecipient ? (
            <>
              <P>Keep filming the cycling post-quantum offer until every frame is read.</P>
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
            </>
          ) : null}
          {prepared?.negotiation.fallback && prepared.negotiation.reason ? (
            <Notice>{`${prepared.negotiation.reason}. Showing ${streamLabel(prepared.negotiation.tier, prepared.negotiation.fecLevel)} instead.`}</Notice>
          ) : null}
          {files.length === 0 ? <P>Choose files, then compare the receiver check before starting.</P> : null}
          {bytes > 0 ? (
            <P tone="subtle">{`About ${formatDuration(etaSeconds(bytes, rk.tier))} of streaming${bytes > LARGE_OPTICAL_BYTES ? ". That is long for an offline transfer; share online if a network is allowed" : ""}.`}</P>
          ) : null}
          {busy ? <Spinner label="Encrypting for their phone…" /> : null}
          {prepared && !streaming ? (
            <View style={{ gap: 12 }}>
              <CheckCode small value={receiverCheck(rk.receiverPublicKey, rk.nonce)} label="Receiver check" testID="sender-check" />
              <P tone="subtle">Compare all three groups on their screen. If any differ, choose a different receiver. The stream uses flashing light.</P>
              <View style={{ gap: 8 }}>
                <Button title="Codes match · Start stream" tone="primary" onPress={() => setReleased(prepared.sender)} testID="start-stream" />
                <Button
                  title="Different receiver"
                  tone="ghost"
                  onPress={() => {
                    setPrepared(null);
                    setRk(null);
                  }}
                />
              </View>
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
