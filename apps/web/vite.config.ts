import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite";

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "VITE_");
  const managed = env.VITE_SEALED_MANAGED !== undefined && env.VITE_SEALED_MANAGED !== "0";
  return {
    plugins: [react(), {
      name: "sealed-isolated-entry",
      transformIndexHtml: {
        order: "pre",
        handler(html) {
          if (!managed) return html;
          return html.replace("/src/main.tsx", "/src/enterprise/main.tsx")
            .replace(/<link rel="icon"[^>]*>/, "")
            .replace(/<meta name="description"[^>]*>/, "")
            .replace("<title>Sealed</title>", "<title>Sealed Enterprise</title>");
        },
      },
    }],
    publicDir: managed ? false : "public",
    worker: { format: "es" },
    build: { target: "es2022", sourcemap: !managed && !env.VITE_GIT_SHA, chunkSizeWarningLimit: 1200 },
    server: { host: "0.0.0.0", port: 5173, strictPort: true, allowedHosts: [".trycloudflare.com"] },
    preview: { host: "0.0.0.0", port: 5173, strictPort: true },
    optimizeDeps: { include: managed ? [] : ["qrcode", "qrcode/lib/core/qrcode", "jsqr", "fflate", "zod"] },
  };
});
