/**
 * Debugger bridge. Runs on the Node.js that ships with CCS (or on any Node for the
 * simulator), loads TI's CCS Scripting module and exposes it to the VS Code extension
 * over a loopback socket (newline-delimited JSON, see src/common/protocol.ts).
 *
 *   node bridge.js --ccs-root C:/ti/ccs2100 [--log file]
 *   node bridge.js --sim
 *
 * The CCS Scripting API is synchronous, so every request runs to completion before the
 * next one; the halt-state poller and the live-watch sampler run between requests.
 */
import * as net from "net";
import * as path from "path";
import * as fs from "fs";
import { BRIDGE_PORT_MARKER, RpcRequest, SamplerParams, decode, encode } from "../common/protocol";
import type { DebugSession, DebuggerScripting, InitScripting, Value } from "./ccsApi";

const args = process.argv.slice(2);
const argVal = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const useSim = args.includes("--sim");
let logFile = argVal("--log");

function log(level: "info" | "warn" | "error", message: string) {
  const line = `${new Date().toISOString()} [${level}] ${message}`;
  if (logFile) {
    try {
      fs.appendFileSync(logFile, line + "\n");
    } catch {
      /* ignore */
    }
  }
  notify("log", { level, message });
}

// ------------------------------------------------------------------- state

let ds: DebuggerScripting | undefined;
const sessions = new Map<string, DebugSession>();
const halted = new Map<string, boolean>();
let pollKeys: string[] = [];
let pollMs = 50;
let pollTimer: NodeJS.Timeout | undefined;
let sampler: SamplerParams | undefined;
let samplerTimer: NodeJS.Timeout | undefined;
let samplerSeq = 0;
let socket: net.Socket | undefined;
let busy = false;

function notify(method: string, params: unknown) {
  if (socket && !socket.destroyed) socket.write(encode({ method, params }) + "\n");
}

function session(key: string): DebugSession {
  const s = sessions.get(key);
  if (!s) throw new Error(`no open session "${key}"`);
  return s;
}

function toNum(v: Value): number {
  return Number(typeof v === "bigint" ? v : BigInt(v));
}

/** Read `length` bytes; uses 32-bit accesses when aligned (fewer, faster probe transactions). */
function readBlock(s: DebugSession, address: number, length: number): Uint8Array {
  const out = new Uint8Array(length);
  if (address % 4 === 0 && length % 4 === 0) {
    const words = s.memory.read(BigInt(address), length / 4, 32);
    words.forEach((w, i) => {
      let v = toNum(w) >>> 0;
      for (let k = 0; k < 4; k++) {
        out[i * 4 + k] = v & 0xff;
        v >>>= 8;
      }
    });
    return out;
  }
  const bytes = s.memory.read(BigInt(address), length, 8);
  bytes.forEach((b, i) => (out[i] = toNum(b) & 0xff));
  return out;
}

function writeBlock(s: DebugSession, address: number, data: Uint8Array) {
  if (address % 4 === 0 && data.length % 4 === 0) {
    const words: bigint[] = [];
    for (let i = 0; i < data.length; i += 4) {
      words.push(BigInt((data[i] | (data[i + 1] << 8) | (data[i + 2] << 16) | (data[i + 3] << 24)) >>> 0));
    }
    s.memory.write(BigInt(address), words, 32);
    return;
  }
  if (address % 2 === 0 && data.length % 2 === 0) {
    const half: bigint[] = [];
    for (let i = 0; i < data.length; i += 2) half.push(BigInt(data[i] | (data[i + 1] << 8)));
    s.memory.write(BigInt(address), half, 16);
    return;
  }
  s.memory.write(BigInt(address), Array.from(data, (b) => BigInt(b)), 8);
}

function resolvePath(obj: any, p: string): { fn: (...a: unknown[]) => unknown; self: any } {
  const parts = p.split(".");
  let self = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    self = self?.[parts[i]];
    if (self === undefined) throw new Error(`unknown API path "${p}"`);
  }
  const fn = self?.[parts[parts.length - 1]];
  if (typeof fn !== "function") throw new Error(`"${p}" is not an API function`);
  return { fn, self };
}

const STATE_CHANGING = /^target\.(run|halt|step\w*|reset|restart|connect|disconnect)$|^memory\.loadProgram$/;

function markRunning(key: string) {
  if (halted.get(key) !== false) {
    halted.set(key, false);
    notify("state", { key, halted: false });
  }
}

function checkState(key: string) {
  const s = sessions.get(key);
  if (!s) return;
  let h: boolean;
  try {
    h = s.target.isHalted();
  } catch {
    return;
  }
  if (halted.get(key) !== h) {
    halted.set(key, h);
    notify("state", { key, halted: h });
  }
}

