import { FontNotices } from "./components/font-notices";
/** App shell and routes. */
import { Suspense, lazy, useEffect, type ReactNode } from "react";
import { Link, NavLink, Outlet, createBrowserRouter, useLocation, useRouteError } from "react-router";
import { BrandMark, Spinner } from "./components/ui";
import { InboxArrivalBanner } from "./components/inbox-arrival";
import { NavItem } from "./components/workspace-nav";
import { WorkspaceSignIn, WorkspaceAccountLink } from "./components/workspace-sign-in";
import { Glyph } from "./components/workspace";
import { versionLine } from "./lib/config";
import { attachInbox, refreshInbox, useInbox } from "./lib/inbox";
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
  const inbox = useInbox();
  const { pathname } = useLocation();

  useEffect(() => {
    session.start();
  }, []);

  useEffect(() => {
    attachInbox();
  }, [s.presence, s.active, s.keys]);

  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    const onMsg = (ev: MessageEvent) => {
      if ((ev.data as { type?: string } | null)?.type === "sealed-mailbox") void refreshInbox();
    };
    navigator.serviceWorker.addEventListener("message", onMsg);
    return () => navigator.serviceWorker.removeEventListener("message", onMsg);
  }, []);

  const directory = /^\/(contacts|devices|pair|p|d)(\/|$)/.test(pathname);
  const isTransfer = pathname === "/" || /^\/(send|share|receive|offline|acoustic|broadcast|c|k)(\/|$)/.test(pathname);
  const pending = inbox.items.filter(item => item.expires_at * 1000 > Date.now()).length + inbox.live.filter(l => l.status === "failed").length;

  return (
    <div className="shell">
      <a href="#main" className="skip-link">
        Skip to content
      </a>
      <header className="topbar workspace-bar">
        <Link to="/" className="brand" aria-label="Sealed home">
          <BrandMark />
          <span>Sealed</span>
        </Link>
        <nav className="topnav workspace-nav" aria-label="Main">
          <Link to="/" aria-current={isTransfer ? "page" : undefined}><NavItem name="Transfer"/></Link>
          <NavLink to="/inbox" aria-label={pending ? "Inbox, " + pending + " pending" : "Inbox"}><NavItem name="Inbox" count={pending}/></NavLink>
          <Link to="/contacts" aria-current={directory ? "page" : undefined}><NavItem name="Contacts"/></Link>
          <NavLink to="/vaults" data-testid="open-vaults"><NavItem name="Vaults"/></NavLink>
          <NavLink to="/review"><NavItem name="Review"/></NavLink>
          <NavLink to="/invite"><NavItem name="Invite"/></NavLink>
        </nav>
        <div className="toptools workspace-tools">
          <a className="workspace-badge" href="/enterprise" title="Switch to signed file delivery">Local workspace</a>
          <WorkspaceAccountLink />
          {!s.profile.fingerprint && s.status === "ready" && pathname !== "/welcome" && (
            <Link to="/welcome" className="btn small">Set up</Link>
          )}
          <NavLink to="/settings" className="settings-link" aria-label="Settings" title="Settings">
            <Glyph name="settings" />
          </NavLink>
        </div>
      </header>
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
      <footer className="version-footer no-print">
        <div>
          <Link to="/acoustic">Sound transfer</Link>
          <Link to="/lab">Lab</Link>
          <a href="/enterprise/inbox">Workspace inbox</a>
          <a href="https://sealed-optics.maximalize.workers.dev/" rel="noreferrer" target="_blank">Optical lab ↗</a>
        </div>
        <FontNotices /><span>{versionLine}</span>
      </footer>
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
      { path: "send", element: <QuickSendPage /> },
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
