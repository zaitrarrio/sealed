/** Chooses how the next Send moves the files. */
import { useNavigate } from "react-router";
import { SEND_MODES, sendModeOptionDetail, sendModeOptionLabel, sendModePath, type SendModeChoice } from "../lib/mode-resolution";
import { session } from "../lib/session";

export function SendModePicker({ current }: { current: SendModeChoice }) {
  const navigate = useNavigate();
  return (
    <details className="send-modes">
      <summary>
        <span>How to send</span>
        <strong>{sendModeOptionLabel(current)}</strong>
      </summary>
      <p className="subtle">{sendModeOptionDetail(current)}</p>
      <div className="stack" role="radiogroup" aria-label="How to send">
        {SEND_MODES.map((id) => (
          <label key={id} className={current === id ? "on" : undefined}>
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
            <span>
              <strong>{sendModeOptionLabel(id)}</strong>
              <span className="subtle">{sendModeOptionDetail(id)}</span>
            </span>
          </label>
        ))}
      </div>
    </details>
  );
}
