import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { Target } from "../../src/backend/target";
import { decodeScalar } from "../../src/dwarf/values";
import { resolveType } from "../../src/dwarf/dwarf";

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

before(async () => {
  t = await Target.connect({
    backend: "simulator",
    bridgeScript: join(root, "dist/bridge.js"),
    nodePath: process.execPath,
    cores: [0, 1, 2, 3].map((i) => ({ name: `R5FSS${i >> 1}_${i & 1}`, match: `Cortex_R5_${i >> 1}_${i & 1}`, program: elf(i) })),
  });
});

after(async () => {
  await t?.dispose();
});

test("connects 4 cores + DAP, all halted at main after load", async () => {
  assert.equal(t.cores.length, 4);
  assert.equal(t.dapKey, "dap");
  for (const c of t.cores) {
    assert.equal(c.halted, true);
    const pc = Number(await t.readRegister(c, "PC"));
    assert.equal(c.dwarf!.findFunction(pc)?.name, "main");
  }
});

test("run, live (non-intrusive) reads incl. TCM translation, halt", async () => {
  const c = t.cores[1];
  const states: boolean[] = [];
  const onState = (core: any, h: boolean) => core === c && states.push(h);
  t.on("state", onState);
  const tcmVar = c.dwarf!.global("g_tcm_counter")!;
  assert.equal(tcmVar.address, 0x100);
  const before = await t.readMemory(c, tcmVar.address!, 4);
  await t.run(c);
  await waitFor(() => !c.halted);
  await sleep(100);
  // running: must go through the DAP with the 0x100 -> 0x78200100 translation
  const during = await t.readMemory(c, tcmVar.address!, 4);
  const a = decodeScalar(before, 0, tcmVar.type);
  const b = decodeScalar(during, 0, tcmVar.type);
  assert.ok(Number(b) > Number(a), `tcm counter should increase (${a} -> ${b})`);
  const viaGlobal = await t.readGlobal(0x78200100, 4);
  assert.ok(Number(decodeScalar(viaGlobal, 0, tcmVar.type)) >= Number(b));
  await t.halt(c);
  await waitFor(() => c.halted);
  assert.equal(c.lastReason, "pause");
  t.off("state", onState);
  assert.deepEqual(states.slice(0, 1), [false]);
});

test("breakpoint hit by address halts with state event", async () => {
  const c = t.cores[0];
  const fn = c.dwarf!.functionByName("update_samples")!;
  const bp = await t.call<number>(c.key, "breakpoints.add", BigInt(fn.low));
  await t.run(c);
  await waitFor(() => c.halted);
  const pc = Number(await t.readRegister(c, "PC"));
  assert.equal(pc, fn.low);
  await t.call(c.key, "breakpoints.remove", bp);
});

test("breakpoint by file:line and source step", async () => {
  const c = t.cores[2];
  const loc = c.dwarf!.addressesForLine("app.c", 71)!; // g_tcm_counter++
  const bp = await t.call<number>(c.key, "breakpoints.add", "app.c", 71);
  await t.run(c);
  await waitFor(() => c.halted);
  assert.equal(Number(await t.readRegister(c, "PC")), loc.addresses[0]);
  await t.call(c.key, "breakpoints.remove", bp);
  await t.step(c, "over");
  const line = c.dwarf!.lineForAddress(Number(await t.readRegister(c, "PC")))!;
  assert.notEqual(line.line, 71);
  const frames = await t.call<any>(c.key, "callstack.fetch");
  assert.equal(frames.frames[0].functionName, "main");
});

test("simultaneous run/halt of all cores", async () => {
  await t.runAll();
  await waitFor(() => t.cores.every((c) => !c.halted));
  await t.haltAll();
  await waitFor(() => t.cores.every((c) => c.halted));
});

test("sampler streams DAP reads while running", async () => {
  const c = t.cores[3];
  const g = c.dwarf!.global("g_sine")!;
  const got: any[] = [];
  const on = (s: any) => got.push(s);
  t.on("samples", on);
  await t.run(c);
  await t.setSampler([{ address: g.address!, length: 4 }], 10);
  await sleep(300);
  await t.setSampler([], 10);
  t.off("samples", on);
  await t.halt(c);
  assert.ok(got.length >= 10, `expected >=10 sample batches, got ${got.length}`);
  const values = new Set(got.map((s) => decodeScalar(s.data[0], 0, g.type)));
  assert.ok(values.size > 3, "sine should change over time");
  assert.equal(resolveType(g.type).kind, "base");
});

test("memory errors are reported, not fatal", async () => {
  const c = t.cores[0];
  await assert.rejects(t.readMemory(c, 0xf0000000, 16), /bus error/);
  const ok = await t.readMemory(c, 0x70080000, 16);
  assert.equal(ok.length, 16);
});

test("register groups and peripheral bitfields", async () => {
  const c = t.cores[0];
  const root = await t.call<any>(c.key, "registers.getRegisterGroups", "");
  assert.ok(root.groups.length >= 3);
  const per = await t.call<any>(c.key, "registers.getRegisterGroups", "Peripherals.GTC0");
  assert.ok(per.registers.some((r: any) => r.name === "CNTCV_LO" && r.location !== undefined));
  const bfs = await t.call<any>(c.key, "registers.getBitfields", "GTC0_CNTCR");
  assert.ok(bfs.some((b: any) => b.name === "EN"));
});
