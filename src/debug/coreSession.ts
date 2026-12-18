import {
  Breakpoint,
  BreakpointEvent,
  ContinuedEvent,
  DebugSession,
  InitializedEvent,
  InvalidatedEvent,
  MemoryEvent,
  OutputEvent,
  Scope,
  Source,
  StackFrame,
  StoppedEvent,
  TerminatedEvent,
  Thread,
} from "@vscode/debugadapter";
import { DebugProtocol } from "@vscode/debugprotocol";
import * as path from "path";
import { BreakpointKind, BreakpointMode, Core, Target } from "../backend/target";
import { DFunc, DVar, DwarfInfo, LocContext, normPath, resolveType } from "../dwarf/dwarf";
import { encodeScalar, scalarInfo } from "../dwarf/values";
import { CallFrameInfo, RegSet, UnwoundFrame } from "../dwarf/cfi";
import { FreeRtosAwareness, RtosSnapshot, RtosTask, STATE_LABEL } from "../rtos/freertos";
import { dwarfRegNumber, evaluateExpression, EvalContext, EvalValue, U32 } from "./expr";
import { Disassembler } from "./disasm";
import { MemoryCache } from "./memcache";
import { analyzeFault, bankOf, FAULT_LABEL, FAULT_MODE, FAULT_REGISTER_NAMES, FaultKind, FaultReport, VECTOR_OFFSET, vectorBase } from "./fault";
import { hexAddr, VariableRenderer, VarNode } from "./variables";

const THREAD_ID = 1;

interface SourceBp {
  dapId: number;
  line: number;
  addresses: number[];
  ccsIds: number[];
  /** Kind of each entry of ccsIds. */
  kinds: BreakpointKind[];
  /** Mode chosen for this breakpoint in VS Code (Edit Mode…); default: the launch's breakpointType. */
  mode?: string;
  condition?: string;
  hitCondition?: string;
  logMessage?: string;
  hits: number;
  verified: boolean;
  message?: string;
}

interface FrameInfo {
  pc: number;
  func?: DFunc;
  /** DAP thread the frame belongs to. */
  thread: number;
  /** Innermost frame of its thread. */
  top: boolean;
  /** The core's real registers are this frame's registers (top frame of the running task). */
  live: boolean;
  /** Registers of this frame recovered by unwinding or from a task's saved context. */
  regs?: RegSet;
  cfa?: number;
  /** Status register saved with a task context. */
  cpsr?: number;
  /** Frame name override (exception vector) or suffix (faulting frame). */
  name?: string;
  suffix?: string;
  /** What CCS reported for this frame (used when the program has no debug info for it). */
  ccs?: { functionName?: string; sourceLine?: { path: string; line: number; column: number } };
}

/** Bytes of stack read in one go for unwinding. */
const STACK_WINDOW = 4096;

export interface CoreSessionOptions {
  target: Target;
  core: Core;
  vendorDir: string;
  sourceMap?: Record<string, string>;
  /** Extension-side notification when this session's core stops/continues (views refresh). */
  onStateChange?: (core: Core, halted: boolean) => void;
  breakpointType?: "auto" | "hardware" | "software";
  /** Allow memory/disassembly reads through the debug access port while the core runs (default true). */
  runningReads?: () => boolean;
  /** RTOS awareness: "auto" detects FreeRTOS from the program's debug info (default). */
  rtos?: "auto" | "none";
}

function taskLabel(t: RtosTask): string {
  return `${t.name || "?"} · ${STATE_LABEL[t.state]} · prio ${t.priority}`;
}

let nextDapBpId = 1;

/**
 * DAP session for one R5F core. Runs inline in the extension host and shares the Target
 * (bridge connection) with the other cores' sessions.
 */
export class CoreDebugSession extends DebugSession {
  private target: Target;
  private core: Core;
  private mem: MemoryCache;
  private vars: VariableRenderer;
  private frames = new Map<number, FrameInfo>();
  private nextFrameId = 1;
  private sourceBps = new Map<string, SourceBp[]>();
  private funcBps: SourceBp[] = [];
  private instrBps: SourceBp[] = [];
  private dataBps: { id: number; ccsId: number; address: number; size: number; access: string }[] = [];
  /** Breakpoints on the exception vectors (exception filters). */
  private excBps: { kind: FaultKind; address: number; ccsId: number }[] = [];
  /** The core is halted on an exception vector: analysis and the interrupted code's registers. */
  private fault?: { report: FaultReport; regs: RegSet; vectorPc: number };
  private quiet = 0;
  private stateListener: (core: Core, halted: boolean) => void;
  private logListener: (l: { level: string; message: string }) => void;
  private restartedListener = () => this.reportRestart();
  private gotoTargets = new Map<number, number>();
  private regCache?: Map<string, bigint>;
  private disposed = false;
  private cfiCache?: { dwarf: DwarfInfo; cfi: CallFrameInfo };
  private rtosCache?: { dwarf: DwarfInfo; rtos?: FreeRtosAwareness };
  private snap?: Promise<RtosSnapshot | undefined>;
  /** Stable thread ids per TCB (thread 1 is always the core's current context). */
  private taskThreadIds = new Map<number, number>();
  private threadTasks = new Map<number, RtosTask>();
  private nextThreadId = 2;

  constructor(private readonly opts: CoreSessionOptions) {
    super();
    this.target = opts.target;
    this.core = opts.core;
    this.setDebuggerLinesStartAt1(true);
    this.setDebuggerColumnsStartAt1(true);
    this.mem = new MemoryCache((a, n) => this.target.readMemory(this.core, a, n));
    this.vars = new VariableRenderer(this.mem, (r) => this.readReg(r));
    this.stateListener = (c, halted) => {
      if (c === this.core) void this.onCoreState(halted);
    };
    this.logListener = (l) => {
      if (l.level !== "info") this.sendEvent(new OutputEvent(`[bridge] ${l.message}\n`, "console"));
    };
    this.target.on("state", this.stateListener);
    this.target.on("log", this.logListener);
    this.target.on("restarted", this.restartedListener);
  }

  private get dwarf(): DwarfInfo | undefined {
    return this.core.dwarf;
  }

  // ------------------------------------------------------------- lifecycle

  protected initializeRequest(response: DebugProtocol.InitializeResponse): void {
    response.body = {
      supportsConfigurationDoneRequest: true,
      supportsEvaluateForHovers: true,
      supportsSetVariable: true,
      supportsSetExpression: true,
      supportsConditionalBreakpoints: true,
      supportsHitConditionalBreakpoints: true,
      supportsLogPoints: true,
      supportsFunctionBreakpoints: true,
      supportsDataBreakpoints: true,
      supportsInstructionBreakpoints: true,
      supportsReadMemoryRequest: true,
      supportsWriteMemoryRequest: true,
      supportsDisassembleRequest: true,
      supportsSteppingGranularity: true,
      supportsGotoTargetsRequest: true,
      supportsRestartRequest: true,
      supportsTerminateRequest: true,
      supportsValueFormattingOptions: true,
      supportsDelayedStackTraceLoading: false,
      supportsLoadedSourcesRequest: true,
      supportsClipboardContext: true,
      supportsExceptionInfoRequest: true,
      exceptionBreakpointFilters: (["dataAbort", "prefetchAbort", "undefined"] as FaultKind[]).map((k) => ({
        filter: k,
        label: FAULT_LABEL[k],
        description: `Halt on the ${FAULT_LABEL[k]} vector and show which instruction faulted and why`,
        default: true,
      })),
      breakpointModes: [
        { mode: "hardware", label: "Hardware", description: "Hardware breakpoint: works in flash/ROM, uses one of the core's 8 comparators", appliesTo: ["source", "instruction"] },
        { mode: "software", label: "Software", description: "Software breakpoint: code in RAM only, no limit", appliesTo: ["source", "instruction"] },
      ],
    };
    this.sendResponse(response);
    this.sendEvent(new InitializedEvent());
  }

  protected attachRequest(response: DebugProtocol.AttachResponse): void {
    this.sendResponse(response);
  }

  protected launchRequest(response: DebugProtocol.LaunchResponse): void {
    this.sendResponse(response);
  }

  protected async configurationDoneRequest(response: DebugProtocol.ConfigurationDoneResponse) {
    this.sendResponse(response);
    if (this.core.startPending) {
      // runTo "run": start the core now that its breakpoints are set
      this.core.startPending = false;
      await this.target.run(this.core).catch((e) => this.out(`${this.core.name}: run failed: ${(e as Error).message}`, "stderr"));
      this.sendEvent(new ContinuedEvent(THREAD_ID, true));
    } else if (this.core.halted) this.sendStopped(this.core.lastReason === "entry" ? "entry" : "pause");
    else this.sendEvent(new ContinuedEvent(THREAD_ID, true));
    for (const w of this.dwarf?.warnings ?? []) this.out(`[${this.core.name}] debug info: ${w}`);
    if (!this.dwarf) this.out(`[${this.core.name}] no program/symbols configured: source-level debugging is unavailable, disassembly still works.`);
  }

