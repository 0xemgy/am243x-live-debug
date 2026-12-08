// DWARF call frame information (.debug_frame) for 32-bit ARM: parsing, row lookup and unwinding.
import { ElfFile } from "./elf";
import { Reader } from "./reader";

/** Register numbers follow the ARM DWARF ABI: r0..r15 = 0..15, d0..d31 = 256..287. */
export type RegSet = Map<number, number>;

type Rule =
  | { kind: "undefined" }
  | { kind: "same" }
  | { kind: "offset"; offset: number } // saved at CFA + offset
  | { kind: "valOffset"; offset: number } // value = CFA + offset
  | { kind: "register"; reg: number };

interface Row {
  cfaReg: number;
  cfaOffset: number;
  /** CFA defined by an expression (not supported → unwinding stops). */
  cfaExpr?: boolean;
  rules: Map<number, Rule>;
}

interface Cie {
  codeAlign: number;
  dataAlign: number;
  raReg: number;
  initial: Uint8Array;
}

interface Fde {
  cie: Cie;
  low: number;
  high: number;
  instructions: Uint8Array;
}

export interface UnwoundFrame {
  pc: number;
  /** Registers valid in this frame (caller-saved registers that were not saved are absent). */
  regs: RegSet;
  cfa?: number;
}

const SP = 13;
const LR = 14;
const PC = 15;
/** AAPCS callee-saved registers: preserved across calls when no rule says otherwise. */
const CALLEE_SAVED = new Set([4, 5, 6, 7, 8, 9, 10, 11, ...Array.from({ length: 8 }, (_, i) => 264 + i)]); // r4-r11, d8-d15

export class CallFrameInfo {
  private fdes: Fde[] = [];
  readonly warnings: string[] = [];

  constructor(elf: ElfFile) {
    const data = elf.sectionData(".debug_frame");
    if (data) {
      try {
        this.parse(data, elf.littleEndian);
      } catch (e) {
        this.warnings.push(`.debug_frame: ${(e as Error).message}`);
      }
    }
    this.fdes.sort((a, b) => a.low - b.low);
  }

  get available(): boolean {
    return this.fdes.length > 0;
  }

  private parse(buf: Uint8Array, le: boolean) {
    const r = new Reader(buf, le);
    const cies = new Map<number, Cie>();
    const pending: { ciePtr: number; low: number; range: number; instr: Uint8Array }[] = [];
    while (r.pos + 4 <= buf.length) {
      const start = r.pos;
      const len = r.u32();
      if (len === 0) continue;
      if (len === 0xffffffff) throw new Error("64-bit DWARF CFI is not supported");
      const end = r.pos + len;
      const id = r.u32();
      if (id === 0xffffffff) {
        const version = r.u8();
        let aug = "";
        for (let c = r.u8(); c !== 0; c = r.u8()) aug += String.fromCharCode(c);
        if (version >= 4) {
          r.u8(); // address size
          r.u8(); // segment selector size
        }
        const codeAlign = r.uleb();
        const dataAlign = r.sleb();
        const raReg = version === 1 ? r.u8() : r.uleb();
        if (aug && aug !== "") {
          // augmentation data we cannot interpret: skip the CIE
          if (!aug.startsWith("z")) {
            r.seek(end);
            continue;
          }
          const alen = r.uleb();
          r.seek(r.pos + alen);
        }
        cies.set(start, { codeAlign, dataAlign, raReg, initial: buf.subarray(r.pos, end) });
      } else {
        const low = r.u32();
        const range = r.u32();
        pending.push({ ciePtr: id, low, range, instr: buf.subarray(r.pos, end) });
      }
      r.seek(end);
    }
    for (const p of pending) {
      const cie = cies.get(p.ciePtr);
      if (cie && p.range > 0) this.fdes.push({ cie, low: p.low, high: p.low + p.range, instructions: p.instr });
    }
  }

  private fdeFor(pc: number): Fde | undefined {
    let lo = 0;
    let hi = this.fdes.length - 1;
    while (lo <= hi) {
      const m = (lo + hi) >> 1;
      const f = this.fdes[m];
      if (pc < f.low) hi = m - 1;
      else if (pc >= f.high) lo = m + 1;
      else return f;
    }
    return undefined;
  }

