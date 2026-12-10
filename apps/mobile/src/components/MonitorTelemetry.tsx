/**
 * Monitor record card (Phase 3b): renders one `MonitorTelemetry` record — the live numbers a paired
 * monitor sees over the back channel — in the Benchmark screen's style. The same card renders a
 * remote peer's telemetry once a monitor session is feeding it; the Benchmark film side feeds it its
 * own meter's record (`telemetryFromBenchmarkReport`) so the record is visible without a peer.
 */
import { describeQrStream, type MonitorTelemetry } from "@sealed/core";
import { Text, View } from "react-native";
import { Badge, Card, P, Progress, fonts } from "../ui/kit";

function modeLabel(t: MonitorTelemetry): string {
  const tier = t.tier === null ? "T?" : `T${t.tier}`;
  const mode = t.mode === "qr" ? "QR" : t.mode === "grid" ? "grid" : t.mode === "patch" ? "T4 patch" : "T5 learned";
  const decoder = t.decoder === null ? "platform detector" : t.decoder === "native" ? "native" : "JavaScript";
  return `${tier} · ${mode} · ${decoder}`;
}

function stageTone(stage: MonitorTelemetry["stage"]): "plain" | "ok" | "warn" | "bad" {
  switch (stage) {
    case "verified":
      return "ok";
    case "receiving":
    case "complete":
      return "plain";
    case "no-input":
    case "no-sealed-frames":
      return "warn";
    case "failed":
      return "bad";
  }
}

export function MonitorTelemetryCard({ tele, label }: { tele: MonitorTelemetry; label?: string }) {
  const kb = (n: number) => `${(n / 1024).toFixed(1)} KB/s`;
  return (
    <Card>
      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
        <P tone="default">{label ?? "Monitor record"}</P>
        <Badge tone={stageTone(tele.stage)}>{tele.locked ? `locked · ${tele.stage}` : tele.stage}</Badge>
      </View>
      <P tone="subtle" mono>
        {modeLabel(tele)} · {tele.fps.toFixed(1)}/s · {tele.decodeMs !== null ? `${tele.decodeMs} ms decode` : "no decode timing"}
      </P>
      <Progress fraction={tele.coverage} label={`${tele.symbolsOk}/${tele.symbolsNeeded || "?"} symbols · ${tele.framesOk}/${tele.framesTotal} frames`} />
      <Text style={{ fontFamily: fonts.mono, fontSize: 12, color: "#CFC4B8", lineHeight: 18 }}>
        {`goodput ${kb(tele.goodputBps)} · ${tele.role === "receiver" ? "filming" : "showing"} · ${new Date(tele.ts).toLocaleTimeString()}`}
        {tele.profile.qr ? `\nQR ${describeQrStream(tele.profile.qr)}` : ""}
        {tele.errors.map((e) => `\n! ${e}`).join("")}
        {tele.note ? `\n${tele.note}` : ""}
      </Text>
    </Card>
  );
}
