import { WorkspaceSignIn } from "./components/workspace-sign-in";
import { SignalHeader, LockScreen, useWorkspaceLock } from "./components/signal-header";
import { TransferPage } from "./routes/Transfer";
import { SendPage } from "./routes/Send";
/** App shell and routes. */
import { Suspense, lazy, useEffect, type ReactNode } from "react";
import { Link, Outlet, createBrowserRouter, useLocation, useRouteError } from "react-router";
import { Spinner } from "./components/ui";
import { InboxArrivalBanner } from "./components/inbox-arrival";
import { useLockedInvitation } from "./lib/pairing-inbox";
import { attachInbox, refreshInbox } from "./lib/inbox";
import { session, useSession } from "./lib/session";
import { ClaimPage } from "./routes/Claim";
import { ContactsPage } from "./routes/Contacts";
import { DevicesPage, AddDevicePage } from "./routes/Devices";
import { HomePage } from "./routes/Home";
import { InboxPage } from "./routes/Inbox";
import { OnboardingPage } from "./routes/Onboarding";
import { PairPage } from "./routes/Pair";
import { ReceivePage } from "./routes/Receive";
import { LabPage } from "./routes/Lab";
import { SecurityPage, SettingsPage } from "./routes/Settings";
import { CallContactPage, CallIncomingHost } from "./routes/Call";
import { QuickSendPage } from "./routes/quick-send";
import { SendToContactPage } from "./routes/SendToContact";
import { SharePage } from "./routes/Share";
import { InvitePage } from "./routes/invite";
import { ReviewPage, VaultsPage } from "./routes/vaults";

// Optical modes (Facet encoder/decoder, RaptorQ) load on demand, keeping the claim page light for phone receivers.
const CalibratePage = lazy(() => import("./routes/calibrate").then((m) => ({ default: m.CalibratePage })));
const offline = () => import("./routes/Offline");
const OfflineHubPage = lazy(() => offline().then((m) => ({ default: m.OfflineHubPage })));
const ReceiveOfflinePage = lazy(() => offline().then((m) => ({ default: m.ReceiveOfflinePage })));
const SendOfflinePage = lazy(() => offline().then((m) => ({ default: m.SendOfflinePage })));
const BroadcastSendPage = lazy(() => offline().then((m) => ({ default: m.BroadcastSendPage })));
const BroadcastReceivePage = lazy(() => offline().then((m) => ({ default: m.BroadcastReceivePage })));
const BenchPage = lazy(() => import("./routes/Bench").then((m) => ({ default: m.BenchPage })));
const acoustic = () => import("./routes/Acoustic");
const AcousticHubPage = lazy(() => acoustic().then((m) => ({ default: m.AcousticHubPage })));
const AcousticSendPage = lazy(() => acoustic().then((m) => ({ default: m.AcousticSendPage })));
const AcousticReceivePage = lazy(() => acoustic().then((m) => ({ default: m.AcousticReceivePage })));
const AcousticBroadcastSendPage = lazy(() => acoustic().then((m) => ({ default: m.AcousticBroadcastSendPage })));
const AcousticBroadcastReceivePage = lazy(() => acoustic().then((m) => ({ default: m.AcousticBroadcastReceivePage })));

function Lazy({ children }: { children: ReactNode }) {
  return <Suspense fallback={<Spinner label="Loading…" />}>{children}</Suspense>;
}

function Shell() {
  const s = useSession();
  const lock = useWorkspaceLock();
  const { pathname } = useLocation();
  useLockedInvitation(pathname, lock.locked);

  useEffect(() => {
    session.start();
  }, []);

  useEffect(() => {
    attachInbox(lock.locked);
  }, [s.presence, s.active, s.keys, lock.locked]);

  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    const onMsg = (ev: MessageEvent) => {
      if ((ev.data as { type?: string } | null)?.type === "sealed-mailbox") void refreshInbox();
    };
    navigator.serviceWorker.addEventListener("message", onMsg);
    return () => navigator.serviceWorker.removeEventListener("message", onMsg);
  }, []);

  if (s.status === "ready" && s.profile.fingerprint && !s.active) {
    return <main className="signal-splash"><h1>Device access revoked</h1><p>Use an active device or restore your identity on a new browser with your paper key.</p></main>;
  }
  if (lock.locked) return <LockScreen unlock={lock.unlock} />;

  return (
    <div className="shell">
      <a href="#main" className="skip-link">
        Skip to content
      </a>
      <SignalHeader lock={lock.lock} />
      <main id="main" className="main" data-route={pathname.split("/")[1] || "home"}>
        {s.status === "ready" && s.profile.fingerprint && <InboxArrivalBanner />}
        {s.status === "loading" && <Spinner label="Opening this device's keys…" />}
        {s.status === "error" && (
          <div className="notice danger" role="alert">
            Sealed could not open this browser's storage: {s.error}. Private windows and blocked site data prevent Sealed from keeping device keys.
          </div>
        )}
        {s.status === "ready" && (
          <>
            <Outlet />
            <CallIncomingHost />
          </>
        )}
      </main>

    </div>
  );
}

