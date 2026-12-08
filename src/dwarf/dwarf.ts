import { ElfFile, STT_FUNC, STT_OBJECT } from "./elf";
import { Reader, cstrAt } from "./reader";
import { DW_AT, DW_FORM, DW_OP, DW_TAG } from "./constants";

// ---------------------------------------------------------------------------
// Public model
// ---------------------------------------------------------------------------

export type TypeKind =
  | "base"
  | "pointer"
  | "struct"
  | "union"
  | "array"
  | "enum"
  | "typedef"
  | "const"
  | "volatile"
  | "restrict"
  | "atomic"
  | "function"
  | "void"
  | "unknown";

export interface DMember {
  name: string;
  type: DType;
  offset: number; // byte offset in the containing aggregate
  bitSize?: number;
  bitOffset?: number; // offset of the field's LSB from the start of the storage unit at `offset` (little-endian)
}

export interface DType {
  id: number;
  kind: TypeKind;
  name?: string;
  size: number;
  encoding?: number; // DW_ATE_* for base types
  target?: DType; // pointer/typedef/qualifier/array element/enum underlying
  members?: DMember[];
  count?: number; // array element count (-1 = unknown/flexible)
  enumerators?: { name: string; value: number }[];
}

export interface DVar {
  name: string;
  type: DType;
  /** Static address if the location is a plain DW_OP_addr. */
  address?: number;
  location?: Uint8Array;
  /** Location list: [low, high) → expression. */
  locList?: { low: number; high: number; expr: Uint8Array }[];
  constValue?: number;
  external: boolean;
  declFile?: string;
  declLine?: number;
  isParam?: boolean;
  /** Code range in which a local is in scope (lexical block); undefined = whole function. */
  scope?: { low: number; high: number }[];
  cu: string;
}

export interface DFunc {
  name: string;
  low: number;
  high: number;
  ranges?: { low: number; high: number }[];
  frameBase?: Uint8Array;
  params: DVar[];
  locals: DVar[];
  declFile?: string;
  declLine?: number;
  cu: string;
}

export interface LineRow {
  address: number;
  file: string;
  line: number;
  column: number;
  isStmt: boolean;
  endSequence: boolean;
}

export type LocResult =
  | { kind: "memory"; address: number }
  | { kind: "register"; reg: number }
  | { kind: "value"; value: number }
  | { kind: "unsupported"; reason: string };

export interface LocContext {
  pc: number;
  readReg?: (dwarfReg: number) => number | undefined;
  frameBase?: number;
  cfa?: number;
  readU32?: (addr: number) => number | undefined;
}

// ---------------------------------------------------------------------------
// Internal DIE model
// ---------------------------------------------------------------------------

interface AttrVal {
  form: number;
  value: number | bigint | string | Uint8Array | boolean;
}

interface Die {
  off: number;
  tag: number;
  attrs: Map<number, AttrVal>;
  children: Die[];
  parent?: Die;
  cu: CompUnit;
}

interface AbbrevAttr {
  name: number;
  form: number;
  implicitConst?: number;
}
interface Abbrev {
  tag: number;
  hasChildren: boolean;
  attrs: AbbrevAttr[];
}

interface CompUnit {
  off: number;
  version: number;
  addrSize: number;
  name: string;
  compDir: string;
  lowPc: number;
  strOffsetsBase: number;
  addrBase: number;
  rnglistsBase: number;
  loclistsBase: number;
  fileNames: string[]; // from line program (DW_AT_decl_file index)
}

export function normPath(p: string): string {
  let s = p.replace(/\\/g, "/");
  // collapse "/./" and "a/../"
  const parts: string[] = [];
  for (const seg of s.split("/")) {
    if (seg === "." || (seg === "" && parts.length > 0)) continue;
    if (seg === ".." && parts.length && parts[parts.length - 1] !== "..") parts.pop();
    else parts.push(seg);
  }
  s = parts.join("/");
  return s;
}

function joinPath(dir: string, file: string): string {
  if (!dir || /^([A-Za-z]:)?[\\/]/.test(file)) return normPath(file);
  return normPath(dir + "/" + file);
}

// ---------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------

export class DwarfInfo {
  readonly functions: DFunc[] = [];
  readonly globals = new Map<string, DVar[]>();
  readonly lines: LineRow[] = [];
  readonly files = new Set<string>();
  readonly warnings: string[] = [];

  private sec: Record<string, Uint8Array | undefined> = {};
  private le: boolean;
  private types = new Map<number, DType>();
  private dies = new Map<number, Die>();
  private namedTypes = new Map<string, DType>();
  private units: CompUnit[] = [];
  private stmtListByCu = new Map<CompUnit, number>();
  private lineIndexBuilt = false;
  private sortedStmt: LineRow[] = [];

  constructor(public readonly elf: ElfFile) {
    this.le = elf.littleEndian;
    for (const n of [
      ".debug_info",
      ".debug_abbrev",
      ".debug_str",
      ".debug_line",
      ".debug_line_str",
      ".debug_str_offsets",
      ".debug_addr",
      ".debug_ranges",
      ".debug_rnglists",
      ".debug_loc",
      ".debug_loclists",
    ]) {
      this.sec[n] = elf.sectionData(n);
    }
    try {
      this.parseInfo();
    } catch (e) {
      this.warnings.push(`debug_info: ${(e as Error).message}`);
    }
    this.addElfSymbolsFallback();
    this.functions.sort((a, b) => a.low - b.low);
    this.lines.sort((a, b) => a.address - b.address || Number(b.endSequence) - Number(a.endSequence));
  }

  static fromBytes(data: Uint8Array): DwarfInfo {
    return new DwarfInfo(new ElfFile(data));
  }

  // ------------------------------------------------------------------ lookup

