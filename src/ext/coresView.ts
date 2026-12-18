import * as path from "path";
import * as vscode from "vscode";
import { Core, Target } from "../backend/target";

/** One row per core: state, current location, cross-trigger flag; inline run control. */
export class CoresView implements vscode.TreeDataProvider<Core> {
  private readonly emitter = new vscode.EventEmitter<Core | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private target?: Target;
  private where = new Map<Core, string>();
  private onState = (core: Core) => {
    if (this.target?.isQuiet(core)) return;
    void this.updateLocation(core);
  };
  private budgetTimer?: NodeJS.Timeout;
  /** Breakpoint use changes in bursts (one per location): refresh at most every 300 ms. */
  private onBreakpoints = () => {
    this.budgetTimer ??= setTimeout(() => {
      this.budgetTimer = undefined;
      this.emitter.fire(undefined);
    }, 300);
  };

  attach(t: Target | undefined) {
    this.target?.off("state", this.onState);
    this.target?.off("breakpoints", this.onBreakpoints);
    this.target = t;
    this.where.clear();
    t?.on("state", this.onState);
    t?.on("breakpoints", this.onBreakpoints);
    if (t) for (const c of t.cores) void this.updateLocation(c);
    this.emitter.fire(undefined);
  }

  private async updateLocation(core: Core) {
    this.where.delete(core);
    if (core.halted && this.target) {
      try {
        const pc = Number(await this.target.readRegister(core, "PC"));
        const fn = core.dwarf?.findFunction(pc);
        const ln = core.dwarf?.lineForAddress(pc);
        const hex = "0x" + (pc >>> 0).toString(16).toUpperCase().padStart(8, "0");
        this.where.set(core, fn ? `${fn.name}()${ln ? ` ${path.basename(ln.file)}:${ln.line}` : ""}` : hex);
      } catch {
        /* core not accessible */
      }
    }
    this.emitter.fire(core);
  }

  getChildren(c?: Core): Core[] {
    if (c || !this.target) return [];
    return this.target.cores;
  }

  getTreeItem(c: Core): vscode.TreeItem {
    const it = new vscode.TreeItem(c.name, vscode.TreeItemCollapsibleState.None);
    it.id = `core-${c.index}`;
    const where = this.where.get(c);
    const reason = c.lastReason && c.lastReason !== "halt" ? ` (${c.lastReason})` : "";
    it.description = c.halted ? `halted${reason}${where ? ` · ${where}` : ""}` : "running";
    if (c.globalBp) it.description += " · ⛓ cross-trigger";
    const bp = c.hwBreakpoints.size;
    const wp = c.hwWatchpoints.size;
    if (bp || wp) it.description += ` · HW BP ${bp}/${c.hwBreakpointLimit}${wp ? ` · WP ${wp}/${c.hwWatchpointLimit}` : ""}`;
    it.iconPath = c.halted
      ? new vscode.ThemeIcon("debug-pause", new vscode.ThemeColor("debugIcon.pauseForeground"))
      : new vscode.ThemeIcon("debug-start", new vscode.ThemeColor("debugIcon.startForeground"));
    it.contextValue = c.halted ? "core-halted" : "core-running";
    const tip = new vscode.MarkdownString();
    tip.appendText(`${c.fullName || c.name}\n\n`);
    if (c.config.program) tip.appendText(`Program: ${c.config.program}\n\n`);
    tip.appendText(`TCM: ATCM → 0x${c.tcm.atcmGlobal.toString(16).toUpperCase()}, BTCM → 0x${c.tcm.btcmGlobal.toString(16).toUpperCase()} (system bus)\n\n`);
    tip.appendText(c.globalBp ? "Cross-trigger ON: this core halts when another cross-triggered core halts.\n\n" : "Cross-trigger off.\n\n");
    tip.appendText(`Hardware breakpoints: ${bp} of ${c.hwBreakpointLimit} in use\n\nHardware watchpoints (data breakpoints): ${wp} of ${c.hwWatchpointLimit} in use`);
    it.tooltip = tip;
    it.command = { command: "am243x.cores.reveal", title: "Show", arguments: [c] };
    return it;
  }
}
