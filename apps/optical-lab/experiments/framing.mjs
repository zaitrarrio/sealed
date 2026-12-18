// After node build.mjs, with @napi-rs/canvas installed, run node experiments/framing.mjs.
// Render one centered, front-facing exposure per case. Reacquire from scratch
// to distinguish missing landmarks from readable geometry with unreadable data.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { drawMarkers, locate } from "../public/mono-geometry.js";
import { paint, read } from "../public/tiles.js";
import { encode, decode, probeBytes, MAX_WIRE, PROFILES } from "../public/protocol.js";

const require = createRequire(import.meta.url);
const { createCanvas } = require("@napi-rs/canvas");
const displayPx = 1838, width = 1080, height = 1920, run = 1;
const display = createCanvas(displayPx, displayPx);
const ctx = display.getContext("2d");
const sensor = createCanvas(width, height).getContext("2d");
ctx.fillStyle = "white";
ctx.fillRect(0, 0, displayPx, displayPx);
drawMarkers(ctx, displayPx);

const rows = [];
for (const grid of [2, 6, 8, 12, 16, 20, 24]) {
  const profile = PROFILES.find(p => p.bits === 1 && p.grid === grid);
  const payloads = Array.from({length:grid ** 2}, (_, id) => probeBytes(run, id));
  paint(ctx, displayPx, profile, payloads.map((bytes, id) => encode(run, id, MAX_WIRE, bytes)));
  for (const projectedPx of [1400, 1130, 1000, 900, 760, 540]) {
    sensor.fillStyle = "#1e2328";
    sensor.fillRect(0, 0, width, height);
    sensor.drawImage(display, (width-projectedPx)/2 + 0.5, (height-projectedPx)/2 + 0.5,
      projectedPx, projectedPx);
    const {data} = sensor.getImageData(0, 0, width, height);
    const H = locate(data, width, height);
    const recovered = new Set();
    for (const tile of H ? read(data, width, height, H, profile) : []) {
      const packet = decode(tile, run);
      if (!packet) continue;
      assert.equal(packet.totalLength, MAX_WIRE);
      assert.deepEqual(packet.payload, payloads[packet.id]);
      recovered.add(packet.id);
    }
    rows.push({projectedPx, grid, locked:!!H, recovered:recovered.size, slots:payloads.length});
  }
}

console.log(JSON.stringify({
  experiment:"Synthetic portrait framing with a half-pixel offset. No physical camera or glare.",
  engine:process.version, canvas:require("@napi-rs/canvas/package.json").version,
  displayPx, width, height, rows,
}, null, 2));
const cropped = rows.filter(r => r.projectedPx > width);
assert.equal(cropped.length, 14);
assert.ok(cropped.every(r => !r.locked && !r.recovered), "Cropped target unexpectedly locked");
const reference = rows.find(r => r.projectedPx === 760 && r.grid === 8);
assert.ok(reference.locked && reference.recovered === 64, "Expected all 64 binary packets");
