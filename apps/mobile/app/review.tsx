import { verifySignalReceipt } from "@sealed/core";
import { useEffect, useState } from "react";
import { localReceiptPacket } from "../src/lib/receipts-store";
import { loadOrCreateHybridDevice } from "../src/lib/hybrid-store";
import { Button, Field, Notice, P, Screen, Title } from "../src/ui/kit";

export default function Review() {
  const [packet, setPacket] = useState("");
  const [checkpoint, setCheckpoint] = useState("");
  const [result, setResult] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void localReceiptPacket().then((p) => {
      if (!p.receipt) return;
      setPacket(JSON.stringify(p.receipt));
      setCheckpoint(p.checkpoint);
    }).catch(() => undefined);
  }, []);

  async function verify() {
    try {
      if (!packet.trim() || !checkpoint.trim()) throw new Error("Paste a receipt and the checkpoint you pinned separately.");
      const device = await loadOrCreateHybridDevice();
      const ok = verifySignalReceipt(device.public, JSON.parse(packet), checkpoint);
      setResult(ok ? "Receipt verified against the pinned checkpoint." : "Receipt did not match the checkpoint.");
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  return (
    <Screen>
      <Title eyebrow="Review">Signed receipts</Title>
      <P>Delivery, opening and export are different events. Verify a receipt against a checkpoint you pinned separately.</P>
      <P>An exported copy cannot be recalled.</P>
      {error ? <Notice tone="danger">{error}</Notice> : null}
      {result ? <P>{result}</P> : null}
      <Field label="Checkpoint" value={checkpoint} onChangeText={setCheckpoint} />
      <Field label="Receipt" value={packet} onChangeText={setPacket} />
      <Button title="Verify receipt" tone="primary" onPress={() => void verify()} />
    </Screen>
  );
}
