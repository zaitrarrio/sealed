// Node 24, after node build.mjs. Requires @napi-rs/canvas.
// Run with node experiments/geometry.mjs. Only registration is timed.
// --mono makes the transmitted data and backdrop grayscale as well as the rings.
// One rendering per exposure is shared by both arms. Alternating their
// order balances cache effects. Tracker state is never reset between scenes.
import { createRequire } from "node:module";
import { drawMarkers, locate, createTracker } from "../public/mono-geometry.js";
import { encode, probeBytes, PAYLOAD } from "../public/protocol.js";
import { paint } from "../public/tiles.js";

const require = createRequire(import.meta.url);
const { createCanvas } = require("@napi-rs/canvas");
const w = 1280, h = 720, size = 960, seed = 70971;
const display = createCanvas(size, size), screen = display.getContext("2d");
const sensor = createCanvas(w, h).getContext("2d");
const mono = process.argv.includes("--mono");
const profile = { grid: 8, bits: mono ? 1 : 3 };
const criterionPx = 0.5;

// Reacquisition consists of four complete landmark losses. After each one
// the screen returns at a new roll and with one marker still washed out.
const sequence = [];
for (let i = 0; i < 32; i++) {
  sequence.push({ scene: "steady", roll: 0.10, dx: 0, dy: 0 });
}
for (let i = 0; i < 32; i++) {
  sequence.push({
    scene: "moving", roll: 0.10 + 0.025 * Math.sin(i / 6),
    dx: 3 * i, dy: 8 * Math.sin(i / 4),
  });
}
for (let k = 0; k < 4; k++) {
  for (let i = 0; i < 8; i++) {
    sequence.push({
      scene: "occlusion", roll: (k + 1) * Math.PI / 2 + 0.12,
      dx: 40 * (k - 1), dy: i, mirror: k % 2 === 1,
      blind: i < 2, reappears: i === 2, glare: true,
    });
  }
}

function render(pose, frame) {
  screen.fillStyle = "#fff";
  screen.fillRect(0, 0, size, size);
  if (!pose.blind) drawMarkers(screen, size);
  if (pose.glare) screen.fillRect(0, 0, 0.08 * size, 0.08 * size);
  const count = profile.grid ** 2;
  const words = Array.from({ length: count }, (_, j) => {
    const id = frame * count + j;
    return encode(seed, id, sequence.length * count * PAYLOAD, probeBytes(seed, id));
  });
  paint(screen, size, profile, words);

  sensor.fillStyle = mono ? "#313131" : "#2a3139";
  sensor.fillRect(0, 0, w, h);
  sensor.save();
  sensor.translate(w / 2 + pose.dx, h / 2 + pose.dy);
  sensor.rotate(pose.roll);
  sensor.scale(pose.mirror ? -530 : 530, 580);
  sensor.translate(-0.5, -0.5);
  const truth = sensor.getTransform();
  sensor.filter = "blur(0.9px)";
  sensor.drawImage(display, 0, 0, 1, 1);
  sensor.restore();
  return { rgba: sensor.getImageData(0, 0, w, h).data, truth };
}

// Ground truth comes from the renderer. Sample the corners, edges and
// interior of the data area. Reject spurious and nonfinite poses.
function errors(H, truth) {
  const distances = [];
  for (let i = 0; i <= 8; i++) for (let j = 0; j <= 8; j++) {
    const x = 0.08 + 0.105 * i, y = 0.08 + 0.105 * j;
    const z = H[6] * x + H[7] * y + 1;
    const u = (H[0] * x + H[1] * y + H[2]) / z;
    const v = (H[3] * x + H[4] * y + H[5]) / z;
    distances.push(Math.hypot(
      u - (truth.a * x + truth.c * y + truth.e),
      v - (truth.b * x + truth.d * y + truth.f),
    ));
  }
  return distances;
}

const warm = createTracker();
const init = render(sequence[0], 0);
for (let i = 0; i < 10; i++) {
  locate(init.rgba, w, h);
  warm(init.rgba, w, h);
}
const arms = [["cold", locate], ["tracked", createTracker()]];
const records = [];
for (const [index, pose] of sequence.entries()) {
  const { rgba, truth } = render(pose, index);
  for (const [arm, detect] of index % 2 ? arms.toReversed() : arms) {
    const start = performance.now();
    const H = detect(rgba, w, h);
    const ms = performance.now() - start;
    const px = H && !pose.blind ? errors(H, truth) : [];
    records.push({ ...pose, arm, ms, px, detected: !!H,
      valid: px.length > 0 && Math.max(...px) <= criterionPx });
  }
}

const round = x => Number(x.toFixed(4));
function stats(values) {
  if (!values.length) return null;
  values.sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  return {
    median: round((values[mid] + values[values.length - 1 - mid]) / 2),
    p95: round(values[Math.ceil(values.length * 0.95) - 1]),
    max: round(values.at(-1)),
  };
}
function summary(rows) {
  const visible = rows.filter(r => !r.blind);
  const valid = visible.filter(r => r.valid);
  const px = visible.flatMap(r => r.px);
  return {
    frames: rows.length, visible: visible.length, locks: valid.length,
    missed: visible.filter(r => !r.detected).length,
    inaccurate: visible.filter(r => r.detected && !r.valid).length,
    falseLocks: rows.filter(r => r.blind && r.detected).length,
    reacquiredImmediately: valid.filter(r => r.reappears).length,
    reprojectionPx: px.length ? {
      ...stats(px), rms: round(Math.sqrt(px.reduce((s, d) => s + d * d, 0) / px.length)),
    } : null,
    geometryMs: stats(rows.map(r => r.ms)),
  };
}
const results = {};
for (const scene of ["all", "steady", "moving", "occlusion"]) {
  results[scene] = {};
  for (const [arm] of arms) {
    results[scene][arm] = summary(records.filter(r => r.arm === arm && (scene === "all" || scene === r.scene)));
  }
}
const { cold, tracked } = results.all;
const medianSpeedup = cold.geometryMs.median / tracked.geometryMs.median;
const checks = {
  everyVisibleFrameWithinTolerance: tracked.locks === tracked.visible,
  noStalePose: tracked.falseLocks === 0,
  immediateReacquisition: tracked.reacquiredImmediately === sequence.filter(s => s.reappears).length,
  medianAtLeastTwiceAsFast: medianSpeedup >= 2,
};
console.log(JSON.stringify({
  experiment: "Per-frame registration versus persistent tracking",
  node: process.version, canvas: require("@napi-rs/canvas/package.json").version,
  synthetic: { width: w, height: h, seed, profile, pointsPerFrame: 81, tolerancePx: criterionPx },
  results, medianSpeedup: round(medianSpeedup), checks,
  pass: Object.values(checks).every(Boolean),
}, null, 2));
