/** Send protocol: the calibrated ranking, or a protocol the user pinned. */
import { describeSendProtocol, formatSendRate, protocolRankingSetting, resolveSendProtocol, sendProtocolById, sendProtocolMatrix } from "@sealed/core";
import { Link } from "react-router";
import { session, useSession } from "../lib/session";

export function SendProtocolField() {
  const s = useSession();
  const current = resolveSendProtocol(s.settings);
  const ranking = protocolRankingSetting(s.settings.protocolRanking);
  const pinned = Boolean(s.settings.sendProtocolId);
  return (
    <section className="stack" data-testid="settings-send-protocol">
      <h2>Send protocol</h2>
      <p className="muted">
        Open screen sends use this encoding. Calibrate plays every configuration for 20 seconds so a video from the receiving phone can rank them. During a send, Calibrate tries the next one and the other phone can tell you which reads.
      </p>
      <p>
        Now: <span className="mono">{describeSendProtocol(current)}</span>
        {pinned ? "" : ranking ? " · from the last calibration" : " · before a calibration"}
      </p>
      <label className="field">
        Protocol
        <select
          value={s.settings.sendProtocolId || ""}
          data-testid="send-protocol-select"
          onChange={(e) => void session.updateSettings({ sendProtocolId: e.target.value || null })}
        >
          <option value="">{ranking ? "Calibrated best" : "Automatic, until you calibrate"}</option>
          {sendProtocolMatrix().map((protocol) => {
            const measured = ranking?.order.find((row) => row.id === protocol.id);
            const extra = measured ? ` · measured ${formatSendRate(measured.reliableBps)}` : "";
            return (
              <option key={protocol.id} value={protocol.id}>
                {describeSendProtocol(protocol)}
                {extra}
              </option>
            );
          })}
        </select>
      </label>
      {ranking ? (
        <p className="subtle">
          Calibrated {new Date(ranking.at).toLocaleString()}. Best measured: {sendProtocolById(ranking.order[0]?.id ?? "")?.label ?? "unknown"}.
        </p>
      ) : null}
      <Link to="/calibrate" className="btn" data-testid="open-calibrate">
        Calibrate
      </Link>
    </section>
  );
}
