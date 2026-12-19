import { drawCode, entry, session } from "./pair.js";
import { scanInvitation } from "./scan.js";
import { MAX_WIRE, PAYLOAD, Receiver, Sender, PROFILES, encode, probeBytes, seal, openFile } from "./protocol.js";
import { drawMarkers } from "./mono-geometry.js";
import { paint } from "./tiles.js";
import { GuidedSweep, projectedSide, framingHint } from "./framing.js";
import { AutoCamera, captureOptions } from "./camera.js";
import { FastStart } from "./fast.js";
import { Sweep, rate } from "./control.js";
import { Adaptive, quickStart } from "./adaptive.js";

const el = id => document.getElementById(id);
const show = (id, on) => { el(id).hidden = !on; };
const set = (id, value) => { el(id).textContent = value; };
const clock = () => performance.now();
const percent = n => Math.round(100 * n) + "%";
const speed = bytes => (bytes/1024).toFixed(1);
const runId = () => crypto.getRandomValues(new Uint32Array(1))[0];
const display = el("target"), video = el("video"), ctx = display.getContext("2d",{alpha:false});
const status = (step, title, hint) => {
  set("step", step);
  set("title", title);
  set("hint", hint);
};
function stage(id, caption = "") {
  for (const name of ["qr", "guide", "target", "waiting", "view"]) show(name, id === name);
  show("caption", !!caption);
  set("caption", caption);
}
function progress(value) {
  el("progress").value = value;
  set("percent", percent(value));
}
function metrics(s) {
  set("speed", speed(rate(s)));
  set("lock", s.seen ? percent(s.locked / s.seen) : "—");
  set("cost", s.seen ? (s.decodeUs / s.seen / 1000).toFixed(1) : "—");
}

let socket, pair, scanner, online = false, ready = false, ended = false, active = false;
let stream, worker, wake, mode, run, epoch = 0, started, stepStart, lastFeedback;
let sweep, fast, readyAt, sender, adaptive, testFile, sentAt, frame, nextFrame, sample, switches = [];
let observations = [], result, cameraSize, optics;
const cameraControls = [];
let paintTimer, animation, late = 0, dataFrames = 0;
const post = data => {
  if (socket?.readyState === 1) socket.send(JSON.stringify(data));
};
async function keepAwake() {
  try {
    const ticket = await navigator.wakeLock?.request("screen");
    if (ended) ticket?.release();
    else wake = ticket;
  } catch { /* background tabs and some phones don't expose wake locks */ }
}
function stopHardware() {
  scanner?.abort();
  optics?.stop();
  stream?.getTracks().forEach(track => track.stop());
  video.srcObject = null;
  worker?.terminate();
  wake?.release();
}
function end(title, hint, success = false) {
  if (ended) return;
  ended = true;
  active = false;
  clearTimeout(paintTimer);
  cancelAnimationFrame(animation);
  if (pair && !pair.camera && !success) post({type:"stop"});
  stopHardware();
  socket?.close(1000);
  document.body.classList.remove("sending");
  for (const id of ["setup","receive","stop"]) show(id, false);
  show("restart",true);
  show("optics",false);
  stage("waiting", success ? "Verified · AES-GCM" : "Session ended");
  status(success ? "COMPLETE" : "SESSION CLOSED", title, hint);
  el("connection").classList.remove("on");
  set("connection", success ? "Verified" : "Offline");
  if (success) progress(1);
  if (!pair?.camera && started && !success) {
    result = {verified:false, overallMs:clock()-started, fileBytes:testFile.size, reason:title};
    show("results",true);
  }
}

// Show a steady target of the same size as the transmitter while the phone
// is being positioned. No probe packets or file data until Start transfer.
function guide() {
  stage("guide");
  document.body.classList.add("sending");
  const canvas = el("guide");
  const size = canvas.width = canvas.height = Math.min(2400, Math.round(el("stage").clientWidth * devicePixelRatio));
  const g = canvas.getContext("2d",{alpha:false});
  g.fillStyle = "white";
  g.fillRect(0,0,size,size);
  drawMarkers(g,size);
  g.fillStyle = "#888";
  g.fillRect(size*0.08,size*0.08,size*0.84,size*0.84);
}

