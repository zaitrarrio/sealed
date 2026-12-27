import { unreadDeliveries } from "@sealed/core";
import { color } from "@sealed/tokens";
import { router, useFocusEffect } from "expo-router";
import { useCallback, useState } from "react";
import { Pressable, View } from "react-native";
import { useActivity } from "../src/lib/activity";
import { listContacts, type ContactRecord } from "../src/lib/contacts-store";
import { useInbox } from "../src/lib/inbox";
import { useSession } from "../src/lib/session";
import { useTasks } from "../src/lib/tasks";
import { Artwork } from "../src/ui/Artwork";
import { Carousel } from "../src/ui/Carousel";
import { B, Button, H2, Notice, P, Row, Screen, Tile, Title } from "../src/ui/kit";

export default function Home() {
  const { active } = useSession();
  if (!active) return <Screen>
    <View style={{ alignItems: "center", paddingVertical: 20, gap: 15 }}>
      <Artwork name="splash" width={210} />
      <Title>Sealed</Title>
      <P style={{ textAlign: "center" }}>Share files privately. Keep control of who can open them.</P>
    </View>
    <Button title="Get started" testID="get-started" tone="primary" onPress={() => router.push("/welcome")} />
    <Button title="Scan to receive" onPress={() => router.push("/receive?claim=1" as never)} />
    <Button title="Resume invitation" onPress={() => router.push("/invite")} />
    <Button title="Private offline transfer" onPress={() => router.push("/offline")} />
  </Screen>;
  return <Returning />;
}

function Returning() {
  const { profile, keys } = useSession();
  const inbox = useInbox();
  const tasks = useTasks();
  const { history, error } = useActivity();
  const [people, update] = useState<ContactRecord[]>([]);
  const [failure, setFailure] = useState("");
  const [now, setNow] = useState(Date.now);
  const changes = tasks.items.map(t => t.id + t.detail).join("|");
  useFocusEffect(useCallback(() => {
    let active = true;
    void listContacts().then(c => { if (active) update(c); }, () => setFailure("Could not load contacts."));
    const timer = setInterval(() => setNow(Date.now()), 5000);
    return () => { active = false; clearInterval(timer); };
  }, [changes]));
  const unread = unreadDeliveries(inbox.items, history, now);
  const first = !people.length && !unread.length && !history.length && !tasks.items.some(t => t.actionable);
  const name = (profile.displayName || profile.label).split(" ")[0];
  if (first) return <Screen>
    <Title>Welcome, {name}</Title>
    <P style={{ color: color.amber }}>{keys?.hardware ? "Protected device key" : "Local device key"}</P>
    {!!(error || failure || tasks.error || inbox.error) && <Notice tone="danger">{error || failure || tasks.error || inbox.error}</Notice>}
    <Tile title="Send once" desc="No pairing required" onPress={() => router.push("/send")} />
    <Tile title="Personal vault" desc="Add a file or folder" onPress={() => router.push("/vaults")} />
    <Tile title="Inbox" desc="No transfers yet" onPress={() => router.push("/inbox")} />
    <View style={{ padding: 18, borderRadius: 18, backgroundColor: "#111b25", gap: 12 }}>
      <View style={{ alignItems: "center" }}><Artwork name="welcome" width={158} /></View>
      <H2>Pair your first contact</H2>
      <P>Share a link or QR code. Compare numbers on a trusted call, then confirm on both devices.</P>
      <Button title="Invite a contact" tone="primary" onPress={() => router.push("/invite")} />
    </View>
    <Button title="Scan to receive" onPress={() => router.push("/receive?claim=1" as never)} />
  </Screen>;
  const slides = [{ id: "scan", title: "Scan to receive", detail: "Receive a one-time transfer", url: "/receive?claim=1" },
    ...tasks.items.filter(t => t.actionable)];
  return <Screen>
    <Title>Welcome back, {name}</Title>
    {!!(error || failure || tasks.error || inbox.error) && <Notice tone="danger">{error || failure || tasks.error || inbox.error}</Notice>}
    <Carousel label="Receive and requests" slides={slides.map(t => ({
      id: t.id, label: t.title, content:
        <Pressable accessibilityRole="button" accessibilityLabel={t.title} onPress={() => router.push(t.url as never)}
          style={{ minHeight: 132, padding: 16, flexDirection: "row", alignItems: "center", gap: 14 }}>
          <Artwork name={t.id === "scan" ? "scanner" : "ready"} width={64} />
          <View style={{ flex: 1 }}><B>{t.title}</B><P style={{ color: color.textMuted, fontSize: 14 }}>{t.detail}</P></View>
        </Pressable>,
    }))} />
    <Row between><H2>Unread files</H2><Button title="View all" small tone="ghost" onPress={() => router.push("/inbox")} /></Row>
    {unread.slice(0, 2).map(item => <Tile key={item.id}
      title={item.peer && item.peer === profile.fingerprint
        ? "You, from another device" : people.find(c => c.id === item.peer)?.displayName ?? "New delivery"}
      desc={new Date(item.at).toLocaleString()} onPress={() => router.push({ pathname: "/inbox", params: { item: item.id } })} />)}
    {!unread.length && <P>No unread files</P>}
  </Screen>;
}
