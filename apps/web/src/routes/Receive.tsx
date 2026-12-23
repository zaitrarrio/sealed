/** Receive: scan any Sealed code (or paste it) and route to the screen that handles it. */
import { Link, useNavigate } from "react-router";
import { Stage } from "../components/workspace";
import { Scanner } from "../components/Scanner";
import { PageTitle } from "../components/ui";
import { acceptedOrigins } from "../lib/config";
import { friendlyCodeError, routeCode } from "../lib/routing";

export function ReceivePage() {
  const navigate = useNavigate();
  return (
    <div className="workspace-split tx-receive">
      <Stage label="QR scanner" title="Scan a Sealed code.">
        A share lets you receive a file. Pairing and device codes open setup. Scanning a receiver’s key puts you on the sending side.
      </Stage>
      <div className="workspace-panel">
        <PageTitle eyebrow="Receive">Scan a QR code</PageTitle>
        <Scanner
          label="Scan a Sealed code or paste the link below"
          onCode={(text) => {
            try {
              const { path } = routeCode(text, acceptedOrigins());
              navigate(path);
              return null;
            } catch (e) {
              return friendlyCodeError(e);
            }
          }}
        />
        <div className="row">
          <Link to="/offline/receive" className="btn ghost">
            Show my receiver code
          </Link>
          <Link to="/" className="btn ghost">Stop scanning</Link>
        </div>
      </div>
    </div>
  );
}
