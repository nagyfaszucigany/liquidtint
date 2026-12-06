import type { Plugin } from "vite";
import { defineConfig } from "vitest/config";
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, relative, sep } from "node:path";

function collectFiles(root: string, dir: string, out: string[]): void {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const info = statSync(full);
    if (info.isDirectory()) {
      collectFiles(root, full, out);
    } else {
      out.push("/" + relative(root, full).split(sep).join("/"));
    }
  }
}

function veilPrecache(): Plugin {
  let outDir = "dist";
  return {
    name: "veil-precache",
    apply: "build",
    configResolved(config) {
      outDir = config.build.outDir;
    },
    closeBundle() {
      const files: string[] = [];
      collectFiles(outDir, outDir, files);
      const shell = files
        .filter((f) => f !== "/sw.js" && !f.endsWith(".map"))
        .sort();
      const hash = createHash("sha256");
      for (const file of shell) {
        hash.update(file);
        hash.update(readFileSync(join(outDir, file)));
      }
      const version = hash.digest("hex").slice(0, 16);
      const swPath = join(outDir, "sw.js");
      const source = readFileSync(swPath, "utf8");
      const next = source
        .replace("\"__VEIL_PRECACHE__\"", JSON.stringify(shell))
        .replace("__VEIL_CACHE_VERSION__", version);
      writeFileSync(swPath, next);
    },
  };
}

export default defineConfig({
  build: {
    target: "es2022",
    outDir: "dist",
    assetsDir: "assets",
    sourcemap: false,
    cssCodeSplit: false,
    modulePreload: { polyfill: false },
  },
  server: {
    port: 5173,
    proxy: {
      "/api": "http://127.0.0.1:8090",
      "/healthz": "http://127.0.0.1:8090",
      "/ws": { target: "ws://127.0.0.1:8090", ws: true },
    },
  },
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
  },
  plugins: [veilPrecache()],
});
