import { router } from "expo-router";
import { useState } from "react";
import { Scanner } from "../src/components/Scanner";
import { loadOrCreateHybridDevice } from "../src/lib/hybrid-store";
import { usePairingInbox, usePairingWorkspace } from "../src/lib/pairing-inbox";
import { useSession } from "../src/lib/session";
import { Button, Disclosure, Field, Notice, P, Screen, Title, errorMessage } from "../src/ui/kit";

export default function Invite() {
  const s = useSession();
  const pair = usePairingWorkspace();
  const inbox = usePairingInbox();
  const [address, setAddress] = useState("");
  const [mine, setMine] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");

  async function run(task: () => Promise<void>) {
    setBusy(true);
    setError("");
    setStatus("");
    try { await task(); } catch (e) { setError(errorMessage(e)); }
    finally { setBusy(false); }
  }

  async function capture(link: string) {
    if (!pair) throw new Error("Unlock this device.");
    router.push("/i/" + await pair.capture(link));
    return null;
  }

  async function chooseImage() {
    const picker = await import("expo-image-picker");
    const result = await picker.launchImageLibraryAsync({ mediaTypes: ["images"] });
    if (result.canceled) return;
    const asset = result.assets[0];
    if (!asset || !asset.uri.startsWith("file:") || (asset.fileSize ?? 0) > 8 * 1024 * 1024 || asset.width * asset.height > 16_000_000) {
      throw new Error("Choose a local image smaller than 8 MiB and 16 megapixels.");
    }
    const { loadImage } = await import("react-native-nitro-image");
    const { createBarcodeScanner } = await import("react-native-vision-camera-barcode-scanner");
    const image = await loadImage({ filePath: asset.uri });
    try {
      const scanner = createBarcodeScanner({ barcodeFormats: ["qr-code"] });
      try {
        const codes = await scanner.scanCodesInImageAsync(image);
        if (codes.length !== 1 || !codes[0]?.rawValue) throw new Error("Choose a clear image with one invitation QR.");
        await capture(codes[0].rawValue);
      } finally { scanner.dispose(); }
    } finally { image.dispose(); }
  }

  async function discovery(discoverable: boolean) {
    const device = await loadOrCreateHybridDevice();
    await s.client.registerDirectory(mine, discoverable, device.public);
    setStatus(discoverable ? "Your address is discoverable by exact match." : "Your address is hidden.");
  }

  return <Screen>
    <Title eyebrow="Contacts">Share a pairing invitation</Title>
    <P>Pair once to send files from anywhere. Each person must confirm the pairing digits. An invitation never opens a vault or releases a file.</P>
    {error ? <Notice tone="danger">{error}</Notice> : null}
    {s.active ? <>
      <Field label="Recipient’s Sealed address (optional)" hint="Leave blank to share by link or QR. A discoverable address restricts who can accept." value={address} onChangeText={setAddress} autoCapitalize="none" />
      <Button title="Create invitation" tone="primary" testID="create-invitation" busy={busy} disabled={!pair}
        onPress={() => void run(async () => { if (pair) router.push("/i/" + await pair.create(address)); })} />
    </> : <Button title="Set up to invite someone" tone="primary" onPress={() => router.push({ pathname: "/welcome", params: { afterSetup: "/invite" } })} />}
    <Disclosure title="Open an invitation">
      <Scanner label="Scan a pairing invitation" autoStart={false} onCode={capture} />
      <Button title="Choose QR image" disabled={busy} onPress={() => void run(chooseImage)} />
    </Disclosure>
    <Button title="Pair in person" onPress={() => router.push("/p")} />
    {s.active ? <Disclosure title="My opt-in address">
      <P>Register only your own address. People who know it can find your public device and identity.</P>
      <Field label="My address" value={mine} onChangeText={setMine} autoCapitalize="none" />
      <Button title="Make discoverable" disabled={busy || !mine.trim()} onPress={() => void run(() => discovery(true))} />
      <Button title="Hide address" disabled={busy || !mine.trim()} onPress={() => void run(() => discovery(false))} />
      {status ? <Notice>{status}</Notice> : null}
    </Disclosure> : null}
    {inbox.error ? <Notice tone="danger">{inbox.error}</Notice> : null}
    {inbox.items.map((i) => <Button key={i.id} title={i.title + " · " + i.detail} onPress={() => router.push("/i/" + i.id)} />)}
    <Button title="Refresh invitations" tone="ghost" onPress={inbox.refresh} />
  </Screen>;
}