function reflectPair() {
  el("connection").classList.toggle("on",online);
  set("connection", online ? "Paired" : pair.camera ? "Waiting for screen" : "Waiting for camera");
  el("start").disabled = !ready || !online;
  el("enable").disabled = !online;
  if (!pair.camera && !active) {
    if (ready && online) {
      readyAt ??= clock();
      guide();
    } else {
      readyAt = undefined;
      document.body.classList.remove("sending");
      stage("qr","Scan on the receiving device");
    }
    status("01 / SCREEN",ready ? "Align the camera" : "Pair a camera",
      ready ? "Fit the eight circles in the phone preview. Look for a green outline, then start." :
      online ? "Tap Start camera on the receiving device." : "Scan this code with the receiving phone. Open the link and allow camera access.");
  }
}
async function init() {
  const { camera, home, token, invalid } = entry(new URL(location.href),window);
  document.querySelector("header a").href = el("restart").href = home;
  if (camera) {
    history.replaceState(null,"",home);
    status("02 / RECEIVER","Use this camera",token ? "Point the camera at the screen. The sender starts the test." :
      invalid ? "That link is invalid. Start the camera to scan a fresh QR code." :
      "Start the camera and scan the QR code on the sending screen.");
    show("receive",true);
    stage("waiting",token ? "Waiting for permission" : "Ready to scan");
    set("privacy","Camera settings, timing and packet numbers return to the screen. Images stay here. Stop closes the camera.");
    el("enable").onclick = startCamera;
    el("enable").disabled = !!token;
    if (!token) return set("connection","Receiver");
    pair = await session(true,token);
  } else {
    pair = await session(false);
    drawCode(el("qr"),pair.link);
    stage("qr","Scan on the receiving device");
    show("setup",true);
    PROFILES.map((p,i) => ({...p,i})).sort((a,b) => a.bits - b.bits || a.grid - b.grid || a.fps - b.fps)
      .forEach(p => el("profile").add(new Option(p.name + " · " + p.fps + " fps",p.i)));
    el("profile").onchange = () => {
      const descriptions = {
        fast:"Fast checks framing, then tunes black-and-white patterns while sending the file.",
        auto:"Auto compares black-and-white patterns before sending. Allow extra setup time.",
        quick:"Quick starts immediately at up to 20 fps without waiting for camera lock.",
        all:"Research mode. Comparing every family can take a minute or longer before the file starts.",
        luma:"Research mode. Compares binary and grayscale patterns before sending.",
      };
      set("description", descriptions[el("profile").value] || "Fixed settings skip tuning. Keep the square in view.");
    };
    el("payload").onchange = () => show("file",el("payload").value === "file");
    el("copy").onclick = async () => {
      try {
        await navigator.clipboard.writeText(pair.link);
        set("copy","Copied · keep this link private");
      } catch { set("copy","Clipboard unavailable. Scan the QR instead."); }
    };
    el("start").onclick = startScreen;
  }
  connect();
}

function connect() {
  if (ended) return;
  reflectPair();
  socket = new WebSocket(pair.socketURL);
  socket.onmessage = event => {
    if (ended) return;
    const msg = JSON.parse(event.data);
    if (msg.type === "optics" && !pair.camera) {
      if (cameraControls.length < 64) cameraControls.push({...msg,atMs:started ? Math.round(clock()-started) : null});
      return;
    }
    if (msg.type === "peer") {
      if (!msg.online && (active || stream)) return end("Peer disconnected","Start a new session to reconnect.");
      online = msg.online;
      if (!online) ready = false;
      reflectPair();
      if (online && stream && worker) {
        optics?.report();
        post({type:"ready"});
      }
    } else if (msg.type === "ready") {
      ready = true;
      reflectPair();
    } else if (msg.type === "stop") end("Stopped by sender","The camera is off.");
    else if (pair.camera) receiveMode(msg);
    else feedback(msg);
  };
  socket.onclose = () => end("Connection closed","Check your connection, then pair again. Only one camera can join.");
}

