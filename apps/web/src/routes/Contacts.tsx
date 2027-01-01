import { useActivity } from "../lib/activity";
/** Pinned contacts with presence and notice of changes to verified devices. */
import { activeDevices } from "@sealed/core";
import { useEffect, useMemo, useState } from "react";
import { Link, useLocation } from "react-router";
import { DirectoryAvatar, Fingerprint } from "../components/directory";
import { Notice, Spinner, errorMessage } from "../components/ui";
import { cachedChain, getContact, listContacts, removeContact, replaceContact, type ContactRecord } from "../lib/contacts-store";
import { watchContacts } from "../lib/inbox";
import { ContactBlocked, refreshContact } from "../lib/paired";
import { useSession } from "../lib/session";
import { DirectoryNav, NewDirectory } from "./directory-nav";

export function ContactsPage() {
  const s = useSession();
  const location = useLocation();
  const person = new URLSearchParams(location.search).get("person");
  const [query, search] = useState("");
  const { history } = useActivity();
  const paired = (location.state as { paired?: string } | null)?.paired;
  const [contacts, setContacts] = useState<ContactRecord[] | null>(null);
  const [online, setOnline] = useState<Map<string, number>>(new Map());
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<"all" | "online" | "attention">("all");
  const [remove, setRemove] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!s.profile.fingerprint) return;
    let stale = false;
    const load = async () => {
      const list = await listContacts();
      if (stale) return;
      setContacts(list);
      void watchContacts();
      for (const c of list) {
        if (c.blocked) continue;
        void refreshContact(c)
          .then(({ record }) => {
            if (!stale) setContacts(prev => prev?.map(p => p.id === record.id ? record : p) ?? prev);
          })
          .catch(async (e: unknown) => {
            if (e instanceof ContactBlocked) {
              const next = await listContacts();
              if (!stale) setContacts(next);
            }
          });
      }
    };
    void load().catch((e: unknown) => setError(errorMessage(e)));
    return () => { stale = true; };
  }, [s.presence, s.profile.fingerprint]);

  useEffect(() => {
    const p = s.presence;
    setOnline(new Map(p?.online));
    return p?.on((f) => {
      if (f.type === "presence") setOnline(new Map(p.online));
    });
  }, [s.presence]);

  const rows = useMemo(() => (contacts ?? []).map(c => {
    const chain = cachedChain(c);
    const devices = chain ? activeDevices(chain) : [];
    const blocked = !!c.blocked || !devices.length;
    return { c, devices, blocked, attention: blocked || !!c.notice, count: online.get(c.id) ?? 0 };
  }), [contacts, online]);

  if (!s.profile.fingerprint) return <NewDirectory />;
  const present = rows.filter(r => r.count > 0);
  const attention = rows.filter(r => r.attention);
  const visible = (filter === "all" ? rows : filter === "online" ? present : attention)
    .filter(({ c, devices }) => [c.displayName, c.id, ...devices.map(d => d.label)].some(value =>
      value.toLowerCase().includes(query.trim().toLowerCase())))
    .sort((a, b) => Number(b.c.id === person) - Number(a.c.id === person));

  async function update(c: ContactRecord, action: "dismiss" | "remove") {
    setBusy(true); setError(null);
    try {
      if (action === "remove") {
        await removeContact(c.id);
        setRemove("");
        void watchContacts();
      } else {
        // Do not restore a stale pin or clear a new warning from a background refresh.
        const latest = await getContact(c.id);
        if (latest && latest.notice === c.notice) {
          const { notice: _n, ...rest } = latest;
          await replaceContact(latest, rest);
        }
      }
      setContacts(await listContacts());
    } catch (e) { setError(errorMessage(e)); }
    finally { setBusy(false); }
  }
  return <div className="directory">
    <DirectoryNav />
    {paired && <Notice tone="ok">Paired with {paired}.</Notice>}
    {error && <Notice tone="danger">{error}</Notice>}
    <div className="dir-pair">
      <section className="dir-card">
        <div className="dir-label">This identity · {s.profile.label}</div>
        <h2>My fingerprint</h2>
        <Fingerprint value={s.profile.fingerprint} />
        <div className="dir-actions">
          <Link to="/pair" className="btn primary" data-testid="pair-new">Pair with someone</Link>
          <Link to="/invite" className="btn">Share invitation</Link>
          <Link to="/devices/add" className="btn">Add my device</Link>
        </div>
      </section>
      <section className="dir-card">
        <div className="dir-label">People · This browser</div>
        <h2>{rows.length ? present.length + " of " + rows.length + " online" : "Pair in person"}</h2>
        <p>Exchange QR codes and compare the digits together. Once paired, you can call or send files without scanning again.</p>
        {!!attention.length && <button className="dir-link" onClick={() => {
          setRemove(""); setFilter("attention");
        }}>Review changes ({attention.length})</button>}
      </section>
    </div>
    <section className="dir-list">
      <div className="dir-bar">
        <h2>Paired contacts</h2>
        <input className="signal-search" type="search" aria-label="Search contacts" placeholder="Name, device or fingerprint" value={query} onChange={e => search(e.target.value)} />
        <div className="dir-tabs" role="group" aria-label="Filter contacts">
          {([["all", "All", rows.length], ["online", "Online", present.length], ["attention", "Changes", attention.length]] as const)
            .map(([key, label, count]) => <button type="button" key={key} aria-pressed={filter === key}
              onClick={() => { setFilter(key); setRemove(""); }}>{label} ({count})</button>)}
        </div>
      </div>
      {!contacts ? <Spinner label="Loading contacts…" /> : !visible.length ?
        <p className="dir-empty">{!rows.length ? "No contacts yet. Pair with someone to get started." : "No contacts match this filter."}</p> :
        <ul aria-label="Contacts">
          {visible.map(({ c, devices, count, blocked, attention }) => <li className="dir-item" key={c.id} data-testid="contact-row">
            <DirectoryAvatar name={c.displayName} warning={attention} />
            <div className="dir-info">
              <div className="dir-actions">
                <strong>{c.displayName}</strong>
                {blocked ? <span className="dir-tag caution">Blocked</span> :
                  count > 0 && <span className="dir-tag">{count} online</span>}
              </div>
              <small>{devices.length} {devices.length === 1 ? "device" : "devices"} · Paired {new Date(c.pairedAt * 1000).toLocaleDateString()}</small>
              {blocked && <p className="dir-warning">{c.blocked ? "Identity changed unexpectedly. Pair again in person." :
                "No verified active device. Check their devices before pairing again."}</p>}
              {c.notice && <div className="dir-warning">{c.notice}{" "}
                <button type="button" className="dir-link" disabled={busy} onClick={() => update(c, "dismiss")}>Dismiss</button>
              </div>}
              <details open={person === c.id}><summary>Fingerprint, devices & activity</summary>
                {history.filter(event => event.peer === c.id).slice(0, 5).map(event =>
                  <small key={event.direction + event.id}>{new Date(event.at).toLocaleString()} · {event.direction} · {event.status}</small>)}
                <Fingerprint value={c.id} />
                {devices.map(d => <small key={d.addedSeq}>{d.label}</small>)}
              </details>
            </div>
            {remove === c.id ? <div className="dir-confirm">
              <p>Remove {c.displayName} from this browser? You’ll need to pair again.</p>
              <div className="dir-actions">
                <button type="button" className="btn danger" disabled={busy} onClick={() => update(c, "remove")}>Confirm removal</button>
                <button type="button" className="dir-link" disabled={busy} onClick={() => setRemove("")}>Cancel</button>
              </div>
            </div> : <div className="dir-actions">
              {blocked ? <Link to="/pair" className="btn">Pair again</Link> : <>
                <Link to={`/contacts/${c.id}/send`} className="btn" data-testid="send-to-contact">Send files</Link>
                <Link to={`/contacts/${c.id}/call`} className="dir-link">Call</Link>
              </>}
              <button type="button" className="dir-link dir-danger" disabled={busy} onClick={() => setRemove(c.id)}>Remove</button>
            </div>}
          </li>)}
        </ul>}
    </section>
  </div>;
}
