import { opticalModemSetting, type OpticalModem } from "@sealed/core";
import { session, useSession } from "../lib/session";
import { P, Segmented } from "../ui/kit";

/** QR or the T5 learned modem. Remembered for lab streams. Send and Receive stay on QR. */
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
      <P tone="subtle">{value === "t5" ? "4-level gray cells, 64-byte symbols, for lab streams." : "QR codes, for lab streams that remember this."}</P>
    </>
  );
}
