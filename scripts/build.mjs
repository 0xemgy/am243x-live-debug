// Bundles the extension (VS Code host), the debugger bridge (runs on the CCS-bundled
// Node.js) and the graph webview. Usage: node scripts/build.mjs [--watch]
import * as esbuild from "esbuild";
import { cpSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const watch = process.argv.includes("--watch");
const dist = join(root, "dist");
mkdirSync(join(dist, "vendor"), { recursive: true });

// Third-party runtime files shipped verbatim (license-compatible: BSD-3 / MIT).
const capstone = join(root, "node_modules/@alexaltea/capstone-js");
cpSync(join(capstone, "dist/capstone.js"), join(dist, "vendor/capstone.js"));
cpSync(join(capstone, "dist/capstone.wasm"), join(dist, "vendor/capstone.wasm"));
cpSync(join(capstone, "LICENSE"), join(dist, "vendor/capstone.LICENSE"));
cpSync(join(root, "node_modules/uplot/dist/uPlot.min.css"), join(dist, "vendor/uPlot.min.css"));
cpSync(join(root, "node_modules/uplot/LICENSE"), join(dist, "vendor/uPlot.LICENSE"));
cpSync(join(root, "test/fixtures/elf"), join(dist, "demo"), { recursive: true });
cpSync(join(root, "test/fixtures/src"), join(dist, "demo/src"), { recursive: true });
cpSync(join(root, "webview/graph.html"), join(dist, "graph.html"));

const common = { bundle: true, sourcemap: true, logLevel: "info", minify: false };
const configs = [
  {
    ...common,
    entryPoints: [join(root, "src/extension.ts")],
    outfile: join(dist, "extension.js"),
    platform: "node",
    format: "cjs",
    target: "node18",
    external: ["vscode"],
  },
  {
    // Runs on the Node.js shipped with CCS (version unknown, so target conservatively).
    ...common,
    entryPoints: [join(root, "src/bridge/main.ts")],
    outfile: join(dist, "bridge.js"),
    platform: "node",
    format: "cjs",
    target: "node16",
  },
  {
    ...common,
    entryPoints: [join(root, "webview/graph.ts")],
    outfile: join(dist, "graph.js"),
    platform: "browser",
    format: "iife",
    target: "es2020",
  },
];

if (watch) {
  for (const c of configs) (await esbuild.context(c)).watch();
} else {
  await Promise.all(configs.map((c) => esbuild.build(c)));
}