el("stop").onclick = () => end("Transfer stopped","The session has closed.");
window.addEventListener("pagehide", () => end("Session closed","Start again to reconnect."));
document.addEventListener("visibilitychange", () => {
  if (document.hidden && active) end("Transfer interrupted","Keep both pages visible during the test.");
});
el("report").onclick = () => {
  const report = {
    version:4, cameraControls, alignmentMs:readyAt == null ? undefined : Math.round(started-readyAt),
    framing:fast?.searches ?? sweep?.searches, interrupted:sweep?.discarded, acquisition:"monochrome-rings", selection:el("profile").value, profiles:PROFILES, displayPixels:display.width, cameraSize, calibration:sweep?.history || [],
    changes:switches, observations, result:result || {verified:false},
  };
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify(report,null,2)],{type:"application/json"}));
  a.download = "sealed-measurements.json";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href),30000);
};

function table() {
  const ranked = sweep?.ranked() || [];
  const latest = new Map((sweep?.history || []).map(row => [row.profile,row.bytesPerSecond]));
  const top = Math.max(1,...latest.values());
  const rows = [];
  for (const [index, rate] of latest) {
    const row = document.createElement("div");
    row.className = "row" + (ranked[0]?.profile === index ? " best" : "");
    const meter = document.createElement("progress");
    meter.value = rate / top;
    const value = document.createElement("strong");
    value.textContent = speed(rate);
    row.append(PROFILES[index].name + " · " + PROFILES[index].fps,meter,value);
    rows.push(row);
  }
  el("rows").replaceChildren(...rows);
  show("results",true);
}

async function startScreen() {
  if (!ready || active || ended) return;
  const selected = el("payload").value;
  if (selected === "file") {
    testFile = el("file").files[0];
    if (!testFile) return set("hint","Choose a file or use the generated test file.");
  } else {
    const random = new Uint8Array(Number(selected));
    for (let i = 0; i < random.length; i += 65536) crypto.getRandomValues(random.subarray(i, i+65536));
    testFile = new File([random],"sealed-test.bin");
  }
  const fixed = el("profile").value;
  const profile = PROFILES[Number(fixed)];
  if (profile && testFile.size > 4 * 3600 * profile.fps * profile.grid ** 2 * PAYLOAD) {
    return set("hint","This fixed mode cannot finish in the four-hour session. Choose a faster mode or a smaller file.");
  }
  keepAwake();
  active = true;
  started = clock();
  run = runId();
  show("setup",false);
  show("stop",true);
  stage("target");
  document.body.classList.add("sending");
  const side = display.width = display.height = Math.min(2400, Math.round(el("stage").clientWidth * devicePixelRatio));
  ctx.fillStyle = "white";
  ctx.fillRect(0,0,side,side);
  drawMarkers(ctx,side);
  status("02 / PREPARE","Preparing file","Keep all eight markers in view.");
  try {
    sender = new Sender(run, await seal(pair.key,run,testFile));
  } catch (e) { return end("Couldn’t prepare file",e.message); }
  if (ended) return;
  if (fixed === "fast") {
    fast = new FastStart(side);
    return switchMode("probe",0);
  }
  if (fixed === "quick") {
    adaptive = quickStart(new Sweep(side).eligible);
    return switchMode("data",adaptive.current);
  }
  if (["auto","all","luma"].includes(fixed)) {
    const allowed = PROFILES.flatMap((p,i) => p.bits === 1 || (fixed === "luma" && p.gray) || fixed === "all" ? [i] : []);
    sweep = new GuidedSweep(side, allowed, fixed === "auto");
    switchMode("probe",sweep.current);
  } else switchMode("data",Number(fixed));
}

