/** Little/big-endian cursor over a byte buffer, with LEB128 helpers. */
export class Reader {
  pos = 0;
  private dv: DataView;
  constructor(public readonly buf: Uint8Array, public littleEndian = true) {
    this.dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  get eof(): boolean {
    return this.pos >= this.buf.length;
  }
  seek(p: number): this {
    this.pos = p;
    return this;
  }
  u8(): number {
    return this.dv.getUint8(this.pos++);
  }
  i8(): number {
    return this.dv.getInt8(this.pos++);
  }
  u16(): number {
    const v = this.dv.getUint16(this.pos, this.littleEndian);
    this.pos += 2;
    return v;
  }
  u32(): number {
    const v = this.dv.getUint32(this.pos, this.littleEndian);
    this.pos += 4;
    return v;
  }
  u64(): bigint {
    const v = this.dv.getBigUint64(this.pos, this.littleEndian);
    this.pos += 8;
    return v;
  }
  /** 64-bit value as a JS number (precision loss above 2^53 is acceptable for 32-bit targets). */
  u64n(): number {
    return Number(this.u64());
  }
  uN(n: number): number {
    switch (n) {
      case 1: return this.u8();
      case 2: return this.u16();
      case 3: {
        const b = this.bytes(3);
        return this.littleEndian ? b[0] | (b[1] << 8) | (b[2] << 16) : (b[0] << 16) | (b[1] << 8) | b[2];
      }
      case 4: return this.u32();
      case 8: return this.u64n();
      default: throw new Error(`unsupported size ${n}`);
    }
  }
  uleb(): number {
    let result = 0;
    let shift = 0;
    for (;;) {
      const b = this.u8();
      result += (b & 0x7f) * 2 ** shift;
      shift += 7;
      if ((b & 0x80) === 0) return result;
    }
  }
  sleb(): number {
    let result = 0;
    let shift = 0;
    let b: number;
    do {
      b = this.u8();
      result += (b & 0x7f) * 2 ** shift;
      shift += 7;
    } while (b & 0x80);
    if (b & 0x40) result -= 2 ** shift;
    return result;
  }
  cstr(): string {
    const start = this.pos;
    while (this.pos < this.buf.length && this.buf[this.pos] !== 0) this.pos++;
    const s = decodeUtf8(this.buf.subarray(start, this.pos));
    this.pos++;
    return s;
  }
  bytes(n: number): Uint8Array {
    const b = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return b;
  }
}

const decoder = new TextDecoder("utf-8");
export function decodeUtf8(b: Uint8Array): string {
  return decoder.decode(b);
}

export function cstrAt(buf: Uint8Array, off: number): string {
  let end = off;
  while (end < buf.length && buf[end] !== 0) end++;
  return decodeUtf8(buf.subarray(off, end));
}
