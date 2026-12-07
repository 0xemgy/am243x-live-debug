import { DW_ATE } from "./constants";
import { DMember, DType, resolveType, typeName } from "./dwarf";

export type NumFormat = "natural" | "hex" | "dec" | "bin" | "char" | "float";

/** Scalar view of a type, or undefined for aggregates. */
export interface ScalarInfo {
  size: number;
  kind: "int" | "uint" | "float" | "bool" | "char" | "pointer" | "enum";
  type: DType;
}

export function scalarInfo(t: DType): ScalarInfo | undefined {
  const r = resolveType(t);
  switch (r.kind) {
    case "pointer":
      return { size: r.size || 4, kind: "pointer", type: r };
    case "enum":
      return { size: r.size || 4, kind: "enum", type: r };
    case "base": {
      const e = r.encoding;
      if (e === DW_ATE.float) return { size: r.size, kind: "float", type: r };
      if (e === DW_ATE.boolean) return { size: r.size, kind: "bool", type: r };
      if (e === DW_ATE.signed_char || e === DW_ATE.unsigned_char) return { size: r.size, kind: "char", type: r };
      if (e === DW_ATE.signed) return { size: r.size, kind: "int", type: r };
      return { size: r.size, kind: "uint", type: r };
    }
    default:
      return undefined;
  }
}

export function isSigned(t: DType): boolean {
  const r = resolveType(t);
  if (r.kind === "enum") return r.enumerators?.some((e) => e.value < 0) ?? false;
  return r.kind === "base" && (r.encoding === DW_ATE.signed || r.encoding === DW_ATE.signed_char);
}

/** Read an unsigned integer of `size` bytes (little-endian) as bigint. */
export function readUInt(bytes: Uint8Array, offset: number, size: number): bigint {
  let v = 0n;
  for (let i = size - 1; i >= 0; i--) v = (v << 8n) | BigInt(bytes[offset + i] ?? 0);
  return v;
}

export function writeUInt(bytes: Uint8Array, offset: number, size: number, value: bigint) {
  let v = BigInt.asUintN(size * 8, value);
  for (let i = 0; i < size; i++) {
    bytes[offset + i] = Number(v & 0xffn);
    v >>= 8n;
  }
}

/**
 * Numeric value of a scalar at `offset` in `bytes`. Bitfields are extracted when
 * `member` carries bit information. Returns a JS number (floats, ints < 2^53) or bigint.
 */
export function decodeScalar(bytes: Uint8Array, offset: number, t: DType, member?: Pick<DMember, "bitSize" | "bitOffset">): number | bigint | undefined {
  const s = scalarInfo(t);
  if (!s) return undefined;
  if (offset + s.size > bytes.length) return undefined;
  if (s.kind === "float") {
    const dv = new DataView(bytes.buffer, bytes.byteOffset + offset, s.size);
    if (s.size === 4) return dv.getFloat32(0, true);
    if (s.size === 8) return dv.getFloat64(0, true);
    return undefined;
  }
  let raw = readUInt(bytes, offset, s.size);
  if (member?.bitSize !== undefined) {
    raw = (raw >> BigInt(member.bitOffset ?? 0)) & ((1n << BigInt(member.bitSize)) - 1n);
    if (isSigned(t)) raw = BigInt.asIntN(member.bitSize, raw);
  } else if (isSigned(t)) raw = BigInt.asIntN(s.size * 8, raw);
  if (raw >= BigInt(Number.MIN_SAFE_INTEGER) && raw <= BigInt(Number.MAX_SAFE_INTEGER)) return Number(raw);
  return raw;
}

/** Encode `value` (text typed by the user) into raw bytes for type t. */
export function encodeScalar(text: string, t: DType, member?: Pick<DMember, "bitSize" | "bitOffset">, current?: Uint8Array): Uint8Array {
  const s = scalarInfo(t);
  if (!s) throw new Error(`cannot assign to ${typeName(t)}`);
  const out = new Uint8Array(s.size);
  if (current) out.set(current.subarray(0, s.size));
  const trimmed = text.trim();
  if (s.kind === "float") {
    const v = Number(trimmed);
    if (Number.isNaN(v) && trimmed.toLowerCase() !== "nan") throw new Error(`not a number: ${text}`);
    const dv = new DataView(out.buffer);
    if (s.size === 4) dv.setFloat32(0, v, true);
    else dv.setFloat64(0, v, true);
    return out;
  }
  let v: bigint;
  const en = s.kind === "enum" ? s.type.enumerators?.find((e) => e.name === trimmed) : undefined;
  if (en) v = BigInt(en.value);
  else if (/^(true|false)$/i.test(trimmed)) v = trimmed.toLowerCase() === "true" ? 1n : 0n;
  else if (/^'.'$/.test(trimmed)) v = BigInt(trimmed.charCodeAt(1));
  else v = parseIntLiteral(trimmed);
  if (member?.bitSize !== undefined) {
    const cur = readUInt(out, 0, s.size);
    const mask = ((1n << BigInt(member.bitSize)) - 1n) << BigInt(member.bitOffset ?? 0);
    const nv = (cur & ~mask) | ((BigInt.asUintN(member.bitSize, v) << BigInt(member.bitOffset ?? 0)) & mask);
    writeUInt(out, 0, s.size, nv);
  } else writeUInt(out, 0, s.size, v);
  return out;
}

