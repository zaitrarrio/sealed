// Run against local Wrangler with LAB_URL=http://127.0.0.1:8787 node e2e.mjs.
// Chromium still runs the UI, Worker, actual camera pipeline, feedback relay,
// encryption and download. Only the camera source and clipboard are simulated.
// LATE=1 adds delayed acquisition. LATE=only runs that regression in isolation.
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
      canvas.width = window.holdTarget ? 1080 : 1280;
      canvas.height = window.holdTarget ? 1920 : 720;
      const ctx = canvas.getContext("2d", { alpha: false });
      const stream = canvas.captureStream(30);
      window.sensorTrack = stream.getVideoTracks()[0];
      window.renderCount = 0;
      const timer = setInterval(() => {
        if (window.sensorTrack.readyState === "ended") {
          clearInterval(timer);
          return;
        }
        ctx.fillStyle = "#293341";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        if (target.hidden || !target.width) return;
        if (window.holdTarget) {
          window.blankSince ??= performance.now();
          return;
        }
        ctx.save();
        ctx.translate(canvas.width / 2, canvas.height / 2);
        ctx.rotate(Math.PI / 2);
        ctx.drawImage(target, -310, -310, 620, 620);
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

async function scenario(name, trial) {
  const context = await browser.newContext({ viewport: { width: 1320, height: 900 }, acceptDownloads: true });
  const errors = [];
  const messages = new Map();
  const heldModes = [], blankStats = [];
  let holding = name === "late";
  let screen, camera, report;
  try {
    await context.addInitScript(instruments);
    context.on("weberror", event => errors.push(event.error().name));
    context.on("page", page => {
      page.on("websocket", ws => ws.on("framesent", ({ payload }) => {
        try {
          const { type, phase, profile, seen, locked, valid } = JSON.parse(payload);
          messages.set(type, (messages.get(type) ?? 0) + 1);
          if (holding && type === "mode") heldModes.push({phase, profile});
          if (holding && type === "stats") blankStats.push({seen, locked, valid});
        } catch { errors.push("Invalid control"); }
      }));
    });
    screen = await context.newPage();
    await screen.goto(origin);
    await screen.locator("#qr").waitFor();
    const supplied = Buffer.alloc(16387);
    for (let i = 0; i < supplied.length; i++) supplied[i] = ((i * 319) ^ (i >> 4)) & 255;
    if (name === "fixed" || name === "gray") {
      await screen.selectOption("#payload", "file");
      await screen.setInputFiles("#file", {
        name: "roundtrip.bin", mimeType: "application/octet-stream", buffer: supplied,
      });
      await screen.selectOption("#profile", name === "gray" ? "21" : "4");
    }

    if (name === "mono") await screen.selectOption("#profile", "2");
    if (name === "quick" || name === "sustained") {
      await screen.selectOption("#profile","quick");
      if (name === "sustained") await screen.selectOption("#payload","1048576");
    }
    await screen.click("#copy");
    await screen.waitForFunction(() => window.copiedLink?.startsWith(location.origin + "/#"));
    const popup = screen.waitForEvent("popup");
    await screen.evaluate(() => { window.open(window.copiedLink, "_blank"); });
    camera = await popup;
    await camera.waitForLoadState("domcontentloaded");
    await camera.evaluate(instruments);
    assert.ok(await camera.evaluate(() => !!window.opener?.document.getElementById("target")), "Sender canvas missing");
    await camera.evaluate(test => {
      window.verifyMono = test !== "fixed";
      window.holdTarget = test === "late";
    }, name);
    await camera.click("#enable");
    await screen.click("#start", {timeout:8000});
    await screen.locator("#target").waitFor();
    if (holding) {
      // Fourteen seconds with no screen in the frame cost eight low-density
      // probes under the previous policy. Verify the real wire commands here.
      await camera.waitForFunction(() => performance.now() - window.blankSince >= 14000,
        null, { timeout: 25000 });
      assert.ok(heldModes.length && heldModes.every(m => m.phase === "probe" && m.profile === 0),
        "Auto advanced past 2×2 while the screen was out of view");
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
        assert.equal(bytes.length, name === "sustained" ? 1048576 : 65536);
        assert.ok(report.result.overallMs >= report.result.transferMs);
        if (name === "auto" || name === "late") {
          if (name === "late") {
            assert.deepEqual(report.cameraSize, [1080,1920]);
            assert.equal(report.version,3);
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
        }
        assert.ok(messages.get("stats") > 1, "Missing live measurements");
      }
      assert.ok(messages.get("ack") > 0, "Missing optical acknowledgments");
      assert.ok(messages.get("done") > 0, "Missing completion signal");
      assert.ok(await camera.evaluate(() => window.renderCount > 0), "No optical frames rendered");
    }
    await camera.waitForFunction(() => window.sensorTrack?.readyState === "ended", null, { timeout: 5000 });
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
  if (process.env.LATE) await scenario("late");
  if (process.env.LATE === "only") return;
  for (const name of ["fixed", "gray", "auto", "stop"]) await scenario(name);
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
