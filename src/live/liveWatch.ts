import { EventEmitter } from "events";
import { Core, Target } from "../backend/target";
import { localToGlobal, memoryRegionHint } from "../common/addrmap";
import { SamplesNotification } from "../common/protocol";
import { resolveType, typeName } from "../dwarf/dwarf";
import { decodeScalar, encodeScalar, NumFormat, scalarInfo } from "../dwarf/values";
import { evaluateExpression, EvalValue } from "../debug/expr";

export interface WatchSpec {
  core: string; // core display name (stable across sessions)
  expr: string;
  rateHz?: number;
  format?: NumFormat;
}

export interface WatchEntry {
  id: number;
  spec: WatchSpec;
  coreIndex: number;
  resolved?: EvalValue;
  size: number;
  region?: string;
  error?: string;
  /** Last sampled bytes of the whole object. */
  bytes?: Uint8Array;
  /** Last scalar value (for scalars). */
  value?: number | bigint;
  /** Host timestamp (s since sampling start) of `bytes`. */
  t?: number;
  stale?: boolean;
}

export interface SampleBatch {
  /** seconds since start */
  t: number;
  values: Map<number, number>; // entry id → numeric value (scalars only)
}

const MAX_OBJECT_BYTES = 4096;

/**
 * Non-intrusive live watch: resolves expressions once (address + type) and samples the raw
 * memory through the debug access port while the cores run. All entries are read in one
 * batch per sampler tick; slower entries are read every Nth tick.
 *
 * Events: 'changed' (structure changed), 'update' (entries with new values),
 *         'samples' (SampleBatch, every tick, for graphs), 'error' (message)
 */
export class LiveWatchEngine extends EventEmitter {
  entries: WatchEntry[] = [];
  private target?: Target;
  private nextId = 1;
  private paused = false;
  private t0?: number;
  private blockMap: { entry: WatchEntry; block: number; offset: number }[] = [];
  private onSamples = (s: SamplesNotification) => this.handleSamples(s);
  private onState = (core: Core, halted: boolean) => this.handleState(core, halted);
  private rebuildTimer?: NodeJS.Timeout;
  private intrusiveTimer?: NodeJS.Timeout;
  accessMode: "dap" | "haltReadResume" = "dap";
  defaultRateHz = 20;

  get isPaused() {
    return this.paused;
  }

  attach(target: Target | undefined) {
    if (this.target) {
      this.target.off("samples", this.onSamples);
      this.target.off("state", this.onState);
    }
    this.target = target;
    this.t0 = undefined;
    if (target) {
      target.on("samples", this.onSamples);
      target.on("state", this.onState);
    }
    void this.resolveAll().then(() => this.scheduleRebuild());
  }

  get connected() {
    return !!this.target;
  }

  coreOf(e: WatchEntry): Core | undefined {
    return this.target?.cores[e.coreIndex];
  }

  async add(spec: WatchSpec): Promise<WatchEntry> {
    const e: WatchEntry = { id: this.nextId++, spec: { ...spec }, coreIndex: -1, size: 0 };
    this.entries.push(e);
    await this.resolve(e);
    this.emit("changed");
    this.scheduleRebuild();
    return e;
  }

  remove(id: number) {
    this.entries = this.entries.filter((e) => e.id !== id);
    this.emit("changed");
    this.scheduleRebuild();
  }

  clear() {
    this.entries = [];
    this.emit("changed");
    this.scheduleRebuild();
  }

  setRate(id: number, hz: number) {
    const e = this.entries.find((x) => x.id === id);
    if (!e) return;
    e.spec.rateHz = hz;
    this.emit("changed");
    this.scheduleRebuild();
  }

  setAllRates(hz: number) {
    for (const e of this.entries) e.spec.rateHz = hz;
    this.emit("changed");
    this.scheduleRebuild();
  }

  setFormat(id: number, f: NumFormat) {
    const e = this.entries.find((x) => x.id === id);
    if (e) e.spec.format = f;
    this.emit("update", e ? [e] : []);
  }

  setPaused(p: boolean) {
    this.paused = p;
    this.scheduleRebuild();
    this.emit("changed");
  }

