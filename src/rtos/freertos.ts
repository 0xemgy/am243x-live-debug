// FreeRTOS (V10/V11, single-core kernel per R5F) awareness: finds the kernel's task lists through
// the program's debug info, reads all tasks and the register context saved on a task's stack.
import { DType, DwarfInfo, resolveType } from "../dwarf/dwarf";
import { RegSet } from "../dwarf/cfi";

export type TaskState = "running" | "ready" | "blocked" | "suspended" | "deleted";

export interface RtosTask {
  tcb: number;
  name: string;
  priority: number;
  basePriority?: number;
  state: TaskState;
  topOfStack: number;
  /** Lowest stack address (pxStack). */
  stackBase?: number;
  /** Highest stack address (pxEndOfStack), if the kernel records it. */
  stackEnd?: number;
  number?: number;
  runTime?: number;
  /** Bytes between pxStack and the saved stack pointer (free right now). */
  stackFreeNow?: number;
  /** Minimum free stack since the task was created (bytes still holding the 0xA5 fill). */
  stackFreeMin?: number;
}

export interface RtosSnapshot {
  tasks: RtosTask[];
  current?: number;
  tick?: number;
  schedulerRunning: boolean;
}

export interface SavedContext {
  regs: RegSet;
  cpsr?: number;
  fpu: boolean;
  /** Size of the saved frame on the stack (bytes). */
  size: number;
}

type ReadMem = (addr: number, len: number) => Promise<Uint8Array>;

interface Field {
  offset: number;
  size: number;
}

const STACK_FILL = 0xa5;

/** Aligned block cache over a memory reader: TCBs and list items are read in few round trips. */
class BlockCache {
  private blocks = new Map<number, Promise<Uint8Array>>();
  constructor(private readonly read: ReadMem, private readonly block = 128) {}
  async bytes(addr: number, len: number): Promise<Uint8Array> {
    const out = new Uint8Array(len);
    let done = 0;
    while (done < len) {
      const a = addr + done;
      const base = a - (a % this.block);
      let p = this.blocks.get(base);
      if (!p) this.blocks.set(base, (p = this.read(base, this.block)));
      const blk = await p;
      const off = a - base;
      const n = Math.min(len - done, this.block - off);
      out.set(blk.subarray(off, off + n), done);
      done += n;
    }
    return out;
  }
  async u32(addr: number): Promise<number> {
    const b = await this.bytes(addr, 4);
    return (b[0] | (b[1] << 8) | (b[2] << 16) | (b[3] << 24)) >>> 0;
  }
  async uN(addr: number, size: number): Promise<number> {
    const b = await this.bytes(addr, size);
    let v = 0;
    for (let i = size - 1; i >= 0; i--) v = v * 256 + b[i];
    return v;
  }
}

function member(t: DType | undefined, name: string): Field | undefined {
  if (!t) return undefined;
  const r = resolveType(t);
  const m = r.members?.find((x) => x.name === name);
  return m ? { offset: m.offset, size: Math.max(1, resolveType(m.type).size || 4) } : undefined;
}

export class FreeRtosAwareness {
  private constructor(
    private readonly dwarf: DwarfInfo,
    private readonly currentTcbAddr: number,
    private readonly tcb: {
      topOfStack: Field;
      stateItem: Field;
      priority: Field;
      name: Field;
      stack?: Field;
      endOfStack?: Field;
      number?: Field;
      basePriority?: Field;
      runTime?: Field;
    },
    private readonly item: { next: Field; owner: Field },
    private readonly list: { count: Field; end: Field; size: number },
    private readonly lists: { name: string; addr: number; count: number; state: TaskState }[],
    private readonly tickAddr?: number,
    private readonly runningAddr?: number,
  ) {}

  /** Recognise FreeRTOS in a program; undefined if it is not there (or not in a known shape). */
  static detect(dwarf: DwarfInfo): FreeRtosAwareness | undefined {
    const cur = dwarf.global("pxCurrentTCB");
    if (!cur || cur.address === undefined) return undefined;
    const ptr = resolveType(cur.type);
    if (ptr.kind !== "pointer" || !ptr.target) return undefined;
    const tcbType = ptr.target;
    const f = (n: string) => member(tcbType, n);
    const topOfStack = f("pxTopOfStack");
    const stateItem = f("xStateListItem");
    const priority = f("uxPriority");
    const name = f("pcTaskName");
    if (!topOfStack || !stateItem || !priority || !name) return undefined;
    const ready = dwarf.global("pxReadyTasksLists");
    if (!ready || ready.address === undefined) return undefined;
    const readyArr = resolveType(ready.type);
    const listType = readyArr.target;
    const stateItemType = resolveType(tcbType).members!.find((m) => m.name === "xStateListItem")!.type;
    const next = member(stateItemType, "pxNext");
    const owner = member(stateItemType, "pvOwner");
    const count = member(listType, "uxNumberOfItems");
    const end = member(listType, "xListEnd");
    if (!listType || !next || !owner || !count || !end) return undefined;
    const listSize = resolveType(listType).size;
    const lists: { name: string; addr: number; count: number; state: TaskState }[] = [
      { name: "pxReadyTasksLists", addr: ready.address, count: Math.max(1, readyArr.count ?? 1), state: "ready" },
    ];
    const add = (n: string, state: TaskState) => {
      const g = dwarf.global(n);
      if (g?.address !== undefined) lists.push({ name: n, addr: g.address, count: 1, state });
    };
    add("xPendingReadyList", "ready");
    add("xDelayedTaskList1", "blocked");
    add("xDelayedTaskList2", "blocked");
    add("xSuspendedTaskList", "suspended");
    add("xTasksWaitingTermination", "deleted");
    return new FreeRtosAwareness(
      dwarf,
      cur.address,
      {
        topOfStack,
        stateItem,
        priority,
        name,
        stack: f("pxStack"),
        endOfStack: f("pxEndOfStack"),
        number: f("uxTCBNumber"),
        basePriority: f("uxBasePriority"),
        runTime: f("ulRunTimeCounter"),
      },
      { next, owner },
      { count, end, size: listSize },
      lists,
      dwarf.global("xTickCount")?.address,
      dwarf.global("xSchedulerRunning")?.address,
    );
  }

