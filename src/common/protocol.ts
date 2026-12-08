/**
 * Wire protocol between the VS Code extension and the debugger bridge process.
 * Transport: newline-delimited JSON over a loopback TCP socket.
 * BigInts and byte arrays are tagged so they survive JSON.
 */

export interface RpcRequest {
  id: number;
  method: string;
  params?: unknown;
}
export interface RpcResponse {
  id: number;
  result?: unknown;
  error?: { message: string; name?: string };
}
export interface RpcNotification {
  method: string;
  params?: unknown;
}

export const BRIDGE_PORT_MARKER = "AM243X_BRIDGE_PORT=";

export function encode(v: unknown): string {
  return JSON.stringify(v, (_k, val) => {
    if (typeof val === "bigint") return { $b: val.toString(16) };
    if (val instanceof Uint8Array) return { $u8: bytesToBase64(val) };
    return val;
  });
}

export function decode(text: string): any {
  return JSON.parse(text, (_k, val) => {
    if (val && typeof val === "object" && !Array.isArray(val)) {
      if (typeof val.$b === "string" && Object.keys(val).length === 1) {
        const s: string = val.$b;
        return s.startsWith("-") ? -BigInt("0x" + s.slice(1)) : BigInt("0x" + s);
      }
      if (typeof val.$u8 === "string" && Object.keys(val).length === 1) return base64ToBytes(val.$u8);
    }
    return val;
  });
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function bytesToBase64(b: Uint8Array): string {
  if (typeof Buffer !== "undefined") return Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString("base64");
  let s = "";
  for (let i = 0; i < b.length; i += 3) {
    const n = (b[i] << 16) | ((b[i + 1] ?? 0) << 8) | (b[i + 2] ?? 0);
    s += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + (i + 1 < b.length ? B64[(n >> 6) & 63] : "=") + (i + 2 < b.length ? B64[n & 63] : "=");
  }
  return s;
}

export function base64ToBytes(s: string): Uint8Array {
  if (typeof Buffer !== "undefined") return new Uint8Array(Buffer.from(s, "base64"));
  const clean = s.replace(/=+$/, "");
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let o = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const n = (B64.indexOf(clean[i]) << 18) | (B64.indexOf(clean[i + 1]) << 12) | ((B64.indexOf(clean[i + 2]) & 63) << 6) | (B64.indexOf(clean[i + 3]) & 63);
    out[o++] = (n >> 16) & 255;
    if (o < out.length) out[o++] = (n >> 8) & 255;
    if (o < out.length) out[o++] = n & 255;
  }
  return out;
}

// ----------------------------------------------------------------- methods

export interface InitParams {
  ccsRoot?: string;
  simulator?: boolean;
  logFile?: string;
  timeoutMs?: number;
}
export interface ConfigureResult {
  cores: string[];
  nonDebugCores: string[];
}
export interface SamplerBlock {
  address: number;
  length: number;
  /** Read only every Nth sampler tick (per-signal rate). Default 1. */
  every?: number;
}
export interface SamplerParams {
  /** Session key used for the reads (normally the DAP session). */
  key: string;
  intervalMs: number;
  blocks: SamplerBlock[];
}
export interface SamplesNotification {
  /** Tick counter; a block with every=N is read when seq % N === 0. */
  seq: number;
  /** Host time in ms (performance.now() of the bridge process) at the start of the batch. */
  t: number;
  /** Duration of the batch in ms. */
  dt: number;
  data: (Uint8Array | null)[];
  errors?: (string | null)[];
}
export interface StateNotification {
  key: string;
  halted: boolean;
}
export interface LogNotification {
  level: "info" | "warn" | "error";
  message: string;
}
