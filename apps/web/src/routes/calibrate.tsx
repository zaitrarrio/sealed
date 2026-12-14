/**
 * 20-second calibration. The screen asks for a video, then shows one code per send protocol.
 * The video is sampled and the marks can be corrected before the ranking is saved.
 */
import { CALIBRATION_DURATION_MS, LearnedTransferSender, PatchSender, calibrationSchedule, prepareBroadcastStream, rankFromObservations, sendProtocolById, type FrameSender, type ProtocolObservation } from "@sealed/core";
import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router";
import { FacetStream } from "../components/FacetStream";
import { Notice, PageTitle, errorMessage } from "../components/ui";
import { scoreCalibrationVideo } from "../lib/score-calibration-video";
import { session } from "../lib/session";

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

export function CalibratePage() {
  const schedule = useMemo(() => calibrationSchedule(), []);
  const [phase, setPhase] = useState<"ask" | "prep" | "show" | "score" | "done">("ask");
  const [prep, setPrep] = useState("Preparing codes…");
  const [senders, setSenders] = useState<FrameSender[] | null>(null);
  const [index, setIndex] = useState(0);
  const [startedAt, setStartedAt] = useState(0);
  const [now, setNow] = useState(0);
  const [marks, setMarks] = useState<Record<string, boolean> | null>(null);
  const [videoName, setVideoName] = useState<string | null>(null);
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
    const timer = window.setTimeout(() => setIndex((i) => i + 1), slot.endMs - slot.startMs);
    return () => window.clearTimeout(timer);
  }, [phase, senders, index, schedule]);

  useEffect(() => {
    if (phase !== "show") return;
    const timer = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, [phase]);

  const start = () => {
    setError(null);
    setPhase("prep");
    setPrep("Preparing codes…");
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

  const scoreFile = (file: File) => {
    setBusy(true);
    setError(null);
    scoreCalibrationVideo(file)
      .then((observations) => {
        const next: Record<string, boolean> = {};
        for (const row of observations) next[row.id] = row.decoded > 0;
        setMarks(next);
        setVideoName(file.name);
      })
      .catch((e: unknown) => setError(errorMessage(e)))
      .finally(() => setBusy(false));
  };

  const save = () => {
    if (!marks) return;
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
    const sender = slot ? senders[index] : null;
    if (slot && sender) {
      const left = Math.max(0, Math.ceil((CALIBRATION_DURATION_MS - (now - startedAt)) / 1000));
      return <FacetStream sender={sender} caption={`Calibrate · ${slot.protocol.label} · ${left}s`} onStop={() => setPhase("ask")} />;
    }
  }

  return (
    <div className="stack-lg">
      <PageTitle eyebrow="Calibrate">Rank every send protocol</PageTitle>
      {error ? <Notice tone="danger">{error}</Notice> : null}

      {phase === "ask" || phase === "prep" ? (
        <>
          <p className="muted">
            Record a 20-second video of the next screen with the phone that will receive. Start the recording, then start the codes, and keep this screen in the frame until the countdown ends.
          </p>
          <button type="button" className="btn primary" data-testid="calibrate-start" disabled={phase === "prep"} onClick={start}>
            {phase === "prep" ? prep : "Start the codes"}
          </button>
          <Link to="/settings" className="btn ghost">
            Back to settings
          </Link>
        </>
      ) : null}

      {phase === "score" ? (
        <>
          <p className="muted">Add the 20-second video. Sealed samples each code and marks the ones it can read. Correct a mark if the other phone saw something this scoring missed, then save.</p>
          <label className="field">
            20-second video
            <input
              type="file"
              accept="video/*"
              data-testid="calibrate-video"
              disabled={busy}
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) scoreFile(file);
              }}
            />
          </label>
          {busy ? <p className="subtle">Scoring the video…</p> : null}
          {videoName ? <p className="subtle">Scoring {videoName}. Checked codes are the ones a frame decoded.</p> : null}
          {marks ? (
            <fieldset className="stack" data-testid="calibrate-marks">
              <legend className="muted">Codes the recording could read</legend>
              {schedule.map((slot) => (
                <label key={slot.protocol.id} className="toggle">
                  <input
                    type="checkbox"
                    checked={marks[slot.protocol.id] === true}
                    onChange={(e) => setMarks({ ...marks, [slot.protocol.id]: e.target.checked })}
                  />
                  <span>{slot.protocol.label}</span>
                </label>
              ))}
            </fieldset>
          ) : null}
          <button type="button" className="btn primary" data-testid="calibrate-save" disabled={busy || !marks} onClick={save}>
            Save ranking
          </button>
        </>
      ) : null}

      {phase === "done" ? (
        <>
          <Notice tone="ok">Open screen sends will use {savedLabel}, the fastest protocol the recording could read.</Notice>
          <Link to="/send" className="btn primary">
            Send
          </Link>
          <Link to="/settings" className="btn ghost">
            Settings
          </Link>
        </>
      ) : null}
    </div>
  );
}