  protected async disconnectRequest(response: DebugProtocol.DisconnectResponse) {
    await this.cleanup();
    this.sendResponse(response);
  }

  protected async terminateRequest(response: DebugProtocol.TerminateResponse) {
    await this.cleanup();
    this.sendResponse(response);
    this.sendEvent(new TerminatedEvent());
  }

  private async cleanup() {
    if (this.disposed) return;
    this.disposed = true;
    this.target.off("state", this.stateListener);
    this.target.off("log", this.logListener);
    this.target.off("restarted", this.restartedListener);
    // remove our breakpoints so the core keeps running freely after detaching
    const ids = [...[...this.sourceBps.values()].flat(), ...this.funcBps, ...this.instrBps].flatMap((b) => b.ccsIds).concat(this.excBps.map((e) => e.ccsId));
    for (const id of [...ids, ...this.dataBps.map((d) => d.ccsId)]) await this.removeCcsBp(id).catch(() => undefined);
  }

  dispose() {
    void this.cleanup();
    super.dispose();
  }

  // ------------------------------------------------------------ state flow

  private async onCoreState(halted: boolean) {
    if (this.quiet > 0 || this.disposed || this.target.isQuiet(this.core)) return;
    this.opts.onStateChange?.(this.core, halted);
    if (!halted) {
      this.invalidateCaches();
      this.sendEvent(new ContinuedEvent(THREAD_ID, true));
      return;
    }
    this.invalidateCaches();
    let reason: string = this.core.lastReason;
    let description: string | undefined;
    let hitIds: number[] | undefined;
    if (reason === "halt" || reason === "breakpoint") {
      let pc: number | undefined;
      try {
        pc = Number(await this.target.readRegister(this.core, "PC"));
      } catch {
        /* ignore */
      }
      const exc = pc === undefined ? undefined : this.excBps.find((e) => e.address === pc);
      const hit = pc === undefined ? [] : this.breakpointsAt(pc);
      if (exc) {
        const report = await this.enterFault(exc.kind, pc!);
        this.sendStopped("exception", report.title, undefined, FAULT_LABEL[exc.kind]);
        return;
      }
      if (hit.length) {
        const decision = await this.evaluateBreakpointHit(hit);
        if (decision === "continue") {
          await this.target.run(this.core).catch((e) => this.out(`auto-continue failed: ${e.message}`));
          return;
        }
        reason = "breakpoint";
        hitIds = hit.map((b) => b.dapId);
      } else if (this.dataBps.length) {
        reason = "data breakpoint";
      } else {
        reason = "pause";
        description = "Halted (external halt, cross-trigger or exception)";
      }
    }
    this.sendStopped(reason, description, hitIds);
  }

  private sendStopped(reason: string, description?: string, hitBreakpointIds?: number[], text?: string) {
    const e = new StoppedEvent(reason, THREAD_ID, text) as DebugProtocol.StoppedEvent;
    e.body.allThreadsStopped = true;
    if (description) e.body.description = description;
    if (hitBreakpointIds) e.body.hitBreakpointIds = hitBreakpointIds;
    this.sendEvent(e);
  }

  private invalidateCaches() {
    this.mem.clear();
    this.vars.reset();
    this.frames.clear();
    this.regCache = undefined;
    this.snap = undefined;
    this.fault = undefined;
  }

  /** Run fn with the core halted, without reporting the temporary halt to the UI. */
  private withHalted<T>(fn: () => Promise<T>): Promise<T> {
    return this.target.withCoreHalted(this.core, fn);
  }

  private out(text: string, category: "console" | "stderr" | "stdout" = "console") {
    this.sendEvent(new OutputEvent(text.endsWith("\n") ? text : text + "\n", category));
  }

  // ------------------------------------------------------------ run control

  protected async threadsRequest(response: DebugProtocol.ThreadsResponse) {
    // while the core runs the task list would be stale: one thread for the core (the RTOS Tasks view is live)
    let threads: DebugProtocol.Thread[] = [new Thread(THREAD_ID, this.core.name)];
    if (this.core.halted) {
      const snap = await this.rtosSnapshot().catch(() => undefined);
      if (snap?.schedulerRunning && snap.tasks.length) {
        const cur = snap.tasks.find((t) => t.tcb === snap.current);
        threads = [new Thread(THREAD_ID, cur ? taskLabel(cur) : this.core.name)];
        this.threadTasks.clear();
        for (const t of snap.tasks) {
          if (t.tcb === snap.current) continue;
          let id = this.taskThreadIds.get(t.tcb);
          if (id === undefined) this.taskThreadIds.set(t.tcb, (id = this.nextThreadId++));
          this.threadTasks.set(id, t);
          threads.push(new Thread(id, taskLabel(t)));
        }
      }
    }
    response.body = { threads };
    this.sendResponse(response);
  }

  // ------------------------------------------------------------------ RTOS

  private get rtos(): FreeRtosAwareness | undefined {
    const d = this.dwarf;
    if (!d || this.opts.rtos === "none") return undefined;
    if (this.rtosCache?.dwarf !== d) this.rtosCache = { dwarf: d, rtos: FreeRtosAwareness.detect(d) };
    return this.rtosCache.rtos;
  }

  private get cfi(): CallFrameInfo | undefined {
    const d = this.dwarf;
    if (!d) return undefined;
    if (this.cfiCache?.dwarf !== d) this.cfiCache = { dwarf: d, cfi: new CallFrameInfo(d.elf) };
    return this.cfiCache.cfi.available ? this.cfiCache.cfi : undefined;
  }

  /** Kernel snapshot for the current halt (cached until the core runs again). */
  private rtosSnapshot(): Promise<RtosSnapshot | undefined> {
    const rtos = this.rtos;
    if (!rtos) return Promise.resolve(undefined);
    this.snap ??= rtos.snapshot((a, n) => this.mem.read(a, n)).catch((e) => {
      this.out(`FreeRTOS task list unavailable: ${(e as Error).message}`);
      return undefined;
    });
    return this.snap;
  }

  /** Synchronous 32-bit reader over a prefetched window of stack memory (for the CFI unwinder). */
  private async stackReader(sp: number, length = STACK_WINDOW): Promise<(addr: number) => number | undefined> {
    let buf: Uint8Array | undefined;
    // the window may run past the end of readable memory: retry with smaller windows
    for (const len of [length, 1024, 256, 64].filter((l, i) => i === 0 || l < length)) {
      buf = await this.mem.read(sp, len).catch(() => undefined);
      if (buf) break;
    }
    if (!buf) return () => undefined;
    const b = buf;
    const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    return (addr) => (addr >= sp && addr + 4 <= sp + b.length && (addr & 3) === 0 ? dv.getUint32(addr - sp, true) : undefined);
  }

  private async unwindFrom(regs: RegSet, maxFrames: number, window?: number): Promise<UnwoundFrame[]> {
    const cfi = this.cfi;
    const pc = regs.get(15);
    if (pc === undefined) return [];
    const sp = regs.get(13);
    if (!cfi || sp === undefined) return [{ pc, regs }];
    const read = await this.stackReader(sp, window);
    const frames = cfi.unwind(regs, read, (a) => !!this.dwarf?.findFunction(a), maxFrames);
    return frames.length ? frames : [{ pc, regs }];
  }

  private async liveRegSet(): Promise<RegSet> {
    const regs: RegSet = new Map();
    for (let r = 0; r <= 15; r++) {
      try {
        regs.set(r, Number(await this.readReg(r === 13 ? "SP" : r === 14 ? "LR" : r === 15 ? "PC" : `R${r}`)));
      } catch {
        /* unavailable */
      }
    }
    return regs;
  }

  /** Frames of the core's current context: CCS's call stack, with registers from our CFI unwinder where they agree. */
  private async coreFrames(maxFrames: number): Promise<FrameInfo[]> {
    if (this.fault) return this.faultFrames(this.fault, maxFrames);
    const live = await this.liveRegSet();
    let unwound: UnwoundFrame[] = [];
    try {
      unwound = await this.unwindFrom(live, maxFrames);
    } catch (e) {
      this.out(`unwinding failed: ${(e as Error).message}`);
    }
    let raw: { functionName?: string; sourceLine?: { path: string; line: number; column: number }; pc: any }[] = [];
    try {
      raw = (await this.target.call<any>(this.core.key, "callstack.fetch", maxFrames)).frames ?? [];
    } catch (e) {
      if (!unwound.length) this.out(`callstack unavailable (${(e as Error).message}); showing the current location only`);
    }
    const out: FrameInfo[] = [];
    let agree = true;
    raw.forEach((f, i) => {
      const pc = Number(typeof f.pc === "string" ? BigInt(f.pc) : f.pc);
      const u = unwound[i];
      agree &&= u?.pc === pc;
      out.push({ pc, thread: THREAD_ID, top: i === 0, live: i === 0, regs: agree ? u.regs : undefined, cfa: agree ? u.cfa : undefined, ccs: f });
    });
    // CCS stopped earlier than the CFI unwinder (or returned nothing): continue with the unwound frames
    if (agree) for (let i = out.length; i < unwound.length; i++) out.push({ pc: unwound[i].pc, thread: THREAD_ID, top: i === 0, live: i === 0, regs: unwound[i].regs, cfa: unwound[i].cfa });
    if (!out.length) out.push({ pc: await this.pc(), thread: THREAD_ID, top: true, live: true, regs: live });
    return out;
  }

  /** Frames of a task that is not running: from the context the kernel saved on its stack. */
  private async taskFrames(threadId: number, maxFrames: number): Promise<FrameInfo[]> {
    const task = this.threadTasks.get(threadId);
    const rtos = this.rtos;
    if (!task || !rtos) throw new Error("This task no longer exists; refresh the call stack");
    const ctx = await rtos.savedContext(task, (a, n) => this.mem.read(a, n));
    const sp = ctx.regs.get(13)!;
    const window = task.stackEnd && task.stackEnd > sp ? Math.min(task.stackEnd + 4 - sp, 64 * 1024) : STACK_WINDOW;
    const unwound = await this.unwindFrom(ctx.regs, maxFrames, window);
    return unwound.map((u, i) => ({ pc: u.pc, thread: threadId, top: i === 0, live: false, regs: u.regs, cfa: u.cfa, cpsr: i === 0 ? ctx.cpsr : undefined }));
  }

  protected async continueRequest(response: DebugProtocol.ContinueResponse) {
    try {
      this.invalidateCaches();
      await this.target.run(this.core);
      response.body = { allThreadsContinued: true };
      this.sendResponse(response);
    } catch (e) {
      this.sendErrorResponse(response, 1, (e as Error).message);
    }
  }

  protected async pauseRequest(response: DebugProtocol.PauseResponse) {
    try {
      await this.target.halt(this.core);
      this.sendResponse(response);
    } catch (e) {
      this.sendErrorResponse(response, 1, (e as Error).message);
    }
  }

  private async doStep(response: DebugProtocol.Response, kind: "into" | "over" | "out", granularity?: DebugProtocol.SteppingGranularity) {
    if (!this.core.halted) {
      this.sendErrorResponse(response, 1, `${this.core.name} is running`);
      return;
    }
    this.sendResponse(response);
    this.quiet++;
    this.invalidateCaches();
    this.sendEvent(new ContinuedEvent(THREAD_ID, true));
    try {
      const asm = granularity === "instruction" || (!this.dwarf?.lineForAddress(await this.pc()) && kind !== "out");
      await this.target.step(this.core, kind, asm);
    } catch (e) {
      this.out(`step failed: ${(e as Error).message}`, "stderr");
    } finally {
      this.quiet--;
    }
    this.core.halted = await this.target.call(this.core.key, "target.isHalted").catch(() => true);
    this.invalidateCaches();
    if (this.core.halted) {
      const pc = await this.pc().catch(() => undefined);
      const exc = pc === undefined ? undefined : this.excBps.find((e) => e.address === pc);
      if (exc) {
        const report = await this.enterFault(exc.kind, pc!);
        this.sendStopped("exception", report.title, undefined, FAULT_LABEL[exc.kind]);
        this.opts.onStateChange?.(this.core, true);
        return;
      }
      const hit = pc !== undefined ? this.breakpointsAt(pc) : [];
      this.sendStopped(hit.length ? "breakpoint" : "step", undefined, hit.length ? hit.map((b) => b.dapId) : undefined);
      this.opts.onStateChange?.(this.core, true);
    }
  }

  protected nextRequest(r: DebugProtocol.NextResponse, a: DebugProtocol.NextArguments) {
    void this.doStep(r, "over", a.granularity);
  }
  protected stepInRequest(r: DebugProtocol.StepInResponse, a: DebugProtocol.StepInArguments) {
    void this.doStep(r, "into", a.granularity);
  }
  protected stepOutRequest(r: DebugProtocol.StepOutResponse, a: DebugProtocol.StepOutArguments) {
    void this.doStep(r, "out", a.granularity);
  }

  protected async restartRequest(response: DebugProtocol.RestartResponse) {
    try {
      this.quiet++;
      await this.target.restart(this.core);
      this.sendResponse(response);
    } catch (e) {
      this.sendErrorResponse(response, 1, (e as Error).message);
    } finally {
      this.quiet--;
    }
    this.reportRestart();
  }

  /** After a restart (this core or the whole session): report where the core is now. */
  private reportRestart() {
    if (this.disposed) return;
    this.invalidateCaches();
    this.opts.onStateChange?.(this.core, this.core.halted);
    if (this.core.halted) this.sendStopped("entry");
    else this.sendEvent(new ContinuedEvent(THREAD_ID, true));
  }

  protected async gotoTargetsRequest(response: DebugProtocol.GotoTargetsResponse, args: DebugProtocol.GotoTargetsArguments) {
    const file = this.toDebugPath(args.source.path ?? "");
    const r = this.dwarf?.addressesForLine(file, args.line);
    const targets: DebugProtocol.GotoTarget[] = [];
    if (r) {
      const curFn = this.dwarf?.findFunction(await this.pc().catch(() => 0));
      const addrs = [...r.addresses].sort((a, b) => Number(this.dwarf?.findFunction(b) === curFn) - Number(this.dwarf?.findFunction(a) === curFn));
      for (const a of addrs) {
        const id = this.gotoTargets.size + 1;
        this.gotoTargets.set(id, a);
        targets.push({ id, label: `line ${r.line} @ ${hexAddr(a)}`, line: r.line, instructionPointerReference: hexAddr(a) });
      }
    }
    response.body = { targets };
    this.sendResponse(response);
  }

  protected async gotoRequest(response: DebugProtocol.GotoResponse, args: DebugProtocol.GotoArguments) {
    const addr = this.gotoTargets.get(args.targetId);
    if (addr === undefined) {
      this.sendErrorResponse(response, 1, "unknown goto target");
      return;
    }
    try {
      const curFn = this.dwarf?.findFunction(await this.pc());
      if (curFn && this.dwarf?.findFunction(addr) !== curFn) this.out("Warning: jumping into a different function; the stack frame will not match.");
      await this.target.writeRegister(this.core, "PC", BigInt(addr));
      this.sendResponse(response);
      this.invalidateCaches();
      this.sendStopped("goto");
    } catch (e) {
      this.sendErrorResponse(response, 1, (e as Error).message);
    }
  }

  // ------------------------------------------------------------ exceptions

  protected async setExceptionBreakPointsRequest(response: DebugProtocol.SetExceptionBreakpointsResponse, args: DebugProtocol.SetExceptionBreakpointsArguments) {
    for (const e of this.excBps) await this.withHalted(() => this.removeCcsBp(e.ccsId)).catch(() => undefined);
    this.excBps = [];
    const kinds = [...(args.filters ?? []), ...(args.filterOptions ?? []).map((o) => o.filterId)].filter((k): k is FaultKind => k in VECTOR_OFFSET);
    const out: DebugProtocol.Breakpoint[] = [];
    if (kinds.length) {
      try {
        await this.withHalted(async () => {
          const base = vectorBase(await this.readFirstReg(FAULT_REGISTER_NAMES.sctlr).then((v) => (v === undefined ? undefined : Number(v))));
          for (const kind of kinds) {
            const address = base + VECTOR_OFFSET[kind];
            try {
              const r = await this.target.addBreakpoint(this.core, address, this.opts.breakpointType ?? "auto");
              this.excBps.push({ kind, address, ccsId: r.id });
              out.push({ verified: true, message: `${FAULT_LABEL[kind]} vector ${hexAddr(address)} (${r.kind} breakpoint)` });
            } catch (e) {
              out.push({ verified: false, message: `${FAULT_LABEL[kind]}: ${(e as Error).message}` });
            }
          }
        });
      } catch (e) {
        this.out(`[${this.core.name}] exception breakpoints not set: ${(e as Error).message}`, "stderr");
      }
    }
    response.body = { breakpoints: out };
    this.sendResponse(response);
  }

  protected exceptionInfoRequest(response: DebugProtocol.ExceptionInfoResponse) {
    const f = this.fault;
    if (!f) {
      this.sendErrorResponse(response, 1, "not halted on an exception");
      return;
    }
    response.body = {
      exceptionId: FAULT_LABEL[f.report.kind],
      description: f.report.lines.slice(1).join("\n"),
      breakMode: "always",
      details: { message: f.report.title, typeName: f.report.status ?? FAULT_LABEL[f.report.kind] },
    };
    this.sendResponse(response);
  }

  private async readFirstReg(names: string[]): Promise<bigint | undefined> {
    for (const n of names) {
      try {
        return await this.target.readRegister(this.core, n);
      } catch {
        /* try the next name */
      }
    }
    return undefined;
  }

  /** Analyse the exception the core is halted on (at its vector) and keep the interrupted context. */
  private async enterFault(kind: FaultKind, vectorPc: number): Promise<FaultReport> {
    const bank = FAULT_MODE[kind];
    const num = (v: bigint | undefined) => (v === undefined ? undefined : Number(v & 0xffffffffn));
    const lr = num(await this.readFirstReg(FAULT_REGISTER_NAMES.lr(bank)));
    const spsr = num(await this.readFirstReg(FAULT_REGISTER_NAMES.spsr(bank)));
    if (lr === undefined || spsr === undefined) {
      const report: FaultReport = { kind, title: FAULT_LABEL[kind], pc: vectorPc, cpsr: 0, mode: "?", precise: false, lines: [FAULT_LABEL[kind], `LR_${bank}/SPSR_${bank} are not readable: the faulting instruction is unknown.`] };
      this.out(`[${this.core.name}] ${report.lines.join("\n  ")}`, "stderr");
      return report;
    }
    let fsr: number | undefined;
    let far: number | undefined;
    if (kind === "dataAbort") {
      fsr = num(await this.readFirstReg(FAULT_REGISTER_NAMES.dfsr));
      far = num(await this.readFirstReg(FAULT_REGISTER_NAMES.dfar));
    } else if (kind === "prefetchAbort") {
      fsr = num(await this.readFirstReg(FAULT_REGISTER_NAMES.ifsr));
      far = num(await this.readFirstReg(FAULT_REGISTER_NAMES.ifar));
    }
    let thumbHalfBefore: number | undefined;
    if (kind === "undefined" && spsr & 0x20) {
      const b = await this.mem.read(lr - 4, 2).catch(() => undefined);
      if (b) thumbHalfBefore = b[0] | (b[1] << 8);
    }
    const report = analyzeFault({ kind, lr, spsr, fsr, far, thumbHalfBefore });
    // registers of the interrupted code: R0–R12 are unchanged at the vector, SP/LR are banked
    const regs = await this.liveRegSet();
    const ib = bankOf(spsr);
    if (ib && ib !== bank) {
      const sp = num(await this.readFirstReg(FAULT_REGISTER_NAMES.sp(ib)));
      const lrI = num(await this.readFirstReg(FAULT_REGISTER_NAMES.lr(ib)));
      if (sp !== undefined) regs.set(13, sp);
      else regs.delete(13);
      if (lrI !== undefined) regs.set(14, lrI);
      else regs.delete(14);
    } else {
      regs.delete(13);
      regs.delete(14);
    }
    regs.set(15, report.pc);
    this.fault = { report, regs, vectorPc };
    const fn = this.dwarf?.findFunction(report.pc);
    const ln = this.dwarf?.lineForAddress(report.pc);
    const where = fn ? ` in ${fn.name}()${ln ? ` at ${path.basename(ln.file)}:${ln.line}` : ""}` : "";
    this.out(`[${this.core.name}] ${report.lines[0]}${where}\n  ${report.lines.slice(1).join("\n  ")}`, "stderr");
    return report;
  }

  /** Call stack while halted on an exception: the vector, then the interrupted code. */
  private async faultFrames(f: NonNullable<CoreDebugSession["fault"]>, maxFrames: number): Promise<FrameInfo[]> {
    const out: FrameInfo[] = [{ pc: f.vectorPc, thread: THREAD_ID, top: true, live: true, name: `${FAULT_LABEL[f.report.kind]} vector` }];
    let unwound: UnwoundFrame[] = [];
    try {
      unwound = f.regs.has(13) ? await this.unwindFrom(f.regs, maxFrames - 1) : [{ pc: f.report.pc, regs: f.regs }];
    } catch (e) {
      this.out(`unwinding the faulting code failed: ${(e as Error).message}`);
      unwound = [{ pc: f.report.pc, regs: f.regs }];
    }
    unwound.forEach((u, i) =>
      out.push({ pc: u.pc, thread: THREAD_ID, top: i === 0, live: false, regs: u.regs, cfa: u.cfa, cpsr: i === 0 ? f.report.cpsr : undefined, suffix: i === 0 ? `⚡ ${FAULT_LABEL[f.report.kind]}` : undefined }),
    );
    return out;
  }

  // ------------------------------------------------------------ breakpoints

  private breakpointsAt(pc: number): SourceBp[] {
    const all = [...[...this.sourceBps.values()].flat(), ...this.funcBps, ...this.instrBps];
    return all.filter((b) => b.addresses.includes(pc));
  }

  /** Conditions, hit counts and logpoints are evaluated here (uniform across probes). */
  private async evaluateBreakpointHit(hit: SourceBp[]): Promise<"stop" | "continue"> {
    let stop = false;
    for (const b of hit) {
      b.hits++;
      if (b.condition) {
        try {
          const v = await this.evaluateText(b.condition, undefined);
          const n = await this.vars.scalarValue({ ...v, name: "cond" });
          if (!n || Number(n) === 0) continue;
        } catch (e) {
          this.out(`Breakpoint condition "${b.condition}" failed: ${(e as Error).message} (stopping)`);
        }
      }
      if (b.hitCondition && !hitConditionMet(b.hitCondition, b.hits)) continue;
      if (b.logMessage) {
        this.out(await this.interpolateLog(b.logMessage), "stdout");
        continue;
      }
      stop = true;
    }
    return stop ? "stop" : "continue";
  }

  private async interpolateLog(msg: string): Promise<string> {
    const parts = msg.split(/(\{[^}]+\})/);
    const out: string[] = [];
    for (const p of parts) {
      if (/^\{[^}]+\}$/.test(p)) {
        try {
          const v = await this.evaluateText(p.slice(1, -1), undefined);
          out.push(await this.vars.displayValue({ ...v, name: p }));
        } catch (e) {
          out.push(`<${(e as Error).message}>`);
        }
      } else out.push(p);
    }
    return `[${this.core.name}] ${out.join("")}`;
  }

  private bpMode(b: SourceBp): BreakpointMode {
    return b.mode === "hardware" || b.mode === "software" ? b.mode : (this.opts.breakpointType ?? "auto");
  }

  private removeCcsBp(id: number) {
    return this.target.removeBreakpoint(this.core, id);
  }

  private async installBp(b: SourceBp): Promise<void> {
    let error: string | undefined;
    for (const a of b.addresses) {
      try {
        const r = await this.withHalted(() => this.target.addBreakpoint(this.core, a, this.bpMode(b)));
        b.ccsIds.push(r.id);
        b.kinds.push(r.kind);
      } catch (e) {
        error = (e as Error).message;
      }
    }
    b.verified = b.ccsIds.length > 0;
    const kinds = [...new Set(b.kinds)].map((k) => (k === "hardware" ? "Hardware" : "Software"));
    const what = kinds.length ? `${kinds.join(" + ")} breakpoint${b.ccsIds.length > 1 ? ` (${b.ccsIds.length} locations)` : ""}` : "";
    b.message = error ? (what ? `${what}; ${b.addresses.length - b.ccsIds.length} location(s) not set: ${error}` : error) : what || undefined;
  }

  private async uninstall(list: SourceBp[]) {
    for (const b of list) {
      for (const id of b.ccsIds) await this.withHalted(() => this.removeCcsBp(id)).catch(() => undefined);
      b.ccsIds = [];
      b.kinds = [];
    }
  }

  protected async setBreakPointsRequest(response: DebugProtocol.SetBreakpointsResponse, args: DebugProtocol.SetBreakpointsArguments) {
    const localPath = args.source.path ?? args.source.name ?? "";
    const key = normPath(localPath).toLowerCase();
    await this.uninstall(this.sourceBps.get(key) ?? []);
    const result: SourceBp[] = [];
    const debugPath = this.toDebugPath(localPath);
    const inProgram = this.dwarf?.resolveSourceFile(debugPath);
    for (const req of args.breakpoints ?? []) {
      const b: SourceBp = { dapId: nextDapBpId++, line: req.line, addresses: [], ccsIds: [], kinds: [], mode: req.mode, condition: req.condition, hitCondition: req.hitCondition, logMessage: req.logMessage, hits: 0, verified: false };
      if (!inProgram) {
        b.message = `${path.basename(localPath)} is not part of ${this.core.name}'s program`;
      } else {
        const r = this.dwarf!.addressesForLine(debugPath, req.line);
        if (!r || !r.addresses.length) b.message = "No code at this line";
        else {
          b.line = r.line;
          b.addresses = r.addresses;
          await this.installBp(b);
        }
      }
      result.push(b);
    }
    this.sourceBps.set(key, result);
    response.body = {
      breakpoints: result.map((b) => {
        const bp = new Breakpoint(b.verified, b.line) as DebugProtocol.Breakpoint;
        bp.id = b.dapId;
        if (b.message) bp.message = b.message;
        if (b.addresses.length) bp.instructionReference = hexAddr(b.addresses[0]);
        return bp;
      }),
    };
    this.sendResponse(response);
  }

  protected async setFunctionBreakPointsRequest(response: DebugProtocol.SetFunctionBreakpointsResponse, args: DebugProtocol.SetFunctionBreakpointsArguments) {
    await this.uninstall(this.funcBps);
    this.funcBps = [];
    for (const req of args.breakpoints) {
      const b: SourceBp = { dapId: nextDapBpId++, line: 0, addresses: [], ccsIds: [], kinds: [], condition: req.condition, hitCondition: req.hitCondition, hits: 0, verified: false };
      const f = this.dwarf?.functionByName(req.name.trim());
      if (!f) b.message = `function ${req.name} not found in ${this.core.name}'s program`;
      else {
        b.addresses = [this.afterPrologue(f)];
        b.line = this.dwarf!.lineForAddress(b.addresses[0])?.line ?? 0;
        await this.installBp(b);
      }
      this.funcBps.push(b);
    }
    response.body = { breakpoints: this.funcBps.map((b) => this.toDapBp(b)) };
    this.sendResponse(response);
  }

  private afterPrologue(f: DFunc): number {
    const rows = this.dwarf!.lines.filter((r) => !r.endSequence && r.isStmt && r.address >= f.low && r.address < f.high);
    const first = rows[0];
    const second = rows.find((r) => first && r.address > first.address && r.line !== first.line);
    return (second ?? first)?.address ?? f.low;
  }

  protected async setInstructionBreakpointsRequest(response: DebugProtocol.SetInstructionBreakpointsResponse, args: DebugProtocol.SetInstructionBreakpointsArguments) {
    await this.uninstall(this.instrBps);
    this.instrBps = [];
    for (const req of args.breakpoints) {
      const addr = Number(BigInt(req.instructionReference)) + (req.offset ?? 0);
      const b: SourceBp = { dapId: nextDapBpId++, line: 0, addresses: [addr], ccsIds: [], kinds: [], mode: req.mode, condition: req.condition, hitCondition: req.hitCondition, hits: 0, verified: false };
      await this.installBp(b);
      this.instrBps.push(b);
    }
    response.body = { breakpoints: this.instrBps.map((b) => this.toDapBp(b)) };
    this.sendResponse(response);
  }

  private toDapBp(b: SourceBp): DebugProtocol.Breakpoint {
    const bp: DebugProtocol.Breakpoint = { id: b.dapId, verified: b.verified, message: b.message };
    if (b.addresses.length) {
      bp.instructionReference = hexAddr(b.addresses[0]);
      const l = this.dwarf?.lineForAddress(b.addresses[0]);
      if (l) {
        bp.line = l.line;
        bp.source = this.sourceFor(l.file);
      }
    }
    return bp;
  }

  protected async dataBreakpointInfoRequest(response: DebugProtocol.DataBreakpointInfoResponse, args: DebugProtocol.DataBreakpointInfoArguments) {
    let node: VarNode | undefined;
    try {
      if (args.variablesReference) {
        const c = this.vars.get(args.variablesReference);
        if (c?.kind === "node") node = (await this.vars.childNodes(c.node)).find((n) => n.name === args.name);
      }
      if (!node) node = { ...(await this.evaluateText(args.name, args.frameId)), name: args.name };
    } catch {
      node = undefined;
    }
    if (node?.address !== undefined) {
      const size = Math.min(8, Math.max(1, resolveType(node.type).size || 4));
      response.body = { dataId: `${node.address}:${size}`, description: `${node.text} (${size} bytes @ ${hexAddr(node.address)})`, accessTypes: ["write", "read", "readWrite"], canPersist: true };
    } else response.body = { dataId: null, description: "Not a memory location" };
    this.sendResponse(response);
  }

  protected async setDataBreakpointsRequest(response: DebugProtocol.SetDataBreakpointsResponse, args: DebugProtocol.SetDataBreakpointsArguments) {
    for (const d of this.dataBps) await this.withHalted(() => this.removeCcsBp(d.ccsId)).catch(() => undefined);
    this.dataBps = [];
    const out: DebugProtocol.Breakpoint[] = [];
    for (const req of args.breakpoints) {
      const [a, s] = req.dataId.split(":").map(Number);
      const id = nextDapBpId++;
      try {
        const ccsId = await this.withHalted(() => this.addWatchpoint(a, s, req.accessType ?? "write"));
        this.dataBps.push({ id, ccsId, address: a, size: s, access: req.accessType ?? "write" });
        out.push({ id, verified: true });
      } catch (e) {
        out.push({ id, verified: false, message: (e as Error).message });
      }
    }
    response.body = { breakpoints: out };
    this.sendResponse(response);
  }

  /** Hardware watchpoint. Property names are discovered at runtime (they vary by device). */
  private async addWatchpoint(address: number, size: number, access: string): Promise<number> {
    this.target.checkWatchpointBudget(this.core);
    const id = await this.addWatchpointRaw(address, size, access);
    this.target.noteWatchpoint(this.core, id);
    return id;
  }

  private async addWatchpointRaw(address: number, size: number, access: string): Promise<number> {
    const k = this.core.key;
    const pid = await this.target.call<number>(k, "breakpoints.createProperties", 1);
    let props: any[] = await this.target.call(k, "breakpoints.getDetailedProperties", pid);
    const typeProp = props.find((p) => p.allowedValues?.some((v: unknown) => /watch/i.test(String(v))));
    if (!typeProp) {
      this.out(`Watchpoint properties not found. Available: ${props.map((p) => `${p.id}${p.allowedValues ? "=" + JSON.stringify(p.allowedValues) : ""}`).join("; ")}`);
      throw new Error("this debug probe/device does not offer hardware watchpoints via scripting");
    }
    const wpVal = typeProp.allowedValues.find((v: unknown) => /^watchpoint$/i.test(String(v))) ?? typeProp.allowedValues.find((v: unknown) => /watch/i.test(String(v)));
    await this.target.call(k, "breakpoints.setProperty", pid, typeProp.id, wpVal);
    props = await this.target.call(k, "breakpoints.getDetailedProperties", pid);
    const loc = props.find((p) => p.type === "location" && p.id.startsWith(typeProp.id)) ?? props.find((p) => p.type === "location") ?? props.find((p) => /location|address/i.test(p.id));
    if (!loc) throw new Error("watchpoint location property not found");
    await this.target.call(k, "breakpoints.setProperty", pid, loc.id, BigInt(address));
    const acc = props.find((p) => p.allowedValues?.some((v: unknown) => /write/i.test(String(v))) && p !== typeProp);
    if (acc) {
      const vals: string[] = acc.allowedValues.map(String);
      const pick =
        access === "read" ? vals.find((v) => /^read$/i.test(v)) ?? vals.find((v) => /read/i.test(v) && !/write/i.test(v))
        : access === "readWrite" ? vals.find((v) => /read.*write|write.*read|both|access/i.test(v))
        : vals.find((v) => /^write$/i.test(v)) ?? vals.find((v) => /write/i.test(v) && !/read/i.test(v));
      if (pick) await this.target.call(k, "breakpoints.setProperty", pid, acc.id, pick);
    }
    const sizeProp = props.find((p) => /size|length/i.test(p.id) && p.type === "int");
    if (sizeProp) await this.target.call(k, "breakpoints.setProperty", pid, sizeProp.id, BigInt(size)).catch(() => undefined);
    return this.target.call<number>(k, "breakpoints.addWithProperties", pid);
  }

  // ------------------------------------------------------------- stack/vars

  private async pc(): Promise<number> {
    return Number(await this.readReg("PC"));
  }

  private async readReg(name: string): Promise<bigint> {
    if (!this.regCache) {
      this.regCache = new Map();
      const names = ["R0", "R1", "R2", "R3", "R4", "R5", "R6", "R7", "R8", "R9", "R10", "R11", "R12", "SP", "LR", "PC", "CPSR"];
      try {
        const vals = await this.target.readRegisters(this.core, names);
        names.forEach((n, i) => vals[i] !== undefined && this.regCache!.set(n, vals[i]!));
      } catch {
        /* fall back to single reads */
      }
    }
    const key = name.toUpperCase();
    const cached = this.regCache.get(key);
    if (cached !== undefined) return cached;
    const v = await this.target.readRegister(this.core, key);
    this.regCache.set(key, v);
    return v;
  }

  protected async stackTraceRequest(response: DebugProtocol.StackTraceResponse, args: DebugProtocol.StackTraceArguments) {
    if (!this.core.halted) {
      response.body = { stackFrames: [], totalFrames: 0 };
      this.sendResponse(response);
      return;
    }
    const frames: DebugProtocol.StackFrame[] = [];
    try {
      const max = Math.max(1, (args.startFrame ?? 0) + (args.levels || 64));
      const list = args.threadId === THREAD_ID || args.threadId === undefined ? await this.coreFrames(max) : await this.taskFrames(args.threadId, max);
      list.forEach((fi) => {
        const pc = fi.pc;
        // a caller's pc is a return address: its line is the one of the call
        const func = this.dwarf?.findFunction(fi.top ? pc : pc - 2);
        fi.func = func;
        const id = this.nextFrameId++;
        this.frames.set(id, fi);
        const f = fi.ccs ?? {};
        const line = this.dwarf?.lineForAddress(fi.top ? pc : pc - 2);
        const file = line?.file ?? f.sourceLine?.path;
        const ln = line?.line ?? f.sourceLine?.line ?? 0;
        const name = fi.name ?? `${func?.name || f.functionName || hexAddr(pc)}${fi.suffix ? ` ${fi.suffix}` : ""}`;
        const sf = new StackFrame(id, name, file ? this.sourceFor(file) : undefined, ln, (line?.column || f.sourceLine?.column || 1)) as DebugProtocol.StackFrame;
        sf.instructionPointerReference = hexAddr(pc);
        if (!file) sf.presentationHint = "subtle";
        frames.push(sf);
      });
    } catch (e) {
      this.sendErrorResponse(response, 1, (e as Error).message);
      return;
    }
    const start = args.startFrame ?? 0;
    const sliced = frames.slice(start, args.levels ? start + args.levels : undefined);
    response.body = { stackFrames: sliced, totalFrames: frames.length };
    this.sendResponse(response);
  }

  private async frameContext(frameId: number | undefined): Promise<{ scope?: EvalContext["frameScope"]; frame?: FrameInfo }> {
    const frame = frameId !== undefined ? this.frames.get(frameId) : [...this.frames.values()].find((f) => f.live);
    if (!frame || !this.dwarf || !frame.func || !this.core.halted) return { frame };
    const regs = frame.live ? await this.liveRegSet() : frame.regs;
    if (!regs) return { frame };
    // inside a caller the pc is a return address; scope and location lists need the call's address
    const pc = frame.top ? frame.pc : frame.pc - 2;
    const loc: LocContext = { pc, readReg: (n) => regs.get(n), cfa: frame.cfa };
    loc.frameBase = this.dwarf.frameBaseFor(frame.func, loc);
    const vars = this.dwarf.scopeAt(pc).vars;
    return { frame, scope: { vars, loc } };
  }

  /** Registers as seen from a frame: the core's for the live frame, the unwound/saved set otherwise. */
  private frameRegister(frame: FrameInfo | undefined, name: string): Promise<bigint> {
    if (!frame || frame.live || !frame.regs) return this.readReg(name);
    const n = dwarfRegNumber(name);
    if (n === 16 && frame.cpsr !== undefined) return Promise.resolve(BigInt(frame.cpsr));
    const v = n === undefined ? undefined : frame.regs.get(n);
    if (v === undefined) return Promise.reject(new Error(`${name.toUpperCase()} is not known in this frame`));
    return Promise.resolve(BigInt(v >>> 0));
  }

  /** Values of register variables of a non-live frame are snapshots: turn them into read-only values. */
  private async freeze(ev: EvalValue, frame: FrameInfo | undefined): Promise<EvalValue> {
    if (ev.register === undefined || !frame || frame.live) return ev;
    return { ...ev, register: undefined, value: await this.frameRegister(frame, ev.register) };
  }

  private evalCtx(scope?: EvalContext["frameScope"], frame?: FrameInfo): EvalContext {
    return {
      dwarf: this.dwarf,
      pc: undefined,
      frameScope: scope,
      readMemory: (a, n) => this.mem.read(a, n),
      readRegister: (r) => this.frameRegister(frame, r),
      symbolAddress: async (name) => {
        try {
          const v = await this.target.call(this.core.key, "symbols.getAddress", name);
          return v === null || v === undefined ? undefined : Number(BigInt(v));
        } catch {
          return undefined;
        }
      },
    };
  }

  async evaluateText(text: string, frameId: number | undefined): Promise<EvalValue> {
    const { scope, frame } = await this.frameContext(frameId);
    return this.freeze(await evaluateExpression(text, this.evalCtx(scope, frame)), frame);
  }

  protected async scopesRequest(response: DebugProtocol.ScopesResponse, args: DebugProtocol.ScopesArguments) {
    const scopes: DebugProtocol.Scope[] = [];
    const { scope, frame } = await this.frameContext(args.frameId);
    if (frame?.func) {
      const vars: DVar[] = scope?.vars ?? this.dwarf?.scopeAt(frame.pc).vars ?? [];
      const locals = this.vars.add({
        kind: "lazy",
        frameId: args.frameId,
        load: async () => {
          if (!scope) return vars.map((v) => ({ name: v.name, value: "<registers of this frame are unknown>", variablesReference: 0 }));
          const out: DebugProtocol.Variable[] = [];
          // inner-most declaration wins
          const seen = new Set<string>();
          for (const v of [...vars].reverse()) {
            if (seen.has(v.name)) continue;
            seen.add(v.name);
            try {
              const ev = await this.freeze(await evaluateExpression(v.name, this.evalCtx(scope, frame)), frame);
              out.unshift(await this.vars.toVariable({ ...ev, name: v.name }));
            } catch (e) {
              out.unshift({ name: v.name, value: `<${(e as Error).message}>`, variablesReference: 0 });
            }
          }
          return out;
        },
      });
      scopes.push(new Scope("Locals", locals, false));
      const cu = frame.func.cu;
      const statics = this.vars.add({
        kind: "lazy",
        load: async () => {
          const out: DebugProtocol.Variable[] = [];
          const list = [...(this.dwarf?.globals ?? [])].filter(([n, vs]) => !n.includes("::") && vs.some((v) => v.cu === cu && v.address !== undefined)).sort(([a], [b]) => a.localeCompare(b));
          for (const [name, vs] of list) {
            const v = vs.find((x) => x.cu === cu && x.address !== undefined)!;
            out.push(await this.vars.toVariable({ name, type: v.type, address: v.address, text: name }));
          }
          return out;
        },
      });
      scopes.push(new Scope(`Globals (${path.basename(cu)})`, statics, true));
    }
    if (frame && !frame.live && frame.regs) {
      const f = frame;
      const regs = this.vars.add({ kind: "lazy", load: async () => this.frameRegisterVars(f) });
      const title = f.thread !== THREAD_ID ? "Registers (saved task context)" : f.suffix ? "Registers (at the fault)" : "Registers (unwound)";
      scopes.push({ ...new Scope(title, regs, false), presentationHint: "registers" } as DebugProtocol.Scope);
    } else {
      const regs = this.vars.add({ kind: "lazy", load: () => this.registerGroupVars("") });
      scopes.push({ ...new Scope("Registers", regs, true), presentationHint: "registers" } as DebugProtocol.Scope);
    }
    response.body = { scopes };
    this.sendResponse(response);
  }

  private frameRegisterVars(f: FrameInfo): DebugProtocol.Variable[] {
    const out: DebugProtocol.Variable[] = [];
    const hex = (v: number) => "0x" + (v >>> 0).toString(16).toUpperCase().padStart(8, "0");
    const names = (n: number) => (n === 13 ? "SP" : n === 14 ? "LR" : n === 15 ? "PC" : n >= 256 ? `D${n - 256} (low)` : `R${n}`);
    const keys = [...f.regs!.keys()].sort((a, b) => a - b);
    for (const n of keys) out.push({ name: names(n), value: hex(f.regs!.get(n)!), variablesReference: 0, presentationHint: { attributes: ["readOnly"] } });
    if (f.cpsr !== undefined) out.push({ name: "CPSR", value: hex(f.cpsr), variablesReference: 0, presentationHint: { attributes: ["readOnly"] } });
    if (f.cfa !== undefined) out.push({ name: "CFA", value: hex(f.cfa), variablesReference: 0, presentationHint: { attributes: ["readOnly"] } });
    return out;
  }

  private async registerGroupVars(groupId: string): Promise<DebugProtocol.Variable[]> {
    const g = await this.target.call<any>(this.core.key, "registers.getRegisterGroups", groupId);
    const out: DebugProtocol.Variable[] = [];
    for (const sub of g.groups) {
      if (!groupId && /periph/i.test(sub.name)) continue; // peripherals have their own view
      out.push({ name: sub.name, value: "", variablesReference: this.vars.add({ kind: "lazy", load: () => this.registerGroupVars(sub.id) }) });
    }
    const coreRegs = g.registers.filter((r: any) => r.location === undefined);
    const values = coreRegs.length ? await this.target.readRegisters(this.core, coreRegs.map((r: any) => r.name)) : [];
    coreRegs.forEach((r: any, i: number) => {
      const v = values[i];
      const width = /^D\d+$/.test(r.name) ? 16 : 8;
      out.push({
        name: r.name,
        value: v === undefined ? "<unavailable>" : "0x" + v.toString(16).toUpperCase().padStart(width, "0"),
        variablesReference: v === undefined ? 0 : this.vars.add({ kind: "lazy", load: () => this.bitfieldVars(r.id, v) }),
        evaluateName: `$${r.name}`,
      });
    });
    return out;
  }

  private async bitfieldVars(regId: string, value: bigint): Promise<DebugProtocol.Variable[]> {
    const bfs: any[] = await this.target.call(this.core.key, "registers.getBitfields", regId).catch(() => []);
    return bfs.map((b) => {
      const w = b.stop - b.start + 1;
      const v = (value >> BigInt(b.start)) & ((1n << BigInt(w)) - 1n);
      return { name: `${b.name} [${b.stop === b.start ? b.start : `${b.stop}:${b.start}`}]`, value: w > 4 ? `0x${v.toString(16).toUpperCase()}` : v.toString(), variablesReference: 0 };
    });
  }

  protected async variablesRequest(response: DebugProtocol.VariablesResponse, args: DebugProtocol.VariablesArguments) {
    try {
      const c = this.vars.get(args.variablesReference);
      let variables: DebugProtocol.Variable[] = [];
      if (c?.kind === "lazy") variables = await c.load();
      else if (c?.kind === "node") {
        if (args.filter === "indexed" && args.start !== undefined) {
          const nodes = await this.vars.childNodes(c.node, args.start, args.count);
          variables = await Promise.all(nodes.map((n) => this.vars.toVariable(n)));
        } else variables = await this.vars.children(c.node);
      }
      response.body = { variables };
      this.sendResponse(response);
    } catch (e) {
      this.sendErrorResponse(response, 1, (e as Error).message);
    }
  }

  private async assign(target: EvalValue, text: string): Promise<void> {
    if (target.register) {
      const v = (await evaluateExpression(text, this.evalCtx())).value;
      await this.target.writeRegister(this.core, target.register, BigInt(v ?? 0));
      this.regCache = undefined;
      return;
    }
    if (target.address === undefined || !scalarInfo(target.type)) throw new Error("only scalar memory locations can be assigned");
    const size = scalarInfo(target.type)!.size;
    let valueText = text;
    if (!/^\s*[-+]?(0x[0-9a-f]+|0b[01]+|\d+(\.\d*)?(e[-+]?\d+)?|'.'|true|false|[A-Za-z_]\w*)\s*$/i.test(text)) {
      const r = await evaluateExpression(text, this.evalCtx());
      valueText = String(r.value ?? (await this.vars.scalarValue({ ...r, name: "" })));
    }
    const current = await this.target.readMemory(this.core, target.address, size);
    const bytes = encodeScalar(valueText, target.type, target.member, current);
    await this.target.writeMemory(this.core, target.address, bytes);
    this.mem.invalidate(target.address, size);
    this.sendEvent(new MemoryEvent(hexAddr(target.address), 0, size));
  }

  protected async setVariableRequest(response: DebugProtocol.SetVariableResponse, args: DebugProtocol.SetVariableArguments) {
    try {
      const c = this.vars.get(args.variablesReference);
      let node: VarNode | undefined;
      if (c?.kind === "node") node = (await this.vars.childNodes(c.node)).find((n) => n.name === args.name);
      if (!node) {
        // locals / statics / registers: re-evaluate by name (locals in the frame they were listed for)
        const frameId = c?.kind === "lazy" ? c.frameId : undefined;
        const regName = args.name.split(" ")[0];
        if (frameId === undefined && /^(R\d+|SP|LR|PC|CPSR|SPSR|D\d+|S\d+|FPSCR|FPEXC|CP15_\w+|R1[34]_\w+|SPSR_\w+)$/i.test(regName)) node = { name: args.name, type: U32, register: regName, text: `$${regName}` };
        else node = { ...(await this.evaluateText(args.name, frameId)), name: args.name };
      }
      if (node.register === undefined && node.address === undefined) throw new Error("This value belongs to a frame that is not the current one and cannot be changed");
      await this.assign(node, args.value);
      this.regCache = undefined;
      const v = await this.vars.toVariable(node);
      response.body = { value: v.value, type: v.type, variablesReference: v.variablesReference, memoryReference: v.memoryReference };
      this.sendResponse(response);
      this.sendEvent(new InvalidatedEvent(["variables"]));
    } catch (e) {
      this.sendErrorResponse(response, 1, (e as Error).message);
    }
  }

  protected async setExpressionRequest(response: DebugProtocol.SetExpressionResponse, args: DebugProtocol.SetExpressionArguments) {
    try {
      const target = await this.evaluateText(args.expression, args.frameId);
      await this.assign(target, args.value);
      const v = await this.vars.toVariable({ ...target, name: args.expression });
      response.body = { value: v.value, type: v.type, variablesReference: v.variablesReference, memoryReference: v.memoryReference };
      this.sendResponse(response);
      this.sendEvent(new InvalidatedEvent(["variables"]));
    } catch (e) {
      this.sendErrorResponse(response, 1, (e as Error).message);
    }
  }

  protected async evaluateRequest(response: DebugProtocol.EvaluateResponse, args: DebugProtocol.EvaluateArguments) {
    const text = args.expression.trim();
    try {
      if (args.context === "repl") {
        const handled = await this.replCommand(text);
        if (handled !== undefined) {
          response.body = { result: handled, variablesReference: 0 };
          this.sendResponse(response);
          return;
        }
      }
      if (args.format?.hex) this.vars.format = "hex";
      const ev = await this.evaluateText(text, args.frameId);
      const v = await this.vars.toVariable({ ...ev, name: text });
      if (args.format?.hex) this.vars.format = "natural";
      response.body = { result: v.value, type: v.type, variablesReference: v.variablesReference, memoryReference: v.memoryReference, indexedVariables: v.indexedVariables };
      this.sendResponse(response);
    } catch (e) {
      if (args.context === "repl") {
        // fall back to the TI debug server's GEL evaluator
        try {
          const r = await this.target.evaluate(this.core, text);
          response.body = { result: r === undefined ? "(no value)" : typeof r === "bigint" ? `${r} (0x${r.toString(16)})` : String(r), variablesReference: 0 };
          this.sendResponse(response);
          return;
        } catch (e2) {
          this.sendErrorResponse(response, 1, `${(e as Error).message}; GEL: ${(e2 as Error).message}`);
          return;
        }
      }
      this.sendErrorResponse(response, 1, (e as Error).message);
    }
  }

  private async replCommand(text: string): Promise<string | undefined> {
    const [cmd, ...rest] = text.split(/\s+/);
    const arg = rest.join(" ");
    switch (cmd) {
      case "help":
      case ".help":
        return [
          "C expressions use the symbols of this core, e.g.  g_motor.pid.kp   g_samples[3]   *(uint32_t*)0x70000000   $pc",
          "Assign:          x = 5",
          "GEL / TI debug server:  gel <expression>",
          ".hex on|off      number format in Variables/Watch",
          ".mem <addr> [n]  hex dump (n bytes, default 64)",
          ".reset [type]    reset this core (types: .resets)",
          ".resets          list reset types",
          ".restart         restart this core's program without reset (PC = entry, then runTo)",
          ".script <file>   run a CCS Scripting file: module.exports = (ds, sessions, require) => …",
          ".flush           write back and invalidate R5F caches (makes DAP reads coherent)",
          ".fault           analyse the current/last exception (DFSR/DFAR, IFSR/IFAR, faulting instruction)",
        ].join("\n");
      case "gel": {
        const r = await this.target.evaluate(this.core, arg);
        return r === undefined ? "(no value)" : String(r);
      }
      case ".hex":
        this.vars.format = arg === "off" ? "natural" : "hex";
        this.sendEvent(new InvalidatedEvent(["variables"]));
        return `hex display ${this.vars.format === "hex" ? "on" : "off"}`;
      case ".mem": {
        const [a, n] = rest;
        const addr = Number((await evaluateExpression(a, this.evalCtx())).value ?? NaN);
        const len = Math.min(4096, Number(n ?? 64));
        const b = await this.target.readMemory(this.core, addr, len);
        const lines: string[] = [];
        for (let i = 0; i < b.length; i += 16) {
          const chunk = b.subarray(i, i + 16);
          lines.push(`${hexAddr(addr + i)}  ${[...chunk].map((x) => x.toString(16).padStart(2, "0")).join(" ").padEnd(48)} ${[...chunk].map((x) => (x >= 32 && x < 127 ? String.fromCharCode(x) : ".")).join("")}`);
        }
        return lines.join("\n");
      }
      case ".resets":
        return (await this.target.resetTypes(this.core)).join(", ");
      case ".reset":
        await this.target.reset(this.core, arg || undefined);
        this.invalidateCaches();
        this.sendStopped("pause", "reset");
        return "reset done";
      case ".restart":
        await this.target.restart(this.core);
        this.reportRestart();
        return "restarted";
      case ".fault": {
        if (this.fault) return this.fault.report.lines.join("\n");
        if (!this.core.halted) return `${this.core.name} is running`;
        const mode = Number((await this.readReg("CPSR")) & 0x1fn);
        const kind: FaultKind | undefined = mode === 0x17 ? "dataAbort" : mode === 0x1b ? "undefined" : undefined;
        if (!kind) return "Not in Abort or Undefined mode: no exception context. (Exceptions are caught on their vectors: Breakpoints view → Data Abort / Prefetch Abort / Undefined Instruction.)";
        await this.enterFault(kind, await this.pc());
        this.fault = undefined;
        return "Caution: the core is already inside the handler, so LR/SPSR and R0–R12 may have changed since the exception. In Abort mode this assumes a data abort; check IFSR/IFAR in the Registers view for a prefetch abort.";
      }
      case ".script": {
        const r = await this.target.runScript(arg);
        return `script returned ${JSON.stringify(r)}`;
      }
      case ".flush":
        await this.target.call(this.core.key, "armAdvancedFeatures.performAction", "FlushAllCaches");
        return "caches flushed";
      default:
        if (/^[^=!<>]+=[^=]/.test(text)) {
          const [lhs, rhs] = [text.slice(0, text.indexOf("=")), text.slice(text.indexOf("=") + 1)];
          const t = await this.evaluateText(lhs.trim(), undefined);
          await this.assign(t, rhs.trim());
          this.sendEvent(new InvalidatedEvent(["variables"]));
          return `${lhs.trim()} = ${await this.vars.displayValue({ ...t, name: lhs })}`;
        }
        return undefined;
    }
  }

  // ---------------------------------------------------------- memory/disasm

  protected async readMemoryRequest(response: DebugProtocol.ReadMemoryResponse, args: DebugProtocol.ReadMemoryArguments) {
    const addr = Number(BigInt(args.memoryReference)) + (args.offset ?? 0);
    const count = Math.min(args.count, 0x20000);
    try {
      if (!this.core.halted && this.opts.runningReads && !this.opts.runningReads()) throw new Error("core is running (am243x.memory.runningReads is off)");
      const data = await this.target.readMemory(this.core, addr >>> 0, count);
      response.body = { address: hexAddr(addr), data: Buffer.from(data).toString("base64") };
    } catch (e) {
      // report the region as unreadable instead of failing the whole view
      response.body = { address: hexAddr(addr), unreadableBytes: count, data: "" };
      this.out(`memory read @${hexAddr(addr)} (${count} bytes) failed: ${(e as Error).message}`);
    }
    this.sendResponse(response);
  }

  protected async writeMemoryRequest(response: DebugProtocol.WriteMemoryResponse, args: DebugProtocol.WriteMemoryArguments) {
    const addr = Number(BigInt(args.memoryReference)) + (args.offset ?? 0);
    try {
      const data = new Uint8Array(Buffer.from(args.data, "base64"));
      await this.target.writeMemory(this.core, addr >>> 0, data);
      this.mem.invalidate(addr, data.length);
      response.body = { bytesWritten: data.length };
      this.sendResponse(response);
      this.sendEvent(new MemoryEvent(args.memoryReference, args.offset ?? 0, data.length));
      this.sendEvent(new InvalidatedEvent(["variables"]));
    } catch (e) {
      this.sendErrorResponse(response, 1, (e as Error).message);
    }
  }

  private async isThumb(addr: number): Promise<boolean> {
    const isa = this.dwarf?.elf.isaAt(addr);
    if (isa === "thumb") return true;
    if (isa === "arm") return false;
    if (this.core.halted) {
      try {
        const pc = await this.pc();
        if (Math.abs(pc - addr) < 0x1000) return ((await this.readReg("CPSR")) & 0x20n) !== 0n;
      } catch {
        /* ignore */
      }
    }
    return false;
  }

  protected async disassembleRequest(response: DebugProtocol.DisassembleResponse, args: DebugProtocol.DisassembleArguments) {
    try {
      const dis = await Disassembler.load(this.opts.vendorDir);
      const base = Number(BigInt(args.memoryReference)) + (args.offset ?? 0);
      const insnOffset = args.instructionOffset ?? 0;
      const count = args.instructionCount;
      const thumb = await this.isThumb(base);
      // Start far enough back; sync on a function start when possible (Thumb is variable length).
      let start = base + Math.min(0, insnOffset) * 4 - (thumb ? 0 : 0);
      const fn = this.dwarf?.findFunction(start >>> 0);
      if (thumb && fn && fn.low <= base) start = Math.max(fn.low, start - 64);
      start = Math.max(0, start) & ~(thumb ? 1 : 3);
      const end = base + Math.max(0, insnOffset + count) * 4 + 4;
      let bytes: Uint8Array;
      let unreadable = false;
      try {
        bytes = await this.target.readMemory(this.core, start, end - start);
      } catch {
        bytes = new Uint8Array(0);
        unreadable = true;
      }
      let insns = unreadable ? [] : dis.disassemble(bytes, start, thumb);
      // find the index of the instruction at (or just after) base
      let baseIdx = insns.findIndex((x) => x.address >= base);
      if (baseIdx < 0) baseIdx = insns.length;
      const from = baseIdx + insnOffset;
      const out: DebugProtocol.DisassembledInstruction[] = [];
      let lastLine: string | undefined;
      for (let i = from; i < from + count; i++) {
        const ins = insns[i];
        if (!ins) {
          const a = i < 0 ? start + i * 4 : (insns[insns.length - 1]?.address ?? base) + (i - insns.length + 1) * 4;
          out.push({ address: hexAddr(Math.max(0, a)), instruction: unreadable ? "<unreadable>" : "??", presentationHint: "invalid" });
          continue;
        }
        const d: DebugProtocol.DisassembledInstruction = {
          address: hexAddr(ins.address),
          instructionBytes: [...ins.bytes].map((b) => b.toString(16).padStart(2, "0")).join(" "),
          instruction: ins.text,
        };
        const f = this.dwarf?.findFunction(ins.address);
        if (f) d.symbol = ins.address === f.low ? f.name : `${f.name}+${ins.address - f.low}`;
        const l = this.dwarf?.lineForAddress(ins.address);
        if (l) {
          const key = `${l.file}:${l.line}`;
          if (key !== lastLine) {
            d.location = this.sourceFor(l.file);
            d.line = l.line;
            d.column = l.column || undefined;
            lastLine = key;
          }
        }
        out.push(d);
      }
      insns = [];
      response.body = { instructions: out };
      this.sendResponse(response);
    } catch (e) {
      this.sendErrorResponse(response, 1, `disassembly failed: ${(e as Error).message}`);
    }
  }

  protected loadedSourcesRequest(response: DebugProtocol.LoadedSourcesResponse) {
    const files = [...(this.dwarf?.files ?? [])].filter((f) => /\.(c|cpp|cc|h|hpp|s|asm)$/i.test(f));
    response.body = { sources: files.map((f) => this.sourceFor(f)) };
    this.sendResponse(response);
  }

  protected customRequest(command: string, response: DebugProtocol.Response, args: any): void {
    if (command === "am243x/setFormat") {
      this.vars.format = args?.format ?? "natural";
      this.sendEvent(new InvalidatedEvent(["variables"]));
      this.sendResponse(response);
      return;
    }
    if (command === "am243x/refresh") {
      this.invalidateCaches();
      this.sendEvent(new InvalidatedEvent(["all"]));
      this.sendResponse(response);
      return;
    }
    super.customRequest(command, response, args);
  }

  /** Used by the extension after external run-control (Halt all / Run all). */
  notifyExternalStop() {
    this.invalidateCaches();
  }

  // ---------------------------------------------------------------- sources

  private sourceFor(debugPath: string): Source {
    const local = this.toLocalPath(debugPath);
    return new Source(path.basename(local), local);
  }

  private toLocalPath(p: string): string {
    const n = normPath(p);
    for (const [from, to] of Object.entries(this.opts.sourceMap ?? {})) {
      const f = normPath(from);
      if (n.toLowerCase().startsWith(f.toLowerCase())) return normPath(to + n.slice(f.length));
    }
    return n;
  }

  private toDebugPath(p: string): string {
    const n = normPath(p);
    for (const [from, to] of Object.entries(this.opts.sourceMap ?? {})) {
      const t = normPath(to);
      if (n.toLowerCase().startsWith(t.toLowerCase())) return normPath(from + n.slice(t.length));
    }
    return n;
  }
}

function hitConditionMet(cond: string, hits: number): boolean {
  const m = /^\s*(>=|<=|==|>|<|%)?\s*(\d+)\s*$/.exec(cond);
  if (!m) return true;
  const n = Number(m[2]);
  switch (m[1]) {
    case ">=": return hits >= n;
    case "<=": return hits <= n;
    case ">": return hits > n;
    case "<": return hits < n;
    case "%": return n > 0 && hits % n === 0;
    default: return hits === n;
  }
}

/** Exported for tests. */
export const _internal = { hitConditionMet };
