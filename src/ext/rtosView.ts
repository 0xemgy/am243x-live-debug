// "RTOS Tasks" view: FreeRTOS tasks of every core, refreshed when a core halts and (non-intrusively,
// through the debug access port) while it runs.
import * as vscode from "vscode";
import { Core, Target } from "../backend/target";
import { DwarfInfo } from "../dwarf/dwarf";
import { FreeRtosAwareness, RtosSnapshot, RtosTask, STATE_LABEL, TaskState } from "../rtos/freertos";
import { REFRESH_MS } from "./liveWatchView";

export type RtosNode = { kind: "core"; core: Core } | { kind: "task"; core: Core; task: RtosTask } | { kind: "msg"; text: string; tooltip?: string };

interface CoreRtos {
  dwarf: DwarfInfo;
  rtos: FreeRtosAwareness;
  snap?: RtosSnapshot;
  error?: string;
  /** CPU load per TCB over the last refresh interval (needs configGENERATE_RUN_TIME_STATS). */
  cpu: Map<number, number>;
  prevRunTime?: Map<number, number>;
}

const STATE_ICON: Record<TaskState, [string, string?]> = {
  running: ["debug-start", "charts.green"],
  ready: ["circle-large-outline"],
  blocked: ["watch", "charts.yellow"],
  suspended: ["debug-pause"],
  deleted: ["trash", "disabledForeground"],
};
const STATE_ORDER: TaskState[] = ["running", "ready", "blocked", "suspended", "deleted"];

/** Stack size in bytes, when the kernel records both ends. */
export function stackSize(t: RtosTask): number | undefined {
  return t.stackBase !== undefined && t.stackEnd !== undefined && t.stackEnd > t.stackBase ? t.stackEnd + 4 - t.stackBase : undefined;
}

export class RtosTasksView implements vscode.TreeDataProvider<RtosNode> {
  private readonly emitter = new vscode.EventEmitter<RtosNode | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private target?: Target;
  private perCore = new Map<Core, CoreRtos>();
  private timer?: NodeJS.Timeout;
  private busy = false;
  private lastFire = 0;
  private pendingFire?: NodeJS.Timeout;
  private stateListener = (core: Core, halted: boolean) => {
    if (halted) void this.refresh([core]);
  };
  view?: vscode.TreeView<RtosNode>;
  /** Live refresh period while cores run (0 = only when a core halts). */
  intervalMs = 1000;
  enabled = true;

  attach(t: Target | undefined) {
    this.target?.off("state", this.stateListener);
    this.target = t;
    this.perCore.clear();
    t?.on("state", this.stateListener);
    this.restartTimer();
    this.fire(true);
    if (t) void this.refresh(t.cores);
  }

  setInterval(ms: number) {
    this.intervalMs = ms > 0 ? Math.max(REFRESH_MS, ms) : 0;
    this.restartTimer();
  }

  dispose() {
    this.attach(undefined);
    if (this.pendingFire) clearTimeout(this.pendingFire);
  }