  findFunction(pc: number): DFunc | undefined {
    // functions sorted by low; binary search the last with low <= pc
    let lo = 0;
    let hi = this.functions.length - 1;
    let best = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (this.functions[mid].low <= pc) {
        best = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    for (let i = best; i >= 0 && i > best - 8; i--) {
      const f = this.functions[i];
      if (pc >= f.low && pc < f.high) return f;
      if (f.ranges?.some((r) => pc >= r.low && pc < r.high)) return f;
    }
    return this.functions.find((f) => f.ranges?.some((r) => pc >= r.low && pc < r.high));
  }

  functionByName(name: string): DFunc | undefined {
    return this.functions.find((f) => f.name === name);
  }

  /** Global/static variable by name. Prefers externally visible definitions. */
  global(name: string, preferCu?: string): DVar | undefined {
    const list = this.globals.get(name);
    if (!list || !list.length) return undefined;
    if (preferCu) {
      const inCu = list.find((v) => v.cu === preferCu && v.address !== undefined);
      if (inCu) return inCu;
    }
    return list.find((v) => v.external && v.address !== undefined) ?? list.find((v) => v.address !== undefined) ?? list[0];
  }

  typeByName(name: string): DType | undefined {
    return this.namedTypes.get(name);
  }

  /** Source line for an address (the row with the greatest address <= pc in the same sequence). */
  lineForAddress(pc: number): LineRow | undefined {
    const rows = this.lines;
    let lo = 0;
    let hi = rows.length - 1;
    let best = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (rows[mid].address <= pc) {
        best = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    // Rows are sorted so that, at equal addresses, end_sequence markers come first.
    // Landing on a marker therefore means pc is past the end of a sequence.
    if (best < 0 || rows[best].endSequence) return undefined;
    return rows[best];
  }

  /** Statement rows for a source line; if the line has no code, the next line with code (max 50 lines down). */
  addressesForLine(file: string, line: number): { line: number; addresses: number[] } | undefined {
    this.buildLineIndex();
    const target = matchFile(file, this.files);
    if (!target) return undefined;
    let bestLine = Infinity;
    for (const r of this.sortedStmt) {
      if (r.file !== target) continue;
      if (r.line >= line && r.line < bestLine) bestLine = r.line;
    }
    if (bestLine === Infinity || bestLine - line > 50) return undefined;
    const addrs = new Set<number>();
    for (const r of this.sortedStmt) if (r.file === target && r.line === bestLine) addrs.add(r.address);
    // Only keep the first address of each contiguous block (avoid duplicate BPs for one statement).
    const sorted = [...addrs].sort((a, b) => a - b);
    const result: number[] = [];
    for (const a of sorted) {
      const prevLine = this.lineForAddress(a - 1);
      const f = this.findFunction(a);
      if (result.length && prevLine && prevLine.file === target && prevLine.line === bestLine && this.findFunction(a - 1) === f) continue;
      result.push(a);
    }
    return { line: bestLine, addresses: result };
  }

  /** Resolve a user-supplied path to the path stored in the debug info, if any. */
  resolveSourceFile(file: string): string | undefined {
    return matchFile(file, this.files);
  }

  private buildLineIndex() {
    if (this.lineIndexBuilt) return;
    this.sortedStmt = this.lines.filter((r) => !r.endSequence && r.isStmt && r.line > 0);
    this.lineIndexBuilt = true;
  }

  /** Locals and parameters visible at pc. */
  scopeAt(pc: number): { func?: DFunc; vars: DVar[] } {
    const func = this.findFunction(pc);
    if (!func) return { vars: [] };
    const vars = [
      ...func.params,
      ...func.locals.filter((v) => !v.scope || v.scope.some((r) => pc >= r.low && pc < r.high)),
    ];
    return { func, vars };
  }

  // -------------------------------------------------------------- location

  evalLocation(v: DVar, ctx: LocContext): LocResult {
    if (v.constValue !== undefined) return { kind: "value", value: v.constValue };
    if (v.address !== undefined) return { kind: "memory", address: v.address };
    let expr = v.location;
    if (!expr && v.locList) {
      expr = v.locList.find((e) => ctx.pc >= e.low && ctx.pc < e.high)?.expr;
      if (!expr) return { kind: "unsupported", reason: "optimized out" };
    }
    if (!expr) return { kind: "unsupported", reason: "no location" };
    return evalExpr(expr, ctx, this.le);
  }

  frameBaseFor(func: DFunc, ctx: LocContext): number | undefined {
    if (!func.frameBase) return undefined;
    const r = evalExpr(func.frameBase, ctx, this.le);
    if (r.kind === "register") return ctx.readReg?.(r.reg);
    if (r.kind === "memory") return r.address;
    if (r.kind === "value") return r.value;
    return undefined;
  }

  // ---------------------------------------------------------------- parsing

  private parseInfo() {
    const info = this.sec[".debug_info"];
    const abbrevSec = this.sec[".debug_abbrev"];
    if (!info || !abbrevSec) {
      this.warnings.push("no DWARF debug info (built without -g?)");
      return;
    }
    const r = new Reader(info, this.le);
    const abbrevCache = new Map<number, Map<number, Abbrev>>();
    while (r.pos + 11 <= info.length) {
      const cuOff = r.pos;
      let unitLength = r.u32();
      if (unitLength === 0xffffffff) throw new Error("64-bit DWARF is not supported");
      const end = r.pos + unitLength;
      const version = r.u16();
      let abbrevOff: number;
      let addrSize: number;
      let unitType = 0x01;
      if (version >= 5) {
        unitType = r.u8();
        addrSize = r.u8();
        abbrevOff = r.u32();
        if (unitType === 0x02 || unitType === 0x06) r.u64(); // type signature / dwo id
        if (unitType === 0x02) r.u32(); // type offset
        if (unitType === 0x04 || unitType === 0x05) r.u64();
      } else {
        abbrevOff = r.u32();
        addrSize = r.u8();
      }
      let abbrevs = abbrevCache.get(abbrevOff);
      if (!abbrevs) {
        abbrevs = parseAbbrevs(abbrevSec, abbrevOff);
        abbrevCache.set(abbrevOff, abbrevs);
      }
      const cu: CompUnit = {
        off: cuOff,
        version,
        addrSize,
        name: "",
        compDir: "",
        lowPc: 0,
        strOffsetsBase: 8,
        addrBase: 8,
        rnglistsBase: 12,
        loclistsBase: 12,
        fileNames: [],
      };
      unitLength = 0;
      try {
        const root = this.parseDies(r, end, abbrevs, cu);
        r.pos = end;
        if (root) this.processCu(root, cu);
      } catch (e) {
        this.warnings.push(`CU @0x${cuOff.toString(16)}: ${(e as Error).message}`);
        r.pos = end;
      }
    }
  }

  private parseDies(r: Reader, end: number, abbrevs: Map<number, Abbrev>, cu: CompUnit): Die | undefined {
    let root: Die | undefined;
    const stack: Die[] = [];
    while (r.pos < end) {
      const off = r.pos;
      const code = r.uleb();
      if (code === 0) {
        stack.pop();
        continue;
      }
      const ab = abbrevs.get(code);
      if (!ab) throw new Error(`bad abbrev code ${code} at 0x${off.toString(16)}`);
      const die: Die = { off, tag: ab.tag, attrs: new Map(), children: [], cu };
      for (const a of ab.attrs) {
        const val = this.readForm(r, a.form, cu, a.implicitConst);
        die.attrs.set(a.name, val);
      }
      if (!root) {
        root = die;
        // CU-level bases are needed while reading the rest of the unit (DWARF 5 strx/addrx)
        const sob = die.attrs.get(DW_AT.str_offsets_base);
        if (sob) cu.strOffsetsBase = Number(sob.value);
        const ab2 = die.attrs.get(DW_AT.addr_base);
        if (ab2) cu.addrBase = Number(ab2.value);
        const rb = die.attrs.get(DW_AT.rnglists_base);
        if (rb) cu.rnglistsBase = Number(rb.value);
        const lb = die.attrs.get(DW_AT.loclists_base);
        if (lb) cu.loclistsBase = Number(lb.value);
        // re-resolve deferred strx values of the root itself
        for (const [k, v] of die.attrs) die.attrs.set(k, this.resolveDeferred(v, cu));
      }
      const parent = stack[stack.length - 1];
      if (parent) {
        die.parent = parent;
        parent.children.push(die);
      }
      this.dies.set(off, die);
      if (ab.hasChildren) stack.push(die);
    }
    return root;
  }

  private resolveDeferred(v: AttrVal, cu: CompUnit): AttrVal {
    if (v.form === -1) {
      // deferred strx
      return { form: DW_FORM.string, value: this.strx(Number(v.value), cu) };
    }
    if (v.form === -2) return { form: DW_FORM.addr, value: this.addrx(Number(v.value), cu) };
    return v;
  }

  private strx(index: number, cu: CompUnit): string {
    const so = this.sec[".debug_str_offsets"];
    const str = this.sec[".debug_str"];
    if (!so || !str) return "";
    const off = new Reader(so, this.le).seek(cu.strOffsetsBase + index * 4).u32();
    return cstrAt(str, off);
  }

  private addrx(index: number, cu: CompUnit): number {
    const a = this.sec[".debug_addr"];
    if (!a) return 0;
    return new Reader(a, this.le).seek(cu.addrBase + index * cu.addrSize).uN(cu.addrSize);
  }

  private readForm(r: Reader, form: number, cu: CompUnit, implicitConst?: number): AttrVal {
    const F = DW_FORM;
    switch (form) {
      case F.addr:
        return { form, value: r.uN(cu.addrSize) };
      case F.data1:
      case F.ref1:
      case F.flag:
        return { form, value: form === F.flag ? r.u8() !== 0 : refOrVal(form, r.u8(), cu) };
      case F.data2:
      case F.ref2:
        return { form, value: refOrVal(form, r.u16(), cu) };
      case F.data4:
      case F.ref4:
        return { form, value: refOrVal(form, r.u32(), cu) };
      case F.data8:
      case F.ref8:
        return { form, value: refOrVal(form, r.u64n(), cu) };
      case F.ref_sig8:
        return { form, value: r.u64() };
      case F.data16:
        return { form, value: r.bytes(16) };
      case F.sdata:
        return { form, value: r.sleb() };
      case F.udata:
        return { form, value: r.uleb() };
      case F.ref_udata:
        return { form, value: cu.off + r.uleb() };
      case F.string:
        return { form, value: r.cstr() };
      case F.strp:
        return { form, value: cstrAt(this.sec[".debug_str"] ?? new Uint8Array(), r.u32()) };
      case F.line_strp:
        return { form, value: cstrAt(this.sec[".debug_line_str"] ?? new Uint8Array(), r.u32()) };
      case F.strp_sup:
        r.u32();
        return { form, value: "" };
      case F.strx:
      case F.strx1:
      case F.strx2:
      case F.strx3:
      case F.strx4: {
        const idx = form === F.strx ? r.uleb() : r.uN(form - F.strx1 + 1);
        // str_offsets_base may not be known yet for the CU DIE itself: defer
        if (!this.sec[".debug_str_offsets"]) return { form: F.string, value: "" };
        return { form: -1, value: idx };
      }
      case F.addrx:
      case F.addrx1:
      case F.addrx2:
      case F.addrx3:
      case F.addrx4: {
        const idx = form === F.addrx ? r.uleb() : r.uN(form - F.addrx1 + 1);
        return { form: -2, value: idx };
      }
      case F.ref_addr:
        return { form, value: cu.version <= 2 ? r.uN(cu.addrSize) : r.u32() };
      case F.ref_sup4:
        return { form, value: r.u32() };
      case F.ref_sup8:
        return { form, value: r.u64n() };
      case F.sec_offset:
        return { form, value: r.u32() };
      case F.exprloc:
      case F.block:
        return { form, value: r.bytes(r.uleb()) };
      case F.block1:
        return { form, value: r.bytes(r.u8()) };
      case F.block2:
        return { form, value: r.bytes(r.u16()) };
      case F.block4:
        return { form, value: r.bytes(r.u32()) };
      case F.flag_present:
        return { form, value: true };
      case F.implicit_const:
        return { form, value: implicitConst ?? 0 };
      case F.loclistx:
      case F.rnglistx:
        return { form, value: r.uleb() };
      case F.indirect:
        return this.readForm(r, r.uleb(), cu);
      default:
        throw new Error(`unsupported DW_FORM 0x${form.toString(16)}`);
    }
  }

  private attr(die: Die, at: number): AttrVal | undefined {
    const v = die.attrs.get(at);
    if (v) return this.resolveDeferred(v, die.cu);
    return undefined;
  }

  /** Attribute lookup following DW_AT_specification / DW_AT_abstract_origin. */
  private attrDeep(die: Die, at: number, depth = 0): AttrVal | undefined {
    const v = this.attr(die, at);
    if (v || depth > 4) return v;
    for (const link of [DW_AT.specification, DW_AT.abstract_origin]) {
      const ref = die.attrs.get(link);
      if (ref) {
        const target = this.dies.get(Number(ref.value));
        if (target) {
          const t = this.attrDeep(target, at, depth + 1);
          if (t) return t;
        }
      }
    }
    return undefined;
  }

  private str(die: Die, at: number): string | undefined {
    const v = this.attrDeep(die, at);
    return typeof v?.value === "string" ? v.value : undefined;
  }

  private num(die: Die, at: number): number | undefined {
    const v = this.attrDeep(die, at);
    if (v === undefined) return undefined;
    if (typeof v.value === "number") return v.value;
    if (typeof v.value === "bigint") return Number(v.value);
    if (typeof v.value === "boolean") return v.value ? 1 : 0;
    return undefined;
  }

  private processCu(root: Die, cu: CompUnit) {
    if (root.tag !== DW_TAG.compile_unit && root.tag !== DW_TAG.partial_unit && root.tag !== DW_TAG.skeleton_unit) return;
    cu.name = this.str(root, DW_AT.name) ?? "";
    cu.compDir = this.str(root, DW_AT.comp_dir) ?? "";
    cu.lowPc = this.num(root, DW_AT.low_pc) ?? 0;
    this.units.push(cu);
    const stmt = this.num(root, DW_AT.stmt_list);
    if (stmt !== undefined && this.sec[".debug_line"]) {
      try {
        cu.fileNames = this.parseLineProgram(stmt, cu);
      } catch (e) {
        this.warnings.push(`line program @0x${stmt.toString(16)}: ${(e as Error).message}`);
      }
      this.stmtListByCu.set(cu, stmt);
    }
    this.walk(root, cu, undefined);
  }

  private walk(die: Die, cu: CompUnit, func: DFunc | undefined, scope?: { low: number; high: number }[]) {
    for (const child of die.children) {
      switch (child.tag) {
        case DW_TAG.subprogram: {
          const f = this.makeFunction(child, cu);
          if (f) {
            this.functions.push(f);
            this.walk(child, cu, f, undefined);
          } else {
            // declaration or inlined-only: statics inside may still have addresses
            this.walk(child, cu, undefined, undefined);
          }
          break;
        }
        case DW_TAG.lexical_block: {
          const r = this.pcRanges(child);
          this.walk(child, cu, func, r.length ? r : scope);
          break;
        }
        case DW_TAG.inlined_subroutine:
          // locals of inlined code are not shown individually (keeps the model simple)
          break;
        case DW_TAG.variable:
        case DW_TAG.formal_parameter: {
          const v = this.makeVar(child, cu, child.tag === DW_TAG.formal_parameter);
          if (!v) break;
          if (func && v.address === undefined) {
            v.scope = scope;
            (v.isParam ? func.params : func.locals).push(v);
          } else if (func && v.address !== undefined) {
            // function-scope static: visible as local and as "func::name" global
            func.locals.push(v);
            this.addGlobal(`${func.name}::${v.name}`, v);
          } else if (!func && child.tag === DW_TAG.variable) {
            this.addGlobal(v.name, v);
          }
          break;
        }
        case DW_TAG.namespace:
          this.walk(child, cu, func, scope);
          break;
        case DW_TAG.typedef:
        case DW_TAG.structure_type:
        case DW_TAG.union_type:
        case DW_TAG.enumeration_type:
        case DW_TAG.base_type:
        case DW_TAG.class_type: {
          const name = this.str(child, DW_AT.name);
          if (name && !this.attr(child, DW_AT.declaration)) {
            const key = child.tag === DW_TAG.structure_type ? `struct ${name}` : child.tag === DW_TAG.union_type ? `union ${name}` : child.tag === DW_TAG.enumeration_type ? `enum ${name}` : name;
            if (!this.namedTypes.has(key)) this.namedTypes.set(key, this.typeAt(child.off));
          }
          break;
        }
        default:
          break;
      }
    }
  }

  private addGlobal(name: string, v: DVar) {
    let l = this.globals.get(name);
    if (!l) this.globals.set(name, (l = []));
    // A definition (with address) replaces a pure declaration of the same variable.
    if (v.address !== undefined) {
      const idx = l.findIndex((x) => x.address === undefined);
      if (idx >= 0) l.splice(idx, 1);
    } else if (l.some((x) => x.address !== undefined)) return;
    l.push(v);
  }

  private makeFunction(die: Die, cu: CompUnit): DFunc | undefined {
    if (this.attr(die, DW_AT.declaration)) return undefined;
    const ranges = this.pcRanges(die);
    if (!ranges.length) return undefined;
    const low = Math.min(...ranges.map((r) => r.low));
    const high = Math.max(...ranges.map((r) => r.high));
    const fb = this.attr(die, DW_AT.frame_base);
    return {
      name: this.str(die, DW_AT.name) ?? this.str(die, DW_AT.linkage_name) ?? `fn_0x${low.toString(16)}`,
      low,
      high,
      ranges: ranges.length > 1 ? ranges : undefined,
      frameBase: fb?.value instanceof Uint8Array ? fb.value : undefined,
      params: [],
      locals: [],
      declFile: this.fileName(cu, this.num(die, DW_AT.decl_file)),
      declLine: this.num(die, DW_AT.decl_line),
      cu: cu.name,
    };
  }

  private makeVar(die: Die, cu: CompUnit, isParam: boolean): DVar | undefined {
    const name = this.str(die, DW_AT.name);
    if (!name) return undefined;
    const typeRef = this.attrDeep(die, DW_AT.type);
    const type = typeRef ? this.typeAt(Number(typeRef.value)) : this.voidType();
    const v: DVar = {
      name,
      type,
      external: !!this.attrDeep(die, DW_AT.external)?.value,
      declFile: this.fileName(cu, this.num(die, DW_AT.decl_file)),
      declLine: this.num(die, DW_AT.decl_line),
      isParam,
      cu: cu.name,
    };
    const loc = this.attr(die, DW_AT.location);
    if (loc) {
      if (loc.value instanceof Uint8Array) {
        v.location = loc.value;
        const a = staticAddress(loc.value, this.le, (i) => this.addrx(i, cu));
        if (a !== undefined) v.address = a;
      } else if (typeof loc.value === "number") {
        v.locList = this.readLocList(loc.value, cu, loc.form === DW_FORM.loclistx);
      }
    } else {
      const cv = this.attr(die, DW_AT.const_value);
      if (cv && typeof cv.value === "number") v.constValue = cv.value;
      else if (this.attr(die, DW_AT.declaration) && !isParam) {
        // extern declaration: keep so a later definition can be matched by name
      } else if (!isParam && !this.attr(die, DW_AT.declaration)) {
        // no location: optimized out
      }
    }
    return v;
  }

  private fileName(cu: CompUnit, idx: number | undefined): string | undefined {
    if (idx === undefined) return undefined;
    return cu.fileNames[idx];
  }

  private pcRanges(die: Die): { low: number; high: number }[] {
    const lowV = this.attr(die, DW_AT.low_pc);
    const highV = this.attr(die, DW_AT.high_pc);
    if (lowV && highV) {
      const low = Number(lowV.value);
      const high = highV.form === DW_FORM.addr || highV.form === -2 ? Number(highV.value) : low + Number(highV.value);
      return high > low ? [{ low, high }] : [];
    }
    const rv = this.attr(die, DW_AT.ranges);
    if (rv && typeof rv.value === "number") {
      return this.readRanges(rv.value, die.cu, rv.form === DW_FORM.rnglistx, lowV ? Number(lowV.value) : die.cu.lowPc);
    }
    return [];
  }

  private readRanges(off: number, cu: CompUnit, isIndex: boolean, base: number): { low: number; high: number }[] {
    const out: { low: number; high: number }[] = [];
    if (cu.version >= 5) {
      const sec = this.sec[".debug_rnglists"];
      if (!sec) return out;
      const r = new Reader(sec, this.le);
      if (isIndex) off = cu.rnglistsBase + r.seek(cu.rnglistsBase + off * 4).u32();
      r.seek(off);
      let b = cu.lowPc;
      for (let guard = 0; guard < 10000; guard++) {
        const kind = r.u8();
        if (kind === 0) break; // end_of_list
        if (kind === 1) b = this.addrx(r.uleb(), cu); // base_addressx
        else if (kind === 2) out.push({ low: this.addrx(r.uleb(), cu), high: this.addrx(r.uleb(), cu) }); // startx_endx
        else if (kind === 3) {
          const s = this.addrx(r.uleb(), cu);
          out.push({ low: s, high: s + r.uleb() });
        } else if (kind === 4) {
          const s = r.uleb();
          const e = r.uleb();
          out.push({ low: b + s, high: b + e });
        } else if (kind === 5) b = r.uN(cu.addrSize);
        else if (kind === 6) out.push({ low: r.uN(cu.addrSize), high: r.uN(cu.addrSize) });
        else if (kind === 7) {
          const s = r.uN(cu.addrSize);
          out.push({ low: s, high: s + r.uleb() });
        } else break;
      }
      return out.filter((x) => x.high > x.low);
    }
    const sec = this.sec[".debug_ranges"];
    if (!sec) return out;
    const r = new Reader(sec, this.le).seek(off);
    const max = cu.addrSize === 4 ? 0xffffffff : Number.MAX_SAFE_INTEGER;
    let b = base;
    while (r.pos + 2 * cu.addrSize <= sec.length) {
      const s = r.uN(cu.addrSize);
      const e = r.uN(cu.addrSize);
      if (s === 0 && e === 0) break;
      if (s === max) {
        b = e;
        continue;
      }
      if (e > s) out.push({ low: b + s, high: b + e });
    }
    return out;
  }

  private readLocList(off: number, cu: CompUnit, isIndex: boolean): { low: number; high: number; expr: Uint8Array }[] {
    const out: { low: number; high: number; expr: Uint8Array }[] = [];
    if (cu.version >= 5) {
      const sec = this.sec[".debug_loclists"];
      if (!sec) return out;
      const r = new Reader(sec, this.le);
      if (isIndex) off = cu.loclistsBase + r.seek(cu.loclistsBase + off * 4).u32();
      r.seek(off);
      let b = cu.lowPc;
      for (let guard = 0; guard < 10000; guard++) {
        const kind = r.u8();
        if (kind === 0) break;
        let low = 0;
        let high = 0;
        if (kind === 1) {
          b = this.addrx(r.uleb(), cu);
          continue;
        } else if (kind === 2) {
          low = this.addrx(r.uleb(), cu);
          high = this.addrx(r.uleb(), cu);
        } else if (kind === 3) {
          low = this.addrx(r.uleb(), cu);
          high = low + r.uleb();
        } else if (kind === 4) {
          low = b + r.uleb();
          high = b + r.uleb();
        } else if (kind === 5) {
          // default_location
          const expr = r.bytes(r.uleb());
          out.push({ low: 0, high: 0xffffffff, expr });
          continue;
        } else if (kind === 6) {
          b = r.uN(cu.addrSize);
          continue;
        } else if (kind === 7) {
          low = r.uN(cu.addrSize);
          high = r.uN(cu.addrSize);
        } else if (kind === 8) {
          low = r.uN(cu.addrSize);
          high = low + r.uleb();
        } else break;
        out.push({ low, high, expr: r.bytes(r.uleb()) });
      }
      return out;
    }
    const sec = this.sec[".debug_loc"];
    if (!sec) return out;
    const r = new Reader(sec, this.le).seek(off);
    const max = cu.addrSize === 4 ? 0xffffffff : Number.MAX_SAFE_INTEGER;
    let b = cu.lowPc;
    while (r.pos + 2 * cu.addrSize <= sec.length) {
      const s = r.uN(cu.addrSize);
      const e = r.uN(cu.addrSize);
      if (s === 0 && e === 0) break;
      if (s === max) {
        b = e;
        continue;
      }
      const len = r.u16();
      out.push({ low: b + s, high: b + e, expr: r.bytes(len) });
    }
    return out;
  }

  // ------------------------------------------------------------------ types

  private voidType(): DType {
    let t = this.types.get(-1);
    if (!t) {
      t = { id: -1, kind: "void", name: "void", size: 0 };
      this.types.set(-1, t);
    }
    return t;
  }

  typeAt(off: number): DType {
    const cached = this.types.get(off);
    if (cached) return cached;
    const die = this.dies.get(off);
    if (!die) return this.voidType();
    const t: DType = { id: off, kind: "unknown", size: 0 };
    this.types.set(off, t);
    const name = this.str(die, DW_AT.name);
    if (name) t.name = name;
    const size = this.num(die, DW_AT.byte_size);
    const targetRef = this.attr(die, DW_AT.type);
    const target = () => (targetRef ? this.typeAt(Number(targetRef.value)) : this.voidType());
    switch (die.tag) {
      case DW_TAG.base_type:
        t.kind = "base";
        t.size = size ?? 0;
        t.encoding = this.num(die, DW_AT.encoding);
        break;
      case DW_TAG.unspecified_type:
        t.kind = "void";
        break;
      case DW_TAG.pointer_type:
      case DW_TAG.reference_type:
        t.kind = "pointer";
        t.size = size ?? die.cu.addrSize;
        t.target = target();
        break;
      case DW_TAG.typedef:
        t.kind = "typedef";
        t.target = target();
        t.size = t.target.size;
        break;
      case DW_TAG.const_type:
      case DW_TAG.volatile_type:
      case DW_TAG.restrict_type:
      case DW_TAG.atomic_type:
        t.kind =
          die.tag === DW_TAG.const_type ? "const" : die.tag === DW_TAG.volatile_type ? "volatile" : die.tag === DW_TAG.restrict_type ? "restrict" : "atomic";
        t.target = target();
        t.size = t.target.size;
        break;
      case DW_TAG.structure_type:
      case DW_TAG.class_type:
      case DW_TAG.union_type:
        t.kind = die.tag === DW_TAG.union_type ? "union" : "struct";
        t.size = size ?? 0;
        t.members = [];
        for (const m of die.children) {
          if (m.tag !== DW_TAG.member) continue;
          const mt = this.attr(m, DW_AT.type);
          const member: DMember = {
            name: this.str(m, DW_AT.name) ?? "",
            type: mt ? this.typeAt(Number(mt.value)) : this.voidType(),
            offset: 0,
          };
          const loc = this.attr(m, DW_AT.data_member_location);
          if (loc) {
            if (typeof loc.value === "number") member.offset = loc.value;
            else if (loc.value instanceof Uint8Array) {
              // DW_OP_plus_uconst <n> (DWARF 2/3 style)
              const lr = new Reader(loc.value, this.le);
              if (lr.u8() === DW_OP.plus_uconst) member.offset = lr.uleb();
            }
          }
          const bitSize = this.num(m, DW_AT.bit_size);
          if (bitSize !== undefined) {
            member.bitSize = bitSize;
            const dbo = this.num(m, DW_AT.data_bit_offset);
            if (dbo !== undefined) {
              // DWARF 4+: bit offset from the start of the containing struct
              const unit = (member.type.size || 4) * 8;
              const storageStart = Math.floor(dbo / unit) * (unit / 8);
              member.offset = storageStart;
              member.bitOffset = dbo - storageStart * 8;
            } else {
              // DWARF 2/3: DW_AT_bit_offset counts from the MSB of the storage unit
              const bo = this.num(m, DW_AT.bit_offset) ?? 0;
              const storageBytes = this.num(m, DW_AT.byte_size) ?? (member.type.size || 4);
              member.bitOffset = storageBytes * 8 - bo - bitSize;
            }
          }
          t.members.push(member);
        }
        break;
      case DW_TAG.enumeration_type:
        t.kind = "enum";
        t.size = size ?? 4;
        t.target = targetRef ? target() : undefined;
        t.enumerators = die.children
          .filter((c) => c.tag === DW_TAG.enumerator)
          .map((c) => ({ name: this.str(c, DW_AT.name) ?? "?", value: this.num(c, DW_AT.const_value) ?? 0 }));
        break;
      case DW_TAG.array_type: {
        const subs = die.children.filter((c) => c.tag === DW_TAG.subrange_type || c.tag === 0x04 /* enumeration as index */);
        const elem = target();
        const counts = subs.map((s) => {
          const c = this.num(s, DW_AT.count);
          if (c !== undefined) return c;
          const ub = this.attr(s, DW_AT.upper_bound);
          if (ub && typeof ub.value === "number") {
            const lb = this.num(s, DW_AT.lower_bound) ?? 0;
            return ub.value - lb + 1;
          }
          return -1;
        });
        if (!counts.length) counts.push(-1);
        // build nested arrays from the innermost dimension outwards
        let inner: DType = elem;
        for (let i = counts.length - 1; i >= 1; i--) {
          const n = counts[i];
          inner = { id: off * 16 + i, kind: "array", size: n > 0 ? n * inner.size : 0, target: inner, count: n };
        }
        t.kind = "array";
        t.target = inner;
        t.count = counts[0];
        t.size = size ?? (counts[0] > 0 ? counts[0] * inner.size : 0);
        break;
      }
      case DW_TAG.subroutine_type:
        t.kind = "function";
        t.size = 0;
        t.target = targetRef ? target() : undefined;
        break;
      default:
        t.kind = "unknown";
        t.size = size ?? 0;
    }
    return t;
  }

  // ------------------------------------------------------------------ lines

  private parseLineProgram(offset: number, cu: CompUnit): string[] {
    const sec = this.sec[".debug_line"]!;
    const r = new Reader(sec, this.le).seek(offset);
    const unitLength = r.u32();
    if (unitLength === 0xffffffff) throw new Error("64-bit DWARF line tables not supported");
    const end = r.pos + unitLength;
    const version = r.u16();
    let addrSize = cu.addrSize;
    if (version >= 5) {
      addrSize = r.u8();
      r.u8(); // segment selector size
    }
    const headerLength = r.u32();
    const progStart = r.pos + headerLength;
    const minInst = r.u8();
    if (version >= 4) r.u8(); // max ops per instruction
    const defaultIsStmt = r.u8() !== 0;
    const lineBase = r.i8();
    const lineRange = r.u8();
    const opcodeBase = r.u8();
    const stdLens: number[] = [0];
    for (let i = 1; i < opcodeBase; i++) stdLens.push(r.u8());

    const dirs: string[] = [];
    const files: string[] = [];
    if (version >= 5) {
      const readEntries = (): Record<number, AttrVal>[] => {
        const fmtCount = r.u8();
        const fmt: [number, number][] = [];
        for (let i = 0; i < fmtCount; i++) fmt.push([r.uleb(), r.uleb()]);
        const count = r.uleb();
        const entries: Record<number, AttrVal>[] = [];
        for (let i = 0; i < count; i++) {
          const e: Record<number, AttrVal> = {};
          for (const [ct, form] of fmt) e[ct] = this.resolveDeferred(this.readForm(r, form, cu), cu);
          entries.push(e);
        }
        return entries;
      };
      for (const d of readEntries()) dirs.push(String(d[1]?.value ?? ""));
      for (const f of readEntries()) {
        const name = String(f[1]?.value ?? "");
        const di = Number(f[2]?.value ?? 0);
        files.push(joinPath(joinPath(cu.compDir, dirs[di] ?? ""), name));
      }
    } else {
      dirs.push(cu.compDir);
      for (;;) {
        const d = r.cstr();
        if (!d) break;
        dirs.push(joinPath(cu.compDir, d));
      }
      files.push(cu.name ? joinPath(cu.compDir, cu.name) : ""); // index 0 (DWARF<5 starts at 1)
      for (;;) {
        const f = r.cstr();
        if (!f) break;
        const di = r.uleb();
        r.uleb();
        r.uleb();
        files.push(joinPath(dirs[di] ?? cu.compDir, f));
      }
    }
    for (const f of files) if (f) this.files.add(f);

    r.pos = progStart;
    let address = 0;
    let file = 1;
    let line = 1;
    let column = 0;
    let isStmt = defaultIsStmt;
    const emit = (endSeq: boolean) => {
      this.lines.push({ address, file: files[file] ?? "", line, column, isStmt, endSequence: endSeq });
    };
    const reset = () => {
      address = 0;
      file = 1;
      line = 1;
      column = 0;
      isStmt = defaultIsStmt;
    };
    while (r.pos < end) {
      const op = r.u8();
      if (op >= opcodeBase) {
        const adj = op - opcodeBase;
        address += Math.floor(adj / lineRange) * minInst;
        line += lineBase + (adj % lineRange);
        emit(false);
      } else if (op === 0) {
        const len = r.uleb();
        const next = r.pos + len;
        const ext = r.u8();
        if (ext === 1) {
          emit(true);
          reset();
        } else if (ext === 2) address = r.uN(addrSize);
        else if (ext === 3) {
          const f = r.cstr();
          const di = r.uleb();
          files.push(joinPath(dirs[di] ?? cu.compDir, f));
        }
        r.pos = next;
      } else {
        switch (op) {
          case 1: emit(false); break; // copy
          case 2: address += r.uleb() * minInst; break;
          case 3: line += r.sleb(); break;
          case 4: file = r.uleb(); break;
          case 5: column = r.uleb(); break;
          case 6: isStmt = !isStmt; break;
          case 7: break; // basic_block
          case 8: address += Math.floor((255 - opcodeBase) / lineRange) * minInst; break;
          case 9: address += r.u16(); break;
          case 10: case 11: break; // prologue_end / epilogue_begin
          case 12: r.uleb(); break; // isa
          default:
            for (let i = 0; i < stdLens[op]; i++) r.uleb();
        }
      }
    }
    return files;
  }

  // --------------------------------------------------- ELF symbol fallback

  private addElfSymbolsFallback() {
    const known = new Set(this.functions.map((f) => f.low));
    for (const s of this.elf.symbols) {
      if (s.type === STT_FUNC && s.size > 0) {
        const low = s.value & ~1;
        if (!known.has(low)) {
          this.functions.push({ name: s.name, low, high: low + s.size, params: [], locals: [], cu: "" });
          known.add(low);
        }
      } else if (s.type === STT_OBJECT && !this.globals.has(s.name)) {
        const t: DType = { id: -100 - this.globals.size, kind: "base", name: s.size === 1 ? "uint8_t" : s.size === 2 ? "uint16_t" : "uint32_t", size: s.size || 4, encoding: 0x7 };
        if (s.size > 4) {
          t.kind = "array";
          t.count = s.size;
          t.target = { id: -2, kind: "base", name: "uint8_t", size: 1, encoding: 0x8 };
        }
        this.globals.set(s.name, [{ name: s.name, type: t, address: s.value, external: true, cu: "" }]);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function refOrVal(form: number, v: number, cu: CompUnit): number {
  if (form === DW_FORM.ref1 || form === DW_FORM.ref2 || form === DW_FORM.ref4 || form === DW_FORM.ref8) return cu.off + v;
  return v;
}

function parseAbbrevs(sec: Uint8Array, off: number): Map<number, Abbrev> {
  const r = new Reader(sec).seek(off);
  const out = new Map<number, Abbrev>();
  for (;;) {
    const code = r.uleb();
    if (code === 0) break;
    const tag = r.uleb();
    const hasChildren = r.u8() !== 0;
    const attrs: AbbrevAttr[] = [];
    for (;;) {
      const name = r.uleb();
      const form = r.uleb();
      if (name === 0 && form === 0) break;
      const a: AbbrevAttr = { name, form };
      if (form === DW_FORM.implicit_const) a.implicitConst = r.sleb();
      attrs.push(a);
    }
    out.set(code, { tag, hasChildren, attrs });
  }
  return out;
}

function staticAddress(expr: Uint8Array, le: boolean, addrx: (i: number) => number): number | undefined {
  const r = new Reader(expr, le);
  const op = r.u8();
  let addr: number | undefined;
  if (op === DW_OP.addr && expr.length === 5) addr = r.u32();
  else if (op === DW_OP.addr && expr.length === 9) addr = r.u64n();
  else if (op === DW_OP.addrx) addr = addrx(r.uleb());
  else return undefined;
  // allow a trailing DW_OP_plus_uconst
  if (!r.eof) {
    const op2 = r.u8();
    if (op2 === DW_OP.plus_uconst) addr += r.uleb();
    else return undefined;
  }
  return r.eof ? addr : undefined;
}

/** Evaluate a (simple) DWARF location expression. */
export function evalExpr(expr: Uint8Array, ctx: LocContext, le = true): LocResult {
  const r = new Reader(expr, le);
  const stack: number[] = [];
  let isValue = false;
  while (!r.eof) {
    const op = r.u8();
    if (op >= DW_OP.lit0 && op <= DW_OP.lit31) stack.push(op - DW_OP.lit0);
    else if (op >= DW_OP.reg0 && op <= DW_OP.reg31) {
      if (r.eof) return { kind: "register", reg: op - DW_OP.reg0 };
      return { kind: "unsupported", reason: "composite location" };
    } else if (op >= DW_OP.breg0 && op <= DW_OP.breg31) {
      const v = ctx.readReg?.(op - DW_OP.breg0);
      if (v === undefined) return { kind: "unsupported", reason: "register not available" };
      stack.push((v + r.sleb()) >>> 0);
    } else {
      switch (op) {
        case DW_OP.addr: stack.push(r.u32()); break;
        case DW_OP.const1u: stack.push(r.u8()); break;
        case DW_OP.const1s: stack.push(r.i8()); break;
        case DW_OP.const2u: stack.push(r.u16()); break;
        case DW_OP.const2s: stack.push((r.u16() << 16) >> 16); break;
        case DW_OP.const4u: stack.push(r.u32()); break;
        case DW_OP.const4s: stack.push(r.u32() | 0); break;
        case DW_OP.constu: stack.push(r.uleb()); break;
        case DW_OP.consts: stack.push(r.sleb()); break;
        case DW_OP.dup: stack.push(stack[stack.length - 1]); break;
        case DW_OP.plus: stack.push(((stack.pop() ?? 0) + (stack.pop() ?? 0)) >>> 0); break;
        case DW_OP.minus: { const b = stack.pop() ?? 0; const a = stack.pop() ?? 0; stack.push((a - b) >>> 0); break; }
        case DW_OP.plus_uconst: stack.push(((stack.pop() ?? 0) + r.uleb()) >>> 0); break;
        case DW_OP.regx: {
          const reg = r.uleb();
          if (r.eof) return { kind: "register", reg };
          return { kind: "unsupported", reason: "composite location" };
        }
        case DW_OP.bregx: {
          const v = ctx.readReg?.(r.uleb());
          if (v === undefined) return { kind: "unsupported", reason: "register not available" };
          stack.push((v + r.sleb()) >>> 0);
          break;
        }
        case DW_OP.fbreg: {
          if (ctx.frameBase === undefined) return { kind: "unsupported", reason: "frame base unknown" };
          stack.push((ctx.frameBase + r.sleb()) >>> 0);
          break;
        }
        case DW_OP.call_frame_cfa:
          if (ctx.cfa === undefined) return { kind: "unsupported", reason: "CFA unknown" };
          stack.push(ctx.cfa);
          break;
        case DW_OP.deref: {
          const a = stack.pop() ?? 0;
          const v = ctx.readU32?.(a);
          if (v === undefined) return { kind: "unsupported", reason: "memory not readable" };
          stack.push(v);
          break;
        }
        case DW_OP.stack_value: isValue = true; break;
        case DW_OP.piece: return { kind: "unsupported", reason: "split (pieced) location" };
        case DW_OP.entry_value: return { kind: "unsupported", reason: "entry value (optimized)" };
        default:
          return { kind: "unsupported", reason: `DW_OP 0x${op.toString(16)}` };
      }
    }
  }
  if (!stack.length) return { kind: "unsupported", reason: "empty expression" };
  const top = stack[stack.length - 1];
  return isValue ? { kind: "value", value: top } : { kind: "memory", address: top };
}

/** Find the debug-info path that corresponds to a (possibly differently rooted) local path. */
export function matchFile(file: string, files: Iterable<string>): string | undefined {
  const want = normPath(file).toLowerCase();
  let best: string | undefined;
  let bestScore = 0;
  for (const f of files) {
    const have = f.toLowerCase();
    if (have === want) return f;
    // count matching trailing path segments
    const a = want.split("/");
    const b = have.split("/");
    let n = 0;
    while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n++;
    if (n > bestScore) {
      bestScore = n;
      best = f;
    }
  }
  return bestScore >= 1 ? best : undefined;
}

/** Strip typedefs and qualifiers. */
export function resolveType(t: DType): DType {
  let cur = t;
  for (let i = 0; i < 32 && cur.target && (cur.kind === "typedef" || cur.kind === "const" || cur.kind === "volatile" || cur.kind === "restrict" || cur.kind === "atomic"); i++) {
    cur = cur.target;
  }
  return cur;
}

/** C-like type name for display. */
export function typeName(t: DType, depth = 0): string {
  if (depth > 8) return "…";
  switch (t.kind) {
    case "base":
    case "typedef":
    case "void":
      return t.name ?? "?";
    case "struct":
      return t.name ? `struct ${t.name}` : "struct {…}";
    case "union":
      return t.name ? `union ${t.name}` : "union {…}";
    case "enum":
      return t.name ? `enum ${t.name}` : "enum {…}";
    case "pointer":
      return `${t.target ? typeName(t.target, depth + 1) : "void"} *`;
    case "const":
    case "volatile":
    case "restrict":
    case "atomic":
      return `${t.kind} ${t.target ? typeName(t.target, depth + 1) : "void"}`;
    case "array":
      return `${t.target ? typeName(t.target, depth + 1) : "?"}[${t.count !== undefined && t.count >= 0 ? t.count : ""}]`;
    case "function":
      return "function";
    default:
      return t.name ?? "?";
  }
}
