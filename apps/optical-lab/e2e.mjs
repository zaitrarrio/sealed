// Run against local Wrangler with LAB_URL=http://127.0.0.1:8787 node e2e.mjs.
// Chromium still runs the UI, Worker, actual camera pipeline, feedback relay,
// encryption and download. Only the camera source and clipboard are simulated.
// LATE=1 adds delayed acquisition. LATE=only runs that regression in isolation.
// FAST=only checks the portrait Fast transfers and receiver restart.
import { strict as assert } from "node:assert";
import { createRequire } from "node:module";
import { writeFile, mkdir } from "node:fs/promises";
import { compare } from "./compare.mjs";

const { chromium } = createRequire(import.meta.url)("playwright");
const origin = new URL(process.env.LAB_URL || "http://127.0.0.1:8787").origin;
const browser = await chromium.launch({
  executablePath: process.env.CHROME || undefined,
  args: ["--disable-background-timer-throttling", "--disable-renderer-backgrounding"],
});

function instruments() {
  if (location.protocol === "about:") return;
  // Keep the ephemeral pairing key out of the system clipboard and CI logs.
  Object.defineProperty(navigator.clipboard, "writeText", {
    configurable: true,
    value: async link => { window.copiedLink = link; },
  });
  Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
    configurable: true,
    value: async () => {
      const target = window.opener?.document.getElementById("target");
      if (!target) throw Error("Missing sender canvas in the opener");
      const canvas = document.createElement("canvas");
      const portrait = window.holdTarget || window.fastCapture;
      const side = window.fastCapture ? 900 : 620;
      canvas.width = portrait ? 1080 : 1280;
      canvas.height = portrait ? 1920 : 720;
      const ctx = canvas.getContext("2d", { alpha: false });
      const stream = canvas.captureStream(30);
      window.sensorTrack = stream.getVideoTracks()[0];
      if (window.mockOptics) {
        // Exercise control negotiation on one track. The canvas pixels do
        // not simulate the optical effects of applying these constraints.
        const track = window.sensorTrack;
        const current = {
          ...track.getSettings(), deviceId:"fixture-device-id", groupId:"fixture-group-id",
          zoom:1, focusMode:"manual", focusDistance:0.4, exposureMode:"continuous",
          exposureCompensation:0, exposureTime:500,
        };
        const capabilities = {
          zoom:{min:1,max:3,step:0.1},
          focusMode:["manual","continuous"], focusDistance:{min:0,max:1,step:0.05},
          exposureMode:["manual","continuous"], exposureCompensation:{min:-2,max:2,step:0.1},
          exposureTime:{min:100,max:2000,step:100},
        };
        Object.defineProperties(track, {
          getCapabilities:{ value:() => structuredClone(capabilities) },
          getSettings:{ value:() => ({...current}) },
          applyConstraints:{ value:async ({advanced=[], ...base} = {}) => {
            for (const patch of [base, ...advanced]) {
              for (const [key,value] of Object.entries(patch)) {
                if (!Object.hasOwn(capabilities,key)) continue;
                current[key] = value?.exact ?? value?.ideal ?? value;
              }
            }
          }},
        });
      }
      window.renderCount = 0;
      const timer = setInterval(() => {
        if (window.sensorTrack.readyState === "ended") {
          clearInterval(timer);
          return;
        }
        ctx.fillStyle = "#293341";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        if (target.hidden || !target.width) {
          // Repeat sessions must actually read the new QR from the camera.
          const qr = window.opener.document.getElementById("qr");
          if (qr && !qr.hidden && !window.holdTarget) {
            ctx.drawImage(qr,(canvas.width-490)/2,(canvas.height-490)/2,490,490);
            return;
          }
          const guide = window.opener.document.getElementById("guide");
          if (window.fastCapture && !window.holdTarget && guide && !guide.hidden)
            ctx.drawImage(guide,(canvas.width-side)/2,(canvas.height-side)/2,side,side);
          return;
        }
        if (window.holdTarget) {
          window.blankSince ??= performance.now();
          return;
        }
        ctx.save();
        ctx.translate(canvas.width / 2, canvas.height / 2);
        ctx.rotate(Math.PI / 2);
        ctx.drawImage(target, -side/2, -side/2, side, side);
        if (window.verifyMono && window.renderCount % 10 === 0) {
          const pixels = target.getContext("2d").getImageData(0, 0, target.width, target.height).data;
          for (let i=0; i<pixels.length; i+=4*23) {
            if (pixels[i] !== pixels[i+1] || pixels[i] !== pixels[i+2]) { window.chroma = true; break; }
          }
        }
        ctx.restore();
        ctx.fillStyle = "#fff";
        ctx.fillRect(canvas.width / 2 - 100, canvas.height / 2 - 115, 120, 120);
        window.renderCount++;
      }, 1000 / 30);
      return stream;
    },
  });
}

