/**
 * Behavioural model of an AM243x with four R5F cores, used by the simulator backend.
 * It is NOT an instruction-set simulator: each core walks the statement addresses of its
 * program (from the DWARF line table) and a small "firmware model" updates well-known
 * variables over time. That is enough to exercise run control, breakpoints, stepping,
 * memory/register views and live watch end to end without hardware.
 */
import { readFileSync } from "fs";
import { DwarfInfo, DVar, resolveType } from "../../dwarf/dwarf";
import { DMember } from "../../dwarf/dwarf";
import { CallFrameInfo } from "../../dwarf/cfi";
import { buildFrames, callSite } from "./frames";
import { initRtosFixture, rtosTick } from "./rtosModel";
import { encodeScalar, decodeScalar, scalarInfo } from "../../dwarf/values";
import { defaultTcmMap, localToGlobal, TcmMap } from "../../common/addrmap";

export class SimError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SimError";
  }
}

// ------------------------------------------------------------------ memory

export class SparseMemory {
  private pages = new Map<number, Uint8Array>();
  read(addr: number, len: number): Uint8Array {
    const out = new Uint8Array(len);
    for (let i = 0; i < len; ) {
      const a = (addr + i) >>> 0;
      const page = this.pages.get(Math.floor(a / 4096));
      const off = a % 4096;
      const n = Math.min(len - i, 4096 - off);
      if (page) out.set(page.subarray(off, off + n), i);
      i += n;
    }
    return out;
  }
  write(addr: number, data: Uint8Array) {
    for (let i = 0; i < data.length; ) {
      const a = (addr + i) >>> 0;
      const key = Math.floor(a / 4096);
      let page = this.pages.get(key);
      if (!page) this.pages.set(key, (page = new Uint8Array(4096)));
      const off = a % 4096;
      const n = Math.min(data.length - i, 4096 - off);
      page.set(data.subarray(i, i + n), off);
      i += n;
    }
  }
}

// ------------------------------------------------------------- peripherals

export interface SimBitfield {
  name: string;
  start: number;
  stop: number;
  writable: boolean;
}
export interface SimRegister {
  name: string;
  offset: number;
  writable: boolean;
  bitfields: SimBitfield[];
}
export interface SimPeripheral {
  name: string;
  base: number;
  registers: SimRegister[];
}

const bf = (name: string, start: number, stop: number, writable = true): SimBitfield => ({ name, start, stop, writable });

export const SIM_PERIPHERALS: SimPeripheral[] = [
  {
    name: "GTC0",
    base: 0x00a90000,
    registers: [
      { name: "CNTCR", offset: 0x0, writable: true, bitfields: [bf("EN", 0, 0), bf("HDBG", 1, 1), bf("FCREQ", 8, 9)] },
      { name: "CNTSR", offset: 0x4, writable: false, bitfields: [bf("DBGH", 1, 1, false), bf("FCACK", 8, 9, false)] },
      { name: "CNTCV_LO", offset: 0x8, writable: true, bitfields: [bf("CNTCV", 0, 31)] },
      { name: "CNTCV_HI", offset: 0xc, writable: true, bitfields: [bf("CNTCV", 0, 31)] },
      { name: "CNTFID0", offset: 0x20, writable: true, bitfields: [bf("FREQ", 0, 31)] },
    ],
  },
  {
    name: "UART0",
    base: 0x02800000,
    registers: [
      { name: "THR_RHR", offset: 0x0, writable: true, bitfields: [bf("DATA", 0, 7)] },
      { name: "IER", offset: 0x4, writable: true, bitfields: [bf("RHR_IT", 0, 0), bf("THR_IT", 1, 1), bf("LINE_STS_IT", 2, 2)] },
      { name: "LCR", offset: 0xc, writable: true, bitfields: [bf("CHAR_LENGTH", 0, 1), bf("NB_STOP", 2, 2), bf("PARITY_EN", 3, 3), bf("DIV_EN", 7, 7)] },
      { name: "LSR", offset: 0x14, writable: false, bitfields: [bf("RX_FIFO_E", 0, 0, false), bf("TX_FIFO_E", 5, 5, false), bf("TX_SR_E", 6, 6, false)] },
    ],
  },
  {
    name: "GPIO0",
    base: 0x00600000,
    registers: [
      { name: "DIR01", offset: 0x10, writable: true, bitfields: [bf("DIR", 0, 31)] },
      { name: "OUT_DATA01", offset: 0x14, writable: true, bitfields: [bf("OUT", 0, 31)] },
      { name: "IN_DATA01", offset: 0x20, writable: false, bitfields: [bf("IN", 0, 31, false)] },
    ],
  },
];

