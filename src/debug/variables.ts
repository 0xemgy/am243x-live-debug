import { DebugProtocol } from "@vscode/debugprotocol";
import { DType, resolveType, typeName } from "../dwarf/dwarf";
import { decodeScalar, formatScalar, NumFormat, scalarInfo, summarizeAggregate } from "../dwarf/values";
import { EvalValue } from "./expr";
import { MemoryCache } from "./memcache";

/** A value that can be displayed and expanded. */
export interface VarNode extends EvalValue {
  name: string;
  /** Array index range for chunked big arrays. */
  range?: { start: number; end: number };
}

export type Container =
  | { kind: "node"; node: VarNode }
  | { kind: "lazy"; load: () => Promise<DebugProtocol.Variable[]> | DebugProtocol.Variable[]; frameId?: number };

const CHUNK = 100;
const MAX_SUMMARY_BYTES = 4096;

export const hexAddr = (a: number) => "0x" + (a >>> 0).toString(16).toUpperCase().padStart(8, "0");

/** Renders VarNodes to DAP variables. One instance per debug session; reset on every stop. */
export class VariableRenderer {
  private containers = new Map<number, Container>();
  private nextRef = 1000;
  format: NumFormat = "natural";

  constructor(
    private readonly mem: MemoryCache,
    private readonly readRegister: (name: string) => Promise<bigint>,
  ) {}

  reset() {
    this.containers.clear();
    this.nextRef = 1000;
  }

  add(c: Container): number {
    const ref = this.nextRef++;
    this.containers.set(ref, c);
    return ref;
  }

  get(ref: number): Container | undefined {
    return this.containers.get(ref);
  }

  isExpandable(node: VarNode): boolean {
    if (node.range) return true;
    const t = resolveType(node.type);
    if (t.kind === "struct" || t.kind === "union") return (t.members?.length ?? 0) > 0 && node.address !== undefined;
    if (t.kind === "array") return node.address !== undefined && (t.count ?? 0) !== 0;
    if (t.kind === "pointer") {
      const tt = t.target ? resolveType(t.target) : undefined;
      return !!tt && tt.kind !== "void" && tt.kind !== "function";
    }
    return false;
  }

  async scalarValue(node: VarNode): Promise<number | bigint | undefined> {
    if (node.value !== undefined) return node.value;
    const s = scalarInfo(node.type);
    if (!s) return undefined;
    if (node.register) return this.readRegister(node.register);
    if (node.address === undefined) return undefined;
    const b = await this.mem.read(node.address, s.size);
    return decodeScalar(b, 0, node.type, node.member);
  }

  async displayValue(node: VarNode): Promise<string> {
    if (node.range) return `[${node.range.start}..${node.range.end - 1}]`;
    const t = resolveType(node.type);
    try {
      if (scalarInfo(node.type)) {
        const v = await this.scalarValue(node);
        let s = formatScalar(v, node.type, this.format, node.member?.bitSize);
        if (t.kind === "pointer" && v !== undefined) s += await this.pointerHint(Number(v), t);
        return s;
      }
      if (t.kind === "function") return `${node.name} @ ${hexAddr(node.address ?? 0)}`;
      if (node.address === undefined) return typeName(node.type);
      const size = Math.min(MAX_SUMMARY_BYTES, t.size || 0);
      if (!size) return typeName(node.type);
      const bytes = await this.mem.read(node.address, size);
      return summarizeAggregate(bytes, 0, node.type);
    } catch (e) {
      return `<error: ${(e as Error).message}>`;
    }
  }

  private async pointerHint(p: number, t: DType): Promise<string> {
    const target = t.target ? resolveType(t.target) : undefined;
    if (!target || p === 0) return "";
    const s = scalarInfo(target);
    if (s?.kind === "char" && s.size === 1) {
      try {
        const b = await this.mem.read(p, 64);
        let str = "";
        for (const c of b) {
          if (c === 0) break;
          str += c >= 32 && c < 127 ? String.fromCharCode(c) : ".";
        }
        return ` ${JSON.stringify(str)}`;
      } catch {
        return "";
      }
    }
    return "";
  }

  async toVariable(node: VarNode): Promise<DebugProtocol.Variable> {
    const expandable = this.isExpandable(node);
    const t = resolveType(node.type);
    const v: DebugProtocol.Variable = {
      name: node.name,
      value: await this.displayValue(node),
      type: node.member?.bitSize !== undefined ? `${typeName(node.type)} : ${node.member.bitSize}` : typeName(node.type),
      variablesReference: expandable ? this.add({ kind: "node", node }) : 0,
      evaluateName: node.text,
    };
    if (node.address !== undefined) v.memoryReference = hexAddr(node.address);
    if (t.kind === "array" && !node.range && (t.count ?? 0) > CHUNK) v.indexedVariables = t.count;
    if (node.register === undefined && node.address === undefined && node.value !== undefined) v.presentationHint = { attributes: ["readOnly"] };
    return v;
  }

  async children(node: VarNode): Promise<DebugProtocol.Variable[]> {
    return Promise.all((await this.childNodes(node)).map((n) => this.toVariable(n)));
  }

  async childNodes(node: VarNode, start?: number, count?: number): Promise<VarNode[]> {
    const t = resolveType(node.type);
    if ((t.kind === "struct" || t.kind === "union") && node.address !== undefined) {
      return (t.members ?? []).map((m, i) => ({
        name: m.name || `<anon ${i}>`,
        type: m.type,
        address: node.address! + m.offset,
        member: m.bitSize !== undefined ? m : undefined,
        text: m.name ? `${node.text}.${m.name}` : node.text,
      }));
    }
    if (t.kind === "array" && node.address !== undefined) {
      const elem = t.target!;
      const total = Math.max(0, t.count ?? 0);
      const from = node.range?.start ?? start ?? 0;
      const to = node.range?.end ?? (count !== undefined ? Math.min(total, from + count) : total);
      if (!node.range && start === undefined && total > CHUNK) {
        const out: VarNode[] = [];
        for (let s = 0; s < total; s += CHUNK) out.push({ ...node, name: `[${s}..${Math.min(total, s + CHUNK) - 1}]`, range: { start: s, end: Math.min(total, s + CHUNK) } });
        return out;
      }
      const out: VarNode[] = [];
      for (let i = from; i < to; i++) out.push({ name: `[${i}]`, type: elem, address: node.address + i * elem.size, text: `${node.text}[${i}]` });
      return out;
    }
    if (t.kind === "pointer") {
      const p = Number(await this.scalarValue(node));
      if (!p) return [];
      return [{ name: `*${node.name}`, type: t.target!, address: p >>> 0, text: `*${node.text}` }];
    }
    return [];
  }
}
