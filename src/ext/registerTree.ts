import * as vscode from "vscode";
import { Core, Target } from "../backend/target";
import { parseIntLiteral } from "../dwarf/values";
import { SvdDevice } from "../common/svd";

export interface RField {
  kind: "field";
  key: string;
  reg: RReg;
  name: string;
  lsb: number;
  msb: number;
  writable: boolean;
  desc?: string;
  enums?: { name: string; value: number; description?: string }[];
}
export interface RReg {
  kind: "reg";
  key: string;
  name: string;
  group: RGroup;
  desc?: string;
  /** System-bus address (memory-mapped register). */
  address?: number;
  /** Register name for registers.read/write (core-context register). */
  coreReg?: string;
  /** CCS register id (bitfield lookup). */
  ccsId?: string;
  bits: number;
  writable: boolean;
  /** Reading has side effects (FIFO, clear-on-read): never auto-refreshed. */
  sideEffect: boolean;
  fields?: RField[];
  loadFields?: () => Promise<RField[]>;
  value?: bigint;
  prev?: bigint;
  error?: string;
}
export interface RGroup {
  kind: "group";
  key: string;
  name: string;
  desc?: string;
  children?: RNode[];
  load: () => Promise<RNode[]>;
}
export type RNode = RGroup | RReg | RField;

const SIDE_EFFECT_RE = /(^|_)(RHR|RBR|RXD|RX_?DATA|FIFO|DR|RXFIFO|ICR|INTCLR)(_|$)/i;
const hex = (v: bigint, bits: number) => "0x" + v.toString(16).toUpperCase().padStart(Math.ceil(bits / 4), "0");

/** Shared tree logic for the Core Registers and Peripherals views. */
export abstract class RegisterTree implements vscode.TreeDataProvider<RNode> {
  protected readonly emitter = new vscode.EventEmitter<RNode | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  protected target?: Target;
  protected roots?: RGroup[];
  protected loadedGroups = new Set<RGroup>();
  protected changed = new Set<RReg>();

  abstract rootGroups(): Promise<RGroup[]>;
  /** Core used for core-context register access. */
  abstract core(): Core | undefined;
  protected emptyMessage(): string | undefined {
    return undefined;
  }

  attach(t: Target | undefined) {
    this.target = t;
    this.roots = undefined;
    this.loadedGroups.clear();
    this.changed.clear();
    this.emitter.fire(undefined);
  }

  async getChildren(n?: RNode): Promise<RNode[]> {
    if (!this.target) return [];
    try {
      if (!n) {
        this.roots ??= await this.rootGroups();
        return this.roots;
      }
      if (n.kind === "group") {
        if (!n.children) n.children = await n.load();
        this.loadedGroups.add(n);
        await this.readGroup(n, false);
        return n.children;
      }
      if (n.kind === "reg") {
        if (!n.fields && n.loadFields) n.fields = await n.loadFields().catch(() => []);
        return n.fields ?? [];
      }
    } catch (e) {
      void vscode.window.showWarningMessage((e as Error).message);
    }
    return [];
  }

