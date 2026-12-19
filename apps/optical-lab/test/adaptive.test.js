import test from "node:test";
import assert from "node:assert/strict";
import { Sweep } from "../public/control.js";
import { Adaptive, quickStart } from "../public/adaptive.js";
import { PAYLOAD, PROFILES } from "../public/protocol.js";

// Use cumulative counts within an epoch, resetting exactly as the camera does.
function drive(rows, eligible) {
  const ranked = rows.map(([profile, speed]) => ({profile, score: speed * PAYLOAD}));
  const controller = new Adaptive(ranked, eligible);
  let ms = 0, unique = 0, locked = 0;
  return function tick(n, dt = 1000, lock = true) {
    if (lock) locked++;
    ms += dt;
    unique += n;
    const old = controller.current;
    const changed = controller.observe({ms, unique, locked});
    assert.equal(changed, old !== controller.current);
    if (changed) ms = unique = locked = 0;
    return controller.current;
  };
}

test("loss of pose needs two windows, locked blackout falls faster, recovery skips intermediate modes", () => {
  const tick = drive([[10, 9000], [9, 7000], [8, 3200], [7, 1900]]);
  assert.equal(tick(0, 1000, false), 10);
  assert.equal(tick(8600), 10);
  assert.equal(tick(0), 9);
  assert.equal(tick(0, 250), 9);
  assert.equal(tick(0, 250), 8);
  assert.equal(tick(1, 500), 7);
  for (let i=0; i<3; i++) assert.equal(tick(1800), 7);
  assert.equal(tick(1800), 10);
  assert.equal(tick(8200), 10);
  assert.equal(tick(8550), 10);
  assert.equal(tick(8600), 10);
});

test("glare relative to measured performance triggers fallback above the old nominal floor", () => {
  const tick = drive([[10, 9000], [9, 7000]]);
  assert.equal(tick(3000), 10);
  assert.equal(tick(8000), 10); // no change on a transient dip
  assert.equal(tick(3000), 10);
  assert.equal(tick(3200), 9);
  for (let i=0; i<3; i++) assert.equal(tick(4400), 9);
  assert.equal(tick(4400), 10);
  assert.equal(tick(3000), 9);
});

test("failed initial profiles can recover but only within the eligible set", () => {
  const tick = drive([[7, 1900]], [0, 7, 9]);
  for (let i=0; i<5; i++) assert.equal(tick(1800), 7);
  assert.equal(tick(1800), 9); // skip profile 8
  for (let i=0; i<20; i++) assert.equal(tick(6700), 9);
});

test("a fast first reading followed by a stall rolls back, then backs off", () => {
  const tick = drive([[7, 1300]], [7, 8]);
  for (let i=0; i<5; i++) assert.equal(tick(1200), 7);
  assert.equal(tick(1200), 8);
  assert.equal(tick(3400), 8);
  assert.equal(tick(0, 500), 7);
  for (let i=0; i<8; i++) assert.equal(tick(1200), 7);
  assert.equal(tick(1200), 8);
  assert.equal(tick(1300), 8);
  assert.equal(tick(1280), 7); // below the 10% margin
});

test("slowest mode can still probe for recovery after a long weak period", () => {
  const tick = drive([[0, 24]], [0, 1]);
  for (let i=0; i<6; i++) assert.equal(tick(0), 0);
  for (let i=0; i<5; i++) assert.equal(tick(7), 0);
  assert.equal(tick(7), 1);
});

test("quick start ignores color and rolls down the binary ladder under glare", () => {
  const a = quickStart(new Sweep(2000).eligible);
  assert.deepEqual(a.order, [12, 2, 1, 0]);
  assert.ok(a.eligible.every(i => PROFILES[i].bits === 1));
  for (const i of [2, 1, 0]) {
    assert.ok(a.observe({ms:1000,unique:0,locked:20}));
    assert.equal(a.current, i);
  }
  assert.equal(quickStart(new Sweep(290).eligible).current, 1);
  assert.equal(quickStart(new Sweep(100).eligible).current, 0);
});

test("quick start uses file packets to test a speedup and back off on a failed trial", () => {
  const a = quickStart(new Sweep(1200).eligible);
  assert.equal(a.observe({ms:1000,unique:900,locked:24}),false);
  assert.equal(a.observe({ms:2000,unique:1800,locked:48}),true);
  assert.equal(a.current,19);
  assert.equal(a.observe({ms:500,unique:0,locked:10}),true);
  assert.equal(a.current,12);
});
