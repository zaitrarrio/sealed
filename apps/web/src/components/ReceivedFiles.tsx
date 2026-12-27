/** Lists decrypted files with Save per file and Save all (zip). */
import { useState } from "react";
import { LIBRARY_FILE_MAX } from "@sealed/core";
import { useSession } from "../lib/session";
import { savePersonalFiles } from "../lib/hybrid-store";
import { Drawer } from "./Drawer";
import { formatBytes } from "../lib/bytes";
import { baseName, saveBlob, zipFiles, type ReceivedFile } from "../lib/received";

export function ReceivedFiles({ files, zipName = "sealed-files.zip" }: { files: ReceivedFile[]; zipName?: string }) {
  const { active } = useSession();
  const [saved, report] = useState("");
  const [busy, setBusy] = useState(false);
  const [preview, show] = useState<{ name: string; text: string }>();
  async function read(file: ReceivedFile, save: boolean) {
    setBusy(true);
    setError(null);
    report("");
    try {
      const blob = await file.blob();
      if (save) {
        await savePersonalFiles([{ path: baseName(file.path), mediaType: file.mediaType, bytes: new Uint8Array(await blob.arrayBuffer()) }]);
        report("Saved " + baseName(file.path) + " to Personal.");
      } else {
        show({ name: file.path, text: await blob.text() });
      }
    } catch (error) { setError(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  }
  const [zipping, setZipping] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="stack">
      <ul className="list" aria-label="Received files">
        {files.map((f, i) => (
          <li key={`${f.path}-${i}`}>
            <span className="grow truncate" title={f.path}>
              {f.path}
            </span>
            <span className="subtle mono">{formatBytes(f.size)}</span>
            <button
              type="button"
              className="btn small"
              data-testid={`save-${i}`}
              onClick={() => {
                void f
                  .blob()
                  .then((b) => saveBlob(b, baseName(f.path)))
                  .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
              }}
            >
              Save
            </button>
            {active && f.size <= LIBRARY_FILE_MAX &&
              <button type="button" className="btn small" disabled={busy} onClick={() => void read(f, true)}>Save to Personal</button>}
            {f.size <= 1024 * 1024 && /^(text\/|application\/json)/.test(f.mediaType) &&
              <button type="button" className="btn small" disabled={busy} onClick={() => void read(f, false)}>Preview</button>}
          </li>
        ))}
      </ul>
      {preview && <Drawer title={preview.name} onClose={() => show(undefined)}>
        <pre tabIndex={0} style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{preview.text}</pre>
      </Drawer>}
      {saved && <div role="status">{saved}</div>}
      {files.length > 1 && (
        <button
          type="button"
          className="btn primary block"
          disabled={zipping !== null}
          data-testid="save-all"
          onClick={() => {
            setZipping(0);
            setError(null);
            void zipFiles(files, (d, t) => setZipping(t ? d / t : 1))
              .then((b) => saveBlob(b, zipName))
              .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
              .finally(() => setZipping(null));
          }}
        >
          {zipping === null ? `Save all (${formatBytes(files.reduce((a, f) => a + f.size, 0))} zip)` : `Preparing zip ${Math.floor(zipping * 100)}%`}
        </button>
      )}
      {error && (
        <div className="notice danger" role="alert">
          {error}
        </div>
      )}
      <p className="subtle">Saved copies are ordinary files on this device. Sealed cannot recall them.</p>
    </div>
  );
}
