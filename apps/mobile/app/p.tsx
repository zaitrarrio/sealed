/**
 * Pairing ceremony (spec §3.5, §6.3.3, ADR-0006). Each side shows its pairing code and scans the other's. The
 * scanned identity's chain is fetched and verified against the fingerprint and head in the code; both screens
 * then show the pairing check code, and each user confirms on their own device before the contact is saved.
 *
 * Reached from Contacts, or from a phone camera that scanned a pairing code (the code arrives via `?ref=`).
 */
import { contactFromPeer, createBoundPairingOffer, ctEqual, pairingCheckCode, verifyScannedPairingCode, type PairingOffer, type ScannedPeer } from "@sealed/core";
import { router, useLocalSearchParams } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { View } from "react-native";
import { PairingCode } from "../src/components/pairing-code";
import { Scanner } from "../src/components/Scanner";
import { peekCode, takeCode } from "../src/lib/code-stash";
import { acceptedOrigins, codeOrigin } from "../src/lib/config";
import { getContact, recordFromContact, saveContact } from "../src/lib/contacts-store";
import { loadOrCreateHybridDevice } from "../src/lib/hybrid-store";
import { watchContacts } from "../src/lib/inbox";
import { expectCode, friendlyCodeError } from "../src/lib/routing";
import { kvDelete, kvGet, kvSet } from "../src/lib/storage";
import { session, useSession } from "../src/lib/session";
import { B, Button, Card, CheckCode, Disclosure, Field, Notice, P, Row, Screen, Segmented, Spinner, Title, errorMessage } from "../src/ui/kit";

