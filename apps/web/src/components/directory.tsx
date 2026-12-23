import { useState } from "react";
import "../styles/directory.css";

/** Kept independent of the standard router, session and relay for use in the isolated client. */
export function DirectoryAvatar({ name, warning }: { name: string; warning?: boolean }) {
  const initials = name.trim().split(/\s+/).slice(0, 2).map(part => [...part][0]).join("");
  return <span className={"dir-avatar" + (warning ? " caution" : "")} aria-hidden="true">{initials.toUpperCase() || "?"}</span>;
}

export function Fingerprint({ value, testId }: { value: string; testId?: string }) {
  const [notice, setNotice] = useState("");
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setNotice("Fingerprint copied.");
    } catch {
      setNotice("Select the fingerprint and copy it manually.");
    }
  }
  return <div className="dir-fingerprint">
    <code data-testid={testId}>{value}</code>
    <button type="button" className="dir-link" onClick={copy}>Copy</button>
    {notice && <small role="status">{notice}</small>}
  </div>;
}