function switchMode(phase,profile) {
  mode = {type:"mode", run, epoch:++epoch, profile, phase};
  stepStart = lastFeedback = nextFrame = clock();
  frame = sample = 0;
  if (phase === "data") {
    sentAt ??= stepStart;
    switches.push({atMs:Math.round(stepStart-started),profile});
    status("03 / TRANSFER","Sending file","Missing packets move to new positions. Keep both pages visible.");
  } else if (fast || sweep.gate) {
    status("02 / FRAMING","Fit the square",framingHint);
    progress(0);
    show("results", false);
  } else status("02 / CALIBRATION","Finding the best mode","Hold steady. The camera checks each pattern, then repeats the leaders.");
  show("live",true);
  set("mode",PROFILES[profile].name + " · " + PROFILES[profile].fps + " fps");
  post(mode);
  clearTimeout(paintTimer);
  cancelAnimationFrame(animation);
  render();
}

// Normally align the target to the next compositor tick. If a visible
// document's animation callbacks stall, drive one paint by a deadline.
// Never replay missed frames in a burst. A hidden document ends the test.
function render(timeout = false) {
  clearTimeout(paintTimer);
  cancelAnimationFrame(animation);
  const t = clock();
  if (ended) return;
  // Final ACKs arrive before the camera authenticates the entire file.
  // The receiver stops emitting frame stats during that bounded wait.
  if (mode.phase === "data" && sender.delivered === sender.bytes.length) {
    if (t - lastFeedback > 60000) return end("Verification timed out","The receiver did not confirm the file.");
    paintTimer = setTimeout(() => render(true),500);
    return;
  }
  if (t - lastFeedback > 6000) return end("No camera feedback","Keep both pages active and check the network.");
  if (t >= nextFrame - 1) {
    if (timeout) late++;
    const profile = PROFILES[mode.profile], period = 1000 / profile.fps;
    let words;
    if (mode.phase === "probe") {
      const tag = (run ^ epoch) >>> 0;
      words = Array.from({length:profile.grid ** 2}, () => {
        const id = sample++;
        return encode(tag,id,MAX_WIRE,probeBytes(tag,id));
      });
    } else words = sender.words(profile);
    if (words) {
      paint(ctx,display.width,profile,words);
      frame++;
      if (mode.phase === "data") dataFrames++;
    }
    nextFrame = Math.max(nextFrame + period, t + period/2);
  }
  animation = requestAnimationFrame(() => render());
  paintTimer = setTimeout(() => render(true), Math.max(1, nextFrame + 9 - clock()));
}