async function save(page, selector) {
  const saved = page.waitForEvent("download");
  await page.click(selector);
  const chunks = [];
  const download = await saved;
  for await (const chunk of await download.createReadStream()) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function restartReceiver(camera) {
  let connections = 0;
  camera.on("websocket", () => connections++);
  // Compare routes inside the browser so a malformed link cannot leak into CI.
  const receiverLinks = () => camera.evaluate(() => {
    const start = location.origin + "/?receive";
    return location.href === start && ["header a","#restart"].every(selector =>
      document.querySelector(selector).href === start);
  });
  assert.ok(await receiverLinks(), "Pairing should remove the key and preserve receiver navigation");
  await camera.click("#restart");
  for (const reload of [false, true]) {
    if (reload) await camera.reload();
    await camera.locator("#receive").waitFor({timeout:5000});
    assert.ok(await receiverLinks(), "New session and reload should retain receiver mode");
    assert.ok(await camera.locator("#enable").isVisible() && await camera.locator("#enable").isEnabled());
    for (const id of ["qr","setup","download","live","stop"])
      assert.ok(await camera.locator("#"+id).isHidden(), "Unexpected receiver state: " + id);
    assert.ok(await camera.evaluate(() => !window.sensorTrack), "Camera opened without a tap");
    assert.equal(connections,0,"Unpaired receiver opened a socket");
  }
}

async function repeatTransfer(screen, camera) {
  await screen.click("#restart");
  await screen.locator("#qr").waitFor({timeout:5000});
  assert.ok(await screen.locator("#receive").isHidden());
  const second = Buffer.alloc(65536,0xb7);
  await screen.selectOption("#payload","file");
  await screen.setInputFiles("#file", {
    name:"repeat.bin", mimeType:"application/octet-stream", buffer:second,
  });
  await camera.evaluate(() => { window.fastCapture = true; });
  await camera.click("#enable");
  await screen.locator("#guide").waitFor({timeout:12000});
  assert.ok(await camera.evaluate(() => location.href === location.origin + "/?receive"),
    "Scanning must keep the private link out of the address bar");
  await screen.click("#start");
  await camera.locator("#download").waitFor({timeout:30000});
  assert.ok((await save(camera,"#download")).equals(second), "Repeat transfer returned different bytes");
  for (const page of [screen,camera])
    await page.waitForFunction(() => document.getElementById("connection").textContent === "Verified",
      null, {timeout:5000});
  await camera.waitForFunction(() => window.sensorTrack?.readyState === "ended", null, {timeout:5000});
  console.log("Receiver restarted, scanned a new QR and verified another 64 KiB");
}

async function scenario(name, trial) {
  const fast = name === "fast" || name === "fastLate";
  const blankMs = name === "fastLate" ? 4000 : name === "late" ? 14000 : 0;
  const large = name === "sustained" || name === "fastLate";
  const context = await browser.newContext({ viewport: { width: 1320, height: 900 }, acceptDownloads: true });
  const errors = [];
  const messages = new Map();
  const modes = [], blankStats = [];
  let holding = blankMs > 0;
  let screen, camera, report;
  try {
    await context.addInitScript(instruments);
    context.on("weberror", event => errors.push(event.error().name));
    context.on("page", page => {
      page.on("websocket", ws => ws.on("framesent", ({ payload }) => {
        try {
          const { type, phase, profile, seen, locked, valid } = JSON.parse(payload);
          messages.set(type, (messages.get(type) ?? 0) + 1);
          if (type === "mode") modes.push({phase, profile});
          if (holding && type === "stats") blankStats.push({seen, locked, valid});
        } catch { errors.push("Invalid control"); }
      }));
    });
    screen = await context.newPage();
    const senderRooms = new Set();
    screen.on("websocket", ws => {
      const path = new URL(ws.url()).pathname;
      if (path.endsWith("/screen")) senderRooms.add(path);
    });
    await screen.goto(origin);
    await screen.locator("#qr").waitFor();
    if (fast) assert.equal(await screen.inputValue("#profile"), "fast", "Expected Fast by default");
    const supplied = Buffer.alloc(name === "fast" ? 65536 : 16387);
    for (let i = 0; i < supplied.length; i++) supplied[i] = ((i * 319) ^ (i >> 4)) & 255;
    if (name === "fixed" || name === "gray" || name === "fast") {
      await screen.selectOption("#payload", "file");
      await screen.setInputFiles("#file", {
        name: "roundtrip.bin", mimeType: "application/octet-stream", buffer: supplied,
      });
      if (!fast) await screen.selectOption("#profile", name === "gray" ? "21" : "4");
    }

    if (name === "mono") await screen.selectOption("#profile", "2");
    if (name === "auto" || name === "late") await screen.selectOption("#profile","auto");
    if (name === "quick" || name === "sustained") await screen.selectOption("#profile","quick");
    if (large) await screen.selectOption("#payload","1048576");
    await screen.click("#copy");
    await screen.waitForFunction(() => window.copiedLink?.startsWith(location.origin + "/#"));
    const popup = screen.waitForEvent("popup");
    await screen.evaluate(() => { window.open(window.copiedLink, "_blank"); });
    camera = await popup;
    await camera.waitForLoadState("domcontentloaded");
    await camera.evaluate(instruments);
    assert.ok(await camera.evaluate(() => !!window.opener?.document.getElementById("target")), "Sender canvas missing");
    await camera.evaluate(({ mono, holding, fast, mockOptics }) => {
      window.verifyMono = mono;
      window.holdTarget = holding;
      window.fastCapture = fast;
      window.mockOptics = mockOptics;
    }, {mono:name !== "fixed", holding, fast, mockOptics:name === "fast"});
    await camera.click("#enable");
    if (fast) {
      await screen.locator("#guide").waitFor({ timeout:8000 });
      assert.ok(await screen.locator("#target").isHidden(), "Data target visible before start");
      if (!holding) {
        assert.equal(await camera.evaluate(() => window.sensorTrack.getSettings().focusMode),
          "continuous", "Automatic focus must engage before camera readiness");
        await camera.waitForFunction(() => document.getElementById("hint").dataset.aligned === "true", null, {timeout:8000});
        assert.ok(!messages.has("ack") && !messages.has("stats"), "Alignment must stay local");
      }
      assert.equal(modes.length,0,"No transmission until start");
    }
    await screen.click("#start", {timeout:8000});
    await screen.locator("#target").waitFor();
    if (holding) {
      // Verify that a blank stream cannot trigger a density sweep or data.
      await camera.waitForFunction(ms => performance.now() - window.blankSince >= ms,
        blankMs, { timeout: blankMs + 11000 });
      assert.ok(modes.length && modes.every(m => m.phase === "probe" && m.profile === 0),
        "Advanced past 2×2 while the screen was out of view");
      assert.ok(blankStats.some(s => s.seen >= 3), "Missing blank camera observations");
      assert.ok(blankStats.every(s => s.locked === 0 && s.valid === 0), "False lock during blank capture");
      assert.ok(!messages.has("ack") && !messages.has("done"), "False delivery during blank capture");
      console.log("Held 2×2 during blank capture", { stats:blankStats.length, frames:blankStats.at(-1).seen });
      holding = false;
      await camera.evaluate(() => { window.holdTarget = false; });
    }
    if (name === "stop") {
      await camera.locator("#stop").click();
    } else {
      await camera.locator("#download").waitFor({ timeout: 90000 });
      const bytes = await save(camera, "#download");
      await screen.waitForFunction(() => document.getElementById("connection").textContent === "Verified",
        null, { timeout: 5000 });
      report = JSON.parse((await save(screen, "#report")).toString());
      assert.equal(report.result.verified, true);
      assert.ok(!/deviceId|groupId|fixture-device-id|fixture-group-id/.test(JSON.stringify(report)),
        "Camera identifiers in measurements");
      if (name === "fast") {
        const controls = report.cameraControls.at(-1);
        assert.equal(controls.available,63);
        assert.equal(controls.zoom,1);
        assert.equal(controls.focusMode,"continuous");
        assert.equal(controls.exposureMode,"continuous");
        assert.equal(controls.exposureCompensation,0);
      }
      const epochs = new Map();
      for (const r of report.observations) epochs.set(r.epoch,r);
      console.log("Received",JSON.stringify([...epochs.values()].map(r => ({
        profile:r.profile, displayUpdates:r.displayed, locked:r.locked, seen:r.seen,
        valid:r.valid, unique:r.unique, dropped:r.dropped, retryMs:r.retryMs,
        elapsed:r.ms, decodedMs:Math.round(r.decodeUs/1000),
      }))));
      if (process.env.EVIDENCE) {
        const key = process.env.EVIDENCE + "-" + name;
        if (trial) await mkdir("dist/" + key,{recursive:true});
        const path = "dist/" + key + (trial ? "/" + trial : "") + ".json";
        await writeFile(path,JSON.stringify(report,null,2));
      }
      assert.equal(report.acquisition, "monochrome-rings");
      if (name !== "gray" && name !== "fixed") {
        for (const m of [...report.calibration, ...report.changes])
          assert.equal(report.profiles[m.profile].bits, 1, "Auto used a nonbinary mode");
      }
      console.log("Verified", name, {fileBytes: report.result.fileBytes,
        ms: Math.round(report.result.transferMs), overallMs: Math.round(report.result.overallMs), frames:report.result.dataFrames, deadline:report.result.deadlinePaints, mode:report.profiles[report.changes.at(-1).profile].name});
      assert.equal(report.result.fileBytes, bytes.length);
      assert.ok(report.result.bytesPerSecond > 0);
      if (name !== "fixed") assert.equal(await camera.evaluate(() => !!window.chroma), false);
      assert.ok(!JSON.stringify(report).includes("roundtrip.bin"), "File name in measurements");
      if (name === "fixed" || name === "gray") {
        assert.equal(report.changes[0].profile, name === "gray" ? 21 : 4);
        assert.ok(bytes.equals(supplied), "Recovered file content differs");
      } else {
        assert.equal(bytes.length, large ? 1048576 : 65536);
        assert.ok(report.result.overallMs >= report.result.transferMs);
        if (name === "auto" || name === "late") {
          if (name === "late") {
            assert.deepEqual(report.cameraSize, [1080,1920]);
            assert.ok(report.version >= 4);
            assert.ok(report.framing[0].ready && report.framing[0].ms >= 13000);
            assert.ok(report.framing[0].span > 590 && report.framing[0].span < 650);
            assert.ok(report.calibration.every(m => report.profiles[m.profile].grid <= 10));
            console.log("Framing recovered",JSON.stringify(report.framing));
          }
          assert.ok(report.calibration.length > 2, "Sweep report incomplete");
          assert.ok(messages.get("mode") > 2, "Automatic sweep did not change modes");
        } else {
          assert.equal(report.calibration.length, 0);
          if (name === "mono") assert.equal(report.changes[0].profile, 2);
          if (fast) {
            if (name === "fast") assert.ok(bytes.equals(supplied), "Recovered Fast file differs");
            assert.ok(report.version >= 4);
            assert.equal(report.selection,"fast");
            assert.deepEqual(report.cameraSize,[1080,1920]);
            assert.deepEqual(modes[0], {phase:"probe", profile:0});
            assert.ok(modes.length > 1 && modes.slice(1).every(m => m.phase === "data"),
              "Fast must move directly from framing to file delivery");
            const frame = report.framing[0];
            assert.ok(frame.ready && frame.span > 870 && frame.span < 930);
            assert.ok(frame.ms >= blankMs - 750 && frame.unique >= 3 && frame.locked >= 3);
            assert.ok(report.changes[0].atMs >= blankMs);
            const initial = report.changes[0].profile;
            assert.equal(initial, modes[1].profile);
            assert.ok(Number.isFinite(frame.cameraFps) && frame.cameraFps > 0);
            if (frame.cameraFps >= 24 && frame.span >= 610) {
              assert.equal(initial, 19, "Fast should launch at binary 8×8, 30 fps");
            } else {
              assert.ok(report.profiles[initial].grid <= 8 && report.profiles[initial].fps < 30,
                "Expected a conservative fallback");
            }
            console.log("Fast framing", {ms:frame.ms, span:frame.span, firstProfile:initial,
              cameraFps:frame.cameraFps, fps:report.profiles[initial].fps});
          }
        }
        assert.ok(messages.get("stats") > 1, "Missing live measurements");
      }
      assert.ok(messages.get("ack") > 0, "Missing optical acknowledgments");
      assert.ok(messages.get("done") > 0, "Missing completion signal");
      assert.ok(await camera.evaluate(() => window.renderCount > 0), "No optical frames rendered");
    }
    await camera.waitForFunction(() => window.sensorTrack?.readyState === "ended", null, { timeout: 5000 });
    if (name === "fast" || name === "stop") await restartReceiver(camera);
    if (name === "fast") {
      await repeatTransfer(screen,camera);
      assert.equal(senderRooms.size,2,"Expected a fresh room for the second transfer");
    }
    assert.deepEqual(errors, []);
    console.log(name, "passed", Object.fromEntries(messages));
    return report;
  } catch (error) {
    for (const page of [screen, camera]) {
      if (page && !page.isClosed()) {
        console.error(await page.evaluate(() => ({frames:window.renderCount, sensor:window.sensorTrack?.readyState,
          camera:document.getElementById("video")?.error?.code, media:!!navigator.mediaDevices})));
        console.error(await page.locator("#title, #hint, #mode, #percent, #connection").allTextContents());
      }
    }
    console.error(name, "failed", errors, Object.fromEntries(messages));
    throw error;
  } finally {
    await context.close();
  }
}

async function suite() {
  if (process.env.FAST === "only") {
    for (const name of ["fast", "fastLate"]) await scenario(name);
    return;
  }
  if (process.env.LATE) await scenario("late");
  if (process.env.LATE === "only") return;
  for (const name of ["fast", "fastLate", "fixed", "gray", "auto", "stop"]) await scenario(name);
  if (process.env.PAIRED) {
    const pairs = {mono:[],quick:[]};
    for (let n=1; n<=5; n++) {
      for (const name of n % 2 ? ["mono","quick"] : ["quick","mono"]) {
        pairs[name].push(await scenario(name,n));
      }
    }
    const result = compare(pairs.mono,pairs.quick);
    console.log("Synthetic pairs", JSON.stringify(result));
    if (process.env.EVIDENCE)
      await writeFile("dist/" + process.env.EVIDENCE + "-synthetic-pairs.json",JSON.stringify(result,null,2));
  } else {
    await scenario("mono");
    if (process.env.QUICK) await scenario("quick");
  }
  if (process.env.QUICK || process.env.PAIRED) await scenario("sustained");
}

try {
  await suite();
} finally {
  await browser.close();
}
