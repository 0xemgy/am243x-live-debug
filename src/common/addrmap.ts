/**
 * AM243x R5F address translation between a core's local view and the SoC (system bus) view.
 *
 * Each R5F core sees its own TCMs at local addresses (ATCM at 0x00000000, BTCM at 0x41010000
 * in the MCU+ SDK linker files). The debug access port (CS_DAP_0) reads the system bus, where
 * each TCM has a unique global alias. Defaults follow the AM64x/AM243x memory map
 * (R5FSSn_COREm_ATCM / _BTCM). Verify against your TRM revision; every value can be
 * overridden per core in launch.json ("tcm": {"atcmGlobal": "0x...", "btcmGlobal": "0x..."}).
 */

export interface TcmMap {
  atcmLocal: number;
  btcmLocal: number;
  size: number;
  atcmGlobal: number;
  btcmGlobal: number;
}

const DEFAULTS: Record<string, { a: number; b: number }> = {
  "0_0": { a: 0x78000000, b: 0x78100000 },
  "0_1": { a: 0x78200000, b: 0x78300000 },
  "1_0": { a: 0x78400000, b: 0x78500000 },
  "1_1": { a: 0x78600000, b: 0x78700000 },
};
const ORDER = ["0_0", "0_1", "1_0", "1_1"];

/** Guess cluster/core ("0_1") from a core name such as "Cortex_R5_0_1" or "R5FSS0_1". */
export function clusterCoreFromName(name: string): string | undefined {
  const m = /R5F?(?:SS)?[_]?(\d)[_-](\d)\b/i.exec(name) ?? /(\d)[_-](\d)\s*$/.exec(name);
  return m ? `${m[1]}_${m[2]}` : undefined;
}

export function defaultTcmMap(coreName: string, index: number, override?: { atcmGlobal?: string | number; btcmGlobal?: string | number }): TcmMap {
  const key = clusterCoreFromName(coreName) ?? ORDER[index] ?? "0_0";
  const d = DEFAULTS[key] ?? DEFAULTS["0_0"];
  const num = (v: string | number | undefined, dflt: number) => (v === undefined ? dflt : typeof v === "number" ? v : Number(v));
  return {
    atcmLocal: 0x00000000,
    btcmLocal: 0x41010000,
    size: 0x10000,
    atcmGlobal: num(override?.atcmGlobal, d.a),
    btcmGlobal: num(override?.btcmGlobal, d.b),
  };
}

/** Translate a core-local address to the system-bus address seen by the DAP. */
export function localToGlobal(map: TcmMap, addr: number): number {
  if (addr >= map.atcmLocal && addr < map.atcmLocal + map.size) return map.atcmGlobal + (addr - map.atcmLocal);
  if (addr >= map.btcmLocal && addr < map.btcmLocal + map.size) return map.btcmGlobal + (addr - map.btcmLocal);
  return addr;
}

export function globalToLocal(map: TcmMap, addr: number): number {
  if (addr >= map.atcmGlobal && addr < map.atcmGlobal + map.size) return map.atcmLocal + (addr - map.atcmGlobal);
  if (addr >= map.btcmGlobal && addr < map.btcmGlobal + map.size) return map.btcmLocal + (addr - map.btcmGlobal);
  return addr;
}

export function isTcm(map: TcmMap, localAddr: number): boolean {
  return localToGlobal(map, localAddr) !== localAddr;
}

/**
 * Coarse classification used for the cache hint in the Live Watch view.
 * TCM is never cached; OCRAM/MSRAM and DDR usually are (depends on your MPU setup).
 */
export function memoryRegionHint(localAddr: number, map: TcmMap): "tcm" | "msram" | "ddr" | "peripheral" | "other" {
  if (isTcm(map, localAddr)) return "tcm";
  if (localAddr >= 0x70000000 && localAddr < 0x70200000) return "msram";
  if (localAddr >= 0x80000000) return "ddr";
  if (localAddr < 0x70000000 && localAddr >= 0x00100000) return "peripheral";
  return "other";
}

/**
 * Code that a software breakpoint cannot patch: the OSPI flash XIP window (FSS0 data region,
 * 0x60000000–0x6FFFFFFF on AM64x/AM243x). Breakpoint type "auto" uses a hardware breakpoint there.
 */
export function isReadOnlyCode(addr: number): boolean {
  return addr >= 0x60000000 && addr < 0x70000000;
}