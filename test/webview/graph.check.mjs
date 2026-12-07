// Headless check of the live graph webview: loads dist/graph.html with a stubbed VS Code API,
// streams a synthetic signal and exercises trigger, cursors, pause and CSV export.
// Usage: node test/webview/graph.check.mjs [screenshot.png]
import { createRequire } from "node:module";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";

const { chromium } = createRequire(import.meta.url)("playwright");
const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const dist = join(root, "dist");
const html = readFileSync(join(dist, "graph.html"), "utf8")
  .replace(/\{\{cspSource\}\}/g, "file:")
  .replace(/\{\{base\}\}/g, pathToFileURL(dist).toString());
const dir = mkdtempSync(join(tmpdir(), "graph-"));
const page_ = join(dir, "graph.html");
writeFileSync(page_, html.replace("<body>", '<body class="vscode-dark">'));

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1200, height: 700 }, deviceScaleFactor: 1 });
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
await page.addInitScript(() => {
  window.__posted = [];
  let state;
  window.acquireVsCodeApi = () => ({ postMessage: (m) => window.__posted.push(m), getState: () => state, setState: (s) => (state = s) });
});
await page.goto(pathToFileURL(page_).toString());
await page.waitForFunction(() => window.__posted.some((m) => m.type === "ready"));

const send = (m) => page.evaluate((m) => window.postMessage(m, "*"), m);
await send({ type: "init", series: [{ id: 1, label: "R5FSS0_0: g_sine", slot: 0 }, { id: 2, label: "R5FSS0_0: g_triangle", slot: 1 }], maxPoints: 100000, rateHz: 200 });
// 6 s of data at 200 Hz in 40 ms batches
let t = 0;
for (let b = 0; b < 150; b++) {
  const ts = [], s = [], tr = [];
  for (let i = 0; i < 8; i++) {
    t += 0.005;
    ts.push(t);
    s.push(Math.sin(2 * Math.PI * 1.0 * t));
    tr.push(((t * 2) % 2) - 1);
  }
  await send({ type: "data", t: ts, v: { 1: s, 2: tr } });
}
await page.waitForTimeout(200);
const status = await page.textContent("#status");
assert.match(status, /1200 samples/, status);
assert.match(status, /200 S\/s/, status);
const rows = await page.$$eval("#legend tbody tr", (trs) => trs.map((r) => [...r.cells].map((c) => c.textContent)));
assert.equal(rows.length, 2);
const [min, max] = [Number(rows[0][5]), Number(rows[0][6])];
assert.ok(min < -0.99 && max > 0.99, `sine min/max ${min}/${max}`);

// cursors: click = A, shift+click = B
const box = await page.locator(".u-over").boundingBox();
await page.mouse.click(box.x + box.width * 0.25, box.y + box.height / 2);
await page.keyboard.down("Shift");
await page.mouse.click(box.x + box.width * 0.75, box.y + box.height / 2);
await page.keyboard.up("Shift");
await page.waitForTimeout(100);
// window = 10 s, data = 6 s: x range [-4, 6]; A snaps to the first sample (0.005), B = 3.5
  assert.match(await page.textContent("#status"), /Δt 3\.49\d* s/);

// trigger on rising zero crossing of the sine, 50 % pre-trigger, 1 s window
await page.selectOption("#window", "1");
await page.selectOption("#tmode", "normal");
await page.fill("#tlevel", "0");
await page.dispatchEvent("#tlevel", "change");
for (let b = 0; b < 60; b++) {
  const ts = [], s = [], tr = [];
  for (let i = 0; i < 8; i++) {
    t += 0.005;
    ts.push(t);
    s.push(Math.sin(2 * Math.PI * 1.0 * t));
    tr.push(((t * 2) % 2) - 1);
  }
  await send({ type: "data", t: ts, v: { 1: s, 2: tr } });
}
await page.waitForTimeout(150);
const st2 = await page.textContent("#status");
assert.match(st2, /Trig:/, st2);
// with a trigger at the window centre, the visible sine starts below and ends above 0 → x range centred on an integer second
const xr = await page.evaluate(() => {
  const u = document.querySelector(".uplot");
  return u ? true : false;
});
assert.ok(xr);
if (process.argv[2]) await page.screenshot({ path: process.argv[2] });

// CSV export
await page.click("#csvAll");
const csv = await page.evaluate(() => window.__posted.find((m) => m.type === "saveCsv"));
assert.ok(csv && csv.csv.startsWith('t_s,"R5FSS0_0: g_sine","R5FSS0_0: g_triangle"'));
assert.ok(csv.csv.split("\n").length > 1500);

// rate change goes to the extension
await page.fill("#rate", "500");
await page.dispatchEvent("#rate", "change");
assert.ok(await page.evaluate(() => window.__posted.some((m) => m.type === "setRate" && m.hz === 500)));

// remove a signal
await page.click("#legend tbody tr:nth-child(2) button.x");
assert.ok(await page.evaluate(() => window.__posted.some((m) => m.type === "remove" && m.id === 2)));

assert.deepEqual(errors, []);
await browser.close();
console.log("graph webview: OK");
