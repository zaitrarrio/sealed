import { opticalModemSetting, type OpticalModem } from "@sealed/core";
import { session, useSession } from "../lib/session";
import { P, Segmented } from "../ui/kit";

/** QR or the T5 learned modem. The same choice is what this phone sends and films. */
export function OpticalModemField() {
  const s = useSession();
  const value = opticalModemSetting(s.settings.opticalModem);
  return (
    <>
      <Segmented
        label="Screen modem"
        value={value}
        onChange={(v: OpticalModem) => void session.updateSettings({ opticalModem: v })}
        options={[
          ["qr", "QR"],
          ["t5", "T5 learned"],
        ]}
      />
      <P tone="subtle">{value === "t5" ? "4-level gray cells, 64-byte symbols. The other phone films with T5 as well." : "QR codes. Every phone and browser can read them."}</P>
    </>
  );
}
