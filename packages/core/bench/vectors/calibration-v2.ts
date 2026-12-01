import { RAMP_PATCH, calibrationLayout } from "../../src/facet/layout";
import { b64, print } from "./util";

const tier = Number(process.argv[2] ?? "1") as 1 | 2 | 3;
// Codec v2 (ADR-0025): the Rust parity vectors for the v2 layouts, grids 120/152 with mid-edge lock anchors.
const cal = calibrationLayout(tier, 2);
print({ RAMP_PATCH, symbols: b64(cal.symbols), ramp: b64(cal.ramp), rampCenters: cal.rampCenters });
