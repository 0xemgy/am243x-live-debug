// Simulator helpers that lay out stack frames exactly as the program's CFI describes them, so that
// the debugger's unwinder can walk simulated call chains (current context and FreeRTOS tasks).
import { CallFrameInfo, RegSet } from "../../dwarf/cfi";
import { DFunc, DwarfInfo } from "../../dwarf/dwarf";

export type Write32 = (addr: number, value: number) => void;

/** Code bytes of the program image (works before/without loading into target memory). */
export function codeReader(d: DwarfInfo): (addr: number) => number | undefined {
  const segs = d.elf.loadImage();
  return (addr) => {
    for (const s of segs) {
      if (addr >= s.addr && addr + 4 <= s.addr + s.bytes.length) {
        const o = addr - s.addr;
        return (s.bytes[o] | (s.bytes[o + 1] << 8) | (s.bytes[o + 2] << 16) | (s.bytes[o + 3] << 24)) >>> 0;
      }
    }
    return undefined;
  };
}

/** Return address of the first ARM-mode BL/BLX(imm) in `caller` that targets `callee`. */
export function callSite(d: DwarfInfo, caller: DFunc, callee: DFunc): number | undefined {
  const code = codeReader(d);
  for (let a = caller.low; a + 4 <= caller.high; a += 4) {
    const w = code(a);
    if (w === undefined) continue;
    if ((w & 0x0f000000) !== 0x0b000000 || (w >>> 28) === 0xf) continue; // BL<cond>
    const imm = ((w & 0x00ffffff) << 8) >> 6; // sign-extended imm24 * 4
    if (((a + 8 + imm) >>> 0) === callee.low) return a + 4;
  }
  return undefined;
}

/**
 * Build the frames of a call chain on a stack. chain[0] is the innermost pc, chain[i>0] are the
 * return addresses in the callers (outermost last). Writes saved registers / return addresses to
 * memory and returns the register values of the innermost frame.
 */
export function buildFrames(cfi: CallFrameInfo, chain: number[], stackTop: number, write32: Write32): RegSet {
  let callerSp = stackTop & ~7;
  let callerR11 = 0;
  let returnAddr = 0;
  let regs: RegSet = new Map();
  for (let i = chain.length - 1; i >= 0; i--) {
    const pc = chain[i];
    const row = cfi.rowAt(i === 0 ? pc : pc - 2);
    const cfa = callerSp;
    regs = new Map<number, number>([[15, pc]]);
    let sp = cfa;
    let r11 = callerR11;
    if (row) {
      for (const [reg, rule] of row.rules) {
        if (rule.kind !== "offset") continue;
        const val = reg === 14 ? returnAddr : reg === 11 ? callerR11 : 0;
        write32((cfa + rule.offset) >>> 0, val);
      }
      if (row.cfaReg === 11) {
        r11 = cfa - row.cfaOffset;
        sp = r11 - 16; // room for locals below the frame pointer
      } else sp = cfa - row.cfaOffset;
      if (!row.rules.has(14)) regs.set(14, returnAddr); // leaf: return address still in LR
    }
    regs.set(13, sp >>> 0);
    regs.set(11, r11 >>> 0);
    callerSp = sp;
    callerR11 = r11;
    returnAddr = pc;
  }
  return regs;
}

/**
 * Write a FreeRTOS ARM_CR5-port context (no FPU) below the innermost frame of a task; returns
 * the value for pxTopOfStack.
 */
export function writeTaskContext(regs: RegSet, write32: Write32): number {
  const sp = regs.get(13)!;
  const words = [0 /* no FPU context */, 0 /* critical nesting */];
  for (let r = 0; r <= 12; r++) words.push(regs.get(r) ?? (r === 11 ? 0 : 0x1000 + r));
  words.push(regs.get(14) ?? 0, regs.get(15)!, 0x1f /* SYS mode, ARM state */);
  const top = sp - words.length * 4;
  words.forEach((w, i) => write32(top + i * 4, w));
  return top;
}