export function parseIntLiteral(text: string): bigint {
  const t = text.trim().replace(/[uUlL]+$/, "").replace(/_/g, "");
  const neg = t.startsWith("-");
  const body = neg ? t.slice(1) : t;
  let v: bigint;
  if (/^0x[0-9a-f]+$/i.test(body)) v = BigInt(body);
  else if (/^0b[01]+$/i.test(body)) v = BigInt(body);
  else if (/^[0-9]+$/.test(body)) v = BigInt(body);
  else if (/^[0-9.]+(e[+-]?[0-9]+)?$/i.test(body)) v = BigInt(Math.trunc(Number(body)));
  else throw new Error(`not an integer: ${text}`);
  return neg ? -v : v;
}

function hex(v: bigint | number, size: number): string {
  const b = BigInt.asUintN(size * 8, BigInt(v));
  return "0x" + b.toString(16).toUpperCase().padStart(size * 2, "0");
}

function charRepr(code: number): string {
  if (code >= 32 && code < 127) return `'${String.fromCharCode(code)}'`;
  const esc: Record<number, string> = { 0: "\\0", 9: "\\t", 10: "\\n", 13: "\\r" };
  return `'${esc[code] ?? "\\x" + code.toString(16).padStart(2, "0")}'`;
}

/** Format a decoded scalar for display. */
export function formatScalar(v: number | bigint | undefined, t: DType, fmt: NumFormat = "natural", bitSize?: number): string {
  if (v === undefined) return "<unavailable>";
  const s = scalarInfo(t);
  if (!s) return String(v);
  const width = bitSize !== undefined ? Math.max(1, Math.ceil(bitSize / 8)) : s.size;
  if (s.kind === "float") {
    if (fmt === "hex") {
      const b = new Uint8Array(s.size);
      const dv = new DataView(b.buffer);
      if (s.size === 4) dv.setFloat32(0, Number(v), true);
      else dv.setFloat64(0, Number(v), true);
      return hex(readUInt(b, 0, s.size), s.size);
    }
    const n = Number(v);
    return Number.isInteger(n) && Math.abs(n) < 1e15 ? n.toFixed(1) : s.size === 4 ? String(Number(n.toPrecision(7))) : String(n);
  }
  switch (fmt) {
    case "hex":
      return hex(v, width);
    case "bin":
      return "0b" + BigInt.asUintN((bitSize ?? s.size * 8), BigInt(v)).toString(2).padStart(bitSize ?? s.size * 8, "0");
    case "dec":
      return String(v);
    case "char":
      return charRepr(Number(BigInt.asUintN(8, BigInt(v))));
    case "float":
      return String(Number(v));
    default:
      break;
  }
  switch (s.kind) {
    case "pointer":
      return hex(v, s.size);
    case "bool":
      return Number(v) ? "true" : "false";
    case "char":
      return `${v} ${charRepr(Number(BigInt.asUintN(8, BigInt(v))))}`;
    case "enum": {
      const e = s.type.enumerators?.find((x) => BigInt(x.value) === BigInt(v));
      return e ? `${e.name} (${v})` : `${v}`;
    }
    default:
      return String(v);
  }
}

/** Short one-line summary of an aggregate value. */
export function summarizeAggregate(bytes: Uint8Array | undefined, offset: number, t: DType, maxLen = 80): string {
  const r = resolveType(t);
  if (!bytes) return typeName(t);
  if (r.kind === "array") {
    const elem = r.target!;
    const es = scalarInfo(elem);
    if (es?.kind === "char" && es.size === 1) {
      // char array → string
      let s = "";
      for (let i = 0; i < (r.count ?? 0) && offset + i < bytes.length; i++) {
        const c = bytes[offset + i];
        if (c === 0) break;
        s += c >= 32 && c < 127 ? String.fromCharCode(c) : ".";
      }
      return JSON.stringify(s);
    }
    const parts: string[] = [];
    const n = Math.max(0, r.count ?? 0);
    for (let i = 0; i < n; i++) {
      const sub = elementValue(bytes, offset + i * elem.size, elem);
      parts.push(sub);
      if (parts.join(", ").length > maxLen) {
        parts.push("…");
        break;
      }
    }
    return `[${parts.join(", ")}]`;
  }
  if (r.kind === "struct" || r.kind === "union") {
    const parts: string[] = [];
    for (const m of r.members ?? []) {
      parts.push(`${m.name}=${elementValue(bytes, offset + m.offset, m.type, m)}`);
      if (parts.join(", ").length > maxLen) {
        parts.push("…");
        break;
      }
    }
    return `{${parts.join(", ")}}`;
  }
  return typeName(t);
}

function elementValue(bytes: Uint8Array, offset: number, t: DType, m?: DMember): string {
  if (scalarInfo(t)) return formatScalar(decodeScalar(bytes, offset, t, m), t, "natural", m?.bitSize);
  return resolveType(t).kind === "array" ? "[…]" : "{…}";
}
