import { test } from "node:test";
import assert from "node:assert/strict";
import { AutoCamera, snapshot, footprint, captureOptions } from "../public/camera.js";

const caps = {
  zoom:{min:1,max:3,step:0.1},
  focusMode:["manual","continuous"],focusDistance:{min:0,max:1,step:0.01},
  exposureMode:["manual","continuous"],exposureTime:{min:1,max:2000},
  exposureCompensation:{min:-2,max:2,step:0.1},
};
function mock(custom={}) {
  const current = {zoom:1,focusMode:"manual",exposureMode:"manual",exposureCompensation:0,
    deviceId:"secret",groupId:"secret",label:"secret"};
  const calls=[], reports=[];
  const track = {
    getSettings:()=>({...current}),
    getCapabilities:()=>caps,
    applyConstraints:async ({advanced:[o]})=>{calls.push(o);Object.assign(current,o);},
    ...custom,
  };
  let t = 0;
  const auto = new AutoCamera(track,r=>reports.push(r),()=>t,async()=>{});
  async function feed(n, {side=900,valid=64,phase="data",levels={black:12,white:245},blank=false}={}) {
    for (let i=0;i<n;i++) {
      t+=100;
      const H = blank ? null : [side,0,(1080-side)/2,0,side,(1920-side)/2,0,0];
      await auto.observe({H,width:1080,height:1920,levels,packets:{length:valid},epoch:1},phase,64);
    }
  }
  return {track,auto,feed,calls,reports,current};
}
test("automatic focus and exposure use actual settings without identifiers",async()=>{
  const {auto,reports,calls} = mock();
  await auto.start();
  assert.equal(calls.length,2);
  assert.deepEqual(reports.at(-1),{type:"optics",available:63,zoom:1,
    focusMode:"continuous",exposureMode:"continuous",exposureCompensation:0});
  assert.ok(!JSON.stringify(reports).includes("secret"));
  assert.equal(captureOptions(1080,true).video.zoom,true);
  assert.equal(captureOptions(1080,false).video.zoom,undefined);
});
test("automatic framing changes zoom conservatively and undoes a crop",async()=>{
  const {auto,feed,current} = mock();
  await auto.start();
  await feed(12,{phase:"align",side:540});
  assert.equal(current.zoom,1.2);
  await feed(12,{phase:"align",side:900});
  assert.equal(current.zoom,1.2);
  await feed(14,{blank:true});
  assert.equal(current.zoom,1);
  await feed(30,{phase:"data",side:540});
  assert.equal(current.zoom,1);
  assert.equal(footprint([0,-600,1000,600,0,500,0,0],1000,1600),1);
});
test("a bright screen with good packet yield does not trigger exposure changes",async()=>{
  const {auto,feed,current} = mock();
  await auto.start();
  await feed(25,{levels:{black:85,white:255}});
  assert.equal(current.exposureCompensation,0);
});
test("a failed exposure trial rolls back, while a useful trial stays",async()=>{
  for (const valid of [2,55]) {
    const {auto,feed,current} = mock();
    await auto.start();
    await feed(16,{valid:2,levels:{black:95,white:255}});
    assert.equal(current.exposureCompensation,-0.3);
    await feed(16,{valid});
    assert.equal(current.exposureCompensation,valid===2?0:-0.3);
  }
});
test("silent browser ignores, thrown constraints and missing controls stay usable",async()=>{
  assert.deepEqual(snapshot({}),{type:"optics",available:0});
  for (const applyConstraints of [async()=>{},async()=>{throw Error("unsupported")}]) {
    const {auto,reports,current,feed} = mock({applyConstraints});
    await auto.start();
    await feed(16,{phase:"align",side:500});
    assert.equal(current.zoom,1);
    assert.equal(reports.at(-1).focusMode,"manual");
    assert.ok(auto.disabled.has("zoom"));
  }
});
