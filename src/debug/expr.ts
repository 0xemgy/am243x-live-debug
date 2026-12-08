/**
 * C expression evaluator over DWARF types. Produces lvalues (address + type) so results
 * can be expanded, written and sampled live. Supported:
 *   identifiers (locals of the selected frame, then globals, then "func::static"),
 *   numbers, $registers ($pc, $sp, $r0..), . -> [] unary * & - ~ !, + - * / % << >> & | ^,
 *   casts to known types incl. pointers: (uint16_t*)0x70000000, sizeof(x)
 */
import { DMember, DType, DVar, DwarfInfo, LocContext, resolveType, typeName } from "../dwarf/dwarf";
import { decodeScalar, scalarInfo } from "../dwarf/values";
import { DW_ATE } from "../dwarf/constants";

export interface EvalValue {
  type: DType;
  /** Memory lvalue (core-local address). */
  address?: number;
  /** Register lvalue (CCS register name). */
  register?: string;
  /** Constant / computed rvalue. */
  value?: number | bigint;
  member?: Pick<DMember, "bitSize" | "bitOffset">;
  /** Canonical expression text for "Add to watch" and live watch. */
  text: string;
}

export interface EvalContext {
  dwarf?: DwarfInfo;
  pc?: number;
  /** Selected frame: variables of this scope are visible. Undefined = globals only. */
  frameScope?: { vars: DVar[]; loc: LocContext };
  readMemory(address: number, length: number): Promise<Uint8Array>;
  readRegister?(name: string): Promise<bigint>;
  /** Fallback for identifiers unknown to DWARF (e.g. linker symbols). */
  symbolAddress?(name: string): Promise<number | undefined>;
}

export class EvalError extends Error {}

// ------------------------------------------------------------- built-in types

const mk = (name: string, size: number, encoding: number): DType => ({ id: -1000 - size * 10 - encoding, kind: "base", name, size, encoding });
const BUILTIN: Record<string, DType> = {
  char: mk("char", 1, DW_ATE.signed_char),
  "signed char": mk("signed char", 1, DW_ATE.signed_char),
  "unsigned char": mk("unsigned char", 1, DW_ATE.unsigned_char),
  short: mk("short", 2, DW_ATE.signed),
  "unsigned short": mk("unsigned short", 2, DW_ATE.unsigned),
  int: mk("int", 4, DW_ATE.signed),
  "unsigned int": mk("unsigned int", 4, DW_ATE.unsigned),
  unsigned: mk("unsigned int", 4, DW_ATE.unsigned),
  long: mk("long", 4, DW_ATE.signed),
  "unsigned long": mk("unsigned long", 4, DW_ATE.unsigned),
  "long long": mk("long long", 8, DW_ATE.signed),
  "unsigned long long": mk("unsigned long long", 8, DW_ATE.unsigned),
  float: mk("float", 4, DW_ATE.float),
  double: mk("double", 8, DW_ATE.float),
  int8_t: mk("int8_t", 1, DW_ATE.signed),
  uint8_t: mk("uint8_t", 1, DW_ATE.unsigned),
  int16_t: mk("int16_t", 2, DW_ATE.signed),
  uint16_t: mk("uint16_t", 2, DW_ATE.unsigned),
  int32_t: mk("int32_t", 4, DW_ATE.signed),
  uint32_t: mk("uint32_t", 4, DW_ATE.unsigned),
  int64_t: mk("int64_t", 8, DW_ATE.signed),
  uint64_t: mk("uint64_t", 8, DW_ATE.unsigned),
  bool: mk("bool", 1, DW_ATE.boolean),
  _Bool: mk("_Bool", 1, DW_ATE.boolean),
};
export const U32 = BUILTIN.uint32_t;
const I32 = BUILTIN.int32_t;
const I64 = BUILTIN.int64_t;
const F64 = BUILTIN.double;
const VOID: DType = { id: -999, kind: "void", name: "void", size: 0 };

export function pointerTo(t: DType): DType {
  return { id: -5000 - t.id, kind: "pointer", size: 4, target: t };
}

// ------------------------------------------------------------------ lexer

type Tok = { k: "num" | "id" | "op" | "reg" | "eof"; v: string };

