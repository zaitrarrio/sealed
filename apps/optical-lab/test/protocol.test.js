import test from "node:test";
import assert from "node:assert/strict";
import { PROFILES, PAYLOAD, encode, decode, Sender, Receiver, openFile, seal, MAX_WIRE } from "../public/protocol.js";
import { Sweep, Adapt } from "../public/control.js";
import worker from "../dist/worker.mjs";

const run = 0x51afe01d;
const key = () => crypto.subtle.generateKey({name:"AES-GCM",length:256}, false, ["encrypt","decrypt"]);
const pristine = new Uint8Array(PAYLOAD).fill(127);

test("correct errors, retry with erasures and reject miscorrection or a stale run", () => {
  const word = encode(run,0,80,pristine);
  assert.equal(decode({word},run+1),null);
  for (let i = 0; i < 8; i++) word[8*i] ^= 255;
  assert.deepEqual(decode({word},run).payload,pristine);
  for (let i = 8; i < 12; i++) word[8*i] ^= 255;
  assert.equal(decode({word},run),null);
  assert.deepEqual(decode({word,erasures:[0,8,16,24,32,40,48,56]},run).payload,pristine);
  word.fill(255);
  assert.equal(decode({word},run),null);
  for (const [id,size] of [[1,80],[0,0],[0,MAX_WIRE+1]])
    assert.equal(decode({word:encode(run,id,size,pristine)},run),null);
});

test("file survives fixed glare, whole dropped frames, duplicates, lost ACKs and density changes", async () => {
  const data = Uint8Array.from({length:199919},(_,i)=>i*7);
  const secret = await key();
  const encrypted = await seal(secret,run,new File([data],"café.txt"));
  const tx = new Sender(run,encrypted), rx = new Receiver();
  for (let frame = 0; frame < 400 && !rx.complete; frame++) {
    const profile = PROFILES[frame < 14 ? 6 : frame < 25 ? 1 : 4];
    const words = tx.words(profile,frame*60);
    if (frame % 5 === 0) continue;
    const ack = [];
    for (let i = 0; i < words.length; i++) {
      if (i % profile.grid === 1 || i < profile.grid) continue;
      const packet = decode({word:words[i]},run);
      rx.add(packet);
      assert.equal(rx.add(packet),false);
      ack.push(packet.id);
    }
    if (frame % 7 !== 0) tx.acknowledge(ack);
  }
  assert.ok(rx.complete);
  assert.deepEqual(rx.bytes,encrypted);
  const file = await openFile(secret,run,rx.bytes);
  assert.equal(file.name,"café.txt");
  assert.deepEqual(new Uint8Array(await file.arrayBuffer()),data);
  await assert.rejects(openFile(await key(),run,rx.bytes));
  await assert.rejects(openFile(secret,run+1,rx.bytes));
  rx.bytes[40] ^= 1;
  await assert.rejects(openFile(secret,run,rx.bytes));
});

test("short tail, replayed and out-of-window acknowledgments cannot inflate progress", () => {
  const tx = new Sender(run,new Uint8Array(81));
  tx.acknowledge([0,1]);
  assert.equal(tx.delivered,0);
  const p = PROFILES[1];
  const words = tx.words(p,0);
  assert.equal(words.length,p.grid**2);
  tx.acknowledge([0,0,1,1,2,0xffffffff]);
  assert.equal(tx.delivered,81);
  assert.equal(tx.words(p,100),null);
});

test("locked windows only, two independent trials, cold missed windows score zero", () => {
  const sweep = new Sweep(2400);
  const stats = unique => ({seen:10,ms:1000,locked:10,valid:unique*2,unique});
  const n = sweep.queue.length;
  const [second,first] = sweep.queue.slice(-2);
  for(let i=0;i<n;i++) sweep.report(sweep.queue.shift(),i ? stats(i*10) : {...stats(1e6),locked:0});
  assert.deepEqual(sweep.queue,[second,first]);
  sweep.report(sweep.queue.shift(), stats(10));
  sweep.report(sweep.queue.shift(), stats(0));
  assert.equal(sweep.ranked()[0].profile,second);
  const cold = new Sweep(10);
  cold.report(cold.queue.shift(),stats(0));
  assert.equal(cold.ranked().length,0);
});

test("fallback after two failed windows and return to baseline after a bad upgrade", () => {
  const a = new Adapt([{profile:6},{profile:2}]);
  a.observe({ms:1000,unique:0});
  assert.equal(a.current,6);
  a.observe({ms:2000,unique:0});
  assert.equal(a.current,2);
  for (let t=1;t<=6;t++) a.observe({ms:t*1000,unique:t*120});
  assert.equal(a.current,6);
  a.observe({ms:1000,unique:125});
  assert.equal(a.current,2);
});

test("single-module deployment serves HTML and every imported script with CSP", async () => {
  for (const path of ["/","/app.js","/rs.js","/gf256.js","/decode-worker.js","/control.js","/tiles.js","/geometry.js","/protocol.js","/pair.js","/lab.css"]) {
    const res = await worker.fetch(new Request("https://example.org"+path),{});
    assert.equal(res.status,200);
    assert.match(res.headers.get("Content-Security-Policy"),/default-src 'none'/);
    assert.ok((await res.text()).length > 100);
  }
  assert.equal((await worker.fetch(new Request("https://example.org/worker.js"),{})).status,404);
});
