/** Lab: one screen for a self-test or a benchmark. The synthetic simulation runs on the web. */
import { DEFAULT_SELFTEST_CONFIG, type SelfTestConfig } from "@sealed/core";
import { router, useLocalSearchParams } from "expo-router";
import { useState } from "react";
import { SelfTestPanel } from "../src/components/SelfTestPanel";
import { Button, P, Screen, Segmented, Stack, Title } from "../src/ui/kit";
import { BenchmarkJob } from "./bench";
import * as Device from "expo-device";
import { Platform } from "react-native";

type Job = "selftest" | "benchmark";

function jobFromParam(value: string | undefined): Job {
  if (value === "benchmark" || value === "play" || value === "score" || value === "show" || value === "film") return "benchmark";
  return "selftest";
}

function deviceLine(): string {
  return `${Device.manufacturer ?? ""} ${Device.modelName ?? "phone"} · ${Platform.OS} ${Device.osVersion ?? ""}`.replace(/\s+/g, " ").trim();
}

function freshMatrix(): SelfTestConfig {
  return {
    ...DEFAULT_SELFTEST_CONFIG,
    tiers: [...DEFAULT_SELFTEST_CONFIG.tiers],
    fecLevels: [...(DEFAULT_SELFTEST_CONFIG.fecLevels ?? [1])],
  };
}

export default function Lab() {
  const params = useLocalSearchParams<{ job?: string }>();
  const job = jobFromParam(typeof params.job === "string" ? params.job : undefined);
  const [selfTest, setSelfTest] = useState<SelfTestConfig>(freshMatrix);
  return (
    <Screen>
      <Title eyebrow="Lab">Measurements</Title>
      <P>{job === "benchmark" ? "One phone plays the matrix. The other scores it with the camera." : "This phone builds each row, records the frames, and decodes them. No camera."}</P>
      <Segmented
        label="Run"
        value={job}
        onChange={(next) => router.setParams({ job: next })}
        options={[
          ["selftest", "Self-test"],
          ["benchmark", "Benchmark"],
        ]}
      />
      {job === "selftest" ? (
        <SelfTestPanel deviceLine={deviceLine} config={selfTest} onConfigChange={setSelfTest} />
      ) : (
        <BenchmarkJob />
      )}
      <Stack>
        <Button title="Rank protocols" tone="ghost" testID="open-calibrate" onPress={() => router.push("/calibrate")} />
      </Stack>
    </Screen>
  );
}
