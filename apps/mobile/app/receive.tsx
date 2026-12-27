/** Receive: scan any Sealed code (or paste it) and route to the screen that handles it. */
import { pickupLink } from "@sealed/core/signal/send-draft";
import { router, useLocalSearchParams } from "expo-router";
import { Scanner } from "../src/components/Scanner";
import { inAppRouteFor } from "../src/lib/code-stash";
import { acceptedOrigins, codeOrigin } from "../src/lib/config";
import { friendlyCodeError } from "../src/lib/routing";
import { Button, Row, Screen, Title } from "../src/ui/kit";

export default function Receive() {
  const claim = useLocalSearchParams<{claim?: string}>().claim === "1";
  return (
    <Screen>
      <Title eyebrow="Receive">Scan the code on their screen</Title>
      <Scanner
        label={claim ? "Scan the sender’s one-time QR" : undefined}
        pasteLabel={claim ? "Enter pickup code or one-time link" : undefined}
        onCode={(text) => {
          try {
            router.replace(inAppRouteFor(claim ? pickupLink(text, codeOrigin(), acceptedOrigins()) : text, acceptedOrigins()) as never);
            return null;
          } catch (e) {
            return friendlyCodeError(e);
          }
        }}
      />
      {!claim && <Row>
        <Button title="Only this phone" tone="ghost" onPress={() => router.push("/offline/receive")} />
      </Row>}
    </Screen>
  );
}