  getTreeItem(n: RNode): vscode.TreeItem {
    if (n.kind === "group") {
      const it = new vscode.TreeItem(n.name, vscode.TreeItemCollapsibleState.Collapsed);
      it.id = n.key;
      it.description = n.desc;
      it.contextValue = this.groupContext(n);
      it.iconPath = new vscode.ThemeIcon(this.groupIcon(n));
      return it;
    }
    if (n.kind === "reg") {
      const hasFields = !!(n.fields?.length || n.loadFields);
      const it = new vscode.TreeItem(n.name, hasFields ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
      it.id = n.key;
      it.description = n.error ? `⚠ ${n.error}` : n.value === undefined ? (n.sideEffect ? "(read has side effects – click refresh)" : this.unavailableText(n)) : hex(n.value, n.bits);
      const tip = new vscode.MarkdownString();
      tip.appendText(`${n.name}${n.address !== undefined ? ` @ ${hex(BigInt(n.address), 32)}` : ""}\n`);
      if (n.desc) tip.appendText(`${n.desc}\n`);
      if (n.sideEffect) tip.appendText("Reading this register has side effects: it is only read on an explicit refresh.\n");
      if (n.value !== undefined) tip.appendText(`= ${n.value} (${hex(n.value, n.bits)})`);
      it.tooltip = tip;
      it.contextValue = `reg${n.writable ? " writable" : ""}`;
      it.iconPath = this.changed.has(n) ? new vscode.ThemeIcon("circle-filled", new vscode.ThemeColor("debugIcon.breakpointCurrentStackframeForeground")) : new vscode.ThemeIcon("symbol-field");
      return it;
    }
    const it = new vscode.TreeItem(`${n.name} [${n.msb === n.lsb ? n.lsb : `${n.msb}:${n.lsb}`}]`, vscode.TreeItemCollapsibleState.None);
    it.id = n.key;
    const v = this.fieldValue(n);
    if (v !== undefined) {
      const w = n.msb - n.lsb + 1;
      const en = n.enums?.find((e) => BigInt(e.value) === v);
      it.description = `${w > 4 ? hex(v, w) : v.toString()}${en ? ` (${en.name})` : ""}`;
    }
    if (n.desc || n.enums) it.tooltip = [n.desc, ...(n.enums ?? []).map((e) => `${e.value}: ${e.name}${e.description ? ` – ${e.description}` : ""}`)].filter(Boolean).join("\n");
    it.contextValue = `field${n.writable && n.reg.writable ? " writable" : ""}`;
    return it;
  }

  protected groupContext(_g: RGroup) {
    return "group";
  }
  protected groupIcon(_g: RGroup) {
    return "folder";
  }
  protected unavailableText(_r: RReg) {
    return "…";
  }

  fieldValue(f: RField): bigint | undefined {
    if (f.reg.value === undefined) return undefined;
    const w = f.msb - f.lsb + 1;
    return (f.reg.value >> BigInt(f.lsb)) & ((1n << BigInt(w)) - 1n);
  }

  /** Read every register of a loaded group (memory-mapped ones in merged block reads). */
  async readGroup(g: RGroup, includeSideEffects: boolean, fire = true) {
    const t = this.target;
    if (!t || !g.children) return;
    const regs = g.children.filter((c): c is RReg => c.kind === "reg" && (includeSideEffects || !c.sideEffect));
    const mm = regs.filter((r) => r.address !== undefined).sort((a, b) => a.address! - b.address!);
    const core = this.core();
    const cr = regs.filter((r) => r.address === undefined && r.coreReg);
    const blocks: { address: number; length: number; regs: RReg[] }[] = [];
    for (const r of mm) {
      const len = Math.max(1, r.bits / 8);
      const last = blocks[blocks.length - 1];
      if (last && r.address! <= last.address + last.length + 16 && r.address! + len - last.address <= 1024) {
        last.length = Math.max(last.length, r.address! + len - last.address);
        last.regs.push(r);
      } else blocks.push({ address: r.address!, length: len, regs: [r] });
    }
    if (blocks.length && t.dapKey) {
      try {
        const res = await t.readGlobalMany(blocks.map((b) => ({ address: b.address, length: b.length })));
        res.forEach((data, i) => {
          for (const r of blocks[i].regs) {
            if (data instanceof Error) this.setValue(r, undefined, data.message);
            else {
              const off = r.address! - blocks[i].address;
              let v = 0n;
              for (let k = Math.max(1, r.bits / 8) - 1; k >= 0; k--) v = (v << 8n) | BigInt(data[off + k]);
              this.setValue(r, v);
            }
          }
        });
      } catch (e) {
        for (const b of blocks) for (const r of b.regs) this.setValue(r, undefined, (e as Error).message);
      }
    } else if (blocks.length) {
      for (const b of blocks) for (const r of b.regs) this.setValue(r, undefined, "no debug access port session");
    }
    if (cr.length && core) {
      if (!core.halted) for (const r of cr) this.setValue(r, undefined, undefined, true);
      else {
        const vals = await t.readRegisters(core, cr.map((r) => r.coreReg!)).catch(() => cr.map(() => undefined));
        cr.forEach((r, i) => this.setValue(r, vals[i], vals[i] === undefined ? "unavailable" : undefined));
      }
    }
    if (fire) this.emitter.fire(g);
  }

  private setValue(r: RReg, v: bigint | undefined, error?: string, keep = false) {
    if (keep) {
      r.error = undefined;
      return;
    }
    if (v !== undefined && r.value !== undefined && v !== r.value) this.changed.add(r);
    else if (v !== undefined && r.value === v) this.changed.delete(r);
    r.prev = r.value;
    r.value = v;
    r.error = error;
  }

  async refreshAll(includeSideEffects = false) {
    for (const g of this.loadedGroups) await this.readGroup(g, includeSideEffects, false);
    this.emitter.fire(undefined);
  }

  /** Edit a register or a bitfield (read-modify-write). */
  async edit(n: RNode) {
    const t = this.target;
    if (!t || n.kind === "group") return;
    const reg = n.kind === "reg" ? n : n.reg;
    let text: string | undefined;
    if (n.kind === "field" && n.enums?.length) {
      const pick = await vscode.window.showQuickPick(
        n.enums.map((e) => ({ label: e.name, description: String(e.value), detail: e.description, value: e.value })),
        { title: `${reg.name}.${n.name}` },
      );
      if (!pick) return;
      text = String(pick.value);
    } else {
      const cur = n.kind === "reg" ? reg.value : this.fieldValue(n);
      text = await vscode.window.showInputBox({
        title: n.kind === "reg" ? `Write ${reg.name}` : `Write ${reg.name}.${n.name} (${n.msb - n.lsb + 1} bits)`,
        value: cur === undefined ? "" : "0x" + cur.toString(16).toUpperCase(),
        validateInput: (s) => {
          try {
            parseIntLiteral(s);
            return undefined;
          } catch (e) {
            return (e as Error).message;
          }
        },
      });
    }
    if (text === undefined) return;
    try {
      let v = parseIntLiteral(text);
      if (n.kind === "field") {
        const w = BigInt(n.msb - n.lsb + 1);
        const mask = ((1n << w) - 1n) << BigInt(n.lsb);
        const cur = await this.readOne(reg);
        v = (cur & ~mask) | ((v << BigInt(n.lsb)) & mask);
      }
      v = BigInt.asUintN(reg.bits, v);
      if (reg.address !== undefined) {
        const n8 = Math.max(1, reg.bits / 8);
        const data = new Uint8Array(n8);
        for (let k = 0; k < n8; k++) data[k] = Number((v >> BigInt(8 * k)) & 0xffn);
        await t.writeGlobal(reg.address, data);
      } else if (reg.coreReg) {
        const core = this.core();
        if (!core) throw new Error("no core selected");
        await t.writeRegister(core, reg.coreReg, v);
      }
      await this.readGroup(reg.group, false);
    } catch (e) {
      void vscode.window.showErrorMessage(`Write failed: ${(e as Error).message}`);
    }
  }

  private async readOne(r: RReg): Promise<bigint> {
    const t = this.target!;
    if (r.address !== undefined) {
      const d = await t.readGlobal(r.address, Math.max(1, r.bits / 8));
      let v = 0n;
      for (let k = d.length - 1; k >= 0; k--) v = (v << 8n) | BigInt(d[k]);
      return v;
    }
    return t.readRegister(this.core()!, r.coreReg!);
  }
}

// ------------------------------------------------------------ core registers

/** Core registers of the active core (follows the focused debug session). */
export class CoreRegistersView extends RegisterTree {
  private active?: Core;
  private onState = (c: Core, halted: boolean) => {
    if (c !== this.active || !halted || this.target?.isQuiet(c)) return;
    void this.refreshAll();
  };
  view?: vscode.TreeView<RNode>;

