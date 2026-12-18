import test from "node:test";
import assert from "node:assert/strict";
import { chooseBinary, FastStart } from "../public/fast.js";
import { PROFILES } from "../public/protocol.js";

test("recent camera cadence selects a readable 30fps binary start after an extended wait", () => {
  const fast = new FastStart(1800);
  assert.equal(fast.observe({ms:13000,seen:130,locked:0,unique:0,span:0}),"wait");
  for (let i=1;i<=4;i++) {
    const n = Math.max(0,i-2);
    const action = fast.observe({ms:13000+i*250,seen:130+Math.floor(i*7.5),locked:n*7,unique:n*4,span:n?900:0});
    assert.equal(action,n===2?"send":"wait");
  }
  assert.equal(fast.searches[0].cameraFps,30);
  assert.equal(fast.searches[0].firstPacketMs,13750);
  assert.deepEqual(fast.adaptive.order,[19,12,2,1,0]);
  assert.ok(fast.adaptive.eligible.every(i=>PROFILES[i].bits === 1 && PROFILES[i].grid<=12));
});

test("fast respects both screen and camera, keeps the fallback and never starts on lock alone", () => {
  assert.equal(chooseBinary(1800,610,24).current,19);
  assert.equal(chooseBinary(1800,620,20).current,12);
  assert.equal(chooseBinary(1800,550,30).current,2);
  assert.equal(chooseBinary(1800,350,30).current,1);
  assert.equal(chooseBinary(150,900,30).current,0);
  const fast = new FastStart(1800);
  assert.equal(fast.observe({ms:30000,seen:900,locked:900,span:900,unique:0}),"timeout");
  assert.equal(fast.adaptive,undefined);
});

test("on lost data at 30 fps, drop cadence before sacrificing density", () => {
  const a = chooseBinary(1800,900,30);
  assert.equal(a.current,19);
  assert.ok(a.observe({ms:1000,locked:30,unique:0}));
  assert.equal(a.current,12);
  assert.ok(a.observe({ms:500,locked:15,unique:0}));
  assert.equal(a.current,2);
});
