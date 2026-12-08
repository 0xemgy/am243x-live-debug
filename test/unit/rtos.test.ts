import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { Target } from "../../src/backend/target";
import { FreeRtosAwareness } from "../../src/rtos/freertos";
import { CallFrameInfo } from "../../src/dwarf/cfi";

const root = join(__dirname, "../..");
const elf = join(root, "test/fixtures/elf/core0.out");
let t: Target;

before(async () => {
  t = await Target.connect({
    backend: "simulator",
    bridgeScript: join(root, "dist/bridge.js"),
    nodePath: process.execPath,
    cores: [{ name: "R5FSS0_0", match: "Cortex_R5_0_0", program: elf }],
  });
});
after(async () => t?.dispose());

test("CFI rows of the fixture", () => {
  const d = t.cores[0].dwarf!;
  const cfi = new CallFrameInfo(d.elf);
  assert.ok(cfi.available);
  const main = d.functionByName("main")!;
  assert.ok(cfi.rowAt(main.high - 4));
});

test("FreeRTOS: detects the kernel, lists tasks with states, unwinds blocked tasks", async () => {
  const c = t.cores[0];
  const d = c.dwarf!;
  const rtos = FreeRtosAwareness.detect(d);
  assert.ok(rtos, "kernel detected");
  const read = (a: number, n: number) => t.readMemory(c, a, n);
  const snap = await rtos.snapshot(read, { stackUsage: true });
  const byName = new Map(snap.tasks.map((x) => [x.name, x]));
  assert.deepEqual([...byName.keys()].sort(), ["IDLE", "comm", "main", "sensor"]);
  assert.equal(byName.get("main")!.state, "running");
  assert.equal(byName.get("sensor")!.state, "blocked");
  assert.equal(byName.get("comm")!.state, "suspended");
  assert.equal(byName.get("IDLE")!.state, "ready");
  assert.equal(byName.get("sensor")!.priority, 3);
  assert.equal(snap.tick, 1000);
  assert.equal(snap.schedulerRunning, true);
  const sensor = byName.get("sensor")!;
  assert.ok(sensor.stackFreeMin! > 0 && sensor.stackFreeMin! < sensor.stackFreeNow!, `${sensor.stackFreeMin} < ${sensor.stackFreeNow}`);

  const cfi = new CallFrameInfo(d.elf);
  const names = async (name: string) => {
    const task = byName.get(name)!;
    const ctx = await rtos.savedContext(task, read);
    const sp = ctx.regs.get(13)!;
    const mem = await read(sp, 1024);
    const dv = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
    const u32 = (a: number) => (a >= sp && a + 4 <= sp + mem.length ? dv.getUint32(a - sp, true) : undefined);
    const frames = cfi.unwind(ctx.regs, u32, (pc) => !!d.findFunction(pc));
    return frames.map((f) => d.findFunction(f.pc)!.name);
  };
  assert.deepEqual(await names("sensor"), ["vPortYield", "vTaskDelay", "prvSensorTask"]);
  assert.deepEqual(await names("comm"), ["vPortYield", "xQueueReceive", "prvCommTask"]);
  assert.deepEqual(await names("IDLE"), ["prvIdleTask"]);
});