  attach(t: Target | undefined) {
    this.target?.off("state", this.onState);
    super.attach(t);
    t?.on("state", this.onState);
    this.active = t?.cores[0];
    this.updateTitle();
  }

  core() {
    return this.active;
  }

  setCore(c: Core) {
    if (c === this.active) return;
    this.active = c;
    this.roots = undefined;
    this.loadedGroups.clear();
    this.changed.clear();
    this.updateTitle();
    this.emitter.fire(undefined);
  }

  private updateTitle() {
    if (this.view) this.view.description = this.active?.name ?? "";
  }

  protected unavailableText() {
    return this.active && !this.active.halted ? "(running)" : "…";
  }

  async rootGroups(): Promise<RGroup[]> {
    const core = this.active;
    if (!core || !this.target) return [];
    return this.ccsGroups(core, "", true);
  }

  private async ccsGroups(core: Core, id: string, top: boolean): Promise<RGroup[]> {
    const g = await this.target!.call<any>(core.key, "registers.getRegisterGroups", id);
    return (g.groups as any[])
      .filter((s) => !(top && /periph/i.test(s.name)))
      .map((s) => this.ccsGroup(core, s.id, s.name));
  }

  private ccsGroup(core: Core, id: string, name: string): RGroup {
    const grp: RGroup = {
      kind: "group",
      key: `creg/${core.index}/${id}`,
      name,
      load: async () => {
        const g = await this.target!.call<any>(core.key, "registers.getRegisterGroups", id);
        const subs: RNode[] = (g.groups as any[]).map((s) => this.ccsGroup(core, s.id, s.name));
        const regs: RReg[] = (g.registers as any[])
          .filter((r) => r.location === undefined)
          .map((r) => {
            const reg: RReg = {
              kind: "reg",
              key: `creg/${core.index}/${r.id}`,
              name: r.name,
              group: grp,
              coreReg: r.name,
              ccsId: r.id,
              bits: /^D\d+$/.test(r.name) ? 64 : 32,
              writable: r.writable !== false,
              sideEffect: false,
            };
            reg.loadFields = () => this.ccsFields(core, r.id, reg);
            return reg;
          });
        return [...subs, ...regs];
      },
    };
    return grp;
  }

