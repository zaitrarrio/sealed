import { IdentityMenu, PhoneUnlock, usePhoneLock, WorkspaceTabs } from "../src/ui/Workspace";
/**
 * Root layout: waits for fonts and the AES-GCM self-test (src/polyfills.ts), starts the session (device keys,
 * profile, relay client, presence), attaches the inbox, and wires push notifications.
 */
import { DMSans_400Regular } from "@expo-google-fonts/dm-sans/400Regular";
import { DMSans_700Bold } from "@expo-google-fonts/dm-sans/700Bold";
import { Fraunces_400Regular } from "@expo-google-fonts/fraunces/400Regular";
import { Fraunces_600SemiBold } from "@expo-google-fonts/fraunces/600SemiBold";
import { JetBrainsMono_400Regular } from "@expo-google-fonts/jetbrains-mono/400Regular";
import { JetBrainsMono_600SemiBold } from "@expo-google-fonts/jetbrains-mono/600SemiBold";
import { color } from "@sealed/tokens";
import { useFonts } from "expo-font";
import { Stack, router } from "expo-router";
import * as SplashScreen from "expo-splash-screen";
import { StatusBar } from "expo-status-bar";
import * as Updates from "expo-updates";
import { useEffect, useState } from "react";
import { AppState, Text, View } from "react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { InboxArrivalBanner } from "../src/components/inbox-arrival";
import { applyPublishedUpdate } from "../src/lib/apply-published-update";
import { attachInbox, refreshInbox } from "../src/lib/inbox";
import { launchNotificationRoute, listenForPush } from "../src/lib/push";
import { usePortraitLock } from "../src/lib/screen-orientation";
import { sweepExportCache } from "../src/lib/received";
import { MANAGED } from "../src/lib/managed";
import { session, useSession } from "../src/lib/session";
import { cryptoReady } from "../src/polyfills";
import { Notice, P, Screen, Spinner, fonts } from "../src/ui/kit";

void SplashScreen.preventAutoHideAsync().catch(() => undefined);

export default function RootLayout() {
  useEffect(() => {
    try {
      sweepExportCache();
    } catch {
      // The OS may have evicted this cache already. Retry at next cold start.
    }
  }, []);
  return MANAGED ? <RestrictedClient /> : <StandardLayout />;
}

// Never mount a router, open the session or request permissions on a restricted device.
function RestrictedClient() {
  useEffect(() => {
    void SplashScreen.hideAsync().catch(() => undefined);
  }, []);
  return (
    <View style={{ flex: 1, backgroundColor: "#0d141b", justifyContent: "center", padding: 32, gap: 16 }}>
      <Text accessibilityRole="header" style={{ color: "#97efce", fontSize: 26, fontWeight: "600" }}>Use Sealed on the web</Text>
      <Text style={{ color: "#ffffff", fontSize: 17, lineHeight: 25 }}>
        Your organization requires a managed transfer. Open its Sealed enterprise site on an approved browser.
        This app cannot send or receive files under this policy.
      </Text>
    </View>
  );
}