function feedback(msg) {
  if (!mode || msg.run !== run) return;
  if (msg.type === "done" && mode.phase === "data") {
    if (!msg.ok) return end("Verification failed","The camera rejected the file. Start a new session.");
    const now = clock(), elapsed = now - sentAt;
    result = {verified:true, dataFrames, deadlinePaints:late, fileBytes:testFile.size, transferMs:elapsed, setupMs:sentAt-started, overallMs:now-started,
      overallBytesPerSecond:testFile.size*1000/(now-started),
      bytesPerSecond:testFile.size*1000/elapsed};
    set("speed", speed(result.bytesPerSecond));
    set("rate-label","Verified KiB/s");
    if (!sweep) {
      show("results",true);
      el("results").querySelector("h2").textContent = fast ? "Fast · black & white" : adaptive ? "Quick · black & white" : "Fixed mode";
    }
    return end("File verified", "The receiver authenticated the file in " + (elapsed/1000).toFixed(2) +
      " s of transfer time. Total " + (result.overallMs/1000).toFixed(2) + " s including setup and tuning.",true);
  }
  if (msg.type === "ack" && mode.phase === "data") {
    sender.acknowledge(msg.ids);
    progress(sender.delivered/sender.bytes.length);
    if (sender.delivered === sender.bytes.length) {
      lastFeedback = clock();
      set("hint","All packets acknowledged. Waiting for file authentication.");
    }
    return;
  }
  if (msg.type !== "stats" || msg.epoch !== epoch) return;
  lastFeedback = clock();
  cameraSize = [msg.width,msg.height];
  metrics(msg);
  if (mode.phase === "probe") {
    const framing = !!(fast || sweep.gate);
    const action = (fast || sweep).observe(msg,frame);
    if (action === "timeout" || action === "unstable") {
      if (!msg.seen) return end("No camera frames","Check camera access or try the 720p camera option.");
      if (!msg.locked) return end("Square not found",framingHint);
      return end("Unstable optical signal","Keep the green outline steady, let the camera focus and tilt away from reflections.");
    }
    if (action === "wait") {
      if (framing) {
        if (msg.span) set("hint",msg.unique ? "Target found. Hold steady while the camera checks the pattern." :
          "Circles found. Hold steady to focus and reduce reflections.");
        else set("hint",framingHint);
      } else {
        const done = sweep.history.length;
        progress((done+Math.min(1,msg.ms/1600))/(done+sweep.queue.length+1+(sweep.recheck ? 0 : 2)));
      }
      return;
    }
    if (fast) {
      adaptive = fast.adaptive;
      progress(0);
      return switchMode("data",adaptive.current);
    }
    if (!sweep.gate && sweep.history.length) table();
    if (action === "probe") return switchMode("probe",sweep.current);
    const ranked = sweep.ranked();
    adaptive = new Adaptive(ranked, sweep.eligible);
    progress(0);
    return switchMode("data",adaptive.current);
  }
  if (observations.length < 16000) {
    const {run:ignored,...stats} = msg;
    observations.push({...stats,profile:mode.profile,displayed:frame,acknowledgedBytes:sender.delivered,retryMs:Math.round(sender.retryMs)});
  }
  if (msg.ms > 1500 && msg.unique === 0) set("hint", msg.span ?
    "Hold steady to focus and tilt away from reflections." : framingHint);
  else if (msg.unique > 0) set("hint","Receiving packets. Hold steady with the whole square in view.");
  if (sender.delivered < sender.bytes.length && adaptive?.observe(msg)) switchMode("data",adaptive.current);
}

// Camera. At most one frame is queued for decoding. Browsers without transferable
// ImageBitmap + OffscreenCanvas fall back to an RGBA buffer on the main thread.
let inFlight = false, useBitmap = typeof OffscreenCanvas === "function" && typeof createImageBitmap === "function";
let receiver, seen, stats, ack = new Set(), verifying = false, lastProgress, lastTime = -1;
const scratch = document.createElement("canvas");
const readback = scratch.getContext("2d",{alpha:false,willReadFrequently:true});

