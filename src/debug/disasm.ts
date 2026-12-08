import { createRequire } from "module";
import * as path from "path";

export interface Insn {
  address: number;
  size: number;
  bytes: Uint8Array;
  text: string;
}

/** ARM/Thumb-2 disassembler (Capstone, WASM build shipped in dist/vendor). */
export class Disassembler {
  private arm: any;
  private thumb: any;

  private constructor(cs: any) {
    this.arm = new cs.Capstone(cs.ARCH_ARM, cs.MODE_ARM);
    this.thumb = new cs.Capstone(cs.ARCH_ARM, cs.MODE_THUMB);
  }

  private static instance?: Promise<Disassembler>;

  static load(vendorDir: string): Promise<Disassembler> {
    if (!this.instance) {
      this.instance = (async () => {
        const req = createRequire(path.join(vendorDir, "capstone.js"));
        const factory = req(path.join(vendorDir, "capstone.js"));
        const cs = await (factory.default ?? factory)({ locateFile: (f: string) => path.join(vendorDir, f) });
        return new Disassembler(cs);
      })();
      this.instance.catch(() => (this.instance = undefined));
    }
    return this.instance;
  }

  /** Disassemble `bytes` located at `address`. Undecodable words become `.word`/`.short`. */
  disassemble(bytes: Uint8Array, address: number, thumb: boolean, maxCount = Infinity): Insn[] {
    const out: Insn[] = [];
    const engine = thumb ? this.thumb : this.arm;
    let off = 0;
    while (off < bytes.length && out.length < maxCount) {
      let decoded: any[] = [];
      try {
        decoded = engine.disasm(Array.from(bytes.subarray(off)), address + off, Math.min(256, maxCount - out.length));
      } catch {
        decoded = [];
      }
      for (const d of decoded) {
        const a = Number(d.address);
        out.push({ address: a, size: d.size, bytes: Uint8Array.from(d.bytes), text: `${d.mnemonic}${d.op_str ? " " + d.op_str : ""}` });
        off = a + d.size - address;
        if (out.length >= maxCount) break;
      }
      if (out.length >= maxCount || off >= bytes.length) break;
      if (!decoded.length) {
        // invalid encoding: emit raw data and resynchronise
        const n = thumb ? 2 : 4;
        const raw = bytes.subarray(off, off + n);
        let v = 0;
        for (let i = raw.length - 1; i >= 0; i--) v = v * 256 + raw[i];
        out.push({ address: address + off, size: raw.length, bytes: raw, text: `${n === 2 ? ".short" : ".word"} 0x${v.toString(16).padStart(n * 2, "0")}` });
        off += n;
      }
    }
    return out;
  }
}
