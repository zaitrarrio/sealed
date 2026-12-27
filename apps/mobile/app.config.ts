/**
 * Expo app configuration. Universal links (iOS) and verified app links (Android) claim the code landing paths on
 * the web origin — /c/*, /i/*, /p, /d, /h, /k (packages/core protocol/codes.ts) — so a phone camera that scans a Sealed
 * code opens this app directly; without the app installed the same URL opens the web client.
 *
 * EXPO_PUBLIC_WEB_ORIGIN  origin written into displayed codes and claimed by the link associations
 * EXPO_PUBLIC_RELAY_URL   default relay (users can override it in Settings)
 * SEALED_IOS_BUNDLE_ID / SEALED_ANDROID_PACKAGE / SEALED_APPLE_TEAM_ID / EAS_PROJECT_ID   build identity
 */
import { execSync } from "node:child_process";
import type { ConfigContext, ExpoConfig } from "expo/config";

/** Commit this bundle was packaged from. EAS Build sets the env var; an update falls back to the local checkout. */
function commitSha(): string | undefined {
  const fromEnv = process.env.EAS_BUILD_GIT_COMMIT_HASH?.trim();
  if (fromEnv) return fromEnv;
  try {
    const sha = execSync("git rev-parse HEAD", { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return sha || undefined;
  } catch {
    return undefined;
  }
}

const DEFAULT_WEB_ORIGIN = "https://sealed.gialabs.sh";

function originHost(origin: string): { host: string; scheme: "https" | "http" } {
  const u = new URL(origin);
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error(`EXPO_PUBLIC_WEB_ORIGIN must be an http(s) origin, got ${origin}`);
  if (u.username || u.password || u.pathname !== "/" || u.search || u.hash) throw new Error("EXPO_PUBLIC_WEB_ORIGIN must be an origin without credentials, path, query or fragment");
  if (u.protocol === "https:" && u.port) throw new Error("Verified links require the default HTTPS port");
  return { host: u.hostname, scheme: u.protocol === "https:" ? "https" : "http" };
}

export default ({ config }: ConfigContext): ExpoConfig => {
  const profile = process.env.EXPO_PUBLIC_SEALED_MANAGED;
  const managed = profile !== undefined && profile !== "0";
  const webOrigin = (process.env.EXPO_PUBLIC_WEB_ORIGIN || DEFAULT_WEB_ORIGIN).replace(/\/+$/, "");
  const { host, scheme } = originHost(webOrigin);
  const bundleId = process.env.SEALED_IOS_BUNDLE_ID || "to.sealed.app";
  const androidPackage = process.env.SEALED_ANDROID_PACKAGE || "to.sealed.app";
  const localLab = !managed && bundleId === "to.sealed.signaltest" && androidPackage === bundleId &&
    webOrigin === "http://localhost:5173" && process.env.EXPO_PUBLIC_RELAY_URL === "http://127.0.0.1:8787";
  const easProjectId = process.env.EAS_PROJECT_ID || "15d98f48-61d9-4c0d-959e-5fc35ba6d212";
  const appleTeamId = process.env.SEALED_APPLE_TEAM_ID;
  const gitSha = commitSha();

  // Android: one verified filter per code path. pathPrefix "/c/" covers claim codes; the others are exact paths.
  const linkData = [
    { scheme, host, pathPrefix: "/c/" },
    { scheme, host, path: "/p" },
    { scheme, host, path: "/d" },
    { scheme, host, path: "/k" },
    { scheme, host, pathPrefix: "/i/" },
    { scheme, host, path: "/h" },
  ];

  return {
    ...config,
    name: "Sealed",
    slug: "sealed",
    owner: "advanced-ai",
    scheme: "sealed",
    icon: "./assets/icon.png",
    version: "0.1.0",
    // Portrait is the lock (launch mask below, then JS). "default" still declares every orientation
    // in the native binary, so a pairing code can be shown upright however the phone is held.
    orientation: "default",
    userInterfaceStyle: "dark",
    backgroundColor: "#0b1118",
    platforms: ["ios", "android"],
    ios: {
      bundleIdentifier: bundleId,
      supportsTablet: true,
      // Split View ignores orientation locks. Full screen is what makes the portrait lock hold on iPad.
      requireFullScreen: true,
      deploymentTarget: "16.4",
      ...(appleTeamId ? { appleTeamId } : {}),
      associatedDomains: managed || scheme !== "https" ? [] : [`applinks:${host}`, `webcredentials:${host}`],
      infoPlist: {
        ...(localLab ? { NSAppTransportSecurity: { NSAllowsLocalNetworking: true } } : {}),
        NSCameraUsageDescription: "Sealed uses the camera to scan codes and to receive files streamed from another screen.",
        NSFaceIDUsageDescription: "Sealed uses Face ID to unlock this device's keys when you approve or open a transfer.",
        NSMicrophoneUsageDescription: "Sealed listens through the microphone only while you receive a sound transfer or join a call.",
        UIBackgroundModes: ["remote-notification"],
        // Standard algorithms only (ADR-0002). App Store Connect has no compliance code, and `true` without ITSEncryptionExportComplianceCode is rejected as ITMS-90592.
        ITSAppUsesNonExemptEncryption: false,
      },
    },
    android: {
      package: androidPackage,
      adaptiveIcon: {
        foregroundImage: "./assets/adaptive-icon.png",
        backgroundColor: "#14110F",
      },
      blockedPermissions: ["android.permission.SYSTEM_ALERT_WINDOW"],
      permissions: ["android.permission.CAMERA", "android.permission.RECORD_AUDIO", "android.permission.USE_BIOMETRIC", "android.permission.POST_NOTIFICATIONS", "android.permission.INTERNET"],
      intentFilters: managed ? [] : [
        {
          action: "VIEW",
          autoVerify: scheme === "https",
          data: linkData,
          category: ["BROWSABLE", "DEFAULT"],
        },
      ],
      ...(process.env.GOOGLE_SERVICES_JSON ? { googleServicesFile: process.env.GOOGLE_SERVICES_JSON } : {}),
    },
    plugins: [
      "expo-splash-screen",
      "expo-router",
      ["expo-screen-orientation", { initialOrientation: "PORTRAIT_UP" }],
      "expo-secure-store",
      "expo-sharing",
      [
        "expo-splash-screen",
        {
          image: "./assets/splash.png",
          resizeMode: "contain",
          backgroundColor: "#0b1118",
        },
      ],
      [
        "expo-audio",
        {
          microphonePermission: "Sealed listens through the microphone only while you receive a sound transfer or join a call.",
          recordAudioAndroid: true,
          enableBackgroundPlayback: false,
          enableBackgroundRecording: false,
        },
      ],
      [
        "expo-notifications",
        {
          color: "#E8A33D",
          enableBackgroundRemoteNotifications: true,
        },
      ],
      ["expo-build-properties", { android: { minSdkVersion: 31, ...(localLab ? { usesCleartextTraffic: true } : {}) }, ios: {} }],
      ["@config-plugins/react-native-webrtc", { cameraPermission: "Sealed uses the camera to scan codes.", microphonePermission: "Sealed listens through the microphone only while you receive a sound transfer or join a call." }],
      ["react-native-quick-crypto", { sodiumEnabled: false }],
      "expo-dev-client",
    ],
    experiments: { typedRoutes: false },
    runtimeVersion: { policy: "appVersion" },
    // Wait for a published update before showing the embedded bundle. A 0ms wait
    // opens the old copy immediately and only applies a download on a later cold start.
    updates: managed || localLab ? { enabled: false } : { url: `https://u.expo.dev/${easProjectId}`, fallbackToCacheTimeout: 15000 },
    extra: {
      webOrigin,
      relayUrl: process.env.EXPO_PUBLIC_RELAY_URL || "https://sealed-relay.gialabs.sh",
      // Commit this bundle was packaged from. The home screen shows the short hash.
      // EAS Build sets EAS_BUILD_GIT_COMMIT_HASH; an update reads the local checkout.
      ...(gitSha ? { gitSha } : {}),
      ...(easProjectId ? { eas: { projectId: easProjectId } } : {}),
    },
  };
};
