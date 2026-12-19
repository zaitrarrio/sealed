import test from "node:test";
import assert from "node:assert/strict";
import { GuidedSweep, projectedSide } from "../public/framing.js";
import { PROFILES } from "../public/protocol.js";

const mono = PROFILES.flatMap((p,i) => p.bits === 1 ? [i] : []);
const start = () => new GuidedSweep(1838,mono,true);
const stats = (ms, seen, locked, unique, span=760) => ({
  ms, seen, locked, unique, valid:unique, span, rings:0, washed:0, dropped:0, decodeUs:0,
});
const lock = a => {
  assert.equal(a.observe(stats(250,7,7,4),2),"wait");
  assert.equal(a.observe(stats(500,14,14,12),4),"probe");
};
test("late acquisition waits on robust tiles and scores only fresh probes", () => {
  const a = start();
  for (let n=1; n<=56; n++) {
    assert.equal(a.observe(stats(250*n,n*7,0,0,0),n*2),"wait");
    assert.equal(a.current,0);
  }
  assert.equal(a.history.length,0);
  assert.equal(a.observe(stats(14250,399,7,4),87),"wait");
  assert.equal(a.observe(stats(14500,406,14,12),89),"probe");
  assert.equal(a.searches[0].firstLockMs,14250);
  assert.equal(a.current,0);
  assert.equal(a.observe(stats(800,22,22,16),5),"probe");
  assert.equal(a.history[0].seen,22);
  assert.equal(a.history[0].lock,1);
  assert.equal(a.current,1);
  assert.ok(a.eligible.every(i=>PROFILES[i].bits===1 && PROFILES[i].grid<=12));
});

test("a burst with weak lock, duplicate IDs or lock alone cannot advance", () => {
  const a = start();
  assert.equal(a.observe(stats(1700,49,3,298),11),"wait");
  assert.equal(a.observe(stats(3450,90,32,298),21),"wait");
  assert.equal(a.observe(stats(3700,98,40,300),23),"wait");
  assert.equal(a.observe(stats(3950,106,48,300),24),"wait");
  assert.equal(a.observe(stats(30000,810,730,300),181),"timeout");
  assert.equal(a.current,0);
});

test("losing the target restarts framing, retaining interrupted diagnostics", () => {
  const a = start();
  lock(a);
  a.observe(stats(800,22,22,18),5);
  assert.equal(a.observe(stats(1700,49,0,0,0),21),"probe");
  assert.equal(a.current,0);
  assert.ok(a.gate);
  assert.equal(a.discarded[0].length,2);
  assert.equal(a.history.length,0);
  lock(a);
  assert.equal(a.observe(stats(1700,49,0,0,0),11),"probe");
  lock(a);
  assert.deepEqual(a.queue,[]);
  assert.equal(a.observe(stats(1700,49,0,0,0),11),"unstable");
});

test("unreadable dense mode while locked triggers confirmation of the easier modes", () => {
  const a = start();
  lock(a);
  a.observe(stats(800,22,22,16),5);
  a.observe(stats(800,22,22,122),10);
  assert.equal(a.current,2);
  assert.equal(a.observe(stats(1700,47,40,0),27),"probe");
  assert.equal(a.current,0);
  assert.equal(a.observe(stats(1100,30,30,22),7),"probe");
  assert.equal(a.current,1);
  assert.equal(a.observe(stats(1100,30,30,150),14),"send");
  assert.equal(a.ranked()[0].profile,1);
});

test("camera pitch uses the shortest projected edge regardless of rotation", () => {
  assert.equal(projectedSide(null),0);
  assert.equal(projectedSide([0,-760,920,812,0,300,0,0]),760);
  assert.equal(projectedSide([800,0,0,0,800,0,0,1]),400);
});

test("Auto compares both binary 8×8 cadences within the projected budget", () => {
  const a = start();
  lock(a);
  assert.deepEqual(a.queue.filter(i => PROFILES[i].grid === 8).map(i => PROFILES[i].fps),[20,30]);
});

function interruptComparison() {
  const a = new GuidedSweep(1800,PROFILES.map((_,i) => i),false);
  lock(a);
  // Distinct winners at 8×8, 10×10 and 6×6. All other modes are slower.
  const packets = new Map([[19,2000],[13,1600],[2,720],[1,192]]);
  while (a.current !== 14) {
    const n = packets.get(a.current) ?? 30;
    assert.equal(a.observe(stats(1700,50,50,n),50),"probe");
  }
  assert.equal(a.observe(stats(1700,50,0,0,0),50),"probe");
  assert.ok(a.gate);
  return a;
}

test("Compare all confirms the strongest two after multiple losses and uses fresh scores only", () => {
  const a = interruptComparison();
  lock(a);
  assert.deepEqual(a.searches.at(-1).retest,[19,13,0]);
  assert.equal(a.current,19);
  assert.equal(a.observe(stats(1700,50,0,0,0),50),"probe");
  lock(a);
  assert.equal(a.current,19);
  assert.deepEqual(a.ranked(),[]);
  // The previous winner now decodes more slowly than the runner-up.
  assert.equal(a.observe(stats(1000,30,30,210),30),"probe");
  assert.equal(a.current,13);
  assert.equal(a.observe(stats(1000,30,30,650),20),"probe");
  assert.equal(a.current,0);
  assert.equal(a.observe(stats(1000,30,30,16),6),"send");
  assert.deepEqual(a.ranked().map(r=>r.profile),[13,19,0]);
  assert.equal(a.ranked()[0].score,650*80);
  assert.equal(a.discarded.length,2);
});

test("a smaller target excludes earlier dense winners, and unreadable repeats fall back", () => {
  const a = interruptComparison();
  a.observe(stats(250,7,7,4,380),2);
  a.observe(stats(500,14,14,8,380),4);
  assert.deepEqual(a.searches.at(-1).retest,[2,1,0]);
  assert.ok(!a.eligible.includes(19));
  assert.equal(a.observe(stats(1700,48,48,0,380),24),"probe");
  assert.equal(a.observe(stats(1700,48,48,0,380),20),"probe");
  assert.equal(a.observe(stats(1000,30,30,14,380),6),"send");
  assert.deepEqual(a.ranked().map(r=>r.profile),[0]);
});

test("another loss on the final recovery still allows a fresh baseline", () => {
  const a = interruptComparison();
  for (let i = 0; i < 2; i++) {
    lock(a);
    assert.equal(a.observe(stats(1700,50,0,0,0),50),"probe");
  }
  assert.equal(a.current,0);
  assert.deepEqual(a.ranked(),[]);
  assert.equal(a.observe(stats(1000,30,30,16),6),"send");
  assert.deepEqual(a.ranked().map(r=>r.profile),[0]);
});
