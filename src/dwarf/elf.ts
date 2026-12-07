import { Reader, cstrAt } from "./reader";

export interface ElfSection {
  name: string;
  type: number;
  flags: number;
  addr: number;
  offset: number;
  size: number;
  link: number;
  entsize: number;
}

export interface ElfSymbol {
  name: string;
  value: number;
  size: number;
  type: number; // STT_*
  bind: number; // STB_*
  shndx: number;
}

export interface ElfSegment {
  type: number;
  offset: number;
  vaddr: number;
  paddr: number;
  filesz: number;
  memsz: number;
  flags: number;
}

export const SHT_NOBITS = 8;
export const SHT_SYMTAB = 2;
export const SHF_ALLOC = 0x2;
export const SHF_EXECINSTR = 0x4;
export const STT_OBJECT = 1;
export const STT_FUNC = 2;
export const PT_LOAD = 1;

/** Minimal ELF32/ELF64 reader (enough for TI/LLVM ARM images). */
export class ElfFile {
  readonly littleEndian: boolean;
  readonly is64: boolean;
  readonly machine: number;
  readonly entry: number;
  readonly sections: ElfSection[] = [];
  readonly segments: ElfSegment[] = [];
  private _symbols?: ElfSymbol[];

  constructor(public readonly data: Uint8Array) {
    if (data[0] !== 0x7f || data[1] !== 0x45 || data[2] !== 0x4c || data[3] !== 0x46) {
      throw new Error("not an ELF file");
    }
    this.is64 = data[4] === 2;
    this.littleEndian = data[5] === 1;
    const r = new Reader(data, this.littleEndian).seek(16);
    r.u16(); // e_type
    this.machine = r.u16();
    r.u32(); // version
    const word = () => (this.is64 ? r.u64n() : r.u32());
    this.entry = word();
    const phoff = word();
    const shoff = word();
    r.u32(); // flags
    r.u16(); // ehsize
    const phentsize = r.u16();
    const phnum = r.u16();
    const shentsize = r.u16();
    const shnum = r.u16();
    const shstrndx = r.u16();

    for (let i = 0; i < phnum; i++) {
      r.seek(phoff + i * phentsize);
      if (this.is64) {
        const type = r.u32();
        const flags = r.u32();
        const offset = r.u64n();
        const vaddr = r.u64n();
        const paddr = r.u64n();
        const filesz = r.u64n();
        const memsz = r.u64n();
        this.segments.push({ type, offset, vaddr, paddr, filesz, memsz, flags });
      } else {
        const type = r.u32();
        const offset = r.u32();
        const vaddr = r.u32();
        const paddr = r.u32();
        const filesz = r.u32();
        const memsz = r.u32();
        const flags = r.u32();
        this.segments.push({ type, offset, vaddr, paddr, filesz, memsz, flags });
      }
    }

    const raw: (ElfSection & { nameOff: number })[] = [];
    for (let i = 0; i < shnum; i++) {
      r.seek(shoff + i * shentsize);
      const nameOff = r.u32();
      const type = r.u32();
      const flags = word();
      const addr = word();
      const offset = word();
      const size = word();
      const link = r.u32();
      r.u32(); // info
      word(); // addralign
      const entsize = word();
      raw.push({ name: "", nameOff, type, flags, addr, offset, size, link, entsize });
    }
    const strtab = raw[shstrndx];
    for (const s of raw) {
      s.name = strtab ? cstrAt(data, strtab.offset + s.nameOff) : "";
      const { nameOff: _unused, ...sec } = s;
      this.sections.push(sec);
    }
  }

  section(name: string): ElfSection | undefined {
    return this.sections.find((s) => s.name === name);
  }

  sectionData(nameOrSec: string | ElfSection): Uint8Array | undefined {
    const s = typeof nameOrSec === "string" ? this.section(nameOrSec) : nameOrSec;
    if (!s || s.type === SHT_NOBITS) return undefined;
    return this.data.subarray(s.offset, s.offset + s.size);
  }

  get symbols(): ElfSymbol[] {
    if (this._symbols) return this._symbols;
    const out: ElfSymbol[] = [];
    const symtab = this.sections.find((s) => s.type === SHT_SYMTAB);
    if (symtab) {
      const strtab = this.sections[symtab.link];
      const r = new Reader(this.data, this.littleEndian);
      const n = symtab.size / (symtab.entsize || (this.is64 ? 24 : 16));
      for (let i = 1; i < n; i++) {
        r.seek(symtab.offset + i * (this.is64 ? 24 : 16));
        let nameOff: number, value: number, size: number, info: number, shndx: number;
        if (this.is64) {
          nameOff = r.u32();
          info = r.u8();
          r.u8();
          shndx = r.u16();
          value = r.u64n();
          size = r.u64n();
        } else {
          nameOff = r.u32();
          value = r.u32();
          size = r.u32();
          info = r.u8();
          r.u8();
          shndx = r.u16();
        }
        const name = cstrAt(this.data, strtab.offset + nameOff);
        if (!name) continue;
        out.push({ name, value, size, type: info & 0xf, bind: info >> 4, shndx });
      }
    }
    this._symbols = out;
    return out;
  }

  /** Bytes that a loader would place in target memory (by load address). */
  loadImage(): { addr: number; bytes: Uint8Array; zeroFill: number }[] {
    const out: { addr: number; bytes: Uint8Array; zeroFill: number }[] = [];
    const loads = this.segments.filter((p) => p.type === PT_LOAD && p.memsz > 0);
    if (loads.length) {
      for (const p of loads) {
        out.push({
          addr: p.paddr,
          bytes: this.data.subarray(p.offset, p.offset + p.filesz),
          zeroFill: p.memsz - p.filesz,
        });
      }
      return out;
    }
    for (const s of this.sections) {
      if (!(s.flags & SHF_ALLOC) || s.size === 0) continue;
      if (s.type === SHT_NOBITS) out.push({ addr: s.addr, bytes: new Uint8Array(0), zeroFill: s.size });
      else out.push({ addr: s.addr, bytes: this.data.subarray(s.offset, s.offset + s.size), zeroFill: 0 });
    }
    return out;
  }

  /** True if `addr` lies in an executable section. */
  isCode(addr: number): boolean {
    return this.sections.some(
      (s) => s.flags & SHF_EXECINSTR && addr >= s.addr && addr < s.addr + s.size,
    );
  }

  /**
   * ARM mapping symbols ($a/$t/$d) tell whether code at an address is ARM or Thumb.
   * Returns 'arm' | 'thumb' | 'data' | undefined for the region containing addr.
   */
  isaAt(addr: number): "arm" | "thumb" | "data" | undefined {
    let best: ElfSymbol | undefined;
    for (const s of this.mappingSymbols()) {
      if (s.value <= addr && (!best || s.value > best.value)) best = s;
    }
    if (!best) return undefined;
    return best.name.startsWith("$t") ? "thumb" : best.name.startsWith("$d") ? "data" : "arm";
  }

  private _map?: ElfSymbol[];
  private mappingSymbols(): ElfSymbol[] {
    if (!this._map) this._map = this.symbols.filter((s) => /^\$[atd](\.|$)/.test(s.name));
    return this._map;
  }
}