  /** The unwind row in effect at pc, or undefined if pc is not covered by CFI. */
  rowAt(pc: number): Row | undefined {
    const fde = this.fdeFor(pc);
    if (!fde) return undefined;
    const row: Row = { cfaReg: SP, cfaOffset: 0, rules: new Map() };
    this.execute(fde.cie.initial, fde.cie, row, undefined, Number.MAX_SAFE_INTEGER, fde.low);
    const initial = new Map(row.rules);
    this.execute(fde.instructions, fde.cie, row, initial, pc, fde.low);
    return row;
  }

  private execute(code: Uint8Array, cie: Cie, row: Row, initial: Map<number, Rule> | undefined, target: number, start: number) {
    const r = new Reader(code, true);
    let loc = start;
    const stack: Row[] = [];
    const rule = (reg: number, rl: Rule) => row.rules.set(reg, rl);
    while (!r.eof) {
      const op = r.u8();
      const hi = op & 0xc0;
      const low = op & 0x3f;
      if (hi === 0x40) {
        loc += low * cie.codeAlign;
        if (loc > target) return;
        continue;
      }
      if (hi === 0x80) {
        rule(low, { kind: "offset", offset: r.uleb() * cie.dataAlign });
        continue;
      }
      if (hi === 0xc0) {
        const init = initial?.get(low);
        if (init) rule(low, init);
        else row.rules.delete(low);
        continue;
      }
      switch (op) {
        case 0x00: // nop
          break;
        case 0x01: // set_loc
          loc = r.u32();
          if (loc > target) return;
          break;
        case 0x02:
          loc += r.u8() * cie.codeAlign;
          if (loc > target) return;
          break;
        case 0x03:
          loc += r.u16() * cie.codeAlign;
          if (loc > target) return;
          break;
        case 0x04:
          loc += r.u32() * cie.codeAlign;
          if (loc > target) return;
          break;
        case 0x05: {
          const reg = r.uleb();
          rule(reg, { kind: "offset", offset: r.uleb() * cie.dataAlign });
          break;
        }
        case 0x06: {
          const reg = r.uleb();
          const init = initial?.get(reg);
          if (init) rule(reg, init);
          else row.rules.delete(reg);
          break;
        }
        case 0x07:
          rule(r.uleb(), { kind: "undefined" });
          break;
        case 0x08:
          rule(r.uleb(), { kind: "same" });
          break;
        case 0x09: {
          const reg = r.uleb();
          rule(reg, { kind: "register", reg: r.uleb() });
          break;
        }
        case 0x0a: // remember_state
          stack.push({ ...row, rules: new Map(row.rules) });
          break;
        case 0x0b: {
          // restore_state
          const s = stack.pop();
          if (s) {
            row.rules = s.rules;
            row.cfaReg = s.cfaReg;
            row.cfaOffset = s.cfaOffset;
            row.cfaExpr = s.cfaExpr;
          }
          break;
        }
        case 0x0c:
          row.cfaReg = r.uleb();
          row.cfaOffset = r.uleb();
          row.cfaExpr = false;
          break;
        case 0x0d:
          row.cfaReg = r.uleb();
          row.cfaExpr = false;
          break;
        case 0x0e:
          row.cfaOffset = r.uleb();
          break;
        case 0x0f: {
          // def_cfa_expression
          const n = r.uleb();
          r.seek(r.pos + n);
          row.cfaExpr = true;
          break;
        }
        case 0x10: {
          // expression
          const reg = r.uleb();
          const n = r.uleb();
          r.seek(r.pos + n);
          rule(reg, { kind: "undefined" });
          break;
        }
        case 0x11: {
          const reg = r.uleb();
          rule(reg, { kind: "offset", offset: r.sleb() * cie.dataAlign });
          break;
        }
        case 0x12:
          row.cfaReg = r.uleb();
          row.cfaOffset = r.sleb() * cie.dataAlign;
          row.cfaExpr = false;
          break;
        case 0x13:
          row.cfaOffset = r.sleb() * cie.dataAlign;
          break;
        case 0x14: {
          const reg = r.uleb();
          rule(reg, { kind: "valOffset", offset: r.uleb() * cie.dataAlign });
          break;
        }
        case 0x15: {
          const reg = r.uleb();
          rule(reg, { kind: "valOffset", offset: r.sleb() * cie.dataAlign });
          break;
        }
        case 0x16: {
          // val_expression
          const reg = r.uleb();
          const n = r.uleb();
          r.seek(r.pos + n);
          rule(reg, { kind: "undefined" });
          break;
        }
        case 0x2e: // GNU_args_size
          r.uleb();
          break;
        case 0x2f: {
          const reg = r.uleb();
          rule(reg, { kind: "offset", offset: -r.uleb() * cie.dataAlign });
          break;
        }
        default:
          throw new Error(`unsupported CFA opcode 0x${op.toString(16)}`);
      }
    }
  }

