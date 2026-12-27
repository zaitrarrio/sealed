import { unreadDeliveries } from "@sealed/core";
import { color, signal } from "@sealed/tokens";
import { router, usePathname } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { AppState, Keyboard, Modal, Pressable, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import Svg, { Path } from "react-native-svg";
import { useActivity } from "../lib/activity";
import { useInbox } from "../lib/inbox";
import { setSelection } from "../lib/selection";
import { session, useSession } from "../lib/session";
import { verifyOperation } from "../lib/verify-operation";
import { versionLine } from "../lib/version";
import { Button, Notice, P, Screen, Title, fonts } from "./kit";

const tabs = [
  ["Home", "/", "M3 10l9-7 9 7v10H3V10m6 10v-7h6v7"],
  ["Send", "/send", "M22 2 2 10l8 4 4 8 8-20ZM10 14 22 2"],
  ["Inbox", "/inbox", "M3 14l3-10h12l3 10v6H3zM3 14h5l2 3h4l2-3h5"],
  ["Contacts", "/contacts", "M15 20v-2c0-6-12-6-12 0v2m6-9a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Zm7-7a3.5 3.5 0 0 1 0 7m1 3q4 1 4 6"],
  ["Vaults", "/vaults", "M4 4h16v16H4zM12 9a3 3 0 1 0 0 6 3 3 0 1 0 0-6Zm0-2v2m0 6v2m3-5h2m-10 0h2"],
] as const;

export function WorkspaceTabs() {
  const path = usePathname();
  const inbox = useInbox();
  const { history } = useActivity();
  const [keyboard, setKeyboard] = useState(false);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 5000);
    const show = Keyboard.addListener("keyboardDidShow", () => setKeyboard(true));
    const hide = Keyboard.addListener("keyboardDidHide", () => setKeyboard(false));
    return () => { clearInterval(timer); show.remove(); hide.remove(); };
  }, []);
  if (keyboard || !tabs.some(tab => tab[1] === path)) return null;
  const unread = unreadDeliveries(inbox.items, history, now).length;
  return <SafeAreaView edges={["bottom", "left", "right"]} style={{ backgroundColor: signal.panel }}>
    <View style={{ flexDirection: "row", borderTopColor: color.line, borderTopWidth: 1 }}>
      {tabs.map(([name, url, d]) => {
        const selected = path === url;
        const ink = selected ? signal.accent : color.textMuted;
        const count = name === "Inbox" && unread ? unread : 0;
        return <Pressable accessibilityRole="tab" key={url} testID={"tab-" + name.toLowerCase()}
          accessibilityLabel={count ? `${name}, ${count} unread` : name} accessibilityState={{ selected }}
          onPress={() => { if (!selected) router.navigate(url); }}
          style={{ flex: 1, minHeight: 62, paddingVertical: 8, gap: 4, alignItems: "center", justifyContent: "center" }}>
          <Svg width={21} height={21} viewBox="0 0 24 24" fill="none"><Path d={d} strokeWidth={1.7} stroke={ink} strokeLinejoin="round" strokeLinecap="round" /></Svg>
          <Text style={{ color: ink, fontFamily: fonts.bodyBold, fontSize: 11 }}>{name}{count ? " " + count : ""}</Text>
        </Pressable>;
      })}
    </View>
  </SafeAreaView>;
}

export function IdentityMenu({ lock }: { lock: () => void }) {
  const s = useSession();
  const [open, show] = useState(false);
  const links = [
    ["Settings", "/settings"], ["Security", "/security"], ["Devices & recovery", "/devices"],
    ["Review receipts", "/review"], ["Invite to pair", "/invite"], ["Pair in person", "/p"],
    ["Received files", "/files"], ["Direct & Room", "/share"], ["Private optical", "/offline"],
    ["Sound transfer", "/acoustic"], ["Public broadcast · anyone watching", "/public-broadcast"],
    ["Receive a public broadcast", "/inbox?listen=1"], ["Lab & diagnostics", "/lab"],
  ] as const;
  const label = s.profile.displayName || s.profile.label || "Device";
  return <>
    <Pressable accessibilityRole="button" accessibilityLabel="Identity and devices" onPress={() => show(true)}
      style={{ backgroundColor: color.amberSoft, minHeight: 44, minWidth: 44, borderRadius: 22, alignItems: "center", justifyContent: "center" }}>
      <Text style={{ color: signal.accent, fontFamily: fonts.bodyBold }}>{label.slice(0, 2).toUpperCase()}</Text>
    </Pressable>
    <Modal visible={open} presentationStyle="fullScreen" onRequestClose={() => show(false)}>
      <SafeAreaView edges={["top"]} style={{ backgroundColor: signal.background, flex: 1 }}>
        <Screen>
          <Button title="Close" onPress={() => show(false)} />
          <Title>Security &amp; devices</Title>
          <P>{label} · {s.active ? "Active" : "Local only"}</P>
          {s.active && s.keys?.hardware ? <>
            <Button title="Lock workspace" tone="primary" onPress={() => { show(false); lock(); }} />
            <P>The screen locks after five minutes without activity.</P>
          </> : <P>A hardware-protected identity is required for workspace lock.</P>}
          {links.map(([name, path]) => <Button key={path} title={name} onPress={() => {
            show(false); router.push(path as never);
          }} />)}
          <P>{versionLine()}</P>
        </Screen>
      </SafeAreaView>
    </Modal>
  </>;
}

export function usePhoneLock() {
  const s = useSession();
  // Hardware identities must verify again on a cold start. Newly enrolled users
  // already proved possession in the current process.
  const [locked, setLocked] = useState(true);
  useEffect(() => {
    if (s.status === "ready" && !s.profile.fingerprint) setLocked(false);
  }, [s.status, s.profile.fingerprint]);
  const last = useRef(Date.now());
  const lock = () => { setSelection([]); setLocked(true); };
  const enabled = s.active && s.keys?.hardware;
  useEffect(() => {
    if (!enabled || locked) return;
    last.current = Date.now();
    const check = () => { if (Date.now() - last.current > 300_000) lock(); };
    const listener = AppState.addEventListener("change", state => { if (state === "active") check(); });
    const id = setInterval(check, 5000);
    return () => { clearInterval(id); listener.remove(); };
  }, [enabled, locked]);
  return { locked: !!enabled && locked, lock, touch: () => { last.current = Date.now(); }, unlock: () => setLocked(false) };
}

export function PhoneUnlock({ done }: { done: () => void }) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  return <Screen>
    <Title>Sealed is locked</Title>
    <P>Use this phone’s protected key to unlock.</P>
    <Button busy={busy} title="Unlock" onPress={() => {
      setBusy(true);
      session.refreshOwnChain().then(() => verifyOperation("unlock-workspace")).then(done, () => { setBusy(false); setError("Verification failed or cancelled. Try again."); });
    }} />
    {error && <Notice tone="danger">{error}</Notice>}
  </Screen>;
}