  /** Read all tasks. Works while the core runs (through the debug access port) or halted. */
  async snapshot(read: ReadMem, opts: { stackUsage?: boolean } = {}): Promise<RtosSnapshot> {
    const m = new BlockCache(read);
    const current = await m.u32(this.currentTcbAddr);
    const tick = this.tickAddr !== undefined ? await m.u32(this.tickAddr).catch(() => undefined) : undefined;
    const running = this.runningAddr !== undefined ? (await m.u32(this.runningAddr).catch(() => 1)) !== 0 : current !== 0;
    const tasks: RtosTask[] = [];
    const seen = new Set<number>();
    for (const l of this.lists) {
      for (let i = 0; i < l.count; i++) {
        const listAddr = l.addr + i * this.list.size;
        const n = await m.u32(listAddr + this.list.count.offset);
        if (n === 0) continue;
        const endAddr = listAddr + this.list.end.offset;
        let item = await m.u32(endAddr + this.item.next.offset);
        for (let k = 0; k < Math.min(n, 256) && item !== endAddr && item !== 0; k++) {
          const tcb = await m.u32(item + this.item.owner.offset);
          if (tcb && !seen.has(tcb)) {
            seen.add(tcb);
            tasks.push(await this.readTask(m, tcb, tcb === current ? "running" : l.state));
          }
          item = await m.u32(item + this.item.next.offset);
        }
      }
    }
    // the current task may be in no list (e.g. suspended itself while running)
    if (current && !seen.has(current)) tasks.push(await this.readTask(m, current, "running"));
    if (opts.stackUsage) for (const t of tasks) await this.stackUsage(read, t).catch(() => undefined);
    tasks.sort((a, b) => (a.number ?? a.tcb) - (b.number ?? b.tcb));
    return { tasks, current: current || undefined, tick, schedulerRunning: running };
  }

  private async readTask(m: BlockCache, tcb: number, state: TaskState): Promise<RtosTask> {
    const t = this.tcb;
    const nameBytes = await m.bytes(tcb + t.name.offset, t.name.size);
    let name = "";
    for (const c of nameBytes) {
      if (c === 0) break;
      name += c >= 32 && c < 127 ? String.fromCharCode(c) : "?";
    }
    const opt = async (f?: Field) => (f ? m.uN(tcb + f.offset, Math.min(4, f.size)) : undefined);
    const task: RtosTask = {
      tcb,
      name: name || `TCB@0x${tcb.toString(16)}`,
      priority: await m.uN(tcb + t.priority.offset, Math.min(4, t.priority.size)),
      basePriority: await opt(t.basePriority),
      state,
      topOfStack: await m.u32(tcb + t.topOfStack.offset),
      stackBase: await opt(t.stack),
      stackEnd: await opt(t.endOfStack),
      number: await opt(t.number),
      runTime: await opt(t.runTime),
    };
    if (task.stackBase !== undefined && task.state !== "running") task.stackFreeNow = Math.max(0, task.topOfStack - task.stackBase);
    return task;
  }

  /** Scan the 0xA5 stack fill from the stack base (stacks grow down on ARM). */
  private async stackUsage(read: ReadMem, t: RtosTask) {
    if (t.stackBase === undefined) return;
    const limit = t.stackEnd ?? t.topOfStack;
    let free = 0;
    // 1 KiB per read: few debug-server round trips, and the scan stops at the first used byte
    for (let a = t.stackBase; a < limit; a += 1024) {
      const n = Math.min(1024, limit - a);
      const b = await read(a, n);
      let i = 0;
      while (i < b.length && b[i] === STACK_FILL) i++;
      free += i;
      if (i < b.length) break;
    }
    t.stackFreeMin = free;
  }

  /**
   * Registers saved by the ARM_CR5 / ARM_CA9 port (also TI's ARM_CR5F port of the MCU+ SDK) on a
   * task's stack, from pxTopOfStack upwards:
   *   ulPortTaskHasFPUContext, [FPSCR, D0..D15 if set], ulCriticalNesting, R0..R12, LR, PC, SPSR
   */
  async savedContext(t: RtosTask, read: ReadMem): Promise<SavedContext> {
    const m = new BlockCache(read, 64);
    let p = t.topOfStack;
    const regs: RegSet = new Map();
    const hasFpu = (await m.u32(p)) !== 0;
    p += 4;
    if (hasFpu) {
      p += 4; // FPSCR
      for (let d = 0; d < 16; d++) {
        // only the low word is needed to tell D registers apart in variables; keep both halves
        const lo = await m.u32(p);
        regs.set(256 + d, lo);
        p += 8;
      }
    }
    p += 4; // critical nesting
    for (let r = 0; r <= 12; r++) {
      regs.set(r, await m.u32(p));
      p += 4;
    }
    regs.set(14, await m.u32(p));
    p += 4;
    regs.set(15, (await m.u32(p)) & ~1);
    p += 4;
    const cpsr = await m.u32(p);
    p += 4;
    regs.set(13, p);
    return { regs, cpsr, fpu: hasFpu, size: p - t.topOfStack };
  }
}

export const STATE_LABEL: Record<TaskState, string> = {
  running: "Running",
  ready: "Ready",
  blocked: "Blocked",
  suspended: "Suspended",
  deleted: "Deleted",
};
