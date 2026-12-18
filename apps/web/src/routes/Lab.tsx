/** Lab: one page for a simulation, a self-test, or a benchmark. */
import { DEFAULT_SELFTEST_CONFIG, type SelfTestConfig } from "@sealed/core";
import { Suspense, lazy, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { PageTitle, Spinner } from "../components/ui";
import { LearnedBenchmarkPanel } from "../components/learned-benchmark-panel";
import { SelfTestPanel } from "../components/selftest-panel";

const BenchmarkPanel = lazy(() => import("./Bench").then((m) => ({ default: m.BenchmarkPanel })));

type Job = "simulation" | "selftest" | "benchmark";

function jobFromParam(value: string | null): Job {
  if (value === "simulation" || value === "research") return "simulation";
  if (value === "benchmark" || value === "play" || value === "score" || value === "show" || value === "film") return "benchmark";
  return "selftest";
}

function freshMatrix(): SelfTestConfig {
  return {
    ...DEFAULT_SELFTEST_CONFIG,
    tiers: [...DEFAULT_SELFTEST_CONFIG.tiers],
    fecLevels: [...(DEFAULT_SELFTEST_CONFIG.fecLevels ?? [1])],
  };
}

export function LabPage() {
  const [params, setParams] = useSearchParams();
  const job = jobFromParam(params.get("job"));
  const setJob = (next: Job) => setParams({ job: next }, { replace: true });
  const [selfTest, setSelfTest] = useState<SelfTestConfig>(freshMatrix);
  const blurb = useMemo(() => {
    if (job === "simulation") return "This device runs the synthetic suite. No camera and no second device.";
    if (job === "benchmark") return "One device plays the matrix. The other scores it with the camera.";
    return "This device builds each row, records the frames, and decodes them. No camera.";
  }, [job]);

  return (
    <div className="stack-lg">
      <PageTitle eyebrow="Lab">Measurements</PageTitle>
      <p className="muted">{blurb}</p>
      <div className="radio-row" role="radiogroup" aria-label="Run">
        {(
          [
            ["simulation", "Simulation"],
            ["selftest", "Self-test"],
            ["benchmark", "Benchmark"],
          ] as const
        ).map(([value, label]) => (
          <label key={value}>
            <input type="radio" name="lab-job" value={value} checked={job === value} onChange={() => setJob(value)} data-testid={`lab-job-${value}`} />
            {label}
          </label>
        ))}
      </div>

      {job === "simulation" && <LearnedBenchmarkPanel />}
      {job === "selftest" && <SelfTestPanel config={selfTest} onConfigChange={setSelfTest} />}
      {job === "benchmark" && (
        <Suspense fallback={<Spinner label="Opening the benchmark" />}>
          <BenchmarkPanel />
        </Suspense>
      )}

      <div className="stack">
        <a href="https://sealed-optics.maximalize.workers.dev/" target="_blank" rel="noopener noreferrer" data-testid="open-optical-feedback">
          Open live optical transfer lab ↗
        </a>
        <p className="muted">
          Pair a second camera to compare black-and-white, grayscale and color modes. This experiment uses a
          network connection for measurements and packet acknowledgments. File bytes travel through the screen.
        </p>
      </div>
      <Link to="/calibrate" className="subtle" data-testid="open-calibrate">
        Rank protocols
      </Link>
    </div>
  );
}
