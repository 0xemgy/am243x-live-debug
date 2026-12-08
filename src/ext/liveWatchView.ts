import * as vscode from "vscode";
import { DMember, DType, resolveType, typeName } from "../dwarf/dwarf";
import { decodeScalar, formatScalar, NumFormat, scalarInfo, summarizeAggregate } from "../dwarf/values";
import { EvalValue } from "../debug/expr";
import { hexAddr } from "../debug/variables";
import { LiveWatchEngine, WatchEntry } from "../live/liveWatch";

export type LwNode =
  | { kind: "core"; core: string }
  | { kind: "entry"; entry: WatchEntry }
  | { kind: "child"; entry: WatchEntry; key: string; name: string; expr: string; type: DType; member?: DMember; offset: number };

const CHUNK = 100;
/**
 * VS Code debounces tree change events (~200 ms) in the extension host: a steady stream of
 * refreshes faster than that starves the view completely. Keep a gap > 200 ms.
 */
export const REFRESH_MS = 300;
const CACHE_HINT: Record<string, string> = {
  msram: "MSRAM: if this region is cached write-back on the R5F, live values can lag behind (see docs/LIMITATIONS.md).",
  ddr: "DDR: if this region is cached write-back on the R5F, live values can lag behind (see docs/LIMITATIONS.md).",
  tcm: "TCM: read through its global (system bus) alias – always coherent.",
  peripheral: "Peripheral register: read live through the system bus.",
};

/** Tree view for live watch entries; refreshes ~3×/s regardless of the sample rate (the graph shows every sample). */
export class LiveWatchView implements vscode.TreeDataProvider<LwNode> {
  private readonly emitter = new vscode.EventEmitter<LwNode | LwNode[] | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private entryNodes = new Map<number, LwNode>();
  private childNodes = new Map<string, LwNode>();
  private coreNodes = new Map<string, LwNode>();
  private dirty = new Set<number>();
  private timer?: NodeJS.Timeout;
  private prevText = new Map<string, string>();
  private changedAt = new Map<string, number>();
  private lastFire = 0;

  constructor(private readonly lw: LiveWatchEngine) {
    lw.on("changed", () => {
      this.entryNodes.clear();
      this.childNodes.clear();
      this.emitter.fire(undefined);
    });
    lw.on("update", (list: WatchEntry[]) => {
      for (const e of list) this.dirty.add(e.id);
      this.timer ??= setTimeout(() => this.flush(), Math.max(0, this.lastFire + REFRESH_MS - Date.now()));
    });
  }

  private flush() {
    this.timer = undefined;
    const nodes = [...this.dirty].map((id) => this.entryNodes.get(id)).filter((n): n is LwNode => !!n);
    this.dirty.clear();
    this.lastFire = Date.now();
    if (nodes.length) this.emitter.fire(nodes);
  }

  private grouped(): boolean {
    return new Set(this.lw.entries.map((e) => e.spec.core)).size > 1;
  }

  getChildren(n?: LwNode): LwNode[] {
    if (!n) {
      if (this.grouped()) {
        const cores = [...new Set(this.lw.entries.map((e) => e.spec.core))];
        return cores.map((c) => this.coreNodes.get(c) ?? this.coreNodes.set(c, { kind: "core", core: c }).get(c)!);
      }
      return this.lw.entries.map((e) => this.entryNode(e));
    }
    if (n.kind === "core") return this.lw.entries.filter((e) => e.spec.core === n.core).map((e) => this.entryNode(e));
    if (n.kind === "entry") {
      if (!n.entry.resolved) return [];
      return this.childrenOf(n.entry, n.entry.spec.expr, n.entry.resolved.type, 0, `${n.entry.id}`);
    }
    return this.childrenForChunk(n) ?? this.childrenOf(n.entry, n.expr, n.type, n.offset, n.key);
  }

  getParent(n: LwNode): LwNode | undefined {
    if (n.kind === "entry" && this.grouped()) return this.coreNodes.get(n.entry.spec.core);
    return undefined;
  }

  private entryNode(e: WatchEntry): LwNode {
    let n = this.entryNodes.get(e.id);
    if (!n) this.entryNodes.set(e.id, (n = { kind: "entry", entry: e }));
    return n;
  }

  private childrenOf(e: WatchEntry, expr: string, type: DType, offset: number, key: string, range?: [number, number]): LwNode[] {
    const r = resolveType(type);
    const wrap = /^[A-Za-z_$][\w$]*([.[][\w$\].]*)?$/.test(expr) ? expr : `(${expr})`;
    const out: LwNode[] = [];
    const mk = (k: string, name: string, cexpr: string, t: DType, off: number, member?: DMember): LwNode => {
      const ck = `${key}/${k}`;
      let n = this.childNodes.get(ck);
      if (!n) this.childNodes.set(ck, (n = { kind: "child", entry: e, key: ck, name, expr: cexpr, type: t, member, offset: off }));
      return n;
    };
    if (r.kind === "struct" || r.kind === "union") {
      for (const m of r.members ?? []) {
        if (offset + m.offset >= e.size) continue; // beyond the sampled window
        out.push(mk(m.name, m.name, `${wrap}.${m.name}`, m.type, offset + m.offset, m.bitSize ? m : undefined));
      }
    } else if (r.kind === "array" && r.target) {
      const count = Math.max(0, r.count ?? 0);
      const es = Math.max(1, r.target.size);
      const visible = Math.min(count, Math.floor((e.size - offset) / es));
      const [from, to] = range ?? [0, visible];
      if (to - from > CHUNK && !range) {
        for (let s = from; s < to; s += CHUNK) {
          const end = Math.min(to, s + CHUNK);
          out.push(mk(`[${s}..${end - 1}]`, `[${s}..${end - 1}]`, expr, type, offset, undefined));
        }
        return out;
      }
      for (let i = from; i < to; i++) out.push(mk(`[${i}]`, `[${i}]`, `${wrap}[${i}]`, r.target, offset + i * es));
    }
    return out;
  }

