/** Chooses how the next Send moves the files, and keeps the benchmark one tap away. */
import { Link, useNavigate } from "react-router";
import { SEND_MODES, sendModeOptionLabel, sendModePath, type SendModeChoice } from "../lib/mode-resolution";
import { session } from "../lib/session";

export function SendModePicker({ current }: { current: SendModeChoice }) {
  const navigate = useNavigate();
  return (
    <fieldset className="stack">
      <legend>How to send</legend>
      <div className="radio-row" role="radiogroup" aria-label="How to send">
        {SEND_MODES.map((id) => (
          <label key={id}>
            <input
              type="radio"
              name="send-mode"
              value={id}
              checked={current === id}
              data-testid={`send-mode-${id}`}
              onChange={() => {
                void session.updateSettings({ sendMode: id });
                if (id !== current) navigate(sendModePath(id), { replace: true });
              }}
            />
            {sendModeOptionLabel(id)}
          </label>
        ))}
      </div>
      <Link to="/bench" className="btn ghost" data-testid="send-open-bench">
        Benchmark
      </Link>
    </fieldset>
  );
}