  private restartTimer() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    if (!this.target || !this.intervalMs || !this.enabled) return;
    this.timer = setInterval(() => {
      const running = this.target?.cores.filter((c) => !c.halted) ?? [];
      if (running.length && this.view?.visible !== false) void this.refresh(running);
    }, this.intervalMs);
  }

  /** Throttled tree update (VS Code starves tree refreshes that come faster than ~200 ms). */
  private fire(now = false) {
    const wait = now ? 0 : Math.max(0, this.lastFire + REFRESH_MS - Date.now());
    if (this.pendingFire) return;
    this.pendingFire = setTimeout(() => {
      this.pendingFire = undefined;
      this.lastFire = Date.now();
      this.emitter.fire(undefined);
    }, wait);
  }

  private rtosOf(core: Core): CoreRtos | undefined {
    const d = core.dwarf;
    if (!d || !this.enabled) return undefined;
    let r = this.perCore.get(core);
    if (r?.dwarf !== d) {
      const rtos = FreeRtosAwareness.detect(d);
      if (!rtos) {
        this.perCore.delete(core);
        return undefined;
      }
      r = { dwarf: d, rtos, cpu: new Map() };
      this.perCore.set(core, r);
    }
    return r;
  }

  async refresh(cores = this.target?.cores ?? []) {
    const t = this.target;
    if (!t || this.busy) return;
    this.busy = true;
    try {
      for (const core of cores) {
        const r = this.rtosOf(core);
        if (!r) continue;
        try {
          const snap = await r.rtos.snapshot((a, n) => t.readMemory(core, a, n), { stackUsage: true });
          // CPU load: share of the run-time counter increments since the previous refresh
          const now = new Map(snap.tasks.filter((x) => x.runTime !== undefined).map((x) => [x.tcb, x.runTime!]));
          if (r.prevRunTime && now.size) {
            const delta = new Map([...now].map(([k, v]) => [k, (v - (r!.prevRunTime!.get(k) ?? v)) >>> 0]));
            const sum = [...delta.values()].reduce((a, b) => a + b, 0);
            if (sum > 0) r.cpu = new Map([...delta].map(([k, v]) => [k, (100 * v) / sum]));
          }
          r.prevRunTime = now;
          r.snap = snap;
          r.error = undefined;
        } catch (e) {
          r.error = (e as Error).message;
        }
      }
    } finally {
      this.busy = false;
    }
    this.fire();
  }

  getChildren(n?: RtosNode): RtosNode[] {
    const t = this.target;
    if (!t) return [];
    if (!n) {
      const cores = t.cores.filter((c) => this.rtosOf(c));
      if (!this.enabled) return [{ kind: "msg", text: 'RTOS awareness is off ("rtos": "none")' }];
      if (!cores.length) return [{ kind: "msg", text: "No FreeRTOS kernel in the loaded programs", tooltip: "Looks for pxCurrentTCB and pxReadyTasksLists in each core's debug info." }];
      return cores.map((core) => ({ kind: "core", core }));
    }
    if (n.kind !== "core") return [];
    const r = this.perCore.get(n.core);
    if (r?.error) return [{ kind: "msg", text: `read failed: ${r.error}` }];
    if (!r?.snap) return [{ kind: "msg", text: "reading…" }];
    if (!r.snap.schedulerRunning) return [{ kind: "msg", text: "scheduler not started" }];
    const tasks = [...r.snap.tasks].sort((a, b) => STATE_ORDER.indexOf(a.state) - STATE_ORDER.indexOf(b.state) || b.priority - a.priority || a.name.localeCompare(b.name));
    return tasks.map((task) => ({ kind: "task", core: n.core, task }));
  }

  getTreeItem(n: RtosNode): vscode.TreeItem {
    if (n.kind === "msg") {
      const it = new vscode.TreeItem(n.text);
      it.tooltip = n.tooltip;
      return it;
    }
    if (n.kind === "core") {
      const r = this.perCore.get(n.core);
      const it = new vscode.TreeItem(n.core.name, vscode.TreeItemCollapsibleState.Expanded);
      it.id = `core:${n.core.key}`;
      it.iconPath = new vscode.ThemeIcon("chip");
      const parts: string[] = [];
      if (r?.snap) parts.push(`${r.snap.tasks.length} tasks`);
      if (r?.snap?.tick !== undefined) parts.push(`tick ${r.snap.tick}`);
      parts.push(n.core.halted ? "halted" : "live");
      it.description = parts.join(" · ");
      it.contextValue = "rtosCore";
      return it;
    }
    const { task, core } = n;
    const r = this.perCore.get(core);
    const it = new vscode.TreeItem(task.name);
    it.id = `task:${core.key}:${task.tcb}`;
    const [icon, color] = STATE_ICON[task.state];
    it.iconPath = new vscode.ThemeIcon(icon, color ? new vscode.ThemeColor(color) : undefined);
    const size = stackSize(task);
    const desc: string[] = [STATE_LABEL[task.state], `P${task.priority}${task.basePriority !== undefined && task.basePriority !== task.priority ? `/${task.basePriority}` : ""}`];
    let stackWarn = false;
    if (size !== undefined && task.stackFreeMin !== undefined) {
      const maxPct = Math.round((100 * (size - task.stackFreeMin)) / size);
      stackWarn = maxPct >= 90;
      const nowPct = task.stackFreeNow !== undefined ? `${Math.round((100 * (size - task.stackFreeNow)) / size)}%, ` : "";
      desc.push(`stack ${nowPct}max ${maxPct}%${stackWarn ? " ⚠" : ""}`);
    } else if (task.stackFreeMin !== undefined) desc.push(`stack min free ${task.stackFreeMin} B`);
    const cpu = r?.cpu.get(task.tcb);
    if (cpu !== undefined) desc.push(`CPU ${cpu.toFixed(1)}%`);
    it.description = desc.join(" · ");
    const md = new vscode.MarkdownString(undefined, true);
    const hex = (v?: number) => (v === undefined ? "–" : "0x" + v.toString(16).toUpperCase().padStart(8, "0"));
    md.appendMarkdown(`**${task.name}** on ${core.name}${stackWarn ? " &nbsp;$(warning) stack nearly full" : ""}\n\n`);
    md.appendMarkdown(
      [
        `| | |`,
        `|---|---|`,
        `| State | ${STATE_LABEL[task.state]} |`,
        `| Priority | ${task.priority}${task.basePriority !== undefined ? ` (base ${task.basePriority})` : ""} |`,
        `| TCB | \`${hex(task.tcb)}\` |`,
        `| Task number | ${task.number ?? "–"} |`,
        `| Stack | \`${hex(task.stackBase)}\` – \`${hex(task.stackEnd)}\`${size ? ` (${size} B)` : ""} |`,
        `| Saved SP | ${task.state === "running" ? "– (running)" : `\`${hex(task.topOfStack)}\``} |`,
        `| Stack used now | ${size !== undefined && task.stackFreeNow !== undefined ? `${size - task.stackFreeNow} B` : "–"} |`,
        `| Stack used max | ${size !== undefined && task.stackFreeMin !== undefined ? `${size - task.stackFreeMin} B (fill 0xA5)` : task.stackFreeMin !== undefined ? `min free ${task.stackFreeMin} B` : "–"} |`,
        `| Run time | ${task.runTime ?? "– (configGENERATE_RUN_TIME_STATS off)"} |`,
      ].join("\n"),
    );
    md.appendMarkdown("\n\nThe task's call stack is in the Call Stack view (one thread per task).");
    it.tooltip = md;
    it.contextValue = "rtosTask";
    return it;
  }
}
