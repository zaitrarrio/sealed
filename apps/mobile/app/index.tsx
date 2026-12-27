/** Home: one Send and one Receive. Private screen transfer by default. */
import { router } from "expo-router";
import { useCallback, useState } from "react";
import { useFocusEffect } from "expo-router";
import { listContacts } from "../src/lib/contacts-store";
import { useInbox } from "../src/lib/inbox";
import { sendModeChoice, sendModeHomeDesc, sendModePath } from "../src/lib/mode-resolution";
import { listReceived } from "../src/lib/received";
import { useSession } from "../src/lib/session";
import { versionLine } from "../src/lib/version";
import { Button, Notice, P, Screen, Stack, Tile, Title } from "../src/ui/kit";

export default function Home() {
  const s = useSession();
  const inbox = useInbox();
  const [contacts, setContacts] = useState<number | null>(null);
  const [received, setReceived] = useState<number | null>(null);
  const sendMode = sendModeChoice(s.settings.sendMode);
  const openSend = () => router.push(sendModePath(sendMode));

  useFocusEffect(
    useCallback(() => {
      void listContacts().then((c) => setContacts(c.length));
      void listReceived().then((r) => setReceived(r.length));
    }, []),
  );

  if (!s.profile.fingerprint) {
    return (
      <Screen>
        <Title eyebrow="Sealed" mark>Send or receive a file.</Title>
        <P tone="subtle" mono selectable style={{ textAlign: "center" }}>{versionLine()}</P>
        <P>{sendModeHomeDesc(sendMode)}</P>
        <Button title="Send" tone="primary" onPress={openSend} testID="action-share" />
        <Button title="Receive" onPress={() => router.push("/offline/receive")} testID="action-receive" />
        <Button title="Receive an open broadcast" tone="ghost" onPress={() => router.push({ pathname: "/inbox", params: { listen: "1" } })} />
        <Button title="Scan a code" tone="ghost" onPress={() => router.push("/receive")} />
        <Stack>
          <Tile title="Set up an identity" desc="Optional. Pairing and codes use an identity. Send and Receive do not." onPress={() => router.push("/welcome")} />
          <Tile title="Vaults" desc="Personal, Data and Circle libraries. Storage and approval counts stay separate." onPress={() => router.push("/vaults")} />
          <Tile title="Invite" desc="Send a single-use pairing invitation." onPress={() => router.push("/invite")} />
          <Tile title="Review" desc="Verify signed receipts." onPress={() => router.push("/review")} />
          <Tile title="Received files" right={received === null ? "…" : `${received}`} onPress={() => router.push("/files")} />
          <Tile title="Settings" right="security" onPress={() => router.push("/settings")} />
        </Stack>
      </Screen>
    );
  }

  const devices = s.chain ? [...s.chain.devices.values()].filter((d) => d.revokedSeq === undefined).length : 0;
  const waiting = inbox.items.length + inbox.live.filter((l) => l.status !== "failed").length;

  return (
    <Screen>
      <Title eyebrow={s.profile.label} mark>Send or receive a file.</Title>
      <P tone="subtle" mono selectable style={{ textAlign: "center" }}>{versionLine()}</P>
      {s.profile.fingerprint && !s.active ? <Notice>This phone is no longer an active device of your identity. You can still send and receive directly.</Notice> : null}
      <Stack>
        <Tile
          primary
          title="Send"
          desc={sendModeHomeDesc(sendMode)}
          onPress={openSend}
          testID="action-share"
        />
        <Tile title="Receive" desc="Show your code to the sender. Compare both screens before streaming." onPress={() => router.push("/offline/receive")} testID="action-receive" />
        <Tile title="Inbox" right={String(waiting)} onPress={() => router.push("/inbox")} />
      </Stack>
      <Button title="Receive an open broadcast" tone="ghost" onPress={() => router.push({ pathname: "/inbox", params: { listen: "1" } })} />
      <Button title="Scan a code" tone="ghost" onPress={() => router.push("/receive")} />
      <Stack>
        <Tile title="Contacts" right={contacts === null ? "…" : `${contacts} paired`} onPress={() => router.push("/contacts")} />
        <Tile title="Vaults" desc="Storage recovery and custodian approval are separate counts." onPress={() => router.push("/vaults")} />
        <Tile title="Invite" desc="A pairing request. Never vault access." onPress={() => router.push("/invite")} />
        <Tile title="Review" desc="Verify signed receipts." onPress={() => router.push("/review")} />
        <Tile title="Received files" right={received === null ? "…" : `${received}`} onPress={() => router.push("/files")} />
        <Tile title="Devices" right={`${devices} active`} onPress={() => router.push("/devices")} />
        <Tile title="Settings" right="security" onPress={() => router.push("/settings")} />
      </Stack>
    </Screen>
  );
}