// ------------------------------------------------------------------- cores

export const CORE_REGS = [
  ...Array.from({ length: 13 }, (_, i) => `R${i}`),
  "SP",
  "LR",
  "PC",
  "CPSR",
  "SPSR",
];
export const BANKED_REGS = ["R13_USR", "R14_USR", "R13_SVC", "R14_SVC", "SPSR_SVC", "R13_IRQ", "R14_IRQ", "SPSR_IRQ", "R13_FIQ", "R14_FIQ", "SPSR_FIQ", "R13_ABT", "R14_ABT", "SPSR_ABT", "R13_UND", "R14_UND", "SPSR_UND"];
export const VFP_REGS = [...Array.from({ length: 16 }, (_, i) => `D${i}`), "FPSCR", "FPEXC"];
export const CP15_REGS = ["CP15_SYSTEM_CONTROL", "CP15_AUXILIARY_CONTROL", "CP15_MPU_TYPE", "CP15_MPU_REGION_NUMBER", "CP15_MPU_REGION_BASE", "CP15_MPU_REGION_SIZE", "CP15_MPU_REGION_ACCESS", "CP15_ATCM_REGION", "CP15_BTCM_REGION", "CP15_DATA_FAULT_STATUS", "CP15_DATA_FAULT_ADDRESS", "CP15_INSTRUCTION_FAULT_STATUS", "CP15_INSTRUCTION_FAULT_ADDRESS"];

export interface SimBreakpoint {
  id: number;
  kind: "bp" | "wp";
  address: number;
  length: number;
  access: "Read" | "Write" | "Read or Write";
  skip: number;
  hits: number;
  hw: boolean;
}

export class SimCore {
  regs = new Map<string, bigint>();
  connected = false;
  running = false;
  globalBp = false;
  dwarf?: DwarfInfo;
  programPath?: string;
  breakpoints = new Map<number, SimBreakpoint>();
  trace: number[] = [];
  traceIdx = 0;
  simTime = 0;
  stepsPerMs = 2;
  haltReason = "";
  /** Exception to take at the next step (injected with the simulator's SimFault() GEL function). */
  pendingFault?: { kind: "dataAbort" | "prefetchAbort" | "undefined"; address: number; fsr: number };
  /** In an exception handler (models the SDK's endless abort loop): the core no longer advances. */
  inException = false;
  readonly tcm: TcmMap;
  settings = new Map<string, boolean | number | string>([
    ["AutoRunToLabelOnRestart", true],
    ["AutoRunToLabelName", "main"],
    ["HaltBeforeDebuggerAccess", false],
  ]);

  constructor(public readonly soc: SimSoc, public readonly name: string, public readonly index: number) {
    this.tcm = defaultTcmMap(name, index);
    for (const r of [...CORE_REGS, ...BANKED_REGS, ...VFP_REGS, ...CP15_REGS]) this.regs.set(r, 0n);
    this.regs.set("CPSR", 0x600001dfn); // System mode, IRQ/FIQ masked
    this.regs.set("SP", BigInt(0x70010000 - index * 0x1000));
    this.regs.set("CP15_SYSTEM_CONTROL", 0x00c50878n);
    this.regs.set("CP15_MPU_TYPE", 0x00001000n);
    this.regs.set("CP15_ATCM_REGION", 0x0000001dn);
    this.regs.set("CP15_BTCM_REGION", 0x4101001dn);
    this.regs.set("FPEXC", 0x40000000n);
  }

  get pc(): number {
    return Number(this.regs.get("PC") ?? 0n);
  }
  set pc(v: number) {
    this.regs.set("PC", BigInt(v >>> 0));
  }

  // core-local memory view (TCM aliases)
  read(addr: number, len: number): Uint8Array {
    this.soc.checkReadable(addr, len);
    return this.soc.mem.read(localToGlobal(this.tcm, addr), len);
  }
  write(addr: number, data: Uint8Array) {
    this.soc.checkReadable(addr, data.length);
    this.soc.mem.write(localToGlobal(this.tcm, addr), data);
    this.checkWatchpoints(addr, data.length, "Write");
  }

  private cfi?: CallFrameInfo;
  private frameSyncedPc = -1;
  rtos = false;

  loadSymbols(path: string) {
    this.dwarf = DwarfInfo.fromBytes(readFileSync(path));
    this.cfi = new CallFrameInfo(this.dwarf.elf);
    this.programPath = path;
    this.frameSyncedPc = -1;
    this.buildTrace();
  }

  readonly w32 = (addr: number, v: number) => this.soc.w32(localToGlobal(this.tcm, addr), v);
  readonly r32 = (addr: number) => new DataView(this.soc.mem.read(localToGlobal(this.tcm, addr), 4).buffer).getUint32(0, true);

  /**
   * Make SP/R11/LR and the stack consistent with the program's CFI for the current pc (a frame of
   * main, or of a function called from main), so the debugger can unwind the simulated stack.
   */
  syncFrame() {
    const d = this.dwarf;
    if (this.inException || !d || !this.cfi?.available || this.frameSyncedPc === this.pc) return;
    this.frameSyncedPc = this.pc;
    const main = d.functionByName("main");
    const fn = this.currentFunction();
    const chain = [this.pc];
    if (main && fn && fn !== main) {
      const ra = callSite(d, main, fn);
      if (ra !== undefined) chain.push(ra);
    }
    const regs = buildFrames(this.cfi, chain, 0x70010000 - this.index * 0x1000, this.w32);
    this.regs.set("SP", BigInt(regs.get(13)!));
    this.regs.set("R11", BigInt(regs.get(11)!));
    if (regs.has(14)) this.regs.set("LR", BigInt(regs.get(14)!));
  }

  loadProgram(path: string) {
    this.loadSymbols(path);
    for (const seg of this.dwarf!.elf.loadImage()) {
      if (seg.bytes.length) this.write(seg.addr, seg.bytes);
      if (seg.zeroFill) this.write(seg.addr + seg.bytes.length, new Uint8Array(seg.zeroFill));
    }
    this.rtos = initRtosFixture(this.dwarf!, this.cfi!, this.w32);
    this.restart();
  }

  private buildTrace() {
    const d = this.dwarf!;
    // only the CU of main "executes" (the RTOS fixture's tasks are represented by their saved contexts)
    const mainCu = d.functionByName("main")?.cu;
    const funcs = d.functions.filter((f) => f.name !== "_start" && f.high > f.low && (!mainCu || f.cu === mainCu));
    funcs.sort((a, b) => (a.name === "main" ? -1 : b.name === "main" ? 1 : a.low - b.low));
    const trace: number[] = [];
    for (const f of funcs) {
      const addrs = new Set<number>();
      for (const r of d.lines) if (!r.endSequence && r.isStmt && r.address >= f.low && r.address < f.high) addrs.add(r.address);
      trace.push(...[...addrs].sort((a, b) => a - b));
    }
    this.trace = trace.length ? trace : [d.elf.entry & ~1];
    this.traceIdx = 0;
  }

  restart() {
    const mainF = this.dwarf?.functionByName(String(this.settings.get("AutoRunToLabelName") ?? "main"));
    if (mainF && this.settings.get("AutoRunToLabelOnRestart")) {
      const idx = this.trace.findIndex((a) => a >= mainF.low && a < mainF.high);
      this.traceIdx = Math.max(0, idx);
      this.pc = this.trace[this.traceIdx];
    } else {
      // at the entry point (startup code): the next step reaches the first statement of main
      this.pc = this.dwarf ? this.dwarf.elf.entry & ~1 : 0;
      this.traceIdx = Math.max(0, this.trace.length - 1);
    }
    this.regs.set("SP", BigInt(0x70010000 - this.index * 0x1000));
    this.regs.set("R11", this.regs.get("SP")!);
    this.regs.set("CPSR", 0x600001dfn);
    this.inException = false;
    this.pendingFault = undefined;
    this.frameSyncedPc = -1;
  }

  /** Take an exception like the R5F: bank LR/SPSR, switch mode, set the fault registers, go to the vector. */
  takeException(f: NonNullable<SimCore["pendingFault"]>): boolean {
    this.syncFrame(); // SP/LR consistent with the interrupted code's frame
    const cpsr = Number(this.regs.get("CPSR") ?? 0n);
    const thumb = (cpsr & 0x20) !== 0;
    const pc = this.pc;
    const bankName = (m: number) => ({ 0x10: "USR", 0x1f: "USR", 0x11: "FIQ", 0x12: "IRQ", 0x13: "SVC", 0x17: "ABT", 0x1b: "UND" } as Record<number, string>)[m & 0x1f];
    const from = bankName(cpsr);
    if (from) {
      this.regs.set(`R13_${from}`, this.regs.get("SP") ?? 0n);
      this.regs.set(`R14_${from}`, this.regs.get("LR") ?? 0n);
    }
    const to = f.kind === "undefined" ? "UND" : "ABT";
    const lr = f.kind === "dataAbort" ? pc + 8 : f.kind === "prefetchAbort" ? pc + 4 : pc + (thumb ? 2 : 4);
    this.regs.set(`SPSR_${to}`, BigInt(cpsr));
    this.regs.set(`R14_${to}`, BigInt(lr >>> 0));
    this.regs.set("LR", BigInt(lr >>> 0));
    const sp = this.regs.get(`R13_${to}`) || BigInt(0x70020000 - this.index * 0x100);
    this.regs.set(`R13_${to}`, sp);
    this.regs.set("SP", sp);
    this.regs.set("CPSR", BigInt(((cpsr & ~0x3f) | (to === "UND" ? 0x1b : 0x17) | 0x80) >>> 0));
    if (f.kind === "dataAbort") {
      this.regs.set("CP15_DATA_FAULT_STATUS", BigInt(f.fsr));
      this.regs.set("CP15_DATA_FAULT_ADDRESS", BigInt(f.address >>> 0));
    } else if (f.kind === "prefetchAbort") {
      this.regs.set("CP15_INSTRUCTION_FAULT_STATUS", BigInt(f.fsr));
      this.regs.set("CP15_INSTRUCTION_FAULT_ADDRESS", BigInt(f.address >>> 0));
    }
    const base = Number(this.regs.get("CP15_SYSTEM_CONTROL") ?? 0n) & (1 << 13) ? 0xffff0000 : 0;
    this.pc = base + { undefined: 0x04, prefetchAbort: 0x0c, dataAbort: 0x10 }[f.kind];
    this.inException = true;
    return this.hitBreakpoint(this.pc);
  }

  reset() {
    this.running = false;
    this.inException = false;
    this.pendingFault = undefined;
    this.regs.set("CPSR", 0x600001dfn);
    this.pc = 0;
    this.traceIdx = Math.max(0, this.trace.length - 1);
    for (const r of CORE_REGS) if (r !== "SP" && r !== "CPSR") this.regs.set(r, 0n);
  }

  /** Advance one statement. Returns true if a breakpoint at the new PC should halt. */
  step(): boolean {
    if (this.pendingFault) {
      const f = this.pendingFault;
      this.pendingFault = undefined;
      return this.takeException(f);
    }
    if (this.inException || !this.trace.length) return false;
    this.traceIdx = (this.traceIdx + 1) % this.trace.length;
    this.pc = this.trace[this.traceIdx];
    return this.hitBreakpoint(this.pc);
  }

  hitBreakpoint(pc: number): boolean {
    for (const b of this.breakpoints.values()) {
      if (b.kind !== "bp" || b.address !== pc) continue;
      b.hits++;
      if (b.hits > b.skip) {
        this.haltReason = "breakpoint";
        return true;
      }
    }
    return false;
  }

  checkWatchpoints(addr: number, len: number, access: "Read" | "Write") {
    if (!this.running) return;
    for (const b of this.breakpoints.values()) {
      if (b.kind !== "wp") continue;
      if (addr < b.address + b.length && b.address < addr + len && (b.access === "Read or Write" || b.access === access)) {
        this.haltReason = "watchpoint";
        this.soc.halt(this);
        return;
      }
    }
  }

  currentFunction() {
    return this.dwarf?.findFunction(this.pc);
  }

  /** Step to the next statement on a different source line (stepInto/Over are the same here). */
  stepLine(over: boolean) {
    const d = this.dwarf;
    if (!d) return;
    const start = d.lineForAddress(this.pc);
    const startFn = this.currentFunction();
    for (let i = 0; i < this.trace.length; i++) {
      this.step();
      const l = d.lineForAddress(this.pc);
      const fn = this.currentFunction();
      if (over && fn !== startFn && startFn?.name === "main") continue; // skip over callee
      if (!start || !l || l.line !== start.line || l.file !== start.file) break;
    }
    this.haltReason = "step";
  }

  stepOut() {
    const startFn = this.currentFunction();
    for (let i = 0; i < this.trace.length; i++) {
      this.step();
      if (this.currentFunction() !== startFn && this.currentFunction()?.name === "main") break;
    }
    this.haltReason = "step";
  }
}

// --------------------------------------------------------------------- SoC

export class SimSoc {
  mem = new SparseMemory();
  cores: SimCore[] = [];
  connected = new Set<string>();
  private timer?: ReturnType<typeof setInterval>;
  private last = Date.now();
  gtc = 0;
  probe = "Blackhawk XDS560v2-USB System Trace Emulator_0";

  constructor() {
    const names = ["Cortex_R5_0_0", "Cortex_R5_0_1", "Cortex_R5_1_0", "Cortex_R5_1_1"];
    names.forEach((n, i) => this.cores.push(new SimCore(this, `${this.probe}/MAIN_${n}`, i)));
    // peripheral reset values
    this.w32(0x00a90020, 225000000); // GTC frequency
    this.w32(0x00a90000, 1);
    this.w32(0x02800014, 0x60);
  }

  get dapName() {
    return `${this.probe}/CS_DAP_0`;
  }

  w32(addr: number, v: number) {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, v >>> 0, true);
    this.mem.write(addr, b);
  }

  checkReadable(addr: number, len: number) {
    // A deliberately unmapped hole so error paths can be tested.
    if (addr >= 0xf0000000 && addr < 0xf1000000) throw new SimError(`Memory read failed at 0x${addr.toString(16)}: bus error (unmapped)`);
    if (addr + len > 0x100000000) throw new SimError("address out of range");
  }

  ensureTicking() {
    if (!this.timer) {
      this.last = Date.now();
      this.timer = setInterval(() => this.tick(), 5);
      (this.timer as any).unref?.();
    }
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  run(core: SimCore) {
    if (!core.connected) throw new SimError(`${core.name}: target not connected`);
    core.running = true;
    core.haltReason = "";
    this.ensureTicking();
  }

  halt(core: SimCore) {
    if (!core.running) return;
    core.running = false;
    if (core.globalBp) {
      // cross-trigger: halt the whole group
      for (const c of this.cores) if (c !== core && c.globalBp && c.running) {
        c.running = false;
        c.haltReason = "cross-trigger";
      }
    }
  }

  private tick() {
    const now = Date.now();
    const dt = Math.min(50, now - this.last);
    this.last = now;
    this.gtc = (this.gtc + dt * 225000) >>> 0;
    this.w32(0x00a90008, this.gtc);
    for (const core of this.cores) {
      if (!core.running) continue;
      core.simTime += dt;
      const steps = Math.max(1, Math.round(dt * core.stepsPerMs));
      for (let i = 0; i < steps && core.running; i++) {
        if (core.step()) this.halt(core);
      }
      if (core.running) firmwareModel(core, dt);
      if (core.running && core.rtos && core.dwarf) rtosTick(core.dwarf, dt, core.r32, core.w32);
    }
  }
}

