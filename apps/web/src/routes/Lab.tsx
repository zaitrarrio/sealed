/** Lab: every measurement and codec experiment. Send and Receive do not read these settings. */
import { Link } from "react-router";
import { FecSelect, useFecLevel } from "../components/fec-select";
import { OpticalModemField } from "../components/optical-modem-field";
import { PageTitle } from "../components/ui";
import { session, useSession } from "../lib/session";

export function LabPage() {
  const s = useSession();
  const [fecLevel, setFecLevel] = useFecLevel();
  return (
    <div className="stack-lg">
      <PageTitle eyebrow="Lab">Measurements</PageTitle>
      <p className="muted">Send and Receive stay on the everyday path. Everything that measures a codec, ranks a protocol, or films a test lives on this page.</p>

      <section className="stack">
        <h2>On this device</h2>
        <p className="muted">This device builds each test and decodes it. No second device, and no camera.</p>
        <Link to="/bench?mode=device" className="btn block" data-testid="lab-bench">
          On this device
        </Link>
      </section>

      <section className="stack">
        <h2>Two devices</h2>
        <p className="muted">One device plays the codes. The other points its camera at that screen and writes the score. Open Play on the device that will show the codes, and Score on the device that will film them.</p>
        <div className="row">
          <Link to="/bench?mode=play" className="btn" data-testid="lab-bench-play">
            Play the test
          </Link>
          <Link to="/bench?mode=score" className="btn" data-testid="lab-bench-score">
            Score the test
          </Link>
        </div>
      </section>

      <section className="stack">
        <h2>Rank send protocols</h2>
        <p className="muted">Plays every send configuration for 20 seconds. Record that screen with the device that will receive, then mark which codes the recording could read. Open sends then use the fastest one that worked.</p>
        <Link to="/calibrate" className="btn" data-testid="open-calibrate">
          Rank protocols
        </Link>
      </section>

      <section className="stack">
        <h2>Research simulation</h2>
        <p className="muted">A synthetic suite on this device. It does not use the camera.</p>
        <Link to="/bench?mode=research" className="btn" data-testid="lab-bench-research">
          Research simulation
        </Link>
      </section>

      <section className="stack">
        <h2>Screen modem</h2>
        <p className="muted">Remembered for these tests. Everyday sends stay on QR.</p>
        <OpticalModemField />
      </section>

      <section className="stack">
        <h2>Colour demodulation</h2>
        <p className="muted">How Score the test reads each grid cell. Sealed is the built-in decoder. LDA learns colours from frames it has already decoded. It does not change Send or Receive.</p>
        <label className="field">
          Colour demodulation
          <select value={s.settings.demod ?? "sealed"} onChange={(e) => void session.updateSettings({ demod: e.target.value as "sealed" | "lda" })} data-testid="lab-demod">
            <option value="sealed">Sealed</option>
            <option value="lda">LDA</option>
          </select>
        </label>
      </section>

      <section className="stack">
        <h2>FEC level</h2>
        <p className="muted">Inner error-correction parity for test grid and palette streams. FEC-1 · parity 48 is what Send and Receive use. AprilTag v3 cannot combine with palette or FEC other than FEC-1.</p>
        <FecSelect value={fecLevel} onChange={setFecLevel} testId="lab-fec" />
      </section>
    </div>
  );
}
