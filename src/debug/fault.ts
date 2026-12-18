/**
 * Cortex-R5F exception analysis: which instruction faulted, why, and the register context of the
 * interrupted code. The core is halted on the exception vector (before the handler runs), so
 * R0–R12 still hold the interrupted code's values and the banked LR/SPSR of the exception mode
 * describe the fault. Fault status encodings: Cortex-R5 TRM, "Data/Instruction Fault Status Register".
 */

export type FaultKind = "dataAbort" | "prefetchAbort" | "undefined";

/** Offsets in the exception vector table (base 0x00000000, or 0xFFFF0000 with SCTLR.V). */
export const VECTOR_OFFSET: Record<FaultKind, number> = { undefined: 0x04, prefetchAbort: 0x0c, dataAbort: 0x10 };

export const FAULT_LABEL: Record<FaultKind, string> = {
  dataAbort: "Data Abort",
  prefetchAbort: "Prefetch Abort",
  undefined: "Undefined Instruction",
};

/** Mode the exception is taken to (its banked LR/SPSR hold the fault context). */
export const FAULT_MODE: Record<FaultKind, string> = { dataAbort: "ABT", prefetchAbort: "ABT", undefined: "UND" };

export const MODE_NAMES: Record<number, string> = { 0x10: "USR", 0x11: "FIQ", 0x12: "IRQ", 0x13: "SVC", 0x17: "ABT", 0x1b: "UND", 0x1f: "SYS" };

/** Register bank of a CPSR mode (System mode shares the User registers). */
export function bankOf(mode: number): string | undefined {
  const n = MODE_NAMES[mode & 0x1f];
  return n === "SYS" ? "USR" : n;
}

export const SCTLR_V = 1 << 13;

export function vectorBase(sctlr: number | undefined): number {
  return sctlr !== undefined && (sctlr & SCTLR_V) !== 0 ? 0xffff0000 : 0;
}

interface StatusInfo {
  text: string;
  /** The fault address register holds the faulting address. */
  addressValid: boolean;
  /** Precise: the faulting instruction is known; imprecise (asynchronous): it has already retired. */
  precise: boolean;
  hint?: string;
}

const FS: Record<number, StatusInfo> = {
  0b00000: { text: "Background fault (address not covered by any MPU region)", addressValid: true, precise: true, hint: "Check the MPU configuration and the address: often a NULL or wild pointer." },
  0b00001: { text: "Alignment fault", addressValid: true, precise: true, hint: "Unaligned access to Device/Strongly-ordered memory, or LDM/STM/LDRD/STRD on an unaligned address." },
  0b00010: { text: "Debug event", addressValid: false, precise: true },
  0b01101: { text: "Permission fault (MPU access permissions)", addressValid: true, precise: true, hint: "Write to a read-only region, privileged region accessed from User mode, or execute-never region." },
  0b01000: { text: "Synchronous external abort (bus error)", addressValid: true, precise: true, hint: "The bus returned an error: peripheral not powered/clocked, firewall, or no slave at this address." },
  0b10110: { text: "Asynchronous external abort (imprecise bus error)", addressValid: false, precise: false, hint: "A buffered write failed. The faulting instruction ran earlier; LR is only near it. Make the region Strongly-ordered to find it." },
  0b11001: { text: "Synchronous parity/ECC error", addressValid: true, precise: true },
  0b11000: { text: "Asynchronous parity/ECC error", addressValid: false, precise: false },
};

export function decodeFaultStatus(fsr: number): StatusInfo & { fs: number } {
  const fs = ((fsr >> 6) & 0x10) | (fsr & 0xf);
  return { fs, ...(FS[fs] ?? { text: `Unknown fault status (FS=0b${fs.toString(2).padStart(5, "0")})`, addressValid: false, precise: true }) };
}

export interface FaultInput {
  kind: FaultKind;
  /** Banked LR and SPSR of the exception mode (ABT or UND). */
  lr: number;
  spsr: number;
  /** DFSR/DFAR for data aborts, IFSR/IFAR for prefetch aborts. */
  fsr?: number;
  far?: number;
  /** For undefined instructions in Thumb state: the halfword before LR-2 (32-bit Thumb instructions). */
  thumbHalfBefore?: number;
}

export interface FaultReport {
  kind: FaultKind;
  title: string;
  /** Address of the instruction that caused the exception (for imprecise aborts: near it). */
  pc: number;
  /** Status register of the interrupted code. */
  cpsr: number;
  mode: string;
  status?: string;
  address?: number;
  access?: "read" | "write";
  precise: boolean;
  lines: string[];
}