// ------------------------------------------------------------ firmware model

function findVarPath(d: DwarfInfo, path: string): { addr: number; type: DVar["type"]; member?: DMember } | undefined {
  const [root, ...rest] = path.split(".");
  const m = /^(\w+)(?:\[(\d+)\])?$/.exec(root);
  if (!m) return undefined;
  const v = d.global(m[1]);
  if (!v || v.address === undefined) return undefined;
  let addr = v.address;
  let type = v.type;
  let member: DMember | undefined;
  if (m[2] !== undefined) {
    const arr = resolveType(type);
    if (arr.kind !== "array" || !arr.target) return undefined;
    addr += Number(m[2]) * arr.target.size;
    type = arr.target;
  }
  for (const part of rest) {
    const st = resolveType(type);
    member = st.members?.find((x) => x.name === part);
    if (!member) return undefined;
    addr += member.offset;
    type = member.type;
  }
  return { addr, type, member };
}

function setVar(core: SimCore, path: string, value: number) {
  const d = core.dwarf;
  if (!d) return;
  const loc = findVarPath(d, path);
  if (!loc || !scalarInfo(loc.type)) return;
  const size = scalarInfo(loc.type)!.size;
  const cur = core.read(loc.addr, size);
  const s = scalarInfo(loc.type)!;
  const text = s.kind === "float" ? String(value) : String(Math.trunc(value));
  core.write(loc.addr, encodeScalar(text, loc.type, loc.member, cur));
}

function getVar(core: SimCore, path: string): number {
  const d = core.dwarf;
  if (!d) return 0;
  const loc = findVarPath(d, path);
  if (!loc || !scalarInfo(loc.type)) return 0;
  const v = decodeScalar(core.read(loc.addr, scalarInfo(loc.type)!.size), 0, loc.type, loc.member);
  return Number(v ?? 0);
}

/** Plausible signal behaviour for the fixture firmware's globals. */
function firmwareModel(core: SimCore, dt: number) {
  const t = core.simTime / 1000;
  const ph = core.index * 0.7;
  const loops = Math.max(1, Math.round(dt * core.stepsPerMs));
  const cnt = (getVar(core, "g_counter") + loops) >>> 0;
  setVar(core, "g_counter", cnt);
  setVar(core, "g_tcm_counter", (getVar(core, "g_tcm_counter") + loops) >>> 0);
  setVar(core, "g_sine", Math.sin(2 * Math.PI * 0.5 * t + ph));
  const tri = ((t * 0.25 + core.index * 0.1) % 1) * 2;
  setVar(core, "g_triangle", Math.round((tri < 1 ? tri : 2 - tri) * 1000 - 500));
  setVar(core, "g_ramp", (t % 10) / 10);
  setVar(core, "g_motor.ticks", cnt);
  const rpm = 1500 + 400 * Math.sin(2 * Math.PI * 0.2 * t + ph) + 25 * Math.sin(2 * Math.PI * 7 * t);
  setVar(core, "g_motor.speed_rpm", rpm);
  setVar(core, "g_motor.current_mA", Math.round(800 * Math.sin(2 * Math.PI * 1.3 * t + ph)));
  setVar(core, "g_motor.pid.integral", Math.sin(2 * Math.PI * 0.05 * t) * 10);
  setVar(core, "g_motor.flags", (cnt >> 6) & 0xff);
  const tr = getVar(core, "g_triangle");
  for (let i = 0; i < 8; i++) setVar(core, `g_samples[${i}]`, tr + i * 10);
}
