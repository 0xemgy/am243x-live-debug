import { test, after } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { CoreConfig, Target, TargetConfig } from "../../src/backend/target";

const root = join(__dirname, "../..");
const elf = (i: number) => join(root, "test/fixtures/elf", `core${i}.out`);
const targets: Target[] = [];

async function connect(cores: Partial<CoreConfig>[], extra: Partial<TargetConfig> = {}): Promise<Target> {
  const t = await Target.connect({
    backend: "simulator",
    bridgeScript: join(root, "dist/bridge.js"),
    nodePath: process.execPath,
    cores: cores.map((c, i) => ({ name: `R5FSS${i >> 1}_${i & 1}`, match: `Cortex_R5_${i >> 1}_${i & 1}`, program: elf(i), ...c })),
    ...extra,
  });
  targets.push(t);
  return t;
}

const fnAtPc = async (t: Target, i: number) => t.cores[i].dwarf!.findFunction(Number(await t.readRegister(t.cores[i], "PC")))?.name;

after(async () => {
  for (const t of targets) await t.dispose();
});

test("runTo: main (default), another symbol, false (entry point), run (deferred)", async () => {
  const t = await connect([{}, { runTo: "pid_step" }, { runTo: false }, { runTo: "run" }]);
  assert.equal(await fnAtPc(t, 0), "main");
  assert.equal(await fnAtPc(t, 1), "pid_step");
  assert.equal(Number(await t.readRegister(t.cores[2], "PC")), t.cores[2].dwarf!.elf.entry & ~1);
  // "run" waits for its debug session (configurationDone) to start the core
  assert.equal(t.cores[3].startPending, true);
  assert.equal(t.cores[3].halted, true);
  for (const c of t.cores) assert.equal(c.halted, true);
});

test("runToMain: false still means stay at the entry point", async () => {
  const t = await connect([{ runToMain: false }]);
  assert.equal(Number(await t.readRegister(t.cores[0], "PC")), t.cores[0].dwarf!.elf.entry & ~1);
});

test("restartAll: system reset reruns initScript, reloads the program and applies runTo", async () => {
  const dir = mkdtempSync(join(tmpdir(), "am243x-"));
  const init = join(dir, "init.js");
  writeFileSync(init, "module.exports = () => { globalThis.__initRuns = (globalThis.__initRuns || 0) + 1; return globalThis.__initRuns; };");
  const count = join(dir, "count.js");
  writeFileSync(count, "module.exports = () => globalThis.__initRuns || 0;");
  const t = await connect([{}, { runTo: "pid_step" }], { initScript: init });
  const c0 = t.cores[0];
  const v = c0.dwarf!.global("g_tcm_counter")!;
  await t.writeMemory(c0, v.address!, new Uint8Array([1, 2, 3, 4]));
  await t.run(c0);
  let restarted = false;
  t.once("restarted", () => (restarted = true));
  await t.restartAll("systemReset");
  assert.equal(restarted, true);
  assert.equal(await t.runScript(count), 2);
  assert.deepEqual([...(await t.readMemory(c0, v.address!, 4))], [0x34, 0x12, 0, 0], "program reloaded");
  assert.equal(c0.halted, true);
  assert.equal(await fnAtPc(t, 0), "main");
  assert.equal(await fnAtPc(t, 1), "pid_step");
});

test("restartAll: cpuReset and pc modes", async () => {
  const t = await connect([{ runTo: "pid_step" }, { runTo: "run" }]);
  await t.restartAll("cpuReset");
  assert.equal(await fnAtPc(t, 0), "pid_step");
  // after a restart, runTo "run" runs at once (the breakpoints are already set)
  assert.equal(t.cores[1].halted, false);
  assert.equal(t.cores[1].startPending, false);
  await t.restartAll("pc");
  assert.equal(await fnAtPc(t, 0), "pid_step");
  assert.equal(t.cores[1].halted, false);
});

test("restartAll: system reset unavailable gives a clear error", async () => {
  const t = await connect([{}]);
  const orig = t.resetTypes.bind(t);
  t.resetTypes = async () => (await orig(t.cores[0])).filter((x) => !/system/i.test(x));
  await assert.rejects(t.restartAll("systemReset"), /no system reset/);
});