async function startCamera() {
  el("enable").disabled = true;
  try {
    const height = Number(el("resolution").value);
    const devices = navigator.mediaDevices;
    const zoom = devices.getSupportedConstraints?.().zoom === true;
    try {
      stream = await devices.getUserMedia(captureOptions(height,zoom));
    } catch (err) {
      // A track may be usable even when this camera has no zoom.
      if (!zoom || !["NotFoundError","OverconstrainedError","TypeError","NotSupportedError"].includes(err.name)) throw err;
      stream = await devices.getUserMedia(captureOptions(height,false));
    }
    if (ended) return stopHardware();
    video.srcObject = stream;
    await video.play();
    if (ended) return;
    const track = stream.getVideoTracks()[0];
    track.onended = () => end("Camera stopped","Check camera permissions and pair again.");
    if (!pair) {
      show("receive",false);
      show("stop",true);
      stage("view");
      status("02 / RECEIVER","Scan the QR code","On the sending screen, choose New session. Keep the whole QR code in view.");
      scanner = new AbortController();
      const token = await scanInvitation(video,scanner.signal);
      scanner = null;
      if (ended) return;
      pair = await session(true,token);
      if (ended) return;
    }
    optics = new AutoCamera(track, actual => {
      if (ended) return;
      post(actual);
      const parts = [];
      if (Number.isFinite(actual.zoom)) parts.push("Zoom " + actual.zoom.toFixed(2) + "×");
      if (actual.focusMode === "continuous") parts.push("Autofocus");
      if (actual.exposureMode === "continuous") parts.push("Auto exposure");
      set("optics",parts.join(" · ") || "Using device camera defaults");
      show("optics",true);
    });
    await optics.start();
    if (ended) return;
    keepAwake();
    worker = new Worker("./decode-worker.js",{type:"module"});
    worker.onmessage = ({data}) => captured(data);
    worker.onerror = () => end("Decoder unavailable","Use an up-to-date browser and try again.");
    show("receive",false);
    show("stop",true);
    stage("view");
    status("02 / CAMERA","Camera ready","Fit the white square inside the guide, then start on the other screen.");
    if (socket) post({type:"ready"});
    else connect();
    schedule();
  } catch (e) {
    if (ended) return;
    if (scanner) return end("Scanner unavailable",e.message);
    stopHardware();
    stream = null;
    show("stop",false);
    show("receive",true);
    stage("waiting","Camera off");
    el("enable").disabled = false;
    set("hint", e.name === "NotAllowedError" ? "Allow camera access in site settings, then try again." :
      "Camera unavailable (" + e.name + "). Close other camera apps and use a secure browser tab.");
  }
}
function receiveMode(msg) {
  if (!stream || msg.type !== "mode" || !PROFILES[msg.profile] || msg.epoch <= epoch || verifying) return;
  active = true;
  mode = msg;
  epoch = msg.epoch;
  run = msg.run;
  stepStart = clock();
  stats = {type:"stats",run,epoch,rings:0,span:0,width:video.videoWidth,height:video.videoHeight,ms:0,seen:0,locked:0,valid:0,unique:0,washed:0,decodeUs:0,dropped:0};
  seen = new Set();
  if (mode.phase === "data" && !receiver) {
    optics?.report();
    receiver = new Receiver();
    sentAt = lastProgress = stepStart;
  }
  const name = PROFILES[msg.profile].name;
  status(msg.phase === "probe" ? "CALIBRATION" : "RECEIVING", name, "Keep the whole square in view.");
  set("mode",video.videoWidth + " × " + video.videoHeight);
  show("live", true);
}
function schedule() {
  if (ended) return;
  if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(capture);
  else requestAnimationFrame(capture);
}
async function capture() {
  if (ended) return;
  schedule();
  if (verifying || video.readyState < 2 || (!video.requestVideoFrameCallback && video.currentTime === lastTime)) return;
  lastTime = video.currentTime;
  if (inFlight) { if (stats) stats.dropped++; return; }
  inFlight = true;
  const width = video.videoWidth, height = video.videoHeight;
  const params = mode ? {...mode,width,height} : {phase:"align",epoch:-1,run:-1,width,height};
  params.meter = !!(optics?.actual.available & 16);
  try {
    if (useBitmap) {
      const bitmap = await createImageBitmap(video);
      if (ended) { bitmap.close(); return; }
      worker.postMessage({...params,bitmap},[bitmap]);
    } else {
      if (scratch.width !== width || scratch.height !== height) {
        scratch.width = width;
        scratch.height = height;
      }
      readback.drawImage(video,0,0,width,height);
      const pixels = readback.getImageData(0,0,width,height).data;
      worker.postMessage({...params,pixels},[pixels.buffer]);
    }
  } catch {
    inFlight = false;
    if (!useBitmap) end("Camera read failed","Try HD or 720p capture.");
    useBitmap = false;
  }
}