  private async ccsFields(core: Core, regId: string, reg: RReg): Promise<RField[]> {
    const bfs: any[] = await this.target!.call(core.key, "registers.getBitfields", regId);
    return bfs
      .map((b) => ({ kind: "field" as const, key: `${reg.key}/${b.id ?? b.name}`, reg, name: b.name, lsb: b.start, msb: b.stop, writable: b.writable !== false }))
      .sort((a, b) => b.lsb - a.lsb);
  }
}

// ---------------------------------------------------------------- peripherals

/** Peripheral registers: from the debug server's register groups, or from an SVD file. */
export class PeripheralsView extends RegisterTree {
  svd?: SvdDevice;
  filter = "";
  live = new Set<string>();
  private timer?: NodeJS.Timeout;
  view?: vscode.TreeView<RNode>;

  core() {
    return this.target?.cores[0];
  }

  protected emptyMessage() {
    return undefined;
  }

  attach(t: Target | undefined) {
    super.attach(t);
    this.updateTimer();
  }

  protected groupContext(g: RGroup) {
    return this.live.has(g.key) ? "group live" : "group";
  }
  protected groupIcon(g: RGroup) {
    return this.live.has(g.key) ? "pulse" : "circuit-board";
  }

  toggleLive(g: RGroup) {
    if (this.live.has(g.key)) this.live.delete(g.key);
    else this.live.add(g.key);
    this.updateTimer();
    this.emitter.fire(g);
  }

  private updateTimer() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    if (!this.live.size || !this.target) return;
    let busy = false;
    this.timer = setInterval(async () => {
      if (busy) return;
      busy = true;
      try {
        for (const g of this.loadedGroups) if (this.live.has(g.key)) await this.readGroup(g, false);
      } finally {
        busy = false;
      }
    }, 500); // > VS Code's tree refresh debounce, see REFRESH_MS
  }

  setFilter(f: string) {
    this.filter = f;
    this.roots = undefined;
    this.loadedGroups.clear();
    if (this.view) this.view.description = f ? `filter: ${f}` : this.svd ? this.svd.name : "";
    this.emitter.fire(undefined);
  }

