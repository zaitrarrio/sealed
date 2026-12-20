import { sendModeChoice, type SendModeChoice } from "../lib/mode-resolution";

export const methods = ["optical", "sound", "code", "contact", "packet"] as const;
export type Method = (typeof methods)[number];
export type Direction = "receive" | "send";

interface Step {
  label: string;
  path: string;
  instructions: string;
  preference?: SendModeChoice;
}

interface MethodDetails {
  name: string;
  title: string;
  route: string;
  audience: string;
  check: string;
  receive: Step;
  send: Step;
}

const options: Record<Method, MethodDetails> = {
  optical: {
    name: "Optical", title: "Compare both screens.", route: "Screen to camera", audience: "One device", check: "Match both codes in person",
    receive: { label: "Show my receive QR", path: "/offline/receive", instructions: "Show the sender your QR code, then use your camera to read the file from their screen." },
    send: { label: "Scan receiver code", path: "/offline/send", preference: "screen-secure", instructions: "Scan the receiver’s QR code. Compare both screens before starting the stream." },
  },
  sound: {
    name: "Sound", title: "Keep the devices close.", route: "Speaker to microphone", audience: "One device", check: "Match both codes in person",
    receive: { label: "Show my sound QR", path: "/acoustic/receive", instructions: "Let the sender scan your code. Check the digits together before you turn on the microphone." },
    send: { label: "Set up private tones", path: "/acoustic/send", preference: "sound-secure", instructions: "Scan their sound QR first, then play tones in a quiet room. Best for small files." },
  },
  code: {
    name: "Code", title: "Direct or Room.", route: "QR invitation or link", audience: "One or more devices", check: "Compare a code for each claim",
    receive: { label: "Scan a QR code", path: "/receive", instructions: "Scan the sender’s invitation or paste a Sealed link. Check the code together before approval." },
    send: { label: "Set up Direct or Room", path: "/share", preference: "code", instructions: "Send to one person with Direct or approve multiple devices in a Room. Each receives a separate copy." },
  },
  contact: {
    name: "Contact", title: "Send between contacts.", route: "Live or through the relay", audience: "Paired contact", check: "Review the contact’s identity",
    receive: { label: "Open inbox", path: "/inbox", instructions: "Receive files from a paired contact in your inbox. Pair in person first if you’re new to each other." },
    send: { label: "Choose a contact", path: "/contacts", instructions: "Choose a paired person and check their devices. They can receive a file even if they’re offline now." },
  },
  packet: {
    name: "Packet", title: "Exchange a signed file.", route: "Offline packet", audience: "Verified workspace device", check: "Signed device cards",
    receive: { label: "Import offline packet", path: "/enterprise?direction=receive", instructions: "Unlock your local workspace to verify a signed packet. Use sample files only in this preview." },
    send: { label: "Prepare offline packet", path: "/enterprise?direction=send", instructions: "Unlock the local workspace to choose a verified device and a sample file up to 8 MiB. Select the file there." },
  },
};

/** The saved send method can guide setup. It never authorizes a broadcast or selects a recipient. */
export function transferPlan(params: URLSearchParams, savedMode: unknown) {
  const direction: Direction = params.get("direction") === "send" ? "send" : "receive";
  const saved = sendModeChoice(savedMode);
  const preferred = saved === "code" ? "code" : saved.startsWith("sound-") ? "sound" : "optical";
  const method = methods.find((m) => m === params.get("method")) ?? (direction === "send" ? preferred : "optical");
  return { direction, method, saved, details: options[method], step: options[method][direction] };
}

export function methodLabel(method: Method) {
  return options[method].name;
}
