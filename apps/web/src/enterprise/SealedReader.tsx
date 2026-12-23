import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { readerDeadline, readerText } from "./reader-text";
import "./reader.css";

interface ReaderSession {
  deviceId: string;
  requestId: string;
  expiresAt: number;
  requiredIds?: string[];
}

/**
 * Call only AFTER authenticated consumption and a fresh authorization check.
 * No object URL, HTML, React state or saved profile ever contains the text.
 * Removing a DOM node cannot guarantee erasure of browser memory or screenshots.
 */
export function useSealedReader(canExport: boolean, trusted?: readonly { id: string }[]) {
  const [session, setSession] = useState<ReaderSession & { started: number }>();
  const pending = useRef("");
  const page = useRef<HTMLPreElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const clear = useCallback(() => {
    pending.current = "";
    page.current?.replaceChildren();
  }, []);
  const close = useCallback(() => { clear(); setSession(undefined); }, [clear]);
  const eligible = canExport && !session?.requiredIds?.some(id => !trusted?.some(peer => peer.id === id));

  useLayoutEffect(() => {
    if (!session) return;
    if (!eligible || document.hidden || Date.now() >= session.expiresAt || !page.current) {
      close();
      return;
    }
    page.current.textContent = pending.current;
    pending.current = "";
    closeButton.current?.focus();
    const check = () => {
      const now = Date.now();
      if (document.hidden || now < session.started || now >= session.expiresAt) close();
    };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") close(); };
    const timer = window.setTimeout(close, Math.max(0, session.expiresAt - Date.now()));
    const clock = window.setInterval(check, 1000);
    document.addEventListener("visibilitychange", check);
    window.addEventListener("pagehide", close);
    window.addEventListener("keydown", escape);
    return () => {
      clear();
      clearTimeout(timer);
      clearInterval(clock);
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("pagehide", close);
      window.removeEventListener("keydown", escape);
    };
  }, [session, eligible, close, clear]);

  function open(bytes: Uint8Array, options: ReaderSession) {
    if (session || !canExport || document.hidden || options.requiredIds?.some(id => !trusted?.some(peer => peer.id === id))) {
      throw new Error("Reader unavailable. Check device eligibility and workspace policy.");
    }
    const started = Date.now();
    const expiresAt = readerDeadline(started, options.expiresAt);
    pending.current = readerText(bytes);
    setSession({ ...options, started, expiresAt });
  }
  const view = session && <section className="sealed-reader panel" aria-label="Sealed Reader">
    <div className="reader-bar">
      <div><div className="eyebrow">Plain text · UTF-8</div><h1>Sealed Reader</h1></div>
      <button ref={closeButton} onClick={close}>Close reader</button>
    </div>
    <p>This view closes when you leave the tab or at {new Date(session.expiresAt).toISOString().slice(11, 19)} UTC.
      Reopening requires a new request. The watermark does not prevent copying.</p>
    <div className="reader-paper">
      <pre ref={page} tabIndex={0} aria-label="Decrypted plain text" dir="auto" />
      <span aria-hidden="true">{session.deviceId.slice(0, 10)} · {session.requestId.slice(0, 10)}</span>
    </div>
    <small>Device {session.deviceId.slice(0, 10)} · Request {session.requestId.slice(0, 10)}</small>
  </section>;
  return { open, view };
}
