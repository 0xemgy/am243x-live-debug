// Minimal CMSIS-SVD reader: peripherals (incl. derivedFrom), clusters (flattened), registers
// (incl. dim arrays), fields and enumerated values. No external XML dependency.

export interface SvdField {
  name: string;
  lsb: number;
  msb: number;
  description?: string;
  access?: string;
  enums?: { name: string; value: number; description?: string }[];
}
export interface SvdRegister {
  name: string;
  address: number;
  size: number;
  access?: string;
  readAction?: string;
  description?: string;
  resetValue?: number;
  fields: SvdField[];
}
export interface SvdPeripheral {
  name: string;
  baseAddress: number;
  description?: string;
  groupName?: string;
  registers: SvdRegister[];
}
export interface SvdDevice {
  name: string;
  peripherals: SvdPeripheral[];
}

interface XNode {
  tag: string;
  attrs: Record<string, string>;
  children: XNode[];
  text: string;
}

/** Tiny non-validating XML parser, good enough for SVD (no DTDs, CDATA treated as text). */
export function parseXml(src: string): XNode {
  const root: XNode = { tag: "#root", attrs: {}, children: [], text: "" };
  const stack: XNode[] = [root];
  const re = /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<\/\s*([\w:.-]+)\s*>|<([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    const top = stack[stack.length - 1];
    if (m[1] !== undefined) top.text += m[1];
    else if (m[2]) {
      if (stack.length > 1) stack.pop();
    } else if (m[3]) {
      const attrs: Record<string, string> = {};
      const ar = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
      let a: RegExpExecArray | null;
      while ((a = ar.exec(m[4] ?? ""))) attrs[a[1]] = unescapeXml(a[2] ?? a[3] ?? "");
      const n: XNode = { tag: m[3], attrs, children: [], text: "" };
      top.children.push(n);
      if (!m[5]) stack.push(n);
    } else if (m[6] !== undefined) top.text += unescapeXml(m[6]);
  }
  return root;
}

function unescapeXml(s: string) {
  return s.replace(/&(lt|gt|amp|quot|apos|#\d+|#x[0-9a-f]+);/gi, (_, e: string) => {
    const l = e.toLowerCase();
    if (l === "lt") return "<";
    if (l === "gt") return ">";
    if (l === "amp") return "&";
    if (l === "quot") return '"';
    if (l === "apos") return "'";
    return String.fromCodePoint(l.startsWith("#x") ? parseInt(l.slice(2), 16) : parseInt(l.slice(1), 10));
  });
}

const child = (n: XNode | undefined, tag: string) => n?.children.find((c) => c.tag === tag);
const kids = (n: XNode | undefined, tag: string) => n?.children.filter((c) => c.tag === tag) ?? [];
const txt = (n: XNode | undefined, tag: string) => {
  const c = child(n, tag);
  return c ? c.text.trim().replace(/\s+/g, " ") : undefined;
};

/** SVD scaled non-negative integer: 0x.., 0b.., #.. (binary), decimal; 'x' digits = 0. */
export function svdInt(s: string | undefined): number | undefined {
  if (s === undefined || s === "") return undefined;
  const t = s.trim().toLowerCase();
  if (t.startsWith("0x")) return parseInt(t.slice(2).replace(/x/g, "0"), 16);
  if (t.startsWith("0b")) return parseInt(t.slice(2).replace(/x/g, "0"), 2);
  if (t.startsWith("#")) return parseInt(t.slice(1).replace(/x/g, "0"), 2);
  const n = Number(t);
  return Number.isFinite(n) ? n : undefined;
}

function dimNames(n: XNode, name: string): { name: string; offset: number }[] {
  const dim = svdInt(txt(n, "dim"));
  if (!dim) return [{ name, offset: 0 }];
  const inc = svdInt(txt(n, "dimIncrement")) ?? 0;
  const idxText = txt(n, "dimIndex");
  let idx: string[] = [];
  if (idxText) {
    const r = /^(\d+)-(\d+)$/.exec(idxText);
    if (r) for (let i = Number(r[1]); i <= Number(r[2]); i++) idx.push(String(i));
    else idx = idxText.split(",").map((x) => x.trim());
  }
  const out: { name: string; offset: number }[] = [];
  for (let i = 0; i < dim; i++) {
    const s = idx[i] ?? String(i);
    out.push({ name: name.includes("%s") ? name.replace("[%s]", `[${s}]`).replace("%s", s) : `${name}${s}`, offset: i * inc });
  }
  return out;
}

function parseFields(r: XNode): SvdField[] {
  const out: SvdField[] = [];
  for (const f of kids(child(r, "fields"), "field")) {
    let lsb = svdInt(txt(f, "bitOffset")) ?? svdInt(txt(f, "lsb"));
    let msb: number | undefined;
    const w = svdInt(txt(f, "bitWidth"));
    if (lsb !== undefined && w !== undefined) msb = lsb + w - 1;
    else if (lsb !== undefined) msb = svdInt(txt(f, "msb"));
    const range = txt(f, "bitRange");
    if (range) {
      const m = /\[(\d+):(\d+)\]/.exec(range);
      if (m) {
        msb = Number(m[1]);
        lsb = Number(m[2]);
      }
    }
    if (lsb === undefined || msb === undefined) continue;
    const enums = kids(child(f, "enumeratedValues"), "enumeratedValue")
      .map((e) => ({ name: txt(e, "name") ?? "", value: svdInt(txt(e, "value")) ?? NaN, description: txt(e, "description") }))
      .filter((e) => Number.isFinite(e.value));
    for (const d of dimNames(f, txt(f, "name") ?? "?")) {
      out.push({ name: d.name, lsb: lsb + d.offset, msb: msb + d.offset, description: txt(f, "description"), access: txt(f, "access"), enums: enums.length ? enums : undefined });
    }
  }
  return out.sort((a, b) => b.lsb - a.lsb);
}

function parseRegs(container: XNode | undefined, base: number, prefix: string, defSize: number, out: SvdRegister[]) {
  for (const n of container?.children ?? []) {
    if (n.tag === "register") {
      const off = svdInt(txt(n, "addressOffset")) ?? 0;
      const fields = parseFields(n);
      for (const d of dimNames(n, txt(n, "name") ?? "?")) {
        out.push({
          name: prefix + d.name,
          address: base + off + d.offset,
          size: svdInt(txt(n, "size")) ?? defSize,
          access: txt(n, "access"),
          readAction: txt(n, "readAction"),
          description: txt(n, "description"),
          resetValue: svdInt(txt(n, "resetValue")),
          fields,
        });
      }
    } else if (n.tag === "cluster") {
      const off = svdInt(txt(n, "addressOffset")) ?? 0;
      for (const d of dimNames(n, txt(n, "name") ?? "?")) parseRegs(n, base + off + d.offset, `${prefix}${d.name}.`, svdInt(txt(n, "size")) ?? defSize, out);
    }
  }
}

export function parseSvd(xml: string): SvdDevice {
  const doc = parseXml(xml);
  const dev = child(doc, "device");
  if (!dev) throw new Error("not an SVD file (no <device>)");
  const defSize = svdInt(txt(dev, "size")) ?? 32;
  const byName = new Map<string, XNode>();
  const list = kids(child(dev, "peripherals"), "peripheral");
  for (const p of list) byName.set(txt(p, "name") ?? "", p);
  const peripherals: SvdPeripheral[] = [];
  for (const p of list) {
    const name = txt(p, "name") ?? "?";
    const base = svdInt(txt(p, "baseAddress")) ?? 0;
    const derived = p.attrs.derivedFrom ? byName.get(p.attrs.derivedFrom) : undefined;
    const regSrc = child(p, "registers") ?? child(derived, "registers");
    const registers: SvdRegister[] = [];
    parseRegs(regSrc, base, "", svdInt(txt(p, "size")) ?? defSize, registers);
    registers.sort((a, b) => a.address - b.address);
    peripherals.push({ name, baseAddress: base, description: txt(p, "description") ?? txt(derived, "description"), groupName: txt(p, "groupName") ?? txt(derived, "groupName"), registers });
  }
  peripherals.sort((a, b) => a.name.localeCompare(b.name));
  return { name: txt(dev, "name") ?? "device", peripherals };
}
