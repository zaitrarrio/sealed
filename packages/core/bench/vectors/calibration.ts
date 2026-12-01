import { RAMP_PATCH, calibrationLayout } from "../../src/facet/layout";
import { b64, print } from "./util";

const tier = Number(process.argv[2] ?? "1") as 1 | 2 | 3;
// Pinned to codec v1: the committed Rust parity vectors stay valid for the v1 Rust decoder (ADR-0025).
const cal = calibrationLayout(tier, 1);
print({ RAMP_PATCH, symbols: b64(cal.symbols), ramp: b64(cal.ramp), rampCenters: cal.rampCenters });
