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
    <div className="workspace-split">
      <Stage label="QR scanner" title="Scan a Sealed code.">
        Point your camera at a share, pairing or device code. You can also paste the link.
      </Stage>
      <div className="workspace-panel">
        <PageTitle eyebrow="Receive">Scan a QR code</PageTitle>
        <Scanner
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
        </div>
      </div>
    </div>
  );
}