  /**
   * Compute the caller's registers from a frame's registers. Returns undefined when the frame
   * cannot be unwound (no CFI, unknown CFA, no return address).
   */
  unwindOnce(frame: UnwoundFrame, readU32: (addr: number) => number | undefined, isTop: boolean): UnwoundFrame | undefined {
    // for caller frames pc is a return address: look up the row of the call instruction
    const lookup = isTop ? frame.pc : frame.pc - 2;
    const row = this.rowAt(lookup);
    if (!row || row.cfaExpr) return undefined;
    const base = frame.regs.get(row.cfaReg);
    if (base === undefined) return undefined;
    const cfa = (base + row.cfaOffset) >>> 0;
    frame.cfa = cfa;
    const regs: RegSet = new Map();
    for (const [reg, val] of frame.regs) if (CALLEE_SAVED.has(reg)) regs.set(reg, val);
    for (const [reg, rl] of row.rules) {
      switch (rl.kind) {
        case "undefined":
          regs.delete(reg);
          break;
        case "same": {
          const v = frame.regs.get(reg);
          if (v !== undefined) regs.set(reg, v);
          break;
        }
        case "offset": {
          const v = readU32((cfa + rl.offset) >>> 0);
          if (v === undefined) regs.delete(reg);
          else regs.set(reg, v);
          break;
        }
        case "valOffset":
          regs.set(reg, (cfa + rl.offset) >>> 0);
          break;
        case "register": {
          const v = frame.regs.get(rl.reg);
          if (v !== undefined) regs.set(reg, v);
          break;
        }
      }
    }
    // return address: saved LR (or LR itself when the function did not save it, e.g. a leaf)
    const raRule = row.rules.get(LR);
    const ra = raRule ? regs.get(LR) : frame.regs.get(LR);
    if (ra === undefined || ra === 0 || ra === 0xffffffff) return undefined;
    regs.set(SP, cfa);
    const pc = ra & ~1;
    regs.set(PC, pc);
    if (!raRule) regs.delete(LR);
    return { pc, regs };
  }

  /**
   * Unwind a full stack. `accept` validates each caller pc (e.g. "is inside a known function");
   * unwinding stops at the first frame that fails it, does not move the stack, or after maxFrames.
   */
  unwind(top: RegSet, readU32: (addr: number) => number | undefined, accept: (pc: number) => boolean, maxFrames = 64): UnwoundFrame[] {
    const pc = top.get(PC);
    if (pc === undefined) return [];
    const frames: UnwoundFrame[] = [{ pc, regs: new Map(top) }];
    while (frames.length < maxFrames) {
      const cur = frames[frames.length - 1];
      const next = this.unwindOnce(cur, readU32, frames.length === 1);
      if (!next || !accept(next.pc)) break;
      const sp0 = cur.regs.get(SP);
      const sp1 = next.regs.get(SP);
      if (sp0 !== undefined && sp1 !== undefined && sp1 < sp0) break; // stack must grow back up
      if (next.pc === cur.pc && sp1 === sp0) break;
      frames.push(next);
    }
    return frames;
  }
}
