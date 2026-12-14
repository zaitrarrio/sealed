/**
 * Automatic mode resolution (spec §3.2). The UI exposes Send and Receive; this module picks Direct, Room,
 * Air-gap, or Broadcast from connectivity and a small set of plain-language toggles. Offline channel
 * (screen vs sound) is chosen at send time; trust mode stays Air-gap or Broadcast (ADR-0001, ADR-0024).
 */
export type ResolvedSendMode = "direct" | "room" | "airgap" | "broadcast";
export type OfflineChannel = "optical" | "acoustic";

/** What the sender chose. The one-button path defaults to an open screen stream; the others stay selectable. */
export const SEND_MODES = ["screen-open", "screen-secure", "sound-open", "sound-secure", "code"] as const;
export type SendModeChoice = (typeof SEND_MODES)[number];
export const DEFAULT_SEND_MODE: SendModeChoice = "screen-open";

export interface SendIntent {
  /** Relay reachable within the probe window. */
  online: boolean;
  /** "Allow multiple people" toggle. */
  allowRoom: boolean;
  /** User chose offline / optical or acoustic streaming. */
  preferOffline: boolean;
  /** Offline + "Anyone watching / listening" (open stream). */
  anyoneWatching: boolean;
}

export const RELAY_PROBE_MS = 5_000;

/** Resolves the transport/trust mode for a Send action. */
export function resolveSendMode(intent: SendIntent): ResolvedSendMode {
  if (intent.preferOffline || !intent.online) {
    return intent.anyoneWatching ? "broadcast" : "airgap";
  }
  return intent.allowRoom ? "room" : "direct";
}

/** Stored choice, or the open screen stream when the value is missing or stale. */
export function sendModeChoice(v: unknown): SendModeChoice {
  return (SEND_MODES as readonly string[]).includes(v as string) ? (v as SendModeChoice) : DEFAULT_SEND_MODE;
}

/** Route that performs `mode`. File selection is shared, so switching keeps the same files. */
export function sendModePath(mode: SendModeChoice): "/send" | "/offline/send" | "/acoustic/broadcast" | "/acoustic/send" | "/share" {
  switch (mode) {
    case "screen-open":
      return "/send";
    case "screen-secure":
      return "/offline/send";
    case "sound-open":
      return "/acoustic/broadcast";
    case "sound-secure":
      return "/acoustic/send";
    case "code":
      return "/share";
  }
}

/** Short label for the send-mode control. */
export function sendModeOptionLabel(mode: SendModeChoice): string {
  switch (mode) {
    case "screen-open":
      return "Screen";
    case "screen-secure":
      return "Only their phone";
    case "sound-open":
      return "Speaker";
    case "sound-secure":
      return "Speaker, only their phone";
    case "code":
      return "A code they scan";
  }
}

/** One line under the label: what this choice is for, and how fast it is. */
export function sendModeOptionDetail(mode: SendModeChoice): string {
  switch (mode) {
    case "screen-open":
      return "Fastest. Their camera reads this screen. Anyone who can see it can receive the files. No network.";
    case "screen-secure":
      return "Same screen stream, encrypted to the phone whose key you film. Anyone else filming the screen still cannot open the files.";
    case "sound-open":
      return "Slower than the screen. This device plays tones, and anyone who can hear them can receive the files.";
    case "sound-secure":
      return "Tones only the phone whose key you film can open. Slower than the screen.";
    case "code":
      return "They are not looking at this screen. They scan a code, and you approve before anything is sent.";
  }
}

/** Home-tile description for the saved send mode. */
export function sendModeHomeDesc(mode: SendModeChoice): string {
  switch (mode) {
    case "screen-open":
      return "Their camera reads this screen. Fastest, and no network.";
    case "screen-secure":
      return "Film their key, then stream through this screen. Only that phone can open it.";
    case "sound-open":
      return "Play the file as tones. Anyone who can hear this device can receive it.";
    case "sound-secure":
      return "Film their key, then play tones only that phone can open.";
    case "code":
      return "Show a code they scan. You approve each device before anything is sent.";
  }
}

/** Human label for the resolved mode (no jargon). */
export function sendModeLabel(mode: ResolvedSendMode, channel: OfflineChannel = "optical"): string {
  switch (mode) {
    case "direct":
      return "Send to one person nearby";
    case "room":
      return "Send to everyone who scans";
    case "airgap":
      return channel === "acoustic" ? "Send through the speaker (secure)" : "Send through the screen (secure)";
    case "broadcast":
      return channel === "acoustic" ? "Send through the speaker (anyone listening)" : "Send through the screen (anyone watching)";
  }
}

/** Probe whether the relay answers a lightweight health check within `timeoutMs`. */
export async function probeRelay(baseUrl: string, timeoutMs = RELAY_PROBE_MS): Promise<boolean> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const url = `${baseUrl.replace(/\/+$/, "")}/v1/health`;
    const res = await fetch(url, { signal: ctl.signal, method: "GET" });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
