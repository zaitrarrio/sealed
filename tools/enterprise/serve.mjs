// A signed, immutable static site with no relay, fallback or upload route.
import { createServer } from "node:http";
import { extname } from "node:path";
import { pathToFileURL } from "node:url";
import { loadRelease } from "./release.mjs";

const mime = new Map([
  [".css", "text/css"], [".js", "text/javascript"], [".svg", "image/svg+xml"],
  [".html", "text/html"], [".png", "image/png"], [".woff2", "font/woff2"],
]);
const headers = {
  "Cache-Control": "no-store",
  "Content-Security-Policy": [
    "default-src 'none'", "base-uri 'none'", "connect-src 'none'", "frame-ancestors 'none'",
    "form-action 'none'", "object-src 'none'", "script-src 'self'", "style-src 'self'",
    "img-src 'self' blob: data:", "font-src 'self'", "worker-src 'none'",
  ].join("; "),
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), usb=()",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
};
const routes = new Set(["/", "/index.html", "/enterprise", "/enterprise/"]);

// A global ceiling bounds CPU and memory without a per-client identifier table.
// The site ingress must apply per-principal budgets before forwarding traffic.
export function handler(files, now = () => performance.now()) {
  let budget = 300;
  let last = now();
  return (req, res) => {
    const t = now();
    budget = Math.min(300, budget + Math.max(t - last, 0) * 0.03);
    last = t;
    const end = (status, extra = {}, bytes) => {
      res.writeHead(status, { ...headers, ...extra });
      res.end(req.method === "HEAD" ? undefined : bytes);
    };
    if (budget < 1) return end(429, { "Retry-After": "1" });
    budget -= 1;
    if (req.headers.host !== "127.0.0.1:7080") return end(421);
    if (!["GET", "HEAD"].includes(req.method)) return end(405, { Allow: "GET, HEAD" });
    if (req.headers["transfer-encoding"] || Number(req.headers["content-length"] ?? "0") !== 0) return end(400);
    const path = routes.has(req.url) ? "/index.html" : req.url;
    if (path !== "/index.html" && path !== "/favicon.svg" && !/^\/assets\/[\w.-]+$/.test(path)) return end(404);
    const bytes = files.get(path);
    const type = mime.get(extname(path));
    if (!bytes || !type) return end(404);
    return end(200, { "Content-Type": type, "Content-Length": String(bytes.length) }, bytes);
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 7) throw new Error("serve.mjs DIST MANIFEST REV SIG PINNED_PUBKEY");
  const files = loadRelease(...process.argv.slice(2));
  const server = createServer({ headersTimeout: 5000, requestTimeout: 10000, maxHeaderSize: 8192 }, handler(files));
  server.maxConnections = 128;
  server.maxRequestsPerSocket = 100;
  if (process.env.SEALED_SOCKET) {
    process.umask(0o007);
    server.listen(process.env.SEALED_SOCKET);
  } else {
    server.listen(7080, "127.0.0.1");
  }
  const shutdown = () => server.close();
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}
