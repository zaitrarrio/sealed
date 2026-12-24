/**
 * Acoustic Air-gap send: scan reverse key (camera), then play Envelope ciphertext as tones.
 */
import { receiverCheck } from "@sealed/core/protocol/receiver-check";
import {
  ACOUSTIC_SIZE_WARN_BYTES,
  compress,
  ctEqual,
  estimateAcousticSeconds,
  mergeHybridOfferFrames,
  parseCode,
  prepareAirgapAcousticStream,
  type AcousticProfileId,
  type AcousticSender,
  type HybridOfferFrame,
  type ParsedCode,
} from "@sealed/core";
import type { PublicDevice } from "@sealed/core/enterprise/crypto";
import { router, useLocalSearchParams } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { FilePicker } from "../../src/components/FilePicker";
import { SendModePicker } from "../../src/components/send-mode-picker";
import { Scanner } from "../../src/components/Scanner";
import { Steps } from "../../src/components/Steps";
import { playAcousticSender } from "../../src/lib/acoustic-audio";
import { takeCode } from "../../src/lib/code-stash";
import { acceptedOrigins } from "../../src/lib/config";
import { cachedChain, listContacts } from "../../src/lib/contacts-store";
import { formatBytes } from "../../src/lib/bytes";
import { toEnvelopeInputs, totalSize } from "../../src/lib/files";
import { expectCode, friendlyCodeError } from "../../src/lib/routing";
import { useSelection } from "../../src/lib/selection";
import { useSession } from "../../src/lib/session";
import { Button, CheckCode, Notice, P, Screen, Spinner, Title, errorMessage } from "../../src/ui/kit";

export default function AcousticSend() {
  const s = useSession();
  const { ref } = useLocalSearchParams<{ ref?: string }>();
  const [files, setFiles] = useSelection();
  const [rk, setRk] = useState<Extract<ParsedCode, { kind: "reverse-key" }> | null>(null);
  const [hybridRecipient, setHybridRecipient] = useState<PublicDevice | null>(null);
  const offerFrames = useRef<HybridOfferFrame[]>([]);
  const [candidate, setPrepared] = useState<{ key: typeof rk; selection: typeof files; sender: AcousticSender; sas: string; profile: AcousticProfileId } | null>(null);
  const prepared = candidate && candidate.key === rk && candidate.selection === files ? candidate : null;
  const [playing, setPlaying] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [pinnedName, setPinnedName] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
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
      } else throw new Error("Expected a sound key code or a post-quantum offer.");
    } catch (e) {
      setError(friendlyCodeError(e));
    }
  }, [ref]);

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

  useEffect(() => {
    if (!rk || !hybridRecipient || files.length === 0 || prepared || busy || error) return;
    setBusy(true);
    const signedBy = s.keys && s.active ? s.keys : undefined;
    void (async () => {
      const { requireHybridWrites } = await import("../../src/lib/hybrid-writes");
      requireHybridWrites();
      const hybridSender = await (await import("../../src/lib/hybrid-store")).loadOrCreateHybridDevice();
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
    setError(null);
    try {
      await playAcousticSender(prepared.sender, prepared.profile, { signal: ctl.signal });
      setDone(true);
    } catch (e) {
      if ((e as Error).message !== "aborted") setError(errorMessage(e));
    } finally {
      setPlaying(false);
    }
  }, [prepared]);

  useEffect(() => () => abortRef.current?.abort(), []);

  const bytes = totalSize(files);

  if (done && prepared) {
    return (
      <Screen>
        <Title eyebrow="Finished playing">Tones sent</Title>
        <CheckCode value={prepared.sas} label="Safety code — their screen shows the same" testID="acoustic-sender-sas" />
        <Button title="Done" onPress={() => router.replace("/")} />
      </Screen>
    );
  }

  if (prepared && rk) {
    return (
      <Screen>
        <Steps current={2} steps={["They show, you film", "You play, they listen"]} />
        {playing ? (
          <CheckCode value={prepared.sas} label="Safety code" testID="acoustic-sender-sas" />
        ) : (
          <CheckCode small value={receiverCheck(rk.receiverPublicKey, rk.nonce)} label="Receiver check" testID="sender-check" />
        )}
        <Notice tone="info">Compare all three groups with the receiver before playing. If any differ, stop. Keep both devices close in a quiet room.</Notice>
        {playing ? (
          <Button title="Stop" tone="ghost" onPress={() => abortRef.current?.abort()} />
        ) : (
          <Button title="Codes match · Play tones" testID="acoustic-play" onPress={() => void startPlay()} />
        )}
        {error ? <Notice tone="danger">{error}</Notice> : null}
      </Screen>
    );
  }

  return (
    <Screen>
      <Title eyebrow="Sound · Secure">Send through the speaker</Title>
      <SendModePicker current="sound-secure" />
      <Steps current={rk ? 2 : 1} steps={["They show, you film", "You play, they listen"]} />
      {error ? <Notice tone="danger">{error}</Notice> : null}
      {(files.length === 0 || !rk) && <FilePicker files={files} onChange={setFiles} disabled={busy} />}
      {bytes > ACOUSTIC_SIZE_WARN_BYTES ? (
        <Notice tone="info">{`About ${formatBytes(bytes)} over sound takes roughly ${estimateAcousticSeconds(bytes, 0)} s. Prefer the screen for large files.`}</Notice>
      ) : null}
      {!rk ? (
        <>
          <P tone="muted">On their phone: Sealed → Receive over sound. Film the key code it shows.</P>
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
      ) : null}
      {rk && !hybridRecipient ? (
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
      {rk && files.length > 0 && busy ? <Spinner label="Encrypting…" /> : null}
      {rk && pinnedName ? <P tone="subtle">{`Key matches pinned contact ${pinnedName}.`}</P> : null}
    </Screen>
  );
}
