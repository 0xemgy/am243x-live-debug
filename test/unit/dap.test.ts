import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { Target } from "../../src/backend/target";
import { CoreDebugSession } from "../../src/debug/coreSession";

const root = join(__dirname, "../..");
const src = join(root, "test/fixtures/src/app.c");

/** Minimal DAP client driving an inline debug adapter. */
class Client {
  seq = 1;
  waiters = new Map<number, (m: any) => void>();
  events: any[] = [];
  eventWaiters: { pred: (e: any) => boolean; resolve: (e: any) => void }[] = [];
  constructor(public s: CoreDebugSession) {
    (s as any).onDidSendMessage((m: any) => {
      if (m.type === "response") this.waiters.get(m.request_seq)?.(m);
      else if (m.type === "event") {
        this.events.push(m);
        const i = this.eventWaiters.findIndex((w) => w.pred(m));
        if (i >= 0) this.eventWaiters.splice(i, 1)[0].resolve(m);
      }
    });
  }
  req(command: string, args: any = {}): Promise<any> {
    const seq = this.seq++;
    return new Promise((resolve, reject) => {
      this.waiters.set(seq, (m) => (m.success ? resolve(m.body ?? {}) : reject(new Error(m.message))));
      (this.s as any).handleMessage({ seq, type: "request", command, arguments: args });
    });
  }
  waitEvent(event: string, pred: (e: any) => boolean = () => true, ms = 4000): Promise<any> {
    const idx = this.events.findIndex((e) => e.event === event && pred(e));
    if (idx >= 0) return Promise.resolve(this.events.splice(idx, 1)[0]);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`timeout waiting for ${event}`)), ms);
      this.eventWaiters.push({
        pred: (e) => e.event === event && pred(e),
        resolve: (e) => {
          clearTimeout(t);
          this.events.splice(this.events.indexOf(e), 1);
          resolve(e);
        },
      });
    });
  }
  clearEvents() {
    this.events = [];
  }
}

let target: Target;
let c: Client;
let caps: any;

before(async () => {
  target = await Target.connect({
    backend: "simulator",
    bridgeScript: join(root, "dist/bridge.js"),
    nodePath: process.execPath,
    cores: [{ name: "R5FSS0_0", match: "Cortex_R5_0_0", program: join(root, "test/fixtures/elf/core0.out") }],
  });
  c = new Client(new CoreDebugSession({ target, core: target.cores[0], vendorDir: join(root, "dist/vendor"), sourceMap: { "/am243x-demo/src": join(root, "test/fixtures/src") } }));
  caps = await c.req("initialize", { adapterID: "am243x", pathFormat: "path", linesStartAt1: true, columnsStartAt1: true });
  await c.req("attach", {});
});

after(async () => {
  await target?.dispose();
});

test("breakpoint, stack, locals, evaluate", async () => {
  const bps = await c.req("setBreakpoints", { source: { path: src }, breakpoints: [{ line: 70 }] });
  assert.equal(bps.breakpoints[0].verified, true);
  await c.req("configurationDone");
  await c.waitEvent("stopped", (e) => e.body.reason === "entry");
  await c.req("continue", { threadId: 1 });
  const stop = await c.waitEvent("stopped", (e) => e.body.reason === "breakpoint");
  assert.deepEqual(stop.body.hitBreakpointIds, [bps.breakpoints[0].id]);
  const st = await c.req("stackTrace", { threadId: 1 });
  assert.equal(st.stackFrames[0].name, "main");
  assert.equal(st.stackFrames[0].line, 70);
  const frameId = st.stackFrames[0].id;
  const sc = await c.req("scopes", { frameId });
  assert.deepEqual(sc.scopes.map((s: any) => s.name.split(" ")[0]), ["Locals", "Globals", "Registers"]);
  const locals = await c.req("variables", { variablesReference: sc.scopes[0].variablesReference });
  assert.ok(locals.variables.some((v: any) => v.name === "local_loops"), JSON.stringify(locals));
  const kp = await c.req("evaluate", { expression: "g_motor.pid.kp", frameId, context: "watch" });
  assert.equal(kp.result, "1.5");
  const m = await c.req("evaluate", { expression: "g_motor", frameId, context: "watch" });
  assert.ok(m.variablesReference > 0);
  const kids = await c.req("variables", { variablesReference: m.variablesReference });
  assert.ok(kids.variables.find((v: any) => v.name === "mode").value.startsWith("MODE_RUN"));
  const arr = await c.req("evaluate", { expression: "g_samples[2] + 1", frameId, context: "watch" });
  assert.match(arr.result, /^-?\d+$/);
  const regs = await c.req("variables", { variablesReference: sc.scopes[2].variablesReference });
  assert.ok(regs.variables.some((v: any) => v.name === "Core Registers"));
  await c.req("setBreakpoints", { source: { path: src }, breakpoints: [] });
});