function lex(src: string): Tok[] {
  const out: Tok[] = [];
  const re = /\s*(?:(0[xX][0-9a-fA-F]+[uUlL]*|0[bB][01]+|\d+\.\d*(?:[eE][+-]?\d+)?[fF]?|\d+(?:[eE][+-]?\d+)[fF]?|\d+[uUlL]*)|(\$\w+)|([A-Za-z_]\w*(?:::[A-Za-z_]\w*)*)|(->|<<|>>|&&|\|\||==|!=|<=|>=|[-+*/%&|^~!()[\].,<>?:]))/y;
  let m: RegExpExecArray | null;
  let pos = 0;
  while (pos < src.length) {
    re.lastIndex = pos;
    m = re.exec(src);
    if (!m) {
      if (/^\s*$/.test(src.slice(pos))) break;
      throw new EvalError(`unexpected character '${src.slice(pos).trim()[0]}'`);
    }
    pos = re.lastIndex;
    if (m[1]) out.push({ k: "num", v: m[1] });
    else if (m[2]) out.push({ k: "reg", v: m[2] });
    else if (m[3]) out.push({ k: "id", v: m[3] });
    else if (m[4]) out.push({ k: "op", v: m[4] });
  }
  out.push({ k: "eof", v: "" });
  return out;
}

// ----------------------------------------------------------------- parser

