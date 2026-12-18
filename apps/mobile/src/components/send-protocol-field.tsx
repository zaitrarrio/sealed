/** Send protocol: the calibrated ranking, or a protocol the user pinned. */
import { describeSendProtocol, protocolRankingSetting, resolveSendProtocol, sendProtocolById, sendProtocolMatrix } from "@sealed/core";
import { session, useSession } from "../lib/session";
import { Button, Disclosure, H2, ListRow, P, Stack } from "../ui/kit";

export function SendProtocolField() {
  const s = useSession();
  const current = resolveSendProtocol(s.settings);
  const ranking = protocolRankingSetting(s.settings.protocolRanking);
  const pinned = Boolean(s.settings.sendProtocolId);
  return (
    <Stack>
      <H2>Send protocol</H2>
      <P>Open screen sends use this encoding. Ranking the protocols is in Lab.</P>
      <P>
        Now: {describeSendProtocol(current)}
        {pinned ? "" : ranking ? " · from the last calibration" : " · before a calibration"}
      </P>
      {ranking ? <P tone="subtle">Calibrated {new Date(ranking.at).toLocaleString()}. Best measured: {sendProtocolById(ranking.order[0]?.id ?? "")?.label ?? "unknown"}.</P> : null}
      <Button title={pinned ? "Use the calibrated best" : ranking ? "Using the calibrated best" : "Automatic until you calibrate"} tone="ghost" disabled={!pinned} onPress={() => void session.updateSettings({ sendProtocolId: null })} />
      <Disclosure title="Choose a protocol">
        <Stack>
          {sendProtocolMatrix().map((protocol) => (
            <ListRow
              key={protocol.id}
              testID={`send-protocol-${protocol.id}`}
              right={
                <Button
                  small
                  title={s.settings.sendProtocolId === protocol.id ? "Selected" : "Use"}
                  onPress={() => void session.updateSettings({ sendProtocolId: protocol.id })}
                />
              }
            >
              <P tone="default">{describeSendProtocol(protocol)}</P>
            </ListRow>
          ))}
        </Stack>
      </Disclosure>
    </Stack>
  );
}