function RouteError() {
  const err = useRouteError();
  const message = err instanceof Error ? err.message : typeof err === "object" && err && "statusText" in err ? String((err as { statusText: unknown }).statusText) : "Something went wrong.";
  return (
    <div className="shell">
      <main className="main narrow stack">
        <h1>That did not work</h1>
        <p className="muted">{message}</p>
        <Link className="btn" to="/">
          Back to Sealed
        </Link>
      </main>
    </div>
  );
}

function NotFound() {
  return (
    <div className="stack">
      <h1>Nothing here</h1>
      <p className="muted">This page does not exist. If you scanned a code, it may be incomplete.</p>
      <Link className="btn" to="/">
        Go home
      </Link>
    </div>
  );
}

export const router = createBrowserRouter([
  {
    path: "/",
    element: <Shell />,
    errorElement: <RouteError />,
    children: [
      { index: true, element: <HomePage /> },
      { path: "sign-in", element: <WorkspaceSignIn /> },
      { path: "welcome", element: <OnboardingPage /> },
      { path: "send", element: <SendPage /> },
      { path: "public-broadcast", element: <QuickSendPage /> },
      { path: "transfers", element: <TransferPage /> },
      { path: "share", element: <SharePage /> },
      { path: "receive", element: <ReceivePage /> },
      // Code landing paths (packages/core protocol/codes.ts): a phone's camera app opens these directly.
      { path: "c/:transferId", element: <ClaimPage /> },
      { path: "p", element: <PairPage /> },
      { path: "d", element: <AddDevicePage /> },
      { path: "k", element: <Lazy><SendOfflinePage /></Lazy> },
      { path: "h", element: <Lazy><SendOfflinePage /></Lazy> },
      { path: "pair", element: <PairPage /> },
      { path: "contacts", element: <ContactsPage /> },
      { path: "contacts/:fp/send", element: <SendToContactPage /> },
      { path: "contacts/:fp/call", element: <CallContactPage /> },
      { path: "inbox", element: <InboxPage /> },
      { path: "devices", element: <DevicesPage /> },
      { path: "devices/add", element: <AddDevicePage /> },
      { path: "offline", element: <Lazy><OfflineHubPage /></Lazy> },
      { path: "offline/receive", element: <Lazy><ReceiveOfflinePage /></Lazy> },
      { path: "offline/send", element: <Lazy><SendOfflinePage /></Lazy> },
      { path: "broadcast", element: <Lazy><BroadcastSendPage /></Lazy> },
      { path: "broadcast/receive", element: <Lazy><BroadcastReceivePage /></Lazy> },
      { path: "acoustic", element: <Lazy><AcousticHubPage /></Lazy> },
      { path: "acoustic/send", element: <Lazy><AcousticSendPage /></Lazy> },
      { path: "acoustic/receive", element: <Lazy><AcousticReceivePage /></Lazy> },
      { path: "acoustic/broadcast", element: <Lazy><AcousticBroadcastSendPage /></Lazy> },
      { path: "acoustic/broadcast/receive", element: <Lazy><AcousticBroadcastReceivePage /></Lazy> },
      { path: "settings", element: <SettingsPage /> },
      { path: "calibrate", element: <Lazy><CalibratePage /></Lazy> },
      { path: "lab", element: <LabPage /> },
      { path: "bench", element: <Lazy><BenchPage /></Lazy> },
      { path: "security", element: <SecurityPage /> },
      { path: "vaults", element: <VaultsPage /> },
      { path: "review", element: <ReviewPage /> },
      { path: "invite", element: <InvitePage /> },
      { path: "i/:invitationId", element: <InvitePage /> },
      { path: "*", element: <NotFound /> },
    ],
  },
]);
