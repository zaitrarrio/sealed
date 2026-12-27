/** Private file-first send. The public stream lives exclusively at /public-broadcast. */
import { sendMethods, type DraftStep } from "@sealed/core/signal/send-draft";
import { color } from "@sealed/tokens";
import { router, useIsFocused, useLocalSearchParams } from "expo-router";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Modal, Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { formatBytes } from "../src/lib/bytes";
import { pickDocuments, pickPhotos } from "../src/lib/files";
import { privateSend } from "../src/lib/private-send";
import { useSession } from "../src/lib/session";
import { transferSessions } from "../src/lib/transfer-session-store";
import { Artwork } from "../src/ui/Artwork";
import { Carousel } from "../src/ui/Carousel";
import { B, Button, Disclosure, Field, ListRow, Notice, P, Progress, Row, Screen, Segmented, Spinner, Stack, fonts } from "../src/ui/kit";

const titles: Record<DraftStep, string> = {
  landing: "Send files", vault: "Choose from vault", edit: "Selected files",
  recipient: "Choose recipient", review: "Review transfer", sent: "Files sent",
};

export default function Send() {
  const s = useSession();
  const draft = privateSend(s.profile.fingerprint);
  const state = useSyncExternalStore(draft.subscribe, draft.snapshot);
  const active = useSyncExternalStore(transferSessions.subscribe, transferSessions.getSnapshot);
  const { step, files, contact, contacts, method, progress, checked, available, busy, error } = state;
  const { width, height } = useWindowDimensions();
  const focused = useIsFocused();
  const params = useLocalSearchParams<{contact?: string; vaultFile?: string}>();
  const [search, setSearch] = useState("");
  const [picking, setPicking] = useState(false);
  const opened = useRef("");
  useEffect(() => {
    if (!focused) return;
    const key = params.contact || params.vaultFile || "";
    if (!key || opened.current === key) {
      void draft.loadContacts();
      return;
    }
    opened.current = key;
    void draft.loadContacts(params.contact);
    if (params.vaultFile) void draft.openVault(params.vaultFile);
  }, [draft, focused, params.contact, params.vaultFile]);

  async function pick(source: typeof pickDocuments) {
    if (picking || busy) return;
    setPicking(true);
    try { draft.add(await source()); }
    catch (e) { draft.report(e); }
    finally { setPicking(false); }
  }

  const sources = <>
    <Button title={step === "edit" ? "Add files" : "Choose files"} tone="primary" block testID="pick-files"
      onPress={() => void pick(pickDocuments)} disabled={picking || busy} />
    <Button title="Choose from vault" testID="pick-vault" block onPress={() => void draft.openVault()} disabled={picking || busy} />
    <Button title="Photos & videos" tone="ghost" onPress={() => void pick(pickPhotos)} disabled={picking || busy} />
  </>;
  const first = files[0];
  const once = sendMethods.find(item => item.id === method);
  const matches = contacts?.filter(person => person.displayName.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()));

  return <Screen>
    <Stack style={{ alignItems: "center", width: "100%", maxWidth: 400, alignSelf: "center" }}>
      <Artwork name="send" width={Math.min(220, width * .55, height * .29)} />
      <Text style={styles.hero} accessibilityRole="header">Send files</Text>
      <P style={{ textAlign: "center", marginBottom: 10 }}>{contact ? "Sending to " + contact.displayName : "Choose files, then pick who receives them."}</P>
      {step === "landing" && error ? <Notice tone="danger">{error}</Notice> : null}
      {!s.profile.fingerprint ? <Button title="Set up to send" tone="primary" onPress={() => router.push("/welcome")} />
        : !s.active ? <Notice tone="danger">This device is no longer active. Link an authorized device to send.</Notice>
        : <>
          {active && <Button title="Resume transfer" onPress={() => router.push("/share")} />}
          {first && <Row><Button title={"Continue with " + files.length + " selected"} onPress={draft.proceed} />
            <Button title="Clear" tone="ghost" onPress={draft.reset} /></Row>}
          {sources}
        </>}
      <Disclosure title="Other ways to send">
        <Button title="Direct or Room" onPress={() => router.push("/share")} />
        <Button title="Private optical transfer" onPress={() => router.push("/offline/send")} />
        <Button title="Sound transfer" onPress={() => router.push("/acoustic")} />
        <Button title="Public broadcast" onPress={() => router.push("/public-broadcast")} />
        <P>Anyone watching a public broadcast can receive the files.</P>
      </Disclosure>
    </Stack>
    <Modal visible={focused && step !== "landing"} presentationStyle="fullScreen" onRequestClose={draft.back}>
      <SafeAreaView style={styles.drawer} accessibilityViewIsModal>
        <ScrollView key={step} automaticallyAdjustKeyboardInsets keyboardShouldPersistTaps="handled" contentContainerStyle={styles.scroll}>
          <Row between>
            {step !== "recipient" && step !== "sent" && <Button title="←" accessibilityLabel="Back" disabled={busy} onPress={draft.back} />}
            <Text accessibilityRole="header" style={styles.heading}>{titles[step]}</Text>
            <Button title="×" accessibilityLabel="Close" disabled={busy} onPress={step === "sent" ? draft.reset : draft.dismiss} />
          </Row>
          {error ? <Notice tone="danger">{error}</Notice> : null}
          {step === "edit" && <>
            {files.map((file, index) => <ListRow key={file.path} right={<Button title="Remove" accessibilityLabel={"Remove " + file.path} onPress={() => draft.remove(index)} />}>
              <P tone="default">{file.path}</P><P>{formatBytes(file.size)}</P>
            </ListRow>)}
            {!first && <Notice>Select at least one file.</Notice>}
            {sources}
            <Button title="Continue" tone="primary" disabled={!first || picking} onPress={draft.proceed} />
          </>}
          {step === "vault" && <>
            <P>Personal · Read-only vault files cannot be sent.</P>
            {busy && <Spinner label="Checking file access…" />}
            {available?.length === 0 && <Notice>No files to send. Add files to Personal in Vaults.</Notice>}
            {available?.map(file => <Pressable accessibilityRole="checkbox" key={file.id} accessibilityLabel={file.name}
              accessibilityState={{ checked: checked.includes(file.id) }} onPress={() => draft.toggle(file.id)} disabled={busy} style={styles.item}>
              <B>{checked.includes(file.id) ? "✓" : "□"}</B>
              <View style={styles.fill}><P tone="default">{file.name}</P><P>{formatBytes(file.size)}</P></View>
            </Pressable>)}
            <Button title={"Continue (" + checked.length + ")"} tone="primary" testID="add-vault-files"
              disabled={busy || !checked.length} onPress={() => void draft.addVault()} />
          </>}
          {first && (step === "recipient" || step === "review") && <Pressable accessibilityRole="button" style={[styles.item, styles.summary]}
            testID="edit-files" disabled={busy} onPress={draft.edit}>
            <View style={styles.fill}><B>{first.path}</B><P>{files.length === 1 ? formatBytes(first.size) : "and " + (files.length - 1) + " more"}</P></View>
            <B>Edit</B>
          </Pressable>}
          {step === "recipient" && <>
            <Carousel label="Send once" slides={sendMethods.map(item => ({
              ...item, content: <Pressable accessibilityRole="button" style={styles.slide} testID={"send-" + item.id} onPress={() => draft.choose(item.id)}>
                <Artwork name={item.id === "qr" ? "scanner" : "send"} width={Math.min(72, width * .17)} />
                <Stack style={styles.fill} gap={4}><B>{item.label}</B><P>{item.detail}</P><P tone="ok">Send once ›</P></Stack>
              </Pressable>,
            }))} />
            <Row between><B>Paired contacts</B><Button title="Invite to pair" tone="ghost" onPress={() => { draft.dismiss(); router.push("/invite"); }} /></Row>
            <Field label="Search contacts" value={search} onChangeText={setSearch} />
            {!contacts && !error && <Spinner label="Loading contacts…" />}
            {matches?.length === 0 && <P>{contacts?.length ? "No matching contacts." : "Pair a contact for repeat transfers."}</P>}
            <View>{matches?.map(person => <Pressable accessibilityRole="button" key={person.id} onPress={() => draft.choose(person)} style={styles.item}>
              <View style={styles.fill}><B>{person.displayName}</B>{person.blocked && <P tone="danger">Blocked</P>}</View><P>›</P>
            </Pressable>)}</View>
          </>}
          {step === "review" && <>
            <B>To</B>
            <Button title={(contact?.displayName ?? "Someone new") + "   ›"} disabled={busy} onPress={draft.changeRecipient} />
            {once && <P>{once.review}</P>}
            {contact?.blocked ? <Notice tone="danger">{contact.blocked.reason}</Notice> : contact && <>
              <B>Delivery</B>
              {!busy && <Segmented label="Delivery" options={[["inbox", "Inbox"], ["auto", "Live"]]} value={state.delivery} onChange={draft.setDelivery} />}
              <P>{state.delivery === "auto" ? "Connect to one device. Use Inbox if offline, interrupted or over 64 MiB." : "Queue encrypted files on each active device for up to 30 days."}</P>
            </>}
            {state.notice ? <Notice>{state.notice}</Notice> : null}
            {busy && progress && <Progress fraction={progress.total ? progress.bytes / progress.total : 0}
              label={progress.route === "live" ? "Connecting and sending live" : "Encrypting for Inbox"} />}
            {once && !s.keys?.hardware && <Notice tone="danger">This device needs a secure hardware key to approve a one-time transfer.</Notice>}
            <View style={styles.fill} />
            <Button title={once?.action ?? "Send to " + contact?.displayName} tone="primary" testID={once ? "start-share" : "send-contact"}
              busy={busy} disabled={!first || !s.active || !!contact?.blocked || (!!once && !s.keys?.hardware)} onPress={() => void draft.submit(() => router.push("/share"))} />
            {busy && <Button title="Cancel transfer" onPress={draft.cancel} />}
          </>}
          {step === "sent" && <>
            <Notice tone="ok">{progress?.route === "live" ? "Delivered directly to " + contact?.displayName + "." : "Queued for " + contact?.displayName + " in Inbox."}</Notice>
            {state.notice ? <Notice>{state.notice}</Notice> : null}
            <Button title="Done" tone="primary" testID="send-contact-done" onPress={draft.reset} />
            <Button title="View Inbox" onPress={() => { draft.reset(); router.push("/inbox"); }} />
          </>}
        </ScrollView>
      </SafeAreaView>
    </Modal>
  </Screen>;
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  hero: { color: color.text, fontFamily: fonts.bodyBold, letterSpacing: -1, fontSize: 34 },
  drawer: { flex: 1, backgroundColor: "#111b25" },
  scroll: { flexGrow: 1, gap: 16, padding: 20, width: "100%", maxWidth: 600, alignSelf: "center" },
  heading: { color: color.text, fontFamily: fonts.bodyBold, fontSize: 20, flex: 1 },
  item: { minHeight: 62, padding: 12, flexDirection: "row", alignItems: "center", gap: 12, borderColor: color.line, borderBottomWidth: 1 },
  summary: { borderWidth: 1, borderRadius: 14, backgroundColor: "#192a36" },
  slide: { padding: 16, minHeight: 120, flexDirection: "row", alignItems: "center", gap: 14 },
});
