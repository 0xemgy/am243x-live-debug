/** Per-stop memory cache: avoids re-reading the same bytes while the UI expands variables. */
export class MemoryCache {
  private blocks: { addr: number; data: Uint8Array }[] = [];
  constructor(private readonly reader: (addr: number, len: number) => Promise<Uint8Array>) {}

  clear() {
    this.blocks = [];
  }

  async read(addr: number, len: number): Promise<Uint8Array> {
    for (const b of this.blocks) {
      if (addr >= b.addr && addr + len <= b.addr + b.data.length) return b.data.subarray(addr - b.addr, addr - b.addr + len);
    }
    // read a little more (aligned) to serve neighbouring members from the cache
    const start = addr & ~0x3f;
    const end = Math.min(0x100000000, (addr + len + 0x3f) & ~0x3f);
    let data: Uint8Array;
    try {
      data = await this.reader(start, end - start);
    } catch {
      data = await this.reader(addr, len);
      this.blocks.push({ addr, data });
      return data;
    }
    this.blocks.push({ addr: start, data });
    if (this.blocks.length > 512) this.blocks.shift();
    return data.subarray(addr - start, addr - start + len);
  }

  invalidate(addr: number, len: number) {
    this.blocks = this.blocks.filter((b) => b.addr + b.data.length <= addr || b.addr >= addr + len);
  }
}