export default function Pair() {
  const s = useSession();
  const { ref } = useLocalSearchParams<{ ref?: string }>();
  const [offer, setOffer] = useState<PairingOffer | null>(null);
  const [peer, setPeer] = useState<ScannedPeer | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [saving, setSaving] = useState(false);
  const [checking, setChecking] = useState(false);
  const [view, setView] = useState<"show" | "scan">("show");
  const consumed = useRef<string | undefined>(undefined);
  const pendingKey = "pending-pairing-code";

  useEffect(() => {
    if (s.profile.fingerprint) return;
    let disposed = false;
    void (async () => {
      const landing = peekCode(ref);
      if (landing && ref) {
        await kvSet(pendingKey, { code: landing, ref, expiresAt: Date.now() + 600_000 });
        takeCode(ref);
      }
      if (!disposed) router.replace({ pathname: "/welcome", params: { afterSetup: "/p", pairRef: ref } });
    })().catch((e) => setError(errorMessage(e)));
    return () => { disposed = true; };
  }, [s.profile.fingerprint, ref]);

  const creatingOffer = useRef(false);
  useEffect(() => {
    if (!s.chain || !s.keys || offer || creatingOffer.current) return;
    const signing = s.keys.signing;
    creatingOffer.current = true;
    const fallback = s.chain;
    void session
      .refreshOwnChain()
      .catch(() => fallback)
      .then(async (chain) => setOffer(await createBoundPairingOffer(codeOrigin(), chain, s.profile.label, (await loadOrCreateHybridDevice()).public.id, signing)))
      .catch((e) => setError(errorMessage(e)))
      .finally(() => {
        creatingOffer.current = false;
      });
  }, [s.chain, s.keys, s.profile.label, offer]);

  const accept = async (text: string): Promise<string | null> => {
    let code;
    try {
      code = expectCode(text, "pair", acceptedOrigins());
    } catch (e) {
      return friendlyCodeError(e);
    }
    if (s.chain && ctEqual(code.fingerprint, s.chain.fingerprint)) return "That is your own pairing code. Scan the other person's code.";
    setChecking(true);
    try {
      const p = await verifyScannedPairingCode(s.client, code);
      setPeer(p);
      setName(p.label);
      return null;
    } catch (e) {
      return `This pairing code could not be verified: ${errorMessage(e)}`;
    } finally {
      setChecking(false);
    }
  };

  useEffect(() => {
    if (!s.chain || peer || !ref || consumed.current === ref) return;
    let disposed = false;
    void (async () => {
      const pending = await kvGet<{ ref: string; code: string; expiresAt: number }>(pendingKey);
      if (disposed) return;
      consumed.current = ref;
      const code = takeCode(ref) ?? (pending?.ref === ref && pending.expiresAt > Date.now() ? pending.code : null);
      if (pending && (pending.ref === ref || !(pending.expiresAt > Date.now()))) await kvDelete(pendingKey);
      if (!code) throw new Error("This pairing code expired. Scan their screen again.");
      const issue = await accept(code);
      if (issue && !disposed) setError(issue);
    })().catch((e) => { if (!disposed) setError(errorMessage(e)); });
    return () => { disposed = true; };
  }, [s.chain, ref, peer]);

  if (!s.profile.fingerprint) return <Screen>{error ? <Notice tone="danger">{error}</Notice> : <Spinner label="Continuing to setup…" />}</Screen>;
  if (!s.chain) {
    return (
      <Screen>
        <Spinner label="Loading your identity…" />
      </Screen>
    );
  }

  const sas = offer && peer ? pairingCheckCode(offer.nonce, s.chain, peer) : null;

  return (
    <Screen>
      <Title eyebrow="Pair">Pair with someone in person</Title>
      <P>Show each other your codes and scan them. After pairing you can send files to each other from anywhere. For remote pairing, share an invitation instead.</P>
      {error ? <Notice tone="danger">{error}</Notice> : null}
      {!peer ? (
        <View style={{ gap: 12 }}>
          <Segmented
            label="Pairing step"
            value={view}
            onChange={setView}
            options={[
              ["show", "My code"],
              ["scan", "Scan theirs"],
            ]}
          />
          {view === "show" ? (
            offer ? (
              <View style={{ gap: 12 }}>
                <PairingCode text={offer.code} label="Your pairing code" testID="pairing-code" />
                <P tone="subtle">Let them scan this, then scan theirs.</P>
              </View>
            ) : (
              <Spinner label="Preparing your code…" />
            )
          ) : (
            <Scanner label="Scan their pairing code" onCode={accept} />
          )}
          {checking ? <Spinner label="Verifying their identity…" /> : null}
        </View>
      ) : null}
      {peer && sas && offer ? (
        <>
          <Card>
            <P tone="default">
              Verified <B>{peer.label}</B>'s identity ({[...peer.chain.devices.values()].filter((d) => d.revokedSeq === undefined).length} active devices).
            </P>
            <CheckCode value={sas} label="Pairing check code" testID="pair-sas" />
            <P>Compare with their screen. Both of you must see the same six digits. If they differ, stop: someone is in the middle.</P>
            <P>Make sure they have scanned your code too, so they can confirm on their side.</P>
            <Disclosure title="Show my code again">
              <PairingCode text={offer.code} label="Your pairing code" size={180} />
            </Disclosure>
          </Card>
          <Field label="Save as" value={name} maxLength={60} onChangeText={setName} testID="contact-name" />
          <Row>
            <Button
              title="The codes match — save contact"
              tone="primary"
              busy={saving}
              disabled={!name.trim()}
              testID="confirm-pair"
              onPress={() => {
                setSaving(true);
                setError(null);
                void (async () => {
                  try {
                    const contact = contactFromPeer(peer, name.trim());
                    // Cache exactly the links that were verified against the scanned code, not a second fetch.
                    const links = peer.links;
                    const existing = await getContact(recordFromContact(contact, links).id);
                    await saveContact({ ...recordFromContact(contact, links), hybridDeviceId: peer.hybridDeviceId, ...(existing ? { pairedAt: existing.pairedAt } : {}) });
                    await watchContacts();
                    router.replace({ pathname: "/contacts", params: { paired: name.trim() } });
                  } catch (e) {
                    setError(errorMessage(e));
                  } finally {
                    setSaving(false);
                  }
                })();
              }}
            />
            <Button
              title="They do not match"
              tone="ghost"
              onPress={() => {
                setPeer(null);
                setOffer(null);
              }}
            />
          </Row>
        </>
      ) : null}
    </Screen>
  );
}
