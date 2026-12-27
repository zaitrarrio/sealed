/** Receive: scan any Sealed code (or paste it) and route to the screen that handles it. */
import { pickupLink } from "@sealed/core/signal/send-draft";
import { Link, useNavigate, useSearchParams } from "react-router";
import { Stage } from "../components/workspace";
import { Scanner } from "../components/Scanner";
import { PageTitle } from "../components/ui";
import { acceptedOrigins, codeOrigin } from "../lib/config";
import { friendlyCodeError, routeCode } from "../lib/routing";

export function ReceivePage() {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const claim = params.get("claim") === "1";
  return (
    <div className="workspace-split tx-receive">
      <Stage label="QR scanner" title={claim ? "Scan to receive" : "Scan a Sealed code."}>
        {claim ? "Point your camera at the sender’s file QR. You can also enter a pickup code. Compare safety digits with the sender before release." : <>
        A share lets you receive a file. Pairing and device codes open setup. Scanning a receiver’s key puts you on the sending side.
        </>}
      </Stage>
      <div className="workspace-panel">
        <PageTitle eyebrow="Receive">Scan a QR code</PageTitle>
        <Scanner
          label={claim ? "Scan the sender’s one-time QR" : "Scan a Sealed code or paste the link below"}
          pasteLabel={claim ? "Enter pickup code or one-time link" : undefined}
          allowManual={claim}
          onCode={(text) => {
            try {
              const { path } = routeCode(claim ? pickupLink(text, codeOrigin(), acceptedOrigins()) : text, acceptedOrigins());
              navigate(path);
              return null;
            } catch (e) {
              return friendlyCodeError(e);
            }
          }}
        />
        <div className="row">
          {!claim && <Link to="/offline/receive" className="btn ghost">
            Show my receiver code
          </Link>}
          <Link to="/" className="btn ghost">Stop scanning</Link>
        </div>
      </div>
    </div>
  );
}