function outline({H,width,height}) {
  const overlay = el("overlay");
  if (overlay.width !== width || overlay.height !== height) {
    overlay.width = width;
    overlay.height = height;
  }
  const g = overlay.getContext("2d");
  g.clearRect(0,0,width,height);
  if (!H) {
    const side = 0.82*Math.min(width,height);
    g.strokeStyle = "#ffdd88";
    g.lineWidth = Math.max(width,height)/400;
    g.setLineDash([side/24,side/42]);
    g.strokeRect((width-side)/2,(height-side)/2,side,side);
    g.setLineDash([]);
    return;
  }
  g.beginPath();
  for (const [x,y] of [[0,0],[1,0],[1,1],[0,1]]) {
    const d = H[6]*x + H[7]*y + 1;
    g.lineTo((H[0]*x+H[1]*y+H[2])/d,(H[3]*x+H[4]*y+H[5])/d);
  }
  g.closePath();
  g.strokeStyle = "#37ffba";
  g.lineWidth = Math.max(width,height)/320;
  g.stroke();
}
function sendAcks() {
  if (!ack.size) return;
  const ids = [...ack];
  for (let i = 0; i < ids.length; i += 1024) post({type:"ack",run,ids:ids.slice(i,i+1024)});
  ack.clear();
}
function captured(data) {
  inFlight = false;
  if (ended || verifying) return;
  if (data.error) {
    if (data.bitmap) useBitmap = false;
    else end("Decode failed","Try lower camera resolution.");
    return;
  }
  if (data.epoch === -1 && !mode) {
    optics?.observe(data,"align",0);
    outline(data);
    const aligned = !!data.H;
    if (el("hint").dataset.aligned !== String(aligned)) {
      el("hint").dataset.aligned = String(aligned);
      set("hint", aligned ? "Square in view. Hold still and start on the sending screen." :
        "Fit all eight circles inside the dashed guide. Move back if any are cut off.");
    }
    return;
  }
  if (data.epoch !== epoch || data.run !== run) return;
  optics?.observe(data,mode.phase,PROFILES[mode.profile].grid**2);
  stats.seen++;
  stats.decodeUs += data.us;
  stats.washed += data.washed;
  if (data.H) stats.locked++;
  stats.span = projectedSide(data.H);
  // With a successful fit we report the projected side. Count candidate
  // rings only on a miss to help distinguish cropping from a poor fit.
  stats.rings = data.H ? 0 : (data.rings || 0);
  outline(data);
  stats.valid += data.packets.length;
  for (const packet of data.packets) {
    if (mode.phase === "probe") {
      seen.add(packet.id);
      stats.unique = seen.size;
    } else {
      if (receiver.add(packet)) {
        stats.unique++;
        lastProgress = clock();
      }
      if (packet.totalLength === receiver.bytes?.length && receiver.seen[packet.id]) ack.add(packet.id);
    }
  }
  if (mode.phase === "data" && receiver.complete) {
    verifying = true;
    sendAcks();
    verify();
  }
}
async function verify() {
  try {
    const file = await openFile(pair.key,run,receiver.bytes);
    if (ended) return;
    el("download").href = URL.createObjectURL(file);
    el("download").download = file.name;
    show("download",true);
    set("speed",speed(file.size * 1000/(clock()-sentAt)));
    set("rate-label","Verified KiB/s");
    optics?.report();
    post({type:"done",run,ok:true});
    end("File verified",file.name + " · " + file.size.toLocaleString() + " bytes. Camera off.",true);
  } catch {
    post({type:"done",run,ok:false});
    end("Verification failed","The file was discarded.");
  }
}
setInterval(() => { if (!ended && !verifying) sendAcks(); },100);
setInterval(() => {
  if (ended || !stats || verifying) return;
  stats.ms = Math.round(clock()-stepStart);
  post(stats);
  metrics(stats);
  if (mode.phase === "probe") progress(!stats.locked ? 0 : Math.min(1,stats.ms/1600));
  else {
    progress(receiver.unique/(receiver.seen?.length || 1));
    if (clock()-lastProgress > 30000) return end("Signal lost","No new packets for 30 seconds. Reduce glare and try again.");
  }
  set("hint", !stats.span ? "Fit all eight circles inside the dashed guide. Move back if any are cut off." :
    !stats.unique && stats.span < Math.min(stats.width,stats.height)*0.5 ?
      "Move closer while keeping the whole square in view." :
    stats.unique ? "Reading the pattern. Hold steady." : "Square found. Hold still to focus and avoid reflections.");
},250);

init().catch(e => end("Couldn’t start",e.message));
