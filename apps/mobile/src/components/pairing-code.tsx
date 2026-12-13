/** Pairing QR. While it is on screen the phone may rotate so the other person can scan it upright. */
import type { ComponentProps } from "react";
import { useFreeOrientation } from "../lib/screen-orientation";
import { QrCode } from "./QrCode";

export function PairingCode(props: ComponentProps<typeof QrCode>) {
  useFreeOrientation();
  return <QrCode {...props} />;
}
