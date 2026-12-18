// Use the same Reed–Solomon implementation as Facet. No external CDN on either device.
import { createRequire, stripTypeScriptTypes } from "node:module";
import { readFile, writeFile } from "node:fs/promises";

// Reuse the web app's pinned QR reader. Only the pairing worker loads it.
const web = createRequire(new URL("../web/package.json",import.meta.url));
if (web("jsqr/package.json").version !== "1.4.0") throw Error("Expected jsqr@1.4.0");
const license = await readFile(web.resolve("jsqr/LICENSE"), "utf8");
const reader = await readFile(web.resolve("jsqr"), "utf8");
await writeFile(new URL("public/jsqr.js", import.meta.url),
  "/*! jsQR 1.4.0 https://github.com/cozmo/jsQR\n" + license + "\n*/\n" + reader);

for (const name of ["gf256", "rs"]) {
  const src = await readFile(new URL("../../packages/core/src/fec/" + name + ".ts", import.meta.url), "utf8");
  const js = stripTypeScriptTypes(src).replace('from "./gf256"', 'from "./gf256.js"');
  await writeFile(new URL("public/" + name + ".js", import.meta.url), js);
}

// Also emit one ES module for deployments through the Cloudflare API.
// The public files and response headers are identical to the Wrangler setup.
import { mkdir, readdir } from "node:fs/promises";
const assets = {};
for (const file of await readdir(new URL("./public/", import.meta.url))) {
  if (!/^[a-z0-9-]+\.(js|html|css)$/.test(file)) continue;
  const type = file.endsWith(".js") ? "text/javascript" : file.endsWith(".css") ? "text/css" : "text/html";
  assets["/" + file] = [type, await readFile(new URL("public/" + file,import.meta.url), "utf8")];
}
const worker = await readFile(new URL("worker.js",import.meta.url), "utf8");
const inline = `
const assets = ${JSON.stringify(assets)};
function asset(request) {
  const path = new URL(request.url).pathname;
  const item = assets[path === "/" ? "/index.html" : path];
  if (!item) return new Response(null, {status:404});
  return new Response(request.method === "HEAD" ? null : item[1], {
    headers:{"Content-Type":item[0] + "; charset=utf-8"}
  });
}
`;
await mkdir(new URL("dist/",import.meta.url),{recursive:true});
await writeFile(new URL("dist/worker.mjs",import.meta.url),
  worker.replace("await env.ASSETS.fetch(request)", "asset(request)") + inline);