const hex = (v: number) => "0x" + (v >>> 0).toString(16).toUpperCase().padStart(8, "0");

/** Is this the first halfword of a 32-bit Thumb instruction? */
function isThumb32First(hw: number): boolean {
  const top = (hw >>> 11) & 0x1f;
  return top === 0b11101 || top === 0b11110 || top === 0b11111;
}

export function analyzeFault(f: FaultInput): FaultReport {
  const thumb = (f.spsr & 0x20) !== 0;
  const mode = MODE_NAMES[f.spsr & 0x1f] ?? `mode 0x${(f.spsr & 0x1f).toString(16)}`;
  let pc: number;
  if (f.kind === "dataAbort") pc = f.lr - 8;
  else if (f.kind === "prefetchAbort") pc = f.lr - 4;
  else pc = thumb ? (f.thumbHalfBefore !== undefined && isThumb32First(f.thumbHalfBefore) ? f.lr - 4 : f.lr - 2) : f.lr - 4;
  pc >>>= 0;
  const r: FaultReport = { kind: f.kind, title: FAULT_LABEL[f.kind], pc, cpsr: f.spsr >>> 0, mode, precise: true, lines: [] };
  if (f.kind !== "undefined" && f.fsr !== undefined) {
    const s = decodeFaultStatus(f.fsr);
    r.status = s.text;
    r.precise = s.precise;
    if (f.kind === "dataAbort") r.access = f.fsr & (1 << 11) ? "write" : "read";
    if (s.addressValid && f.far !== undefined) r.address = f.far >>> 0;
    r.title = `${FAULT_LABEL[f.kind]}: ${s.text}${r.address !== undefined ? ` (${r.access ?? "fetch"} at ${hex(r.address)})` : ""}`;
    const reg = f.kind === "dataAbort" ? "DFSR" : "IFSR";
    const ar = f.kind === "dataAbort" ? "DFAR" : "IFAR";
    r.lines.push(`${reg} = ${hex(f.fsr)}: ${s.text}${r.access ? `, on ${r.access}` : ""}`);
    if (f.kind === "dataAbort" && s.fs === 0b01000) r.lines.push(`  ${f.fsr & (1 << 12) ? "AXI slave error (SLVERR)" : "AXI decode error (DECERR): no slave at this address"}`);
    if (f.far !== undefined) r.lines.push(`${ar} = ${hex(f.far)}${s.addressValid ? "" : " (not valid for this fault)"}`);
    if (s.hint) r.lines.push(`Hint: ${s.hint}`);
  } else if (f.kind === "undefined") {
    r.lines.push(`Undefined instruction in ${thumb ? "Thumb" : "ARM"} state.`);
    r.lines.push("Hint: corrupted code or a jump to data, a wrong ARM/Thumb state (function pointer bit 0), or a VFP instruction with the FPU disabled (FPEXC.EN).");
  }
  r.lines.unshift(`${r.title}`, `${r.precise ? "Faulting instruction" : "Near instruction (imprecise)"}: ${hex(pc)} in ${mode} mode, ${thumb ? "Thumb" : "ARM"} state (LR_${FAULT_MODE[f.kind]} = ${hex(f.lr)}, SPSR_${FAULT_MODE[f.kind]} = ${hex(f.spsr)})`);
  return r;
}

/** Register names tried in order (the debug server's names are unverified; the simulator uses the first). */
export const FAULT_REGISTER_NAMES = {
  dfsr: ["CP15_DATA_FAULT_STATUS", "DFSR", "CP15_DFSR"],
  dfar: ["CP15_DATA_FAULT_ADDRESS", "DFAR", "CP15_DFAR"],
  ifsr: ["CP15_INSTRUCTION_FAULT_STATUS", "IFSR", "CP15_IFSR"],
  ifar: ["CP15_INSTRUCTION_FAULT_ADDRESS", "IFAR", "CP15_IFAR"],
  sctlr: ["CP15_SYSTEM_CONTROL", "SCTLR", "CP15_SCTLR"],
  sp: (bank: string) => [`R13_${bank}`, `SP_${bank}`],
  lr: (bank: string) => [`R14_${bank}`, `LR_${bank}`],
  spsr: (bank: string) => [`SPSR_${bank}`],
};