// ----------------------------------------------------------------- methods

const handlers: Record<string, (p: any) => unknown> = {
  init(p: { ccsRoot?: string; timeoutMs?: number; logFile?: string }) {
    if (p.logFile) logFile = p.logFile;
    let initScripting: InitScripting;
    if (useSim) {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      initScripting = require("./sim/scripting").initScripting;
    } else {
      const root = p.ccsRoot ?? argVal("--ccs-root");
      if (!root) throw new Error("CCS root not set (setting am243x.ccsRoot)");
      const mod = path.join(root, "ccs", "scripting", "node_modules", "scripting");
      log("info", `loading CCS scripting from ${mod}`);
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      initScripting = require(mod).initScripting;
    }
    ds = initScripting({ suppressMessages: true, ...(p.logFile ? { logFile: p.logFile.replace(/(\.\w+)?$/, ".ds$1") } : {}) } as any);
    if (p.timeoutMs) ds.setScriptingTimeout(p.timeoutMs);
    const v = ds.versionInfo();
    log("info", `debugger version ${v.version}${useSim ? " (simulator)" : ""}`);
    return { version: v.version, simulator: useSim, node: process.version };
  },

  configure(p: { ccxml: string }) {
    if (!ds) throw new Error("not initialised");
    const r = ds.configure(p.ccxml);
    log("info", `configured ${p.ccxml}: cores=${JSON.stringify(r.cores)} nonDebug=${JSON.stringify(r.nonDebugCores)}`);
    return r;
  },

  open(p: { key: string; pattern: string }) {
    if (!ds) throw new Error("not initialised");
    // match against the full core list first so that a clear error lists the candidates
    const { cores, nonDebugCores } = ds.listCores();
    const re = new RegExp(p.pattern, "i");
    const name = [...cores, ...nonDebugCores].find((n) => re.test(n));
    if (!name) throw new Error(`no core matches /${p.pattern}/i. Available: ${[...cores, ...nonDebugCores].join(", ")}`);
    const s = ds.openSession(name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    sessions.set(p.key, s);
    log("info", `session "${p.key}" -> ${s.getName()}`);
    return { name: s.getName() };
  },

  call(p: { key: string; path: string; args?: unknown[] }) {
    const s = session(p.key);
    const callArgs = p.args ?? [];
    // never block the bridge on run()
    if (p.path === "target.run" && callArgs.length === 0) callArgs.push(false);
    // A core can hit a breakpoint before the post-call isHalted() check; marking it running
    // first guarantees that the halt is reported as a state change.
    if (p.path === "target.run") markRunning(p.key);
    const { fn, self } = resolvePath(s, p.path);
    const t0 = Date.now();
    try {
      return fn.apply(self, callArgs);
    } finally {
      const dt = Date.now() - t0;
      if (dt > 500) log("info", `${p.key}.${p.path} took ${dt} ms`);
      if (STATE_CHANGING.test(p.path)) checkState(p.key);
    }
  },

  /** Calls on the DebuggerScripting object, e.g. simultaneous.run. */
  ds(p: { path: string; args?: unknown[] }) {
    if (!ds) throw new Error("not initialised");
    const { fn, self } = resolvePath(ds, p.path);
    if (p.path === "simultaneous.run") {
      const targets = (p.args?.[0] as string[]) ?? [];
      for (const [k, s] of sessions) if (targets.includes(s.getName())) markRunning(k);
    }
    const r = fn.apply(self, p.args ?? []);
    if (p.path.startsWith("simultaneous.")) for (const k of sessions.keys()) checkState(k);
    return r;
  },

  readMem(p: { key: string; address: number; length: number }) {
    return readBlock(session(p.key), p.address, p.length);
  },

  writeMem(p: { key: string; address: number; data: Uint8Array }) {
    writeBlock(session(p.key), p.address, p.data);
    return true;
  },

  /** Batch of reads in one round trip (used by views refreshing many registers). */
  readMany(p: { key: string; blocks: { address: number; length: number }[] }) {
    const s = session(p.key);
    return p.blocks.map((b) => {
      try {
        return readBlock(s, b.address, b.length);
      } catch (e) {
        return { error: (e as Error).message };
      }
    });
  },

  /** Read several registers; failures are returned per register. */
  readRegs(p: { key: string; names: string[] }) {
    const s = session(p.key);
    return p.names.map((n) => {
      try {
        return s.registers.read(n);
      } catch (e) {
        return { error: (e as Error).message };
      }
    });
  },

  poll(p: { keys: string[]; intervalMs?: number }) {
    pollKeys = p.keys;
    pollMs = Math.max(10, p.intervalMs ?? 50);
    for (const k of pollKeys) checkState(k);
    schedulePoll();
    return true;
  },

  sampler(p: SamplerParams | null) {
    sampler = p && Array.isArray(p.blocks) && p.blocks.length ? p : undefined;
    scheduleSampler(0);
    return true;
  },

  runScript(p: { path: string }) {
    if (!ds) throw new Error("not initialised");
    const abs = path.resolve(p.path);
    delete require.cache[abs];
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const mod = require(abs);
    const fn = typeof mod === "function" ? mod : mod?.default;
    if (typeof fn !== "function") throw new Error(`${abs} must export a function (ds, sessions, require) => void`);
    const r = fn(ds, Object.fromEntries(sessions), require);
    return r === undefined ? null : r;
  },

  launchCCS() {
    if (!ds?.launchCCS) throw new Error("launchCCS is not available");
    ds.launchCCS("detached");
    return true;
  },

  shutdown() {
    setTimeout(() => {
      try {
        ds?.shutdown();
      } catch {
        /* ignore */
      }
      process.exit(0);
    }, 10);
    return true;
  },
};

// ------------------------------------------------------- background tasks

function schedulePoll() {
  if (pollTimer) clearTimeout(pollTimer);
  if (!pollKeys.length) return;
  pollTimer = setTimeout(() => {
    pollTimer = undefined;
    if (!busy) for (const k of pollKeys) checkState(k);
    schedulePoll();
  }, pollMs);
}

function scheduleSampler(delay: number) {
  if (samplerTimer) clearTimeout(samplerTimer);
  samplerTimer = undefined;
  if (!sampler) return;
  samplerTimer = setTimeout(runSampler, delay);
}

function runSampler() {
  samplerTimer = undefined;
  const cfg = sampler;
  if (!cfg) return;
  const t0 = performance.now();
  if (!busy) {
    const s = sessions.get(cfg.key);
    const data: (Uint8Array | null)[] = [];
    const errors: (string | null)[] = [];
    let anyErr = false;
    for (const b of cfg.blocks) {
      if ((b.every ?? 1) > 1 && samplerSeq % (b.every ?? 1) !== 0) {
        data.push(null);
        errors.push(null);
        continue;
      }
      try {
        data.push(s ? readBlock(s, b.address, b.length) : null);
        errors.push(s ? null : `no session ${cfg.key}`);
        if (!s) anyErr = true;
      } catch (e) {
        data.push(null);
        errors.push((e as Error).message);
        anyErr = true;
      }
    }
    const t1 = performance.now();
    notify("samples", { seq: samplerSeq++, t: t0, dt: t1 - t0, data, ...(anyErr ? { errors } : {}) });
  }
  const elapsed = performance.now() - t0;
  scheduleSampler(Math.max(0, cfg.intervalMs - elapsed));
}

// ------------------------------------------------------------------ server

function handleLine(line: string) {
  if (!line.trim()) return;
  let req: RpcRequest;
  try {
    req = decode(line);
  } catch (e) {
    log("error", `bad request: ${(e as Error).message}`);
    return;
  }
  const h = handlers[req.method];
  let reply: unknown;
  busy = true;
  try {
    if (!h) throw new Error(`unknown method ${req.method}`);
    reply = { id: req.id, result: h(req.params ?? {}) ?? null };
  } catch (e) {
    const err = e as Error;
    reply = { id: req.id, error: { message: err?.message ?? String(e), name: err?.name } };
    if (req.method !== "readMem" && req.method !== "readMany") log("warn", `${req.method} ${JSON.stringify(req.params, (_k, v) => (typeof v === "bigint" ? `0x${v.toString(16)}` : v instanceof Uint8Array ? `<${v.length} bytes>` : v))} failed: ${err?.message}`);
  } finally {
    busy = false;
  }
  socket?.write(encode(reply) + "\n");
}

const server = net.createServer((sock) => {
  if (socket) {
    sock.destroy();
    return;
  }
  socket = sock;
  sock.setNoDelay(true);
  let buf = "";
  sock.setEncoding("utf8");
  sock.on("data", (chunk: string) => {
    buf += chunk;
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      handleLine(line);
    }
  });
  sock.on("close", () => {
    // extension went away: release the debugger
    try {
      ds?.shutdown();
    } catch {
      /* ignore */
    }
    process.exit(0);
  });
  sock.on("error", () => undefined);
});

server.listen(0, "127.0.0.1", () => {
  const addr = server.address() as net.AddressInfo;
  process.stdout.write(`${BRIDGE_PORT_MARKER}${addr.port}\n`);
});

process.on("uncaughtException", (e) => {
  log("error", `uncaught: ${e?.stack ?? e}`);
});