export async function evaluateExpression(src: string, ctx: EvalContext): Promise<EvalValue> {
  const toks = lex(src);
  let i = 0;
  const peek = (o = 0) => toks[i + o];
  const isOp = (v: string, o = 0) => peek(o).k === "op" && peek(o).v === v;
  const expectOp = (v: string) => {
    if (!isOp(v)) throw new EvalError(`expected '${v}'`);
    i++;
  };

  const loadScalar = async (v: EvalValue): Promise<number | bigint> => {
    if (v.value !== undefined) return v.value;
    const t = resolveType(v.type);
    if (t.kind === "array" || t.kind === "function") {
      if (v.address === undefined) throw new EvalError("array has no address");
      return v.address;
    }
    const s = scalarInfo(v.type);
    if (!s) throw new EvalError(`'${v.text}' is not a scalar (${typeName(v.type)})`);
    if (v.register !== undefined) {
      if (!ctx.readRegister) throw new EvalError("registers not available");
      return ctx.readRegister(v.register);
    }
    if (v.address === undefined) throw new EvalError(`'${v.text}' has no address`);
    const bytes = await ctx.readMemory(v.address, s.size);
    const r = decodeScalar(bytes, 0, v.type, v.member);
    if (r === undefined) throw new EvalError("cannot decode value");
    return r;
  };

  /** Try to parse a type name at the current position (for casts / sizeof). */
  const tryType = (): DType | undefined => {
    const save = i;
    const words: string[] = [];
    let structKw: string | undefined;
    while (peek().k === "id") {
      const w = peek().v;
      if (w === "const" || w === "volatile") {
        i++;
        continue;
      }
      if (w === "struct" || w === "union" || w === "enum") {
        structKw = w;
        i++;
        continue;
      }
      words.push(w);
      i++;
    }
    if (!words.length) {
      i = save;
      return undefined;
    }
    const name = (structKw ? structKw + " " : "") + words.join(" ");
    let t = BUILTIN[name] ?? ctx.dwarf?.typeByName(name) ?? (structKw ? undefined : ctx.dwarf?.typeByName(`struct ${name}`));
    if (name === "void") t = VOID;
    if (!t) {
      i = save;
      return undefined;
    }
    while (isOp("*")) {
      i++;
      t = pointerTo(t);
    }
    return t;
  };

  const lookupIdent = async (name: string): Promise<EvalValue> => {
    const scope = ctx.frameScope;
    if (scope) {
      const v = [...scope.vars].reverse().find((x) => x.name === name);
      if (v && ctx.dwarf) {
        const loc = ctx.dwarf.evalLocation(v, scope.loc);
        if (loc.kind === "memory") return { type: v.type, address: loc.address, text: name };
        if (loc.kind === "register") return { type: v.type, register: dwarfRegName(loc.reg), text: name };
        if (loc.kind === "value") return { type: v.type, value: loc.value, text: name };
        throw new EvalError(`${name}: ${loc.reason}`);
      }
    }
    const g = ctx.dwarf?.global(name);
    if (g) {
      if (g.address !== undefined) return { type: g.type, address: g.address, text: name };
      if (g.constValue !== undefined) return { type: g.type, value: g.constValue, text: name };
    }
    const f = ctx.dwarf?.functionByName(name);
    if (f) return { type: { id: -3, kind: "function", name, size: 0 }, address: f.low, text: name };
    const en = findEnumerator(ctx.dwarf, name);
    if (en) return en;
    const sym = await ctx.symbolAddress?.(name);
    if (sym !== undefined) return { type: U32, address: sym, text: name };
    throw new EvalError(`identifier '${name}' not found`);
  };

  const primary = async (): Promise<EvalValue> => {
    const t = peek();
    if (t.k === "num") {
      i++;
      const s = t.v.replace(/[uUlL]+$/, "");
      if (/^0[xXbB]/.test(s) || /^\d+$/.test(s)) {
        const n = BigInt(s);
        return { type: n > 0xffffffffn ? I64 : n > 0x7fffffffn ? U32 : I32, value: n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : n, text: t.v };
      }
      return { type: F64, value: Number(s.replace(/[fF]$/, "")), text: t.v };
    }
    if (t.k === "reg") {
      i++;
      const name = regAlias(t.v.slice(1));
      return { type: U32, register: name, text: t.v };
    }
    if (t.k === "id") {
      i++;
      return lookupIdent(t.v);
    }
    if (isOp("(")) {
      i++;
      const v = await expr();
      expectOp(")");
      return { ...v, text: `(${v.text})` };
    }
    throw new EvalError(t.k === "eof" ? "unexpected end of expression" : `unexpected '${t.v}'`);
  };

  const postfix = async (): Promise<EvalValue> => {
    let v = await primary();
    for (;;) {
      if (isOp(".") || isOp("->")) {
        const arrow = peek().v === "->";
        i++;
        const name = peek();
        if (name.k !== "id") throw new EvalError("expected member name");
        i++;
        if (arrow) v = await deref(v);
        v = member(v, name.v, arrow);
      } else if (isOp("[")) {
        i++;
        const idx = Number(await loadScalar(await expr()));
        expectOp("]");
        v = await index(v, idx);
      } else break;
    }
    return v;
  };

  const deref = async (v: EvalValue): Promise<EvalValue> => {
    const t = resolveType(v.type);
    if (t.kind === "pointer") {
      const p = Number(await loadScalar(v));
      const target = t.target ?? VOID;
      return { type: resolveType(target).kind === "void" ? BUILTIN.uint8_t : target, address: p >>> 0, text: `*${v.text}` };
    }
    if (t.kind === "array" && v.address !== undefined) return { type: t.target!, address: v.address, text: `*${v.text}` };
    if (scalarInfo(v.type)) return { type: U32, address: Number(await loadScalar(v)) >>> 0, text: `*${v.text}` };
    throw new EvalError(`cannot dereference ${typeName(v.type)}`);
  };

  const member = (v: EvalValue, name: string, arrow: boolean): EvalValue => {
    const t = resolveType(v.type);
    if (t.kind !== "struct" && t.kind !== "union") throw new EvalError(`'${v.text}' is not a struct or union`);
    const m = findMember(t, name);
    if (!m) throw new EvalError(`no member '${name}' in ${typeName(v.type)}`);
    if (v.address === undefined) throw new EvalError("member access needs an lvalue");
    const base = arrow ? v.text.replace(/^\*/, "") : v.text;
    return {
      type: m.member.type,
      address: v.address + m.offset,
      member: m.member.bitSize !== undefined ? m.member : undefined,
      text: arrow ? `${base}->${name}` : `${v.text}.${name}`,
    };
  };

  const index = async (v: EvalValue, idx: number): Promise<EvalValue> => {
    const t = resolveType(v.type);
    if (t.kind === "array" && v.address !== undefined) {
      const elem = t.target!;
      return { type: elem, address: v.address + idx * elem.size, text: `${v.text}[${idx}]` };
    }
    if (t.kind === "pointer") {
      const p = Number(await loadScalar(v));
      const elem = resolveType(t.target ?? VOID).kind === "void" ? BUILTIN.uint8_t : t.target!;
      return { type: elem, address: (p + idx * elem.size) >>> 0, text: `${v.text}[${idx}]` };
    }
    throw new EvalError(`'${v.text}' cannot be indexed`);
  };

  const unary = async (): Promise<EvalValue> => {
    if (isOp("*")) {
      i++;
      return deref(await unary());
    }
    if (isOp("&")) {
      i++;
      const v = await unary();
      if (v.address === undefined) throw new EvalError(`cannot take the address of '${v.text}'`);
      return { type: pointerTo(v.type), value: v.address, text: `&${v.text}` };
    }
    if (isOp("-") || isOp("~") || isOp("!") || isOp("+")) {
      const op = peek().v;
      i++;
      const v = await unary();
      const n = await loadScalar(v);
      return arith(op === "+" ? "+u" : op + "u", n, 0, v.type, v.type, `${op}${v.text}`);
    }
    if (peek().k === "id" && peek().v === "sizeof") {
      i++;
      expectOp("(");
      const t = tryType();
      let size: number;
      if (t) size = t.size;
      else size = (await expr()).type.size;
      expectOp(")");
      return { type: U32, value: size, text: `sizeof(...)` };
    }
    if (isOp("(")) {
      const save = i;
      i++;
      const t = tryType();
      if (t && isOp(")")) {
        i++;
        const v = await unary();
        return cast(v, t);
      }
      i = save;
    }
    return postfix();
  };

  const cast = async (v: EvalValue, t: DType): Promise<EvalValue> => {
    const rt = resolveType(t);
    const text = `(${typeName(t)})${v.text}`;
    if (rt.kind === "struct" || rt.kind === "union" || rt.kind === "array") {
      // reinterpret memory: (struct foo)*(ptr) style, or numeric address
      const addr = v.address ?? Number(await loadScalar(v));
      return { type: t, address: addr, text };
    }
    const n = await loadScalar(v);
    const s = scalarInfo(t);
    if (s?.kind === "float") return { type: t, value: Number(n), text };
    let b = typeof n === "number" ? BigInt(Math.trunc(n)) : n;
    if (s) b = s.kind === "int" || (s.kind === "char" && t.encoding === DW_ATE.signed_char) ? BigInt.asIntN(s.size * 8, b) : BigInt.asUintN(s.size * 8, b);
    return { type: t, value: b <= BigInt(Number.MAX_SAFE_INTEGER) && b >= BigInt(Number.MIN_SAFE_INTEGER) ? Number(b) : b, text };
  };

  const PREC: Record<string, number> = { "||": 1, "&&": 2, "|": 3, "^": 4, "&": 5, "==": 6, "!=": 6, "<": 7, ">": 7, "<=": 7, ">=": 7, "<<": 8, ">>": 8, "+": 9, "-": 9, "*": 10, "/": 10, "%": 10 };

  const binary = async (minPrec: number): Promise<EvalValue> => {
    let left = await unary();
    for (;;) {
      const t = peek();
      const p = t.k === "op" ? PREC[t.v] : undefined;
      if (p === undefined || p < minPrec) break;
      i++;
      const right = await binary(p + 1);
      // pointer arithmetic
      const lt = resolveType(left.type);
      if ((t.v === "+" || t.v === "-") && (lt.kind === "pointer" || lt.kind === "array")) {
        const base = Number(await loadScalar(left));
        const elem = resolveType(lt.target ?? VOID).kind === "void" ? 1 : lt.target!.size || 1;
        const off = Number(await loadScalar(right)) * elem;
        left = { type: lt.kind === "array" ? pointerTo(lt.target!) : left.type, value: (t.v === "+" ? base + off : base - off) >>> 0, text: `${left.text} ${t.v} ${right.text}` };
        continue;
      }
      left = arith(t.v, await loadScalar(left), await loadScalar(right), left.type, right.type, `${left.text} ${t.v} ${right.text}`);
    }
    return left;
  };

  const expr = async (): Promise<EvalValue> => {
    const c = await binary(1);
    if (isOp("?")) {
      i++;
      const a = await expr();
      expectOp(":");
      const b = await expr();
      return Number(await loadScalar(c)) ? a : b;
    }
    return c;
  };

  const result = await expr();
  if (peek().k !== "eof") throw new EvalError(`unexpected '${peek().v}'`);
  if (result.text !== src.trim() && !/[()]/.test(src)) result.text = src.trim();
  return result;
}

