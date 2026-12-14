/** Lab: benchmarks, the monitor record, and codec experiments. Send and Receive do not read these settings. */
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
      <PageTitle eyebrow="Lab">Benchmarks and experiments</PageTitle>
      <p className="muted">
        Send and Receive stay on QR, the default error correction, and the built-in colour reader. The choices on this page are for measuring and trying codecs. They do not change those screens.
      </p>
      <Link to="/bench" className="btn primary block" data-testid="lab-bench">
        Benchmark
      </Link>
      <p className="subtle" style={{ margin: 0 }}>
        The benchmark runs the full test matrix on this device, a two-device film and show, and the monitor record for a filmed run.
      </p>

      <section className="stack">
        <h2>Screen modem</h2>
        <p className="muted">Remembered for benchmark streams. Everyday sends stay on QR.</p>
        <OpticalModemField />
      </section>

      <section className="stack">
        <h2>Colour demodulation</h2>
        <p className="muted">How a benchmark film reads each grid cell. Sealed is the built-in decoder. LDA learns colours from frames it has already decoded. It does not change Send or Receive.</p>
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
        <p className="muted">
          Inner error-correction parity for benchmark grid and palette streams. FEC-1 · parity 48 is what Send and Receive use. AprilTag v3 cannot combine with palette or FEC other than FEC-1.
        </p>
        <FecSelect value={fecLevel} onChange={setFecLevel} testId="lab-fec" />
      </section>
    </div>
  );
}
