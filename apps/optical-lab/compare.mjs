// Compare two sets of exported hardware measurements, including failures.
// Each folder is one device pair, lighting setup and input size. Give
// corresponding trials identical filenames. Keep disconnected trials too.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

function percentile(xs, q) {
  return xs.length ? [...xs].sort((a,b)=>a-b)[Math.ceil(xs.length*q)-1] : null;
}
function summarize(runs) {
  const accepted = runs.filter(r=>r.verified);
  const good = accepted.reduce((sum,r)=>sum+r.fileBytes,0);
  const total = runs.reduce((sum,r)=>sum+r.overallMs,0);
  return {
    attempts:runs.length, verified:accepted.length,
    successFraction:accepted.length/runs.length, overallBps:1000*good/total,
    medianVerifiedBps:percentile(accepted.map(r=>1000*r.fileBytes/r.transferMs),0.5),
    medianOverallMs:percentile(runs.map(r=>r.overallMs),0.5),
    p95OverallMs:percentile(runs.map(r=>r.overallMs),0.95),
  };
}
export function compare(a,b) {
  if (!a.length || a.length!==b.length) throw Error("Expected complete pairs of trials.");
  const size = a[0].result?.fileBytes;
  for (const [i,pair] of a.map((r,i)=>[r,b[i]]).entries()) {
    for (const trial of pair) {
      const r = trial.result;
      if (!r || !Number.isSafeInteger(size) || size<=0 || size!==r.fileBytes ||
          !Number.isFinite(r.overallMs) || r.overallMs<=0 || typeof r.verified!=="boolean" ||
          (r.verified && !(Number.isFinite(r.transferMs) && r.transferMs>0 && r.transferMs<=r.overallMs)))
        throw Error("Invalid result or unmatched size in trial " + (i+1));
      if (trial.displayPixels !== a[0].displayPixels ||
          (trial.cameraSize && a[0].cameraSize && String(trial.cameraSize)!==String(a[0].cameraSize)))
        throw Error("Group measurements by display and sensor resolution first.");
    }
  }
  const baseline = summarize(a.map(x=>x.result)), candidate = summarize(b.map(x=>x.result));
  const checks = {
    atLeastFivePairs:a.length>=5,
    allCandidatesVerified:candidate.successFraction===1,
    verifiedBytesPerElapsedSecond:baseline.overallBps>0 && candidate.overallBps>=baseline.overallBps*1.1,
    tailWithinTenPercent:candidate.p95OverallMs<=baseline.p95OverallMs*1.1,
  };
  return {fileBytes:size,baseline,candidate,checks,advanceToReplication:Object.values(checks).every(Boolean)};
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [a,b] = process.argv.slice(2);
  if (!a || !b) throw Error("Usage: node compare.mjs reference-folder candidate-folder");
  const names = dir => readdirSync(dir).filter(f=>f.endsWith(".json")).sort();
  const files = names(a);
  if (JSON.stringify(files)!==JSON.stringify(names(b))) throw Error("Match trial filenames in both directories.");
  const read = dir => files.map(f=>JSON.parse(readFileSync(join(dir,f),"utf8")));
  console.log(JSON.stringify(compare(read(a),read(b)),null,2));
}