function arith(op: string, a: number | bigint, b: number | bigint, ta: DType, tb: DType, text: string): EvalValue {
  const fa = scalarInfo(ta)?.kind === "float" || (typeof a === "number" && !Number.isInteger(a));
  const fb = scalarInfo(tb)?.kind === "float" || (typeof b === "number" && !Number.isInteger(b));
  const bool = (x: boolean): EvalValue => ({ type: I32, value: x ? 1 : 0, text });
  if (fa || fb) {
    const x = Number(a);
    const y = Number(b);
    switch (op) {
      case "+": return { type: F64, value: x + y, text };
      case "-": return { type: F64, value: x - y, text };
      case "*": return { type: F64, value: x * y, text };
      case "/": return { type: F64, value: x / y, text };
      case "-u": return { type: F64, value: -x, text };
      case "+u": return { type: F64, value: x, text };
      case "!u": return bool(!x);
      case "<": return bool(x < y);
      case ">": return bool(x > y);
      case "<=": return bool(x <= y);
      case ">=": return bool(x >= y);
      case "==": return bool(x === y);
      case "!=": return bool(x !== y);
      case "&&": return bool(!!x && !!y);
      case "||": return bool(!!x || !!y);
      default: throw new EvalError(`operator ${op} not valid for floating point`);
    }
  }
  const x = BigInt(a);
  const y = BigInt(b);
  let r: bigint;
  switch (op) {
    case "+": r = x + y; break;
    case "-": r = x - y; break;
    case "*": r = x * y; break;
    case "/": if (y === 0n) throw new EvalError("division by zero"); r = x / y; break;
    case "%": if (y === 0n) throw new EvalError("division by zero"); r = x % y; break;
    case "<<": r = x << y; break;
    case ">>": r = x >> y; break;
    case "&": r = x & y; break;
    case "|": r = x | y; break;
    case "^": r = x ^ y; break;
    case "-u": r = -x; break;
    case "+u": r = x; break;
    case "~u": r = ~x; break;
    case "!u": return bool(x === 0n);
    case "<": return bool(x < y);
    case ">": return bool(x > y);
    case "<=": return bool(x <= y);
    case ">=": return bool(x >= y);
    case "==": return bool(x === y);
    case "!=": return bool(x !== y);
    case "&&": return bool(x !== 0n && y !== 0n);
    case "||": return bool(x !== 0n || y !== 0n);
    default: throw new EvalError(`unknown operator ${op}`);
  }
  const wide = (scalarInfo(ta)?.size ?? 4) > 4 || (scalarInfo(tb)?.size ?? 4) > 4;
  const unsigned = scalarInfo(ta)?.kind === "uint" || scalarInfo(ta)?.kind === "pointer" || scalarInfo(tb)?.kind === "uint";
  const type = wide ? I64 : unsigned ? U32 : I32;
  r = wide ? BigInt.asIntN(64, r) : unsigned ? BigInt.asUintN(32, r) : BigInt.asIntN(32, r);
  return { type, value: r >= BigInt(Number.MIN_SAFE_INTEGER) && r <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(r) : r, text };
}

