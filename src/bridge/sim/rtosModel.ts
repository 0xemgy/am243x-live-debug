// Simulator side of the FreeRTOS fixture (test/fixtures/src/rtos.c): writes the saved contexts of
// the blocked tasks onto their stacks after the program is loaded, and advances kernel counters.
import { CallFrameInfo } from "../../dwarf/cfi";
import { DFunc, DType, DwarfInfo } from "../../dwarf/dwarf";
import { buildFrames, callSite, Write32, writeTaskContext } from "./frames";

const STACK_BYTES = 256 * 4;

/** A statement address after the prologue of fn (where a task is "sitting"). */
function bodyStmt(d: DwarfInfo, fn: DFunc, nth = 1): number {
  const addrs = [...new Set(d.lines.filter((r) => r.isStmt && !r.endSequence && r.address >= fn.low && r.address < fn.high).map((r) => r.address))].sort((a, b) => a - b);
  return addrs[Math.min(nth, addrs.length - 1)] ?? fn.low;
}

/** Returns false when the program is not the FreeRTOS fixture. */
export function initRtosFixture(d: DwarfInfo, cfi: CallFrameInfo, write32: Write32): boolean {
  const fn = (n: string) => d.functionByName(n);
  const g = (n: string) => d.global(n)?.address;
  const need = ["vPortYield", "vTaskDelay", "xQueueReceive", "prvSensorTask", "prvCommTask", "prvIdleTask"].map(fn);
  if (need.some((f) => !f) || g("pxCurrentTCB") === undefined) return false;
  const [yieldFn, delayFn, recvFn, sensorFn, commFn, idleFn] = need as DFunc[];
  const tasks: { tcb: string; stack: string; chain: number[]; pastUse: number }[] = [
    {
      tcb: "xTcbSensor",
      stack: "xStackSensor",
      chain: [bodyStmt(d, yieldFn), callSite(d, delayFn, yieldFn)!, callSite(d, sensorFn, delayFn)!],
      pastUse: 160,
    },
    {
      tcb: "xTcbComm",
      stack: "xStackComm",
      chain: [bodyStmt(d, yieldFn), callSite(d, recvFn, yieldFn)!, callSite(d, commFn, recvFn)!],
      pastUse: 48,
    },
    { tcb: "xTcbIdle", stack: "xStackIdle", chain: [bodyStmt(d, idleFn, 2)], pastUse: 0 },
  ];
  const topOff = 0; // pxTopOfStack is the first TCB member in every FreeRTOS version
  for (const t of tasks) {
    const tcb = g(t.tcb);
    const stack = g(t.stack);
    if (tcb === undefined || stack === undefined || t.chain.some((x) => x === undefined)) continue;
    const stackTop = stack + STACK_BYTES - 8;
    // the frames' locals and arguments: zero instead of the 0xA5 fill (as if the task had run)
    for (let a = stackTop - 128; a < stackTop; a += 4) write32(a, 0);
    const regs = buildFrames(cfi, t.chain, stackTop, write32);
    const top = writeTaskContext(regs, write32);
    // deeper usage in the past (e.g. an interrupt or a deeper call) for the stack high-water mark
    for (let a = top - t.pastUse; a < top; a += 4) write32(a, 0);
    write32(tcb + topOff, top);
  }
  return true;
}

/** Kernel counters that move while the core runs. */
export function rtosTick(d: DwarfInfo, dtMs: number, read32: (a: number) => number, write32: Write32) {
  const g = (n: string) => d.global(n)?.address;
  const tick = g("xTickCount");
  if (tick === undefined) return;
  write32(tick, (read32(tick) + Math.max(1, Math.round(dtMs))) >>> 0);
  const tcbType = d.global("xTcbMain")?.type;
  const rtMember = tcbType && (resolveMembers(tcbType).find((m) => m.name === "ulRunTimeCounter")?.offset);
  if (rtMember === undefined) return;
  const share: Record<string, number> = { xTcbMain: 0.55, xTcbSensor: 0.08, xTcbComm: 0.02, xTcbIdle: 0.35 };
  for (const [name, s] of Object.entries(share)) {
    const a = g(name);
    if (a !== undefined) write32(a + rtMember, (read32(a + rtMember) + Math.round(dtMs * 100 * s)) >>> 0);
  }
  const reading = g("g_sensor_reading");
  if (reading !== undefined) write32(reading, (read32(reading) + 3) >>> 0);
}

function resolveMembers(t: DType) {
  let cur = t;
  while (cur.target && !cur.members) cur = cur.target;
  return cur.members ?? [];
}