  /** Children of a chunk node "[a..b]" */
  private chunkRange(n: Extract<LwNode, { kind: "child" }>): [number, number] | undefined {
    const m = /^\[(\d+)\.\.(\d+)\]$/.exec(n.name);
    return m ? [Number(m[1]), Number(m[2]) + 1] : undefined;
  }

  private childrenForChunk(n: Extract<LwNode, { kind: "child" }>): LwNode[] | undefined {
    const r = this.chunkRange(n);
    if (!r) return undefined;
    return this.childrenOf(n.entry, n.expr, n.type, n.offset, n.key, r);
  }

  getTreeItem(n: LwNode): vscode.TreeItem {
    if (n.kind === "core") {
      const it = new vscode.TreeItem(n.core, vscode.TreeItemCollapsibleState.Expanded);
      it.iconPath = new vscode.ThemeIcon("server-process");
      it.contextValue = "core";
      return it;
    }
    const e = n.entry;
    const fmt = e.spec.format ?? "natural";
    if (n.kind === "entry") {
      const t = e.resolved?.type;
      const agg = t && !scalarInfo(t);
      const it = new vscode.TreeItem(e.spec.expr, agg ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
      it.id = `lw-${e.id}`;
      let desc: string;
      if (e.error && !e.bytes) desc = `⚠ ${e.error}`;
      else if (!e.resolved) desc = "…";
      else if (!e.bytes) desc = this.lw.connected ? (this.lw.isPaused ? "(paused)" : "…") : "(not connected)";
      else desc = this.valueText(e.bytes, 0, e.resolved.type, e.resolved.member, fmt);
      if (e.stale || (e.error && e.bytes)) desc += "  (stale)";
      it.description = desc;
      this.markChange(`${e.id}`, desc, it);
      const rate = this.lw.rateOf(e);
      const tip = new vscode.MarkdownString(undefined, true);
      tip.appendMarkdown(`**${escapeMd(e.spec.expr)}** · ${escapeMd(e.spec.core)}\n\n`);
      if (e.resolved) {
        tip.appendMarkdown(`\`${escapeMd(typeName(e.resolved.type))}\` @ \`${hexAddr(e.resolved.address!)}\` · ${e.size} B · ${rate} Hz · ${fmt}\n\n`);
        if (e.region && CACHE_HINT[e.region]) tip.appendMarkdown(`${CACHE_HINT[e.region]}\n\n`);
      }
      if (e.error) tip.appendMarkdown(`⚠ ${escapeMd(e.error)}`);
      it.tooltip = tip;
      it.iconPath = e.error && !e.bytes ? new vscode.ThemeIcon("warning") : agg ? new vscode.ThemeIcon("symbol-structure") : new vscode.ThemeIcon("symbol-variable");
      it.contextValue = `root ${agg ? "aggregate" : e.resolved ? "scalar" : "unresolved"}`;
      return it;
    }
    // child
    const chunk = this.chunkRange(n);
    const r = resolveType(n.type);
    const agg = !!chunk || !scalarInfo(n.type);
    const it = new vscode.TreeItem(n.name, agg ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
    it.id = `lw-${n.key}`;
    if (!chunk) {
      const desc = e.bytes ? this.valueText(e.bytes, n.offset, n.type, n.member, fmt) : "";
      it.description = desc;
      this.markChange(n.key, desc, it);
      it.tooltip = `${n.expr}\n${typeName(n.type)}${e.resolved?.address !== undefined ? ` @ ${hexAddr(e.resolved.address + n.offset)}` : ""}${n.member?.bitSize ? ` : ${n.member.bitSize}` : ""}`;
    }
    it.contextValue = `child ${agg ? "aggregate" : "scalar"}`;
    if (r.kind === "pointer") it.contextValue += " pointer";
    return it;
  }

  private markChange(key: string, text: string, it: vscode.TreeItem) {
    const prev = this.prevText.get(key);
    const now = Date.now();
    if (prev !== undefined && prev !== text) this.changedAt.set(key, now);
    this.prevText.set(key, text);
    const ch = this.changedAt.get(key);
    // mark values that changed within the last second (like a debugger's "changed" marker)
    if (ch !== undefined && now - ch < 1000) it.iconPath = new vscode.ThemeIcon("circle-filled", new vscode.ThemeColor("debugIcon.breakpointCurrentStackframeForeground"));
  }

  private valueText(bytes: Uint8Array, off: number, t: DType, member: DMember | Pick<DMember, "bitSize" | "bitOffset"> | undefined, fmt: NumFormat): string {
    if (scalarInfo(t)) {
      const v = decodeScalar(bytes, off, t, member);
      return formatScalar(v, t, fmt, member?.bitSize);
    }
    return summarizeAggregate(bytes, off, t);
  }

  /** EvalValue describing a node, for writing. */
  evalValueOf(n: LwNode): EvalValue | undefined {
    if (n.kind === "entry") return n.entry.resolved;
    if (n.kind === "child" && n.entry.resolved?.address !== undefined) return { type: n.type, address: n.entry.resolved.address + n.offset, member: n.member, text: n.expr } as EvalValue;
    return undefined;
  }

  refresh() {
    this.emitter.fire(undefined);
  }
}

function escapeMd(s: string) {
  return s.replace(/[\\`*_{}[\]()#+\-.!|<>]/g, "\\$&");
}