test("set expression, step, goto, disassemble, memory", async () => {
  await c.req("setExpression", { expression: "g_motor.mode", value: "MODE_FAULT" });
  const v = await c.req("evaluate", { expression: "g_motor.mode", context: "watch" });
  assert.equal(v.result, "MODE_FAULT (7)");
  await c.req("evaluate", { expression: "g_motor.dir = 2", context: "repl" });
  assert.equal((await c.req("evaluate", { expression: "g_motor.dir", context: "watch" })).result, "2");

  c.clearEvents();
  await c.req("next", { threadId: 1 });
  await c.waitEvent("stopped", (e) => e.body.reason === "step");
  const st = await c.req("stackTrace", { threadId: 1 });
  assert.notEqual(st.stackFrames[0].line, 70);

  const gt = await c.req("gotoTargets", { source: { path: src }, line: 74 });
  assert.ok(gt.targets.length >= 1);
  await c.req("goto", { threadId: 1, targetId: gt.targets[0].id });
  await c.waitEvent("stopped", (e) => e.body.reason === "goto");
  const st2 = await c.req("stackTrace", { threadId: 1 });
  assert.equal(st2.stackFrames[0].line, 74);

  const pc = st2.stackFrames[0].instructionPointerReference;
  const dis = await c.req("disassemble", { memoryReference: pc, instructionOffset: -4, instructionCount: 12, resolveSymbols: true });
  assert.equal(dis.instructions.length, 12);
  assert.equal(dis.instructions[4].address, pc);
  assert.ok(dis.instructions.some((i: any) => i.line === 74));
  assert.ok(dis.instructions.every((i: any) => i.instruction && i.instruction !== "??"), JSON.stringify(dis.instructions.slice(0, 5)));

  const mem = await c.req("readMemory", { memoryReference: "0x70080000", count: 32 });
  assert.equal(Buffer.from(mem.data, "base64").length, 32);
  const bad = await c.req("readMemory", { memoryReference: "0xF0000000", count: 16 });
  assert.equal(bad.unreadableBytes, 16);
});

test("conditional breakpoint, hit count, logpoint, function and data breakpoints", async () => {
  // logpoint: never stops, prints
  await c.req("setBreakpoints", { source: { path: src }, breakpoints: [{ line: 71, logMessage: "cnt={g_counter}" }, { line: 72, condition: "g_counter > 3", hitCondition: ">= 2" }] });
  c.clearEvents();
  await c.req("continue", { threadId: 1 });
  const stop = await c.waitEvent("stopped", (e) => e.body.reason === "breakpoint");
  const out = c.events.filter((e) => e.event === "output" && /cnt=/.test(e.body.output));
  assert.ok(out.length >= 1, "logpoint printed");
  const cnt = Number((await c.req("evaluate", { expression: "g_counter", context: "watch" })).result);
  assert.ok(cnt > 3, `condition respected (${cnt})`);
  assert.ok(stop.body.hitBreakpointIds.length === 1);
  await c.req("setBreakpoints", { source: { path: src }, breakpoints: [] });

  const fb = await c.req("setFunctionBreakpoints", { breakpoints: [{ name: "pid_step" }] });
  assert.equal(fb.breakpoints[0].verified, true);
  await c.req("continue", { threadId: 1 });
  await c.waitEvent("stopped", (e) => e.body.reason === "breakpoint");
  const st = await c.req("stackTrace", { threadId: 1 });
  assert.deepEqual(st.stackFrames.map((f: any) => f.name), ["pid_step", "main"]);
  // locals of the caller frame (registers recovered by the CFI unwinder)
  const upper = await c.req("scopes", { frameId: st.stackFrames[1].id });
  assert.equal(upper.scopes[2].name, "Registers (unwound)");
  const mainLocals = await c.req("variables", { variablesReference: upper.scopes[0].variablesReference });
  const loops = mainLocals.variables.find((v: any) => v.name === "local_loops");
  assert.ok(loops && /^\d+$/.test(loops.value), JSON.stringify(mainLocals.variables));

  // FreeRTOS tasks as threads: the running task is thread 1, the others unwind from their saved context
  const th = (await c.req("threads")).threads;
  assert.deepEqual(th.map((t: any) => t.name.split(" · ").slice(0, 2).join(" ")), ["main Running", "sensor Blocked", "comm Suspended", "IDLE Ready"]);
  const sensor = await c.req("stackTrace", { threadId: th[1].id });
  assert.deepEqual(sensor.stackFrames.map((f: any) => f.name), ["vPortYield", "vTaskDelay", "prvSensorTask"]);
  assert.ok(sensor.stackFrames[2].source.path.endsWith("rtos.c"));
  const ts = await c.req("scopes", { frameId: sensor.stackFrames[2].id });
  assert.equal(ts.scopes[2].name, "Registers (saved task context)");
  const tl = await c.req("variables", { variablesReference: ts.scopes[0].variablesReference });
  assert.ok(tl.variables.some((v: any) => v.name === "ulSamples" && !v.value.startsWith("<")), JSON.stringify(tl.variables));
  const tpc = await c.req("evaluate", { expression: "$pc", frameId: sensor.stackFrames[0].id, context: "watch" });
  assert.equal(Number(tpc.result), parseInt(sensor.stackFrames[0].instructionPointerReference, 16));
  const comm = await c.req("stackTrace", { threadId: th[2].id });
  assert.deepEqual(comm.stackFrames.map((f: any) => f.name), ["vPortYield", "xQueueReceive", "prvCommTask"]);
  await c.req("setFunctionBreakpoints", { breakpoints: [] });

  const info = await c.req("dataBreakpointInfo", { name: "g_motor.speed_rpm" });
  assert.ok(info.dataId);
  const db = await c.req("setDataBreakpoints", { breakpoints: [{ dataId: info.dataId, accessType: "write" }] });
  assert.equal(db.breakpoints[0].verified, true, db.breakpoints[0].message);
  await c.req("continue", { threadId: 1 });
  await c.waitEvent("stopped", (e) => e.body.reason === "data breakpoint");
  await c.req("setDataBreakpoints", { breakpoints: [] });
});

