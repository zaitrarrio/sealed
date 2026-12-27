/**
 * Received files, stored encrypted on this phone. "Open / save" decrypts into a temporary copy (one biometric
 * prompt) and hands it to the system share sheet — Files, Photos, Drive, another app — then deletes the copy.
 */
import { useState } from "react";
import { View } from "react-native";
import { formatBytes } from "../lib/bytes";
import { LIBRARY_FILE_MAX } from "@sealed/core";
import { savePersonalFiles } from "../lib/hybrid-store";
import { baseName, decryptToCache, shareReceived, type ReceivedFile } from "../lib/received";
import { useSession } from "../lib/session";
import { Button, ListRow, Notice, P, errorMessage } from "../ui/kit";

export function ReceivedFiles({ files }: { files: ReceivedFile[] }) {
  const s = useSession();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [preview, show] = useState<string | null>(null);
  const [saved, report] = useState("");
  async function read(f: ReceivedFile, save: boolean) {
    if (!s.keys) return;
    setBusy(f.id);
    setError(null);
    report("");
    try {
      const file = await decryptToCache(f, s.keys.agreement);
      try {
        if (save) {
          await savePersonalFiles([{ path: baseName(f.path), mediaType: f.mediaType, bytes: await file.bytes() }]);
          report("Saved " + baseName(f.path) + " to Personal.");
        } else show(await file.text());
      } finally {
        if (file.exists) file.delete();
      }
    } catch (e) { setError(errorMessage(e)); } finally { setBusy(null); }
  }
  return (
    <View style={{ gap: 8 }}>
      {files.map((f, i) => (
        <ListRow
          key={f.id}
          testID={`received-${i}`}
          right={
            <Button
              small
              title={busy === f.id ? "Opening…" : "Open / save"}
              busy={busy === f.id}
              disabled={busy !== null || !s.keys}
              onPress={() => {
                if (!s.keys) return;
                setBusy(f.id);
                setError(null);
                shareReceived(f, s.keys.agreement)
                  .catch((e: unknown) => setError(errorMessage(e)))
                  .finally(() => setBusy(null));
              }}
            />
          }
        >
          <P tone="default">{f.path}</P>
          <P tone="subtle" mono>
            {formatBytes(f.size)}
            {f.from ? ` · from ${f.from}` : ""}
          </P>
          {s.active && f.size <= LIBRARY_FILE_MAX && <Button small title="Save to Personal" disabled={busy !== null} onPress={() => void read(f, true)} />}
          {f.size <= 1024 * 1024 && (/^(text\/|application\/json)/.test(f.mediaType) || /\.txt$/i.test(f.path)) &&
            <Button small title="Preview" testID={"preview-" + i} disabled={busy !== null} onPress={() => void read(f, false)} />}
        </ListRow>
      ))}
      {saved ? <P tone="ok">{saved}</P> : null}
      {preview !== null && <><P selectable>{preview}</P><Button title="Close preview" onPress={() => show(null)} /></>}
      {error ? <Notice tone="danger">{error}</Notice> : null}
      <P tone="subtle">Files stay encrypted on this phone until you open them. Copies you save elsewhere are ordinary files that Sealed cannot recall.</P>
    </View>
  );
}