  setSvd(d: SvdDevice | undefined) {
    this.svd = d;
    this.setFilter(this.filter);
  }

  private matches(name: string) {
    if (!this.filter) return true;
    try {
      return new RegExp(this.filter, "i").test(name);
    } catch {
      return name.toLowerCase().includes(this.filter.toLowerCase());
    }
  }

  async rootGroups(): Promise<RGroup[]> {
    if (this.svd) return this.svdGroups(this.svd);
    const core = this.core();
    if (!core || !this.target) return [];
    const root = await this.target.call<any>(core.key, "registers.getRegisterGroups", "");
    let groups: { id: string; name: string }[] = (root.groups as any[]).filter((g) => !/^(core|banked|vfp|fpu|neon|cp1[45]|debug)\b/i.test(g.name) && !/core registers/i.test(g.name));
    // a single "Peripherals" folder is flattened
    if (groups.length === 1 && /periph/i.test(groups[0].name)) {
      const sub = await this.target.call<any>(core.key, "registers.getRegisterGroups", groups[0].id);
      groups = sub.groups;
    }
    return groups.filter((g) => this.matches(g.name)).map((g) => this.ccsGroup(core, g.id, g.name));
  }

  private ccsGroup(core: Core, id: string, name: string): RGroup {
    const grp: RGroup = {
      kind: "group",
      key: `per/${id}`,
      name,
      load: async () => {
        const g = await this.target!.call<any>(core.key, "registers.getRegisterGroups", id);
        const subs: RNode[] = (g.groups as any[]).map((s) => this.ccsGroup(core, s.id, s.name));
        const regs: RReg[] = (g.registers as any[]).map((r) => {
          const reg: RReg = {
            kind: "reg",
            key: `per/${r.id}`,
            name: r.name,
            group: grp,
            address: r.location !== undefined ? Number(r.location) : undefined,
            coreReg: r.location === undefined ? r.name : undefined,
            ccsId: r.id,
            bits: Number(r.size ?? r.width ?? 32) || 32,
            writable: r.writable !== false,
            sideEffect: SIDE_EFFECT_RE.test(r.name) || r.readSideEffect === true,
          };
          reg.loadFields = async () => {
            const bfs: any[] = await this.target!.call(core.key, "registers.getBitfields", r.id);
            return bfs.map((b) => ({ kind: "field" as const, key: `${reg.key}/${b.id ?? b.name}`, reg, name: b.name, lsb: b.start, msb: b.stop, writable: b.writable !== false })).sort((a, b) => b.lsb - a.lsb);
          };
          return reg;
        });
        if (regs[0]?.address !== undefined) grp.desc = "0x" + Math.min(...regs.filter((r) => r.address !== undefined).map((r) => r.address!)).toString(16).toUpperCase();
        return [...subs, ...regs];
      },
    };
    return grp;
  }

  private svdGroups(d: SvdDevice): RGroup[] {
    return d.peripherals
      .filter((p) => this.matches(p.name) || (p.groupName !== undefined && this.matches(p.groupName)))
      .map((p) => {
        const grp: RGroup = {
          kind: "group",
          key: `svd/${p.name}`,
          name: p.name,
          desc: `0x${p.baseAddress.toString(16).toUpperCase()}${p.description ? ` · ${p.description}` : ""}`,
          load: async () =>
            p.registers.map((r) => {
              const reg: RReg = {
                kind: "reg",
                key: `svd/${p.name}/${r.name}`,
                name: r.name,
                group: grp,
                desc: r.description,
                address: r.address,
                bits: r.size,
                writable: r.access !== "read-only",
                sideEffect: !!r.readAction || SIDE_EFFECT_RE.test(r.name),
              };
              reg.fields = r.fields.map((f) => ({
                kind: "field" as const,
                key: `${reg.key}/${f.name}`,
                reg,
                name: f.name,
                lsb: f.lsb,
                msb: f.msb,
                writable: f.access !== "read-only",
                desc: f.description,
                enums: f.enums,
              }));
              return reg;
            }),
        };
        return grp;
      });
  }

  dispose() {
    if (this.timer) clearInterval(this.timer);
  }
}
