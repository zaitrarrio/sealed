import { compare } from "../compare.mjs";
import test from "node:test";
import assert from "node:assert/strict";
const runs = ms => Array.from({length:5},()=>({displayPixels:900,cameraSize:[1920,1080],
  result:{fileBytes:100000,verified:true,transferMs:ms-100,overallMs:ms}}));

test("hardware gate counts setup and failed time, requires replication", () => {
  const b=runs(1000), c=runs(800);
  assert.equal(compare(b,c).advanceToReplication,true);
  assert.equal(compare(b.slice(0,4),c.slice(0,4)).advanceToReplication,false);
  c[0].result.verified=false;
  const summary=compare(b,c);
  assert.equal(summary.candidate.overallBps,100000);
  assert.equal(summary.advanceToReplication,false);
});
test("hardware gate rejects mismatched sensor and payload",()=>{
  const b=runs(1000), c=runs(800);
  c[2].cameraSize=[1280,720];
  assert.throws(()=>compare(b,c),/resolution/);
  c[2].cameraSize=b[2].cameraSize;
  c[4].result.fileBytes=500;
  assert.throws(()=>compare(b,c),/size/);
});
