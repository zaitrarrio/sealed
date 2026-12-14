import { opticalModemSetting, type OpticalModem } from "@sealed/core";
import { session, useSession } from "../lib/session";

/** QR or the T5 learned modem. Remembered for lab streams. Send and Receive stay on QR. */
export function OpticalModemField() {
  const s = useSession();
  const value = opticalModemSetting(s.settings.opticalModem);
  return (
    <label className="field">
      Screen modem
      <select
        value={value}
        data-testid="optical-modem"
        onChange={(e) => {
          const modem: OpticalModem = e.target.value === "t5" ? "t5" : "qr";
          void session.updateSettings({ opticalModem: modem });
        }}
      >
        <option value="qr">QR — every phone and browser</option>
        <option value="t5">T5 learned — 4-level gray, 64-byte symbols</option>
      </select>
    </label>
  );
}