function StandardLayout() {
  const screen = usePhoneLock();
  const [fontsLoaded, fontError] = useFonts({
    ManropeRegular: require("../assets/signal/Manrope-400.ttf"),
    ManropeBold: require("../assets/signal/Manrope-700.ttf"), DMSans_400Regular, DMSans_700Bold, Fraunces_400Regular, Fraunces_600SemiBold, JetBrainsMono_400Regular, JetBrainsMono_600SemiBold });
  const [crypto, setCrypto] = useState(false);
  const updatesEnabled = !__DEV__ && Updates.isEnabled;
  const published = Updates.useUpdates();
  const [updateSettled, setUpdateSettled] = useState(!updatesEnabled);
  const s = useSession();
  const ready = (fontsLoaded || fontError !== null) && crypto && updateSettled;
  usePortraitLock();

  useEffect(() => {
    void cryptoReady.then(() => setCrypto(true));
  }, []);

  // Download a published update before the first screen, and again when the app
  // returns from the background. A download alone does not change what is running.
  useEffect(() => {
    if (!updatesEnabled || updateSettled) return;
    if (published.isUpdatePending) {
      void Updates.reloadAsync();
      return;
    }
    let live = true;
    void applyPublishedUpdate().then((result) => {
      if (live && result === "ready") setUpdateSettled(true);
    });
    return () => {
      live = false;
    };
  }, [published.isUpdatePending, updateSettled, updatesEnabled]);

  useEffect(() => {
    if (!updatesEnabled) return;
    const sub = AppState.addEventListener("change", (state) => {
      if (state === "active") void applyPublishedUpdate();
    });
    return () => sub.remove();
  }, [updatesEnabled]);

  useEffect(() => {
    if (updateSettled) session.start();
  }, [updateSettled]);

  useEffect(() => {
    attachInbox(screen.locked);
  }, [s.presence, s.active, s.keys, screen.locked]);

  // Notification taps navigate only once the navigator is mounted (status "ready"); a tap that launched the app
  // is picked up from the last notification response.
  const [pendingRoute, setPendingRoute] = useState<string | null>(null);
  useEffect(() => {
    void launchNotificationRoute().then((r) => r && setPendingRoute(r));
    return listenForPush(() => void refreshInbox(), setPendingRoute);
  }, []);
  useEffect(() => {
    if (screen.locked || !pendingRoute || s.status !== "ready" || !ready) return;
    const route = pendingRoute;
    setPendingRoute(null);
    // One frame later, so the Stack rendered in this commit has registered with the router.
    requestAnimationFrame(() => router.push(route as never));
  }, [pendingRoute, s.status, ready, screen.locked]);

  useEffect(() => {
    if (ready) void SplashScreen.hideAsync().catch(() => undefined);
  }, [ready]);

  if (!ready) return null;

  return (
    <SafeAreaProvider>
      <StatusBar style="light" />
      {s.status === "ready" && s.profile.fingerprint && !s.active ?
        <Screen><P>Device access revoked. Restore your identity on a new device.</P></Screen>
        : screen.locked ? <PhoneUnlock done={screen.unlock} /> : s.status === "ready" ? (
        <View style={{ flex: 1 }} onTouchStart={screen.touch}>
        <Stack
          screenOptions={{
            headerRight: () => <IdentityMenu lock={screen.lock} />,
            headerStyle: { backgroundColor: color.bg },
            headerTintColor: color.text,
            headerTitleStyle: { fontFamily: fonts.display },
            headerShadowVisible: false,
            contentStyle: { backgroundColor: color.bg },
            headerBackButtonDisplayMode: "minimal",
          }}
        >
          <Stack.Screen name="index" options={{ title: "Sealed" }} />
          <Stack.Screen name="welcome" options={{ title: "Set up" }} />
          <Stack.Screen name="send" options={{ title: "Send" }} />
          <Stack.Screen name="public-broadcast" options={{ title: "Public broadcast" }} />
          <Stack.Screen name="share" options={{ title: "Share" }} />
          <Stack.Screen name="receive" options={{ title: "Receive" }} />
          <Stack.Screen name="c/[transferId]" options={{ title: "Receive", headerBackVisible: false, gestureEnabled: false }} />
          <Stack.Screen name="p" options={{ title: "Pair" }} />
          <Stack.Screen name="d" options={{ title: "Add a device" }} />
          <Stack.Screen name="k" options={{ title: "Share offline" }} />
          <Stack.Screen name="h" options={{ title: "Share offline" }} />
          <Stack.Screen name="contacts/index" options={{ title: "Contacts" }} />
          <Stack.Screen name="contacts/[fp]" options={{ title: "Send" }} />
          <Stack.Screen name="inbox" options={{ title: "Inbox" }} />
          <Stack.Screen name="files" options={{ title: "Received files" }} />
          <Stack.Screen name="devices" options={{ title: "Devices" }} />
          <Stack.Screen name="offline/index" options={{ title: "Share offline" }} />
          <Stack.Screen name="offline/send" options={{ title: "Secure offline" }} />
          <Stack.Screen name="offline/receive" options={{ title: "Receive offline" }} />
          <Stack.Screen name="broadcast/index" options={{ title: "Broadcast" }} />
          <Stack.Screen name="broadcast/receive" options={{ title: "Receive a broadcast" }} />
          <Stack.Screen name="settings" options={{ title: "Settings" }} />
          <Stack.Screen name="calibrate" options={{ title: "Lab" }} />
          <Stack.Screen name="lab" options={{ title: "Lab" }} />
          <Stack.Screen name="bench" options={{ title: "Lab" }} />
          <Stack.Screen name="security" options={{ title: "Security" }} />
          <Stack.Screen name="unknown-code" options={{ title: "Sealed" }} />
          <Stack.Screen name="vaults" options={{ title: "Vaults" }} />
          <Stack.Screen name="review" options={{ title: "Review" }} />
          <Stack.Screen name="invite" options={{ title: "Invite" }} />
          <Stack.Screen name="i/[invitationId]" options={{ title: "Invitation" }} />
        </Stack>
        <InboxArrivalBanner />
        <WorkspaceTabs />
        </View>
      ) : (
        <Screen>
          {s.status === "loading" ? <Spinner label="Opening this phone's keys…" /> : null}
          {s.status === "error" ? (
            <Notice tone="danger">
              <P tone="danger">{`Sealed could not open this phone's keys or storage: ${s.error}`}</P>
            </Notice>
          ) : null}
        </Screen>
      )}
    </SafeAreaProvider>
  );
}
