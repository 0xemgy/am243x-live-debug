import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { Target } from "../../src/backend/target";
import { LiveWatchEngine, SampleBatch, WatchEntry } from "../../src/live/liveWatch";

const root = join(__dirname, "../..");
const elf = (i: number) => join(root, "test/fixtures/elf", `core${i}.out`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond: () => boolean, ms = 3000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timeout waiting for condition");
    await sleep(10);
  }
}

let t: Target;
let lw: LiveWatchEngine;

before(async () => {
  t = await Target.connect({
    backend: "simulator",
    bridgeScript: join(root, "dist/bridge.js"),
    nodePath: process.execPath,
    cores: [0, 1].map((i) => ({ name: `R5FSS0_${i}`, match: `Cortex_R5_0_${i}`, program: elf(i) })),
  });
  lw = new LiveWatchEngine();
  lw.attach(t);
});

after(async () => {
  lw?.dispose();
  await t?.dispose();
});

test("resolves expressions to address/type, reports errors per entry", async () => {
  const a = await lw.add({ core: "R5FSS0_0", expr: "g_counter" });
  const b = await lw.add({ core: "R5FSS0_0", expr: "g_motor.pid.kp" });
  const c = await lw.add({ core: "R5FSS0_1", expr: "g_tcm_counter" });
  const d = await lw.add({ core: "R5FSS0_0", expr: "no_such_var" });
  const e = await lw.add({ core: "R5FSS0_0", expr: "1 + 2" });
  const f = await lw.add({ core: "R5FSS0_0", expr: "g_samples[3]" });
  assert.equal(a.error, undefined);
  assert.equal(a.size, 4);
  assert.equal(b.error, undefined);
  assert.equal(c.coreIndex, 1);
  assert.equal(c.region, "tcm");
  assert.ok(d.error);
  assert.match(e.error!, /not a memory location/);
  assert.equal(f.size, 2);
});

test("samples non-intrusively while running, at per-entry rates", async () => {
  const batches: SampleBatch[] = [];
  const onSamples = (b: SampleBatch) => batches.push(b);
  lw.on("samples", onSamples);
  const counter = lw.entries.find((x) => x.spec.expr === "g_counter")!;
  const tcm = lw.entries.find((x) => x.spec.expr === "g_tcm_counter")!;
  lw.setRate(counter.id, 100);
  lw.setRate(tcm.id, 25);
  await t.runAll();
  await waitFor(() => t.cores.every((c) => !c.halted));
  await waitFor(() => batches.length >= 40, 5000);
  lw.off("samples", onSamples);
  const ca = batches.filter((b) => b.values.has(counter.id)).map((b) => b.values.get(counter.id)!);
  const ta = batches.filter((b) => b.values.has(tcm.id)).map((b) => b.values.get(tcm.id)!);
  assert.ok(ca.length > ta.length * 2, `rate divider: ${ca.length} vs ${ta.length}`);
  assert.ok(ca[ca.length - 1] > ca[0], "g_counter increases while running");
  assert.ok(ta[ta.length - 1] > ta[0], "TCM counter (via global alias) increases while running");
  // timestamps monotonic
  for (let i = 1; i < batches.length; i++) assert.ok(batches[i].t >= batches[i - 1].t);
  // cores stay running: sampling is non-intrusive
  assert.ok(t.cores.every((c) => !c.halted));
});

test("writes a value while running", async () => {
  const kp = lw.entries.find((x) => x.spec.expr === "g_motor.pid.kp")!;
  await lw.write(kp, "3.25");
  await waitFor(() => kp.value !== undefined && Math.abs(Number(kp.value) - 3.25) < 1e-6, 2000);
  assert.ok(t.cores.every((c) => !c.halted));
});

test("pause stops updates; removing entries rebuilds the sampler", async () => {
  let n = 0;
  const onUpdate = (_: WatchEntry[]) => n++;
  lw.on("update", onUpdate);
  lw.setPaused(true);
  await sleep(200);
  n = 0;
  await sleep(200);
  assert.equal(n, 0);
  lw.setPaused(false);
  await waitFor(() => n > 0);
  lw.clear();
  await sleep(150);
  n = 0;
  await sleep(150);
  assert.equal(n, 0);
  lw.off("update", onUpdate);
});

test("haltReadResume mode reads through the core and resumes it", async () => {
  lw.accessMode = "haltReadResume";
  const e = await lw.add({ core: "R5FSS0_0", expr: "g_counter", rateHz: 10 });
  const vals: number[] = [];
  const onUpdate = (u: WatchEntry[]) => u.includes(e) && e.value !== undefined && vals.push(Number(e.value));
  lw.on("update", onUpdate);
  await waitFor(() => vals.length >= 3, 4000);
  lw.off("update", onUpdate);
  assert.ok(vals[vals.length - 1] > vals[0]);
  lw.clear();
  lw.accessMode = "dap";
  await sleep(200);
  await waitFor(() => !t.cores[0].halted);
  await t.haltAll();
});