/** Find a (possibly anonymous-nested) member. */
function findMember(t: DType, name: string): { member: DMember; offset: number } | undefined {
  for (const m of t.members ?? []) {
    if (m.name === name) return { member: m, offset: m.offset };
    if (!m.name) {
      const inner = resolveType(m.type);
      if (inner.kind === "struct" || inner.kind === "union") {
        const r = findMember(inner, name);
        if (r) return { member: r.member, offset: m.offset + r.offset };
      }
    }
  }
  return undefined;
}

function findEnumerator(d: DwarfInfo | undefined, name: string): EvalValue | undefined {
  if (!d) return undefined;
  for (const [, vars] of d.globals) {
    for (const v of vars) {
      const t = resolveType(v.type);
      const e = t.kind === "enum" ? t.enumerators?.find((x) => x.name === name) : undefined;
      if (e) return { type: t, value: e.value, text: name };
    }
  }
  return undefined;
}

/** ARM DWARF register numbers → CCS register names. */
export function dwarfRegName(n: number): string {
  if (n <= 12) return `R${n}`;
  if (n === 13) return "SP";
  if (n === 14) return "LR";
  if (n === 15) return "PC";
  if (n >= 64 && n <= 95) return `S${n - 64}`;
  if (n >= 256 && n <= 287) return `D${n - 256}`;
  return `R${n}`;
}

/** CCS/expression register name → ARM DWARF register number (CPSR → 16, not a DWARF number). */
export function dwarfRegNumber(name: string): number | undefined {
  const n = regAlias(name.replace(/^\$/, ""));
  if (n === "SP") return 13;
  if (n === "LR") return 14;
  if (n === "PC") return 15;
  if (n === "CPSR") return 16;
  let m = /^R(\d+)$/.exec(n);
  if (m && +m[1] <= 12) return +m[1];
  if ((m = /^S(\d+)$/.exec(n)) && +m[1] < 32) return 64 + +m[1];
  if ((m = /^D(\d+)$/.exec(n)) && +m[1] < 32) return 256 + +m[1];
  return undefined;
}

function regAlias(name: string): string {
  const n = name.toUpperCase();
  if (n === "FP") return "R11";
  if (n === "IP") return "R12";
  if (/^R1[3-5]$/.test(n)) return { R13: "SP", R14: "LR", R15: "PC" }[n]!;
  return n;
}