  /** Re-plan sampling after a settings change (default rate, access mode). */
  refreshSampler() {
    this.scheduleRebuild();
  }

  rateOf(e: WatchEntry): number {
    return e.spec.rateHz ?? this.defaultRateHz;
  }

  /** Resolve (or re-resolve) all expressions, e.g. after (re)connecting or reloading symbols. */
  async resolveAll() {
    for (const e of this.entries) await this.resolve(e);
    this.emit("changed");
  }

  private async resolve(e: WatchEntry) {
    e.resolved = undefined;
    e.error = undefined;
    e.bytes = undefined;
    e.value = undefined;
    const t = this.target;
    if (!t) {
      e.error = "not connected";
      return;
    }
    const idx = t.cores.findIndex((c) => c.name === e.spec.core);
    e.coreIndex = idx >= 0 ? idx : 0;
    const core = t.cores[e.coreIndex];
    if (idx < 0) e.spec.core = core.name;
    if (!core.dwarf) {
      e.error = `no symbols for ${core.name}`;
      return;
    }
    try {
      const ev = await evaluateExpression(e.spec.expr, {
        dwarf: core.dwarf,
        readMemory: (a, n) => t.readMemory(core, a, n),
      });
      if (ev.address === undefined) throw new Error("not a memory location (live watch needs a variable, member, element or *pointer)");
      const rt = resolveType(ev.type);
      if (rt.kind === "function") throw new Error("functions cannot be watched");
      e.resolved = ev;
      e.size = Math.min(MAX_OBJECT_BYTES, Math.max(1, scalarInfo(ev.type)?.size ?? rt.size));
      e.region = memoryRegionHint(ev.address, core.tcm);
    } catch (err) {
      e.error = (err as Error).message;
    }
  }

  // ------------------------------------------------------------- sampling

  private scheduleRebuild() {
    if (this.rebuildTimer) clearTimeout(this.rebuildTimer);
    this.rebuildTimer = setTimeout(() => void this.rebuild(), 30);
  }

  private async rebuild() {
    this.rebuildTimer = undefined;
    const t = this.target;
    if (this.intrusiveTimer) clearInterval(this.intrusiveTimer);
    this.intrusiveTimer = undefined;
    if (!t) return;
    const active = this.entries.filter((e) => e.resolved && !this.paused);
    if (this.accessMode === "haltReadResume") {
      await t.setSampler([], 1000).catch(() => undefined);
      if (active.length) this.startIntrusive(active);
      return;
    }
    if (!t.dapKey) {
      for (const e of this.entries) e.error ??= "no debug access port session: live watch unavailable (check dapCore)";
      this.emit("changed");
      return;
    }
    if (!active.length) {
      await t.setSampler([], 1000).catch(() => undefined);
      return;
    }
    const maxRate = Math.max(...active.map((e) => this.rateOf(e)));
    const intervalMs = Math.max(1, Math.round(1000 / maxRate));
    // one block per distinct (global address, size, divider); merge neighbours with the same divider
    const items = active
      .map((e) => {
        const core = t.cores[e.coreIndex];
        const every = Math.max(1, Math.round(maxRate / this.rateOf(e)));
        return { e, addr: localToGlobal(core.tcm, e.resolved!.address!), size: e.size, every };
      })
      .sort((a, b) => a.every - b.every || a.addr - b.addr);
    const blocks: { address: number; length: number; every: number }[] = [];
    this.blockMap = [];
    for (const it of items) {
      // word-align for efficient 32-bit accesses
      const start = it.addr & ~3;
      const end = (it.addr + it.size + 3) & ~3;
      const last = blocks[blocks.length - 1];
      if (last && last.every === it.every && start <= last.address + last.length + 16 && end - last.address <= MAX_OBJECT_BYTES) {
        const newEnd = Math.max(last.address + last.length, end);
        last.length = newEnd - last.address;
        this.blockMap.push({ entry: it.e, block: blocks.length - 1, offset: it.addr - last.address });
      } else {
        blocks.push({ address: start, length: end - start, every: it.every });
        this.blockMap.push({ entry: it.e, block: blocks.length - 1, offset: it.addr - start });
      }
    }
    try {
      await t.setSampler(blocks, intervalMs);
    } catch (err) {
      this.emit("error", (err as Error).message);
    }
  }

  private handleSamples(s: SamplesNotification) {
    if (this.paused) return;
    if (this.t0 === undefined) this.t0 = s.t;
    const tSec = (s.t - this.t0) / 1000;
    const updated: WatchEntry[] = [];
    const values = new Map<number, number>();
    for (const m of this.blockMap) {
      const data = s.data[m.block];
      const err = s.errors?.[m.block];
      if (!data) {
        if (err) {
          if (m.entry.error !== err) {
            m.entry.error = err;
            updated.push(m.entry);
          }
          m.entry.stale = true;
        }
        continue;
      }
      const e = m.entry;
      if (!e.resolved) continue;
      const bytes = data.slice(m.offset, m.offset + e.size);
      e.bytes = bytes;
      e.t = tSec;
      e.stale = false;
      if (e.error) e.error = undefined;
      if (scalarInfo(e.resolved.type)) {
        const v = decodeScalar(bytes, 0, e.resolved.type, e.resolved.member);
        e.value = v;
        if (v !== undefined) values.set(e.id, Number(v));
      }
      updated.push(e);
    }
    if (updated.length) this.emit("update", updated);
    this.emit("samples", { t: tSec, values } as SampleBatch);
  }

  private handleState(core: Core, halted: boolean) {
    // re-resolve pointer-based expressions whenever their core stops (the pointer may have moved)
    if (!halted || (this.target && this.target.isQuiet(core))) return;
    const idx = this.target?.cores.indexOf(core);
    const affected = this.entries.filter((e) => e.coreIndex === idx && /->|\*|\[[^\]0-9]/.test(e.spec.expr));
    if (affected.length) void Promise.all(affected.map((e) => this.resolve(e))).then(() => this.scheduleRebuild());
  }

  /** Intrusive mode: halt → read through the core (cache-coherent) → resume. */
  private startIntrusive(active: WatchEntry[]) {
    const t = this.target!;
    const rate = Math.min(20, Math.max(...active.map((e) => this.rateOf(e))));
    let busy = false;
    this.intrusiveTimer = setInterval(async () => {
      if (busy) return;
      busy = true;
      const values = new Map<number, number>();
      const updated: WatchEntry[] = [];
      try {
        const byCore = new Map<number, WatchEntry[]>();
        for (const e of active) byCore.set(e.coreIndex, [...(byCore.get(e.coreIndex) ?? []), e]);
        for (const [ci, list] of byCore) {
          const core = t.cores[ci];
          await t.withCoreHalted(core, async () => {
            for (const e of list) {
              try {
                e.bytes = await t.readMemory(core, e.resolved!.address!, e.size);
                if (scalarInfo(e.resolved!.type)) {
                  e.value = decodeScalar(e.bytes, 0, e.resolved!.type, e.resolved!.member);
                  if (e.value !== undefined) values.set(e.id, Number(e.value));
                }
                e.error = undefined;
              } catch (err) {
                e.error = (err as Error).message;
              }
              updated.push(e);
            }
          });
        }
      } finally {
        busy = false;
      }
      const now = Date.now() / 1000;
      if (this.t0 === undefined) this.t0 = now * 1000;
      this.emit("update", updated);
      this.emit("samples", { t: now - this.t0 / 1000, values } as SampleBatch);
    }, 1000 / rate);
  }

  // --------------------------------------------------------------- writes

  /** Write a new value while running (through the DAP) or halted (through the core). */
  async write(e: WatchEntry, text: string, sub?: EvalValue) {
    const t = this.target;
    const target = sub ?? e.resolved;
    if (!t || !target || target.address === undefined) throw new Error("not writable");
    const core = t.cores[e.coreIndex];
    const s = scalarInfo(target.type);
    if (!s) throw new Error(`cannot assign to ${typeName(target.type)}`);
    const cur = await t.readMemory(core, target.address, s.size);
    await t.writeMemory(core, target.address, encodeScalar(text, target.type, target.member, cur));
  }

  dispose() {
    this.attach(undefined);
    if (this.intrusiveTimer) clearInterval(this.intrusiveTimer);
  }
}
