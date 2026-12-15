/**
 * A published JS update downloads beside the running app and is not what the
 * phone is executing until something reloads into it. Dev builds load from
 * Metro, so this does nothing there. A native change still needs a new build.
 */
import * as Updates from "expo-updates";

const WAIT_MS = 20_000;

let inFlight: Promise<"reload" | "ready"> | null = null;

/** Resolves "reload" when a published update is about to replace this launch, otherwise "ready". */
export function applyPublishedUpdate(): Promise<"reload" | "ready"> {
  if (__DEV__ || !Updates.isEnabled) return Promise.resolve("ready");
  if (inFlight) return inFlight;
  let settle: (result: "reload" | "ready") => void = () => undefined;
  const done = new Promise<"reload" | "ready">((resolve) => {
    settle = resolve;
  });
  const timer = setTimeout(() => {
    if (inFlight === done) inFlight = null;
    settle("ready");
  }, WAIT_MS);
  inFlight = done;
  void downloadAndReload().then((result) => {
    clearTimeout(timer);
    if (inFlight === done) inFlight = null;
    settle(result);
  });
  return done;
}

async function downloadAndReload(): Promise<"reload" | "ready"> {
  try {
    const check = await Updates.checkForUpdateAsync();
    if (!check.isAvailable && !check.isRollBackToEmbedded) return "ready";
    const fetched = await Updates.fetchUpdateAsync();
    if (fetched.isNew || fetched.isRollBackToEmbedded) {
      await Updates.reloadAsync();
      return "reload";
    }
  } catch {
    // Offline, or a check is already running. The phone keeps the bundle it has.
  }
  return "ready";
}