test("pause while running and running-memory reads", async () => {
  c.clearEvents();
  await c.req("continue", { threadId: 1 });
  await new Promise((r) => setTimeout(r, 50));
  // Memory view works while the core runs (through the DAP)
  const mem = await c.req("readMemory", { memoryReference: "0x100", count: 4 });
  assert.equal(Buffer.from(mem.data, "base64").length, 4);
  const live = await c.req("evaluate", { expression: "g_tcm_counter", context: "watch" });
  assert.match(live.result, /^\d+$/);
  await c.req("pause", { threadId: 1 });
  await c.waitEvent("stopped", (e) => e.body.reason === "pause");
});

test("breakpoint modes: hardware/software per breakpoint, hardware budget per core", async () => {
  assert.deepEqual(caps.breakpointModes.map((m: any) => m.mode), ["hardware", "software"]);
  const core = target.cores[0];
  const main = core.dwarf!.functionByName("main")!;
  const at = (i: number) => "0x" + (main.low + 4 * i).toString(16);
  // one software and nine hardware breakpoints: the ninth hardware one has no free comparator
  const reqs = [{ instructionReference: at(0), mode: "software" }, ...Array.from({ length: 9 }, (_, i) => ({ instructionReference: at(i + 1), mode: "hardware" }))];
  const r = await c.req("setInstructionBreakpoints", { breakpoints: reqs });
  assert.equal(r.breakpoints[0].verified, true);
  assert.match(r.breakpoints[0].message, /^Software breakpoint/);
  for (let i = 1; i <= 8; i++) {
    assert.equal(r.breakpoints[i].verified, true, r.breakpoints[i].message);
    assert.match(r.breakpoints[i].message, /^Hardware breakpoint/);
  }
  assert.equal(r.breakpoints[9].verified, false);
  assert.match(r.breakpoints[9].message, /No free hardware breakpoint on R5FSS0_0 \(8 of 8 in use\)/);
  assert.equal(core.hwBreakpoints.size, 8);
  // clearing frees the comparators
  await c.req("setInstructionBreakpoints", { breakpoints: [] });
  assert.equal(core.hwBreakpoints.size, 0);

  // "auto" (no mode) uses a hardware breakpoint in flash (XIP) and a software one in RAM
  const auto = await c.req("setInstructionBreakpoints", { breakpoints: [{ instructionReference: "0x60001000" }, { instructionReference: at(0) }] });
  assert.match(auto.breakpoints[0].message, /^Hardware breakpoint/);
  assert.match(auto.breakpoints[1].message, /^Software breakpoint/);
  assert.equal(core.hwBreakpoints.size, 1);
  await c.req("setInstructionBreakpoints", { breakpoints: [] });

  // source breakpoints carry the mode too
  const s = await c.req("setBreakpoints", { source: { path: src }, breakpoints: [{ line: 70, mode: "hardware" }] });
  assert.match(s.breakpoints[0].message, /^Hardware breakpoint/);
  assert.equal(core.hwBreakpoints.size, 1);
  await c.req("setBreakpoints", { source: { path: src }, breakpoints: [] });
  assert.equal(core.hwBreakpoints.size, 0);

  // data breakpoints count against the watchpoint comparators
  const info = await c.req("dataBreakpointInfo", { name: "g_motor.speed_rpm" });
  const db = await c.req("setDataBreakpoints", { breakpoints: Array.from({ length: 9 }, () => ({ dataId: info.dataId, accessType: "write" })) });
  assert.equal(db.breakpoints.filter((b: any) => b.verified).length, 8);
  assert.match(db.breakpoints[8].message, /No free hardware watchpoint/);
  assert.equal(core.hwWatchpoints.size, 8);
  await c.req("setDataBreakpoints", { breakpoints: [] });
  assert.equal(core.hwWatchpoints.size, 0);
});
test("exceptions: halt on the vector, fault analysis, call stack of the faulting code", async () => {
  const core = target.cores[0];
  const filters = caps.exceptionBreakpointFilters.map((f: any) => f.filter);
  assert.deepEqual(filters, ["dataAbort", "prefetchAbort", "undefined"]);
  assert.ok(caps.exceptionBreakpointFilters.every((f: any) => f.default === true));
  const r = await c.req("setExceptionBreakpoints", { filters });
  assert.deepEqual(r.breakpoints.map((b: any) => b.verified), [true, true, true]);
  assert.match(r.breakpoints[0].message, /Data Abort vector 0x00000010 \(software breakpoint\)/);

  // data abort on the next instruction: an unaligned write to 0xDEADBEE0
  c.clearEvents();
  const before = Number((await c.req("evaluate", { expression: "$pc", context: "watch" })).result);
  await target.evaluate(core, "SimFault(dataAbort, 0xDEADBEE0, 0x801)");
  await c.req("stepIn", { threadId: 1, granularity: "instruction" });
  const stop = await c.waitEvent("stopped", (e) => e.body.reason === "exception");
  assert.equal(stop.body.text, "Data Abort");
  assert.equal(stop.body.description, "Data Abort: Alignment fault (write at 0xDEADBEE0)");
  const info = await c.req("exceptionInfo", { threadId: 1 });
  assert.equal(info.exceptionId, "Data Abort");
  assert.match(info.description, /DFSR = 0x00000801: Alignment fault, on write/);
  assert.match(info.description, new RegExp(`Faulting instruction: 0x${before.toString(16).toUpperCase().padStart(8, "0")} in SYS mode`));

  const st = await c.req("stackTrace", { threadId: 1 });
  assert.equal(st.stackFrames[0].name, "Data Abort vector");
  assert.equal(parseInt(st.stackFrames[0].instructionPointerReference, 16), 0x10);
  const faulting = st.stackFrames[1];
  assert.match(faulting.name, /⚡ Data Abort$/);
  assert.equal(parseInt(faulting.instructionPointerReference, 16), before);
  assert.ok(faulting.source?.path.endsWith("app.c"), JSON.stringify(faulting));
  const sc = await c.req("scopes", { frameId: faulting.id });
  assert.equal(sc.scopes[0].name, "Locals");
  assert.ok(sc.scopes.some((s: any) => s.name === "Registers (at the fault)"));
  const fr = await c.req("variables", { variablesReference: sc.scopes.find((s: any) => s.name === "Registers (at the fault)").variablesReference });
  assert.equal(parseInt(fr.variables.find((v: any) => v.name === "PC").value, 16), before);
  const con = await c.req("evaluate", { expression: ".fault", context: "repl" });
  assert.match(con.result, /^Data Abort: Alignment fault/);

  // undefined instruction while running
  await target.restart(core);
  c.clearEvents();
  await c.req("continue", { threadId: 1 });
  await target.evaluate(core, "SimFault(undefined)");
  const u = await c.waitEvent("stopped", (e) => e.body.reason === "exception");
  assert.equal(u.body.text, "Undefined Instruction");
  const ust = await c.req("stackTrace", { threadId: 1 });
  assert.equal(parseInt(ust.stackFrames[0].instructionPointerReference, 16), 0x04);
  assert.match(ust.stackFrames[1].name, /⚡ Undefined Instruction$/);

  // filters off: the vector breakpoints are removed
  await c.req("setExceptionBreakpoints", { filters: [] });
  await target.restart(core);
});