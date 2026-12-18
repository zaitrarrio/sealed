// One repeatable engineering round. The results use their own units. No
// synthetic metric is converted to a prediction of verified camera goodput.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

process.chdir(fileURLToPath(new URL(".", import.meta.url)));
const full = process.argv.includes("--full");
const out = "dist/iteration";
mkdirSync(out,{recursive:true});
const execute = (...args) => execFileSync(process.execPath,args,{encoding:"utf8",maxBuffer:16*1024*1024});
execute("build.mjs");
const hashes = {};
const run = (key, ...args) => {
  console.error("Measuring " + key);
  const data = execute(...args);
  writeFileSync(out+"/"+key+".json",data);
  hashes[key] = createHash("sha256").update(data).digest("hex");
  return JSON.parse(data);
};
const geometry = run("geometry","experiments/geometry.mjs","--mono");
const control = run("adaptation","experiments/adaptation.mjs");
const fixed = run("fixed-timeout","experiments/repair.mjs","--fixed-rto");
const repair = run("repair","experiments/repair.mjs");
const freq = run("frequency","experiments/frequency.mjs");
const stripes = run("stripes","experiments/stripes.mjs","--frames=17","--seed=292130");
const color = run("color","experiments/color.mjs");
const gray = run("gray","experiments/grayscale.mjs");
const holdout = run("gray-holdout","experiments/grayscale.mjs","--side=640");
const args = ["bench.mjs","--node","--json","--mono",full ? "--frames=5" : "--frames=2"];
const raw = run("direct",...args,"--gain=0");
const corrected = run("equalized",...args,"--gain=40");
if (full) run("all-profiles","bench.mjs","--node","--json","--height=1080","--frames=5");

const sum = (rows,key) => rows.reduce((n,row) => n+row[key],0);
const groups = corrected.scenes.filter(s=>!s.blind).map(s => {
  const measure = report => report.rows.filter(r=>r.scene===s.name);
  return {scene:s.name, slots:sum(measure(raw),"slots"), direct:sum(measure(raw),"accepted"),
    equalized:sum(measure(corrected),"accepted")};
});
const slow = report => report.results.find(r=>r.setting.name==="slow acknowledgments").deployed.goodputKiBs;
const arm = geometry.results.all;
const relevant = report => report.rows.filter(x=>x.grid===10 && x.condition==="combined")
  .map(({mode,slots,accepted})=>({mode,slots,accepted}));
const criteria = {
  geometry: geometry.checks.everyVisibleFrameWithinTolerance && geometry.checks.noStalePose &&
    geometry.checks.immediateReacquisition,
  integrity: [color,gray,holdout,stripes].every(x=>x.falseAccepts===0) &&
    [raw,corrected].every(x=>sum(x.rows,"falseAccepts")===0),
  recovery: repair.results.every(({setting,deployed}) =>
    deployed.verified === (setting.frameLoss===1 ? 0 : deployed.trials)),
  delay: slow(repair) >= slow(fixed),
  controller: control.scenarios.every(x => x.auto.median.pctIdeal >= x.legacy.median.pctIdeal) &&
    control.scenarios[0].auto.median.maxStallS < control.scenarios[0].legacy.median.maxStallS,
  equalization: sum(groups,"equalized") >= sum(groups,"direct") &&
    groups.every(r=>r.equalized>=r.direct*0.95),
};
const summary = {
  full, engine:process.version,
  moduleSha256:createHash("sha256").update(readFileSync("dist/worker.mjs")).digest("hex"),
  notice:"Synthetic experiments. Decode times, packet yield and simulated clocks do not measure physical transfer speed.",
  criteria, monoYield:groups,
  registrationMs:{cold:arm.cold.geometryMs,tracked:arm.tracked.geometryMs},
  combinedLuma:{px560:relevant(gray),px640:relevant(holdout)},
  layout:{slots:stripes.slotsPerScene, accepted:stripes.summary},
  controller:control.scenarios.map(r=>({phases:r.phases,legacy:r.legacy.median,auto:r.auto.median})),
  delay700KiBs:{fixed:slow(fixed),adaptive:slow(repair)},
  frequency:freq.results, evidenceSHA256:hashes,
};
writeFileSync(out+"/summary.json",JSON.stringify(summary,null,2)+"\n");
console.table(groups);
console.table(criteria);
assert.ok(Object.values(criteria).every(Boolean), "A synthetic gate failed. Review dist/iteration/summary.json");
