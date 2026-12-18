import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { drawCode, entry, scannedToken, session } from "../public/pair.js";

const origin = "https://sealed-optics.maximalize.workers.dev";
const token = "a".repeat(32) + "." + "B".repeat(42) + "A";
const link = origin + "/#" + token;

test("QR overrides sender, clean visits remember only the role and explicit routes switch it", () => {
  const stored = new Map();
  const localStorage = { getItem:key=>stored.get(key), setItem:(key,value)=>stored.set(key,value) };
  const visit = path => entry(new URL(path,origin),{localStorage});
  assert.equal(visit("/").camera,false);
  assert.equal(visit("/?send").camera,false);
  assert.deepEqual(visit(link),{camera:true,home:"/?receive",token,invalid:false});
  assert.deepEqual([...stored.values()],["receive"]);
  assert.deepEqual(visit("/"),{camera:true,home:"/?receive",token:"",invalid:false});
  assert.equal(visit("/?send").camera,false);
  assert.equal(visit("/").camera,false);
  assert.deepEqual([...stored.values()],["send"]);
});

test("receiver survives blocked storage, reload and invalid links without creating a sender", async () => {
  const blocked = {get localStorage() {throw Error("denied");}};
  const scanned = entry(new URL(link),blocked);
  assert.equal(scanned.home,"/?receive");
  const reload = entry(new URL(scanned.home,origin),blocked);
  assert.ok(reload.camera && !reload.token);
  assert.deepEqual(entry(new URL("/#bad",origin),blocked),
    {camera:true,home:"/?receive",token:"",invalid:true});
  await assert.rejects(session(true),/Invalid pairing/);
});

test("scanner accepts only a private pairing link on this exact origin", () => {
  assert.equal(scannedToken(link,origin),token);
  for (const text of [null,token,link + "#more",origin + "/?send#" + token,
    origin + ".invalid/#" + token, "https://example.org/#" + token,
    origin + "/#bad","javascript:alert(1)",link.slice(0,-1)]) {
    assert.equal(scannedToken(text,origin),"");
  }
});

test("the bundled QR worker reads a fresh sender code and ignores a blank frame", async () => {
  const width = 490;
  const data = new Uint8ClampedArray(width*width*4);
  const ctx = {fillRect(x,y,w,h) {
    const level = this.fillStyle === "white" ? 255 : 20;
    for (let j=y;j<y+h;j++) for (let i=x;i<x+w;i++) {
      const p = (j*width+i)*4;
      data.fill(level,p,p+3);
      data[p+3] = 255;
    }
  }};
  const read = name => readFile(new URL("../public/"+name,import.meta.url),"utf8");
  let result;
  const reader = await read("jsqr.js");
  const sandbox = {self:{postMessage:text=>{result=text;}},importScripts(name) {
    assert.equal(name,"./jsqr.js");
    runInNewContext(reader,sandbox);
  }};
  runInNewContext(await read("scan-worker.js"),sandbox);
  const frame = {data:{width,height:width,data}};
  sandbox.self.onmessage(frame);
  assert.equal(result,"");
  drawCode({getContext:()=>ctx},link);
  sandbox.self.onmessage(frame);
  assert.equal(scannedToken(result,origin),token);
});
