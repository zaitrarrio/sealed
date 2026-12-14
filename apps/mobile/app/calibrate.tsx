/**
 * 20-second calibration. This phone shows every send protocol, then the user adds the video they
 * recorded and marks which codes the other phone could read. Frame sampling needs a video element
 * this build does not have, so the marks are the result of that recording.
 */
import {
  CALIBRATION_DURATION_MS,
  LearnedTransferSender,
  PatchSender,
  calibrationSchedule,
  prepareBroadcastStream,
  rankFromObservations,
  sendProtocolById,
  type FrameSender,
  type ProtocolObservation,
} from "@sealed/core";
import * as ImagePicker from "expo-image-picker";
import { router } from "expo-router";
import { useEffect, useMemo, useState } from "react";
import { FacetStream } from "../src/components/FacetStream";
import { session } from "../src/lib/session";
import { Button, H2, Notice, P, Screen, Stack, Title, Toggle, errorMessage } from "../src/ui/kit";

const PAYLOAD = Uint8Array.from({ length: 32 }, () => 7);

async function prepareCalibrationSenders(onProgress: (done: number, total: number) => void): Promise<FrameSender[]> {
  const schedule = calibrationSchedule();
  const file = { path: "calibration.txt", mediaType: "text/plain", size: PAYLOAD.byteLength, data: PAYLOAD };
  const senders: FrameSender[] = [];
  for (let i = 0; i < schedule.length; i++) {
    const slot = schedule[i]!;
    const tier = slot.protocol.tier;
    const sender: FrameSender =
      tier === 4 ? new PatchSender(PAYLOAD, 7) : tier === 5 ? new LearnedTransferSender(PAYLOAD, 7) : (await prepareBroadcastStream({ files: [file], tier, fecLevel: slot.protocol.fecLevel })).sender;
    senders.push(sender);
    onProgress(i + 1, schedule.length);
  }
  return senders;
}

export default function Calibrate() {
  const schedule = useMemo(() => calibrationSchedule(), []);
  const [phase, setPhase] = useState<"ask" | "prep" | "show" | "score" | "done">("ask");
  const [prep, setPrep] = useState("Preparing codes…");
  const [senders, setSenders] = useState<FrameSender[] | null>(null);
  const [index, setIndex] = useState(0);
  const [startedAt, setStartedAt] = useState(0);
  const [now, setNow] = useState(0);
  const [videoName, setVideoName] = useState<string | null>(null);
  const [marks, setMarks] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedLabel, setSavedLabel] = useState("");

  useEffect(() => {
    if (phase !== "show" || !senders) return;
    const slot = schedule[index];
    if (!slot) {
      setPhase("score");
      return;
    }
    const timer = setTimeout(() => setIndex((i) => i + 1), slot.endMs - slot.startMs);
    return () => clearTimeout(timer);
  }, [phase, senders, index, schedule]);

  useEffect(() => {
    if (phase !== "show") return;
    const timer = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(timer);
  }, [phase]);

  const start = () => {
    setError(null);
    setPhase("prep");
    prepareCalibrationSenders((done, total) => setPrep(`Preparing codes… ${done} of ${total}`))
      .then((built) => {
        setSenders(built);
        setIndex(0);
        setStartedAt(Date.now());
        setNow(Date.now());
        setPhase("show");
      })
      .catch((e: unknown) => {
        setError(errorMessage(e));
        setPhase("ask");
      });
  };

  const pickVideo = () => {
    setBusy(true);
    setError(null);
    ImagePicker.launchImageLibraryAsync({ mediaTypes: ["videos"] })
      .then((result) => {
        if (result.canceled || !result.assets[0]) return;
        setVideoName(result.assets[0].fileName ?? "video");
      })
      .catch((e: unknown) => setError(errorMessage(e)))
      .finally(() => setBusy(false));
  };

  const save = () => {
    const observations: ProtocolObservation[] = schedule.map((slot) => ({
      id: slot.protocol.id,
      shown: slot.frames,
      decoded: marks[slot.protocol.id] ? slot.frames : 0,
    }));
    const { ranking, usable } = rankFromObservations(observations);
    if (!usable) {
      setError("Mark at least one code the other phone could read.");
      return;
    }
    setBusy(true);
    session
      .updateSettings({ protocolRanking: ranking, sendProtocolId: null })
      .then(() => {
        setSavedLabel(sendProtocolById(ranking.order[0]?.id ?? "")?.label ?? "the calibrated protocol");
        setPhase("done");
      })
      .catch((e: unknown) => setError(errorMessage(e)))
      .finally(() => setBusy(false));
  };

  if (phase === "show" && senders) {
    const slot = schedule[index];
    const sender = slot ? senders[index] : undefined;
    if (slot && sender) {
      const left = Math.max(0, Math.ceil((CALIBRATION_DURATION_MS - (now - startedAt)) / 1000));
      return (
        <Screen padded={false}>
          <FacetStream sender={sender} caption={`Calibrate · ${slot.protocol.label} · ${left}s`} onStop={() => setPhase("ask")} />
        </Screen>
      );
    }
  }

  return (
    <Screen>
      <Title eyebrow="Calibrate">Rank every send protocol</Title>
      {error ? <Notice tone="danger">{error}</Notice> : null}
      {phase === "ask" || phase === "prep" ? (
        <Stack>
          <P>Record a 20-second video of the next screen with the phone that will receive. Start the recording, then start the codes, and keep this screen in the frame until the countdown ends.</P>
          <Button title={phase === "prep" ? prep : "Start the codes"} tone="primary" busy={phase === "prep"} disabled={phase === "prep"} testID="calibrate-start" onPress={start} />
        </Stack>
      ) : null}
      {phase === "score" ? (
        <Stack>
          <P>Add the 20-second video, then mark each code the other phone could read. This phone cannot sample frames inside a video, so those marks are the result of the recording.</P>
          <Button title={videoName ? `Video: ${videoName}` : "Add the video"} busy={busy} testID="calibrate-video" onPress={pickVideo} />
          {videoName ? (
            <>
              <H2>Codes the recording could read</H2>
              {schedule.map((slot) => (
                <Toggle
                  key={slot.protocol.id}
                  label={slot.protocol.label}
                  value={marks[slot.protocol.id] === true}
                  onChange={(value) => setMarks((prev) => ({ ...prev, [slot.protocol.id]: value }))}
                />
              ))}
              <Button title="Save ranking" tone="primary" busy={busy} testID="calibrate-save" onPress={save} />
            </>
          ) : null}
        </Stack>
      ) : null}
      {phase === "done" ? (
        <Stack>
          <Notice tone="ok">Open screen sends will use {savedLabel}, the fastest protocol the recording could read.</Notice>
          <Button title="Send" tone="primary" onPress={() => router.push("/send")} />
          <Button title="Settings" tone="ghost" onPress={() => router.push("/settings")} />
        </Stack>
      ) : null}
    </Screen>
  );
}
