/** Durable invitation resume. Pairing never grants vault access. Pickup codes only request access. */
import { parseInvitationLink } from "@sealed/core";
import { useEffect, useState } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router";
import { QrCode } from "../components/QrCode";
import { Notice, PageTitle, errorMessage } from "../components/ui";
import { kvGet, kvSet } from "../lib/idb";
import { listInvitations, makeOutgoingInvitation, registerDiscoverableAddress, saveInvitation } from "../lib/hybrid-store";
import { useSession } from "../lib/session";

const PENDING = "signal-pending-invite";

export function InvitePage() {
  const s = useSession();
  const { invitationId } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const [note, setNote] = useState("");
  const [address, setAddress] = useState("");
  const [link, setLink] = useState("");
  const [pending, setPending] = useState<{ id: string; secret: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [inbox, setInbox] = useState<Awaited<ReturnType<typeof listInvitations>>>([]);

  useEffect(() => {
    const secret = location.hash.replace(/^#/, "");
    if (invitationId && secret) {
      const item = { id: invitationId, secret };
      setPending(item);
      void kvSet(PENDING, item);
    } else {
      void kvGet<{ id: string; secret: string }>(PENDING).then((v) => v && setPending(v));
    }
    void listInvitations().then(setInbox);
    if (s.profile.fingerprint) {
      void s.client.invitationInbox().then(async (r) => {
        const remote = r as { invitations?: { id: string; toAddress: string | null; state?: string }[] };
        const local = await listInvitations();
        for (const item of remote.invitations ?? []) {
          if (local.some((i) => i.id === item.id)) continue;
          await saveInvitation({
            id: item.id,
            record: item as never,
            secret: "",
            link: `/i/${item.id}`,
            direction: "in",
          });
        }
        setInbox(await listInvitations());
      }).catch(() => undefined);
    }
  }, [invitationId, location.hash, s.client, s.profile.fingerprint]);

  async function create() {
    try {
      if (!s.profile.fingerprint) {
        navigate("/welcome", { state: { afterSetup: "/invite" } });
        return;
      }
      await registerDiscoverableAddress(s.client, address);
      const item = await makeOutgoingInvitation(address, note);
      await s.client.createInvitation(item.record);
      setLink(item.link);
      setInbox(await listInvitations());
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  async function accept() {
    if (!pending) return;
    try {
      if (!s.profile.fingerprint) {
        await kvSet(PENDING, pending);
        navigate("/welcome", { state: { afterSetup: `/i/${pending.id}` } });
        return;
      }
      await s.client.actOnInvitation(pending.id, "accept", pending.secret);
      await saveInvitation({
        id: pending.id,
        record: { id: pending.id } as never,
        secret: pending.secret,
        link: `${location.pathname}#${pending.secret}`,
        direction: "in",
      });
      navigate("/pair");
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  return (
    <div className="stack-lg">
      <PageTitle eyebrow="Invitation">{pending ? "Resume this invitation" : "Invite someone"}</PageTitle>
      <p>A single-use link asks to pair. It does not open a vault or release a file.</p>
      {error && <Notice tone="danger">{error}</Notice>}
      {pending ? (
        <>
          <p>Invitation {pending.id} is waiting on this device. After you accept, both sides verify in person. Pairing never grants vault access.</p>
          <button className="btn primary" type="button" onClick={() => void accept()}>Accept and verify in person</button>
          <button className="btn" type="button" onClick={() => pending && void s.client.actOnInvitation(pending.id, "decline", pending.secret)}>Decline</button>
        </>
      ) : (
        <form className="stack" onSubmit={(e) => { e.preventDefault(); void create(); }}>
          <label className="field">Exact address<input value={address} onChange={(e) => setAddress(e.target.value)} placeholder="@ada_lovelace" /></label>
          <label className="field">Private note<textarea value={note} onChange={(e) => setNote(e.target.value)} maxLength={180} /></label>
          <button className="btn primary" type="submit">Create invitation</button>
        </form>
      )}
      {link && (
        <div className="stack">
          <QrCode text={link} label="Invitation QR" testId="invitation-qr" />
          <p><a href={link}>{link}</a></p>
          <button className="btn" type="button" onClick={() => {
            const id = link.split("/i/")[1]?.split("#")[0];
            if (id) void s.client.actOnInvitation(id, "cancel").then(() => setLink(""));
          }}>Cancel invitation</button>
          <p className="subtle">After they accept, meet and complete pairing so both sides verify. The invitation itself does not pair you.</p>
        </div>
      )}
      <h2>Pending</h2>
      <ul>
        {inbox.map((i) => (
          <li key={i.id}><Link to={`/i/${i.id}#${i.secret}`}>{i.record.toAddress ?? i.id} · {i.record.state ?? "pending"}</Link></li>
        ))}
      </ul>
    </div>
  );
}

export { parseInvitationLink };
