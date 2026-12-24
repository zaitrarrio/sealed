/** Cycles hybrid public-device frames for Air-gap and sound. */
import { hybridDeviceOfferFrames, hybridOfferCode } from "@sealed/core";
import { useEffect, useState } from "react";
import { loadOrCreateHybridDevice } from "../lib/hybrid-store";
import { QrCode } from "./QrCode";
import { P } from "../ui/kit";

export function HybridOfferQr({ origin }: { origin: string }) {
  const [codes, setCodes] = useState<string[]>([]);
  const [index, setIndex] = useState(0);

  useEffect(() => {
    let cancelled = false;
    void loadOrCreateHybridDevice().then((device) => {
      if (cancelled) return;
      setCodes(hybridDeviceOfferFrames(device.public, "qr").map((frame) => hybridOfferCode(origin, frame)));
    });
    return () => {
      cancelled = true;
    };
  }, [origin]);

  useEffect(() => {
    if (codes.length < 2) return;
    const timer = setInterval(() => setIndex((n) => (n + 1) % codes.length), 450);
    return () => clearInterval(timer);
  }, [codes]);

  const text = codes[index] ?? codes[0];
  if (!text) return null;
  return (
    <>
      <QrCode text={text} label="Post-quantum device offer" testID="hybrid-offer-code" />
      <P tone="subtle">Keep showing this until the sender has read every frame.</P>
    </>
  );
}
