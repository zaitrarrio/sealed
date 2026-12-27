/** Create a durable invitation. Pairing never grants vault access. */
import { router } from "expo-router";
import { useEffect, useState } from "react";
import { QrCode } from "../src/components/QrCode";
import { listInvitations, makeOutgoingInvitation } from "../src/lib/hybrid-store";
import { useSession } from "../src/lib/session";
import { Button, Field, Notice, P, Screen, Title } from "../src/ui/kit";

export default function Invite() {
  const s = useSession();
  const [address, setAddress] = useState("");
  const [note, setNote] = useState("");
  const [link, setLink] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<Awaited<ReturnType<typeof listInvitations>>>([]);

  useEffect(() => {
    void listInvitations().then(setPending);
  }, []);

  async function create() {
    try {
      if (!s.profile.fingerprint) {
        router.push("/welcome");
        return;
      }
      const { loadOrCreateHybridDevice } = await import("../src/lib/hybrid-store");
      const device = await loadOrCreateHybridDevice();
      if (address) await s.client.registerDirectory(address, true, device.public);
      const item = await makeOutgoingInvitation(address, note);
      await s.client.createInvitation(item.record);
      setLink(item.link);
      setPending(await listInvitations());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  return (
    <Screen>
      <Title eyebrow="Invitation">Invite someone</Title>
      <P>A single-use link asks to pair. It does not open a vault or release a file.</P>
      {error ? <Notice tone="danger">{error}</Notice> : null}
      <Field label="Exact address" value={address} onChangeText={setAddress} autoCapitalize="none" />
      <Field label="Private note" value={note} onChangeText={setNote} />
      <Button title="Create invitation" tone="primary" onPress={() => void create()} />
      {link ? <QrCode text={link} label="Invitation QR" testID="invitation-qr" /> : null}
      {link ? <P selectable>{link}</P> : null}
      {link ? <P>After they accept, meet and complete pairing so both sides verify.</P> : null}
      {pending.map((i) => (
        <P key={i.id}>{i.record.toAddress ?? i.id} · {i.record.state ?? "pending"}</P>
      ))}
    </Screen>
  );
}
