import { Link, NavLink } from "react-router";
import { PageTitle } from "../components/ui";

export function DirectoryNav() {
  return <div className="dir-bar">
    <PageTitle>Contacts &amp; devices</PageTitle>
    <div className="dir-tabs" role="navigation" aria-label="Directory">
      <NavLink to="/contacts">People</NavLink>
      <NavLink to="/devices">My devices</NavLink>
      <a href="/enterprise/devices">Workspace devices</a>
    </div>
  </div>;
}

export function NewDirectory({ personal }: { personal?: boolean }) {
  return <div className="directory">
    <DirectoryNav />
    <div className="dir-pair">
      <section className="dir-card">
        <div className="dir-label">Personal identity</div>
        <h2>{personal ? "Use Sealed on this browser" : "Pair with someone"}</h2>
        <p>{personal ? "Create an identity, join your existing devices or restore with a paper key." :
          "Set up your identity, exchange QR codes in person and compare the digits together."}</p>
        <div className="dir-actions">
          <Link to={personal ? "/welcome" : "/pair"} className="btn primary" data-testid={personal ? "setup-device" : "pair-new"}>
            {personal ? "Set up this browser" : "Pair with someone"}
          </Link>
          <Link to="/offline/receive" className="btn ghost">Just receive</Link>
        </div>
      </section>
      <section className="dir-card">
        <div className="dir-label">Workspace devices</div>
        <h2>Check a signed device card</h2>
        <p>Unlock your local workspace to exchange cards and review devices for restricted transfers.</p>
        <div className="dir-actions"><a className="btn" href="/enterprise/devices">Open workspace devices</a></div>
      </section>
    </div>
  </div>;
}
