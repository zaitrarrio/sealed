/** Resume a durable invitation after install or onboarding. */
import { toB64url } from "@sealed/core";
import { router, useLocalSearchParams } from "expo-router";
import { useEffect, useState } from "react";
import { takeCode } from "../../src/lib/code-stash";
import { kvGet, kvSet } from "../../src/lib/storage";
import { useSession } from "../../src/lib/session";
import { Button, Notice, P, Screen, Title } from "../../src/ui/kit";

const PENDING = "signal-pending-invite";

export default function InviteResume() {
  const s = useSession();
  const { invitationId, ref } = useLocalSearchParams<{ invitationId: string; ref?: string }>();
  const [secret, setSecret] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const code = takeCode(ref);
    void (async () => {
      if (code) {
        const hash = code.split("#")[1] ?? "";
        const pending = { id: invitationId, secret: hash };
        await kvSet(PENDING, pending);
        setSecret(hash);
        return;
      }
      const pending = await kvGet<{ id: string; secret: string }>(PENDING);
      if (pending?.id === invitationId) setSecret(pending.secret);
    })();
  }, [invitationId, ref]);

  async function accept() {
    try {
      if (!s.profile.fingerprint) {
        router.push("/welcome");
        return;
      }
      if (!secret) throw new Error("invitation secret missing");
      await s.client.actOnInvitation(invitationId, "accept", secret);
      router.push("/p");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  return (
    <Screen>
      <Title eyebrow="Invitation">Resume this invitation</Title>
      <P>Invitation {invitationId} is waiting on this phone. Pairing never grants vault access.</P>
      {error ? <Notice tone="danger">{error}</Notice> : null}
      <Button title="Accept and verify in person" tone="primary" onPress={() => void accept()} />
      <Button title="Decline" onPress={() => secret && void s.client.actOnInvitation(invitationId, "decline", secret)} />
    </Screen>
  );
}

void toB64url;
