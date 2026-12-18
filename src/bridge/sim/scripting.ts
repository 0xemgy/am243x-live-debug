/**
 * Simulator implementation of the CCS Scripting API surface in ../ccsApi.ts.
 * Mirrors real behaviour where it matters to the bridge: core sessions refuse memory
 * access while running, the DAP session reads the system bus at any time, run(false)
 * returns immediately, values come back as BigInt, etc.
 */
import { callSite } from "./frames";
import type { BreakpointProperty, DebugSession, DebuggerScripting, InitScripting, Value } from "../ccsApi";
import { SIM_PERIPHERALS, SimCore, SimError, SimSoc, CORE_REGS, BANKED_REGS, VFP_REGS, CP15_REGS } from "./soc";
import { DwarfInfo, resolveType } from "../../dwarf/dwarf";
import { decodeScalar, scalarInfo } from "../../dwarf/values";

const big = (v: Value | boolean): bigint => (typeof v === "bigint" ? v : typeof v === "boolean" ? (v ? 1n : 0n) : BigInt(v));

function wordsToBytes(values: Value[], bitSize: number): Uint8Array {
  const n = bitSize / 8;
  const out = new Uint8Array(values.length * n);
  values.forEach((v, i) => {
    let b = BigInt.asUintN(bitSize, big(v));
    for (let k = 0; k < n; k++) {
      out[i * n + k] = Number(b & 0xffn);
      b >>= 8n;
    }
  });
  return out;
}

function bytesToWords(b: Uint8Array, bitSize: number): bigint[] {
  const n = bitSize / 8;
  const out: bigint[] = [];
  for (let i = 0; i + n <= b.length; i += n) {
    let v = 0n;
    for (let k = n - 1; k >= 0; k--) v = (v << 8n) | BigInt(b[i + k]);
    out.push(v);
  }
  return out;
}

interface Ctx {
  soc: SimSoc;
  core?: SimCore; // undefined for the DAP session
}

function memRead(ctx: Ctx, addr: number, len: number): Uint8Array {
  if (ctx.core) {
    if (!ctx.core.connected) throw new SimError("Target not connected");
    if (ctx.core.running) throw new SimError("Cannot read memory while the target is running (core context)");
    return ctx.core.read(addr, len);
  }
  ctx.soc.checkReadable(addr, len);
  return ctx.soc.mem.read(addr, len);
}

function memWrite(ctx: Ctx, addr: number, data: Uint8Array) {
  if (ctx.core) {
    if (!ctx.core.connected) throw new SimError("Target not connected");
    if (ctx.core.running) throw new SimError("Cannot write memory while the target is running (core context)");
    ctx.core.write(addr, data);
    return;
  }
  ctx.soc.checkReadable(addr, data.length);
  ctx.soc.mem.write(addr, data);
}

// ----------------------------------------------------- tiny GEL evaluator

function evaluate(ctx: Ctx, expr: string): Value | undefined {
  const core = ctx.core;
  // simulator only: SimFault(dataAbort|prefetchAbort|undefined[, address[, fsr]]) makes the core take that exception at its next step
  const sf = /^\s*SimFault\(\s*(dataAbort|prefetchAbort|undefined)\s*(?:,\s*(0x[0-9a-f]+|\d+)\s*)?(?:,\s*(0x[0-9a-f]+|\d+)\s*)?\)\s*$/i.exec(expr);
  if (sf && core) {
    const kind = sf[1] as "dataAbort" | "prefetchAbort" | "undefined";
    core.pendingFault = { kind, address: sf[2] ? Number(sf[2]) : 0, fsr: sf[3] ? Number(sf[3]) : kind === "dataAbort" ? 0x80d : 0x00d };
    return 0n;
  }
  const tokens = expr.match(/0x[0-9a-fA-F]+|\d+\.\d*|\d+|[A-Za-z_]\w*|::|[&*+\-()]/g) ?? [];
  let i = 0;
  const peek = () => tokens[i];
  const next = () => tokens[i++];
  const d: DwarfInfo | undefined = core?.dwarf;

  const varAddr = (name: string): { addr: number; v: any } | undefined => {
    if (!d || !core) return undefined;
    const { func, vars } = d.scopeAt(core.pc);
    const local = vars.find((v) => v.name === name);
    if (local && func) {
      const sp = Number(core.regs.get("SP") ?? 0n);
      const fb = d.frameBaseFor(func, { pc: core.pc, readReg: (r) => (r === 13 || r === 11 ? sp : Number(core.regs.get(`R${r}`) ?? 0n)) });
      const loc = d.evalLocation(local, { pc: core.pc, frameBase: fb, readReg: (r) => (r === 13 || r === 11 ? sp : Number(core.regs.get(`R${r}`) ?? 0n)) });
      if (loc.kind === "memory") return { addr: loc.address, v: local };
      return undefined;
    }
    const g = d.global(name);
    if (g?.address !== undefined) return { addr: g.address, v: g };
    return undefined;
  };

  const primary = (): bigint | number => {
    const t = next();
    if (t === undefined) throw new SimError(`syntax error in "${expr}"`);
    if (t === "(") {
      const v = sum();
      next();
      return v;
    }
    if (t === "-") return -toNum(primary());
    if (t === "&") {
      const name = next();
      const va = varAddr(name);
      if (va) return BigInt(va.addr);
      const f = d?.functionByName(name);
      if (f) return BigInt(f.low);
      throw new SimError(`identifier not found: ${name}`);
    }
    if (t === "*") {
      const a = toNum(primary());
      return bytesToWords(memRead(ctx, Number(a), 4), 32)[0];
    }
    if (/^0x/i.test(t)) return BigInt(t);
    if (/^\d+\.\d*$/.test(t)) return Number(t);
    if (/^\d+$/.test(t)) return BigInt(t);
    if (t === "sizeof") {
      next();
      const name = next();
      next();
      const va = varAddr(name);
      if (!va) throw new SimError(`identifier not found: ${name}`);
      return BigInt(va.v.type.size);
    }
    // registers
    const reg = t.toUpperCase();
    if (core && core.regs.has(reg)) {
      if (core.running) throw new SimError("Cannot read registers while the target is running");
      return core.regs.get(reg)!;
    }
    const va = varAddr(t);
    if (va) {
      const s = scalarInfo(va.v.type);
      if (!s) return BigInt(va.addr); // aggregates evaluate to their address (like GEL)
      const v = decodeScalar(memRead(ctx, va.addr, s.size), 0, va.v.type);
      return typeof v === "number" && !Number.isInteger(v) ? v : BigInt(v ?? 0);
    }
    const f = d?.functionByName(t);
    if (f) return BigInt(f.low);
    throw new SimError(`identifier not found: ${t}`);
  };
  const toNum = (v: bigint | number) => (typeof v === "bigint" ? v : v);
  const sum = (): bigint | number => {
    let v = primary();
    while (peek() === "+" || peek() === "-") {
      const op = next();
      const r = primary();
      if (typeof v === "bigint" && typeof r === "bigint") v = op === "+" ? v + r : v - r;
      else v = op === "+" ? Number(v) + Number(r) : Number(v) - Number(r);
    }
    return v;
  };
  const result = sum();
  if (i < tokens.length) throw new SimError(`syntax error in "${expr}"`);
  return result;
}

// --------------------------------------------------------------- session

let nextBpId = 1;

function makeSession(soc: SimSoc, name: string, core?: SimCore): DebugSession {
  const ctx: Ctx = { soc, core };
  const needCore = () => {
    if (!core) throw new SimError(`Operation not supported on ${name}`);
    return core;
  };
  const needHalted = () => {
    const c = needCore();
    if (!c.connected) throw new SimError("Target not connected");
    if (c.running) throw new SimError("Target must be halted");
    c.syncFrame();
    return c;
  };
  const props = new Map<number, { type: number; values: Map<string, boolean | Value> }>();

  const resolveLocation = (loc: Value | string, line?: number): number => {
    const c = needCore();
    if (line !== undefined) {
      const r = c.dwarf?.addressesForLine(String(loc), line);
      if (!r || !r.addresses.length) throw new SimError(`No code at ${loc}:${line}`);
      return r.addresses[0];
    }
    if (typeof loc === "string" && !/^(0x[0-9a-f]+|\d+)$/i.test(loc)) {
      const sym = c.dwarf?.functionByName(loc.trim());
      if (sym) return sym.low;
      return Number(evaluate(ctx, loc));
    }
    return Number(big(loc));
  };

  const api: DebugSession = {
    getName: () => name,
    getPartNum: () => "AM2434_ALX",
    close: () => undefined,
    target: {
      connect: () => {
        if (core) core.connected = true;
        soc.connected.add(name);
      },
      disconnect: () => {
        if (core) {
          core.connected = false;
          core.running = false;
        }
        soc.connected.delete(name);
      },
      isConnected: () => (core ? core.connected : soc.connected.has(name)),
      getResets: () => ({ "CPU Reset": true, "System Reset": true }),
      reset: (type?: string) => {
        if (type === "System Reset") for (const c of soc.cores) c.reset();
        else needCore().reset();
      },
      run: (waitForHalt = true) => {
        const c = needCore();
        soc.run(c);
        if (waitForHalt) throw new SimError("simulator: run(true) would block; the bridge always uses run(false)");
      },
      halt: () => {
        const c = needCore();
        if (c.running) {
          c.haltReason = "user";
          soc.halt(c);
        }
      },
      waitForHalt: () => {
        if (needCore().running) throw new SimError("simulator: waitForHalt on a running core would block");
      },
      isHalted: () => {
        const c = needCore();
        return c.connected && !c.running;
      },
      stepInto: (asm = false) => {
        const c = needHalted();
        if (asm) {
          if (c.step()) c.haltReason = "breakpoint";
          else c.haltReason = "step";
        } else c.stepLine(false);
      },
      stepOver: (asm = false) => {
        const c = needHalted();
        if (asm) {
          c.step();
          c.haltReason = "step";
        } else c.stepLine(true);
      },
      stepOut: () => needHalted().stepOut(),
      restart: () => needHalted().restart(),
    },
    memory: {
      loadProgram: (path: string) => needHalted().loadProgram(path),
      verifyProgram: () => undefined,
      read: (loc, count, bitSize = 32) => bytesToWords(memRead(ctx, Number(big(loc)), (count * bitSize) / 8), bitSize),
      readOne: (loc, bitSize = 32) => bytesToWords(memRead(ctx, Number(big(loc)), bitSize / 8), bitSize)[0],
      write: (loc, values, bitSize = 32) => memWrite(ctx, Number(big(loc)), wordsToBytes(Array.isArray(values) ? values : [values], bitSize)),
      fill: (loc, count, value, bitSize = 32) => memWrite(ctx, Number(big(loc)), wordsToBytes(new Array(count).fill(value), bitSize)),
    },
    symbols: {
      load: (path) => needCore().loadSymbols(path),
      add: (path) => needCore().loadSymbols(path),
      unloadAllSymbols: () => {
        needCore().dwarf = undefined;
      },
      getAddress: (sym) => {
        const d = needCore().dwarf;
        const f = d?.functionByName(sym);
        if (f) return BigInt(f.low);
        const g = d?.global(sym);
        return g?.address !== undefined ? BigInt(g.address) : null;
      },
      lookupSymbols: (start) => {
        const d = needCore().dwarf;
        const a = Number(big(start));
        const out: string[] = [];
        for (const f of d?.functions ?? []) if (f.low === a) out.push(f.name);
        for (const [n, vs] of d?.globals ?? []) if (vs.some((v) => v.address === a)) out.push(n);
        return out;
      },
    },
    breakpoints: {
      add: (loc, line) => {
        const c = needCore();
        const address = resolveLocation(loc, line);
        const id = nextBpId++;
        c.breakpoints.set(id, { id, kind: "bp", address, length: 4, access: "Read or Write", skip: 0, hits: 0, hw: false });
        return id;
      },
      remove: (id) => {
        if (!needCore().breakpoints.delete(id)) throw new SimError(`no breakpoint with id ${id}`);
      },
      removeAll: () => needCore().breakpoints.clear(),
      createProperties: (type) => {
        const id = nextBpId++;
        const values = new Map<string, boolean | Value>();
        if (type === 1) values.set("Hardware Configuration.Type", "Breakpoint");
        values.set("Hardware Configuration.Location", 0n);
        values.set("Debugger Response.Skip Count", 0n);
        props.set(id, { type: type ?? 0, values });
        return id;
      },
      setProperty: (id, prop, value) => {
        const p = props.get(id);
        if (!p) throw new SimError(`unknown property set ${id}`);
        const known = api.breakpoints.getDetailedProperties(id).map((x) => x.id);
        if (!known.includes(prop)) throw new SimError(`unknown breakpoint property "${prop}"`);
        p.values.set(prop, value);
        if (prop === "Hardware Configuration.Type" && value === "Watchpoint") {
          p.values.delete("Hardware Configuration.Location");
          p.values.set("Hardware Configuration.Type.Location", 0n);
          p.values.set("Hardware Configuration.Type.Memory", "Write");
          p.values.set("Hardware Configuration.Type.Data Size", 4n);
        }
      },
      getProperty: (id, prop) => {
        const v = props.get(id)?.values.get(prop);
        if (v === undefined) throw new SimError(`unknown breakpoint property "${prop}"`);
        return v;
      },
      getDetailedProperties: (id) => {
        const p = props.get(id);
        if (!p) throw new SimError(`unknown property set ${id}`);
        const out: BreakpointProperty[] = [];
        for (const [k, v] of p.values) {
          const prop: BreakpointProperty = { id: k, description: k.split(".").pop()!, type: "int", value: v };
          if (k.endsWith("Location")) prop.type = "location";
          if (k === "Hardware Configuration.Type") {
            prop.type = "string";
            prop.allowedValues = ["Breakpoint", "Watchpoint", "Counter"];
          }
          if (k.endsWith(".Memory")) {
            prop.type = "string";
            prop.allowedValues = ["Read", "Write", "Read or Write"];
          }
          out.push(prop);
        }
        return out;
      },
      addWithProperties: (pid) => {
        const c = needCore();
        const p = props.get(pid);
        if (!p) throw new SimError(`unknown property set ${pid}`);
        const isWp = p.values.get("Hardware Configuration.Type") === "Watchpoint";
        const loc = p.values.get(isWp ? "Hardware Configuration.Type.Location" : "Hardware Configuration.Location")!;
        const address = resolveLocation(loc as Value);
        // the R5F debug unit has 8 breakpoint and 8 watchpoint comparators
        const kind = isWp ? "wp" : "bp";
        if (p.type === 1 && [...c.breakpoints.values()].filter((b) => b.hw && b.kind === kind).length >= 8) {
          throw new SimError(`no free hardware ${isWp ? "watchpoint" : "breakpoint"} resource`);
        }
        const id = nextBpId++;
        c.breakpoints.set(id, {
          id,
          kind: isWp ? "wp" : "bp",
          address,
          length: Number(big((p.values.get("Hardware Configuration.Type.Data Size") as Value) ?? 4)),
          access: (p.values.get("Hardware Configuration.Type.Memory") as any) ?? "Write",
          skip: Number(big((p.values.get("Debugger Response.Skip Count") as Value) ?? 0)),
          hits: 0,
          hw: p.type === 1,
        });
        props.delete(pid);
        return id;
      },
    },
    callstack: {
      fetch: () => {
        const c = needHalted();
        const d = c.dwarf;
        const frame = (pc: number) => {
          const f = d?.findFunction(pc);
          const l = d?.lineForAddress(pc);
          return {
            functionName: f?.name,
            sourceLine: l ? { path: l.file, line: l.line, column: l.column } : undefined,
            pc: "0x" + pc.toString(16).toUpperCase().padStart(8, "0"),
            locals: d ? d.scopeAt(pc).vars.map((v) => v.name) : [],
          };
        };
        const frames = [frame(c.pc)];
        const fn = d?.findFunction(c.pc);
        const main = d?.functionByName("main");
        if (fn && main && fn !== main) {
          // caller frame: the return address of main's call to this function (as the hardware would show)
          const ret = callSite(d!, main, fn) ?? c.trace.find((a) => a >= main.low && a < main.high && a > main.low + 16) ?? main.low;
          frames.push(frame(ret));
        }
        return { frames, reasonUnwindHalted: "" };
      },
    },
    expressions: { evaluate: (expr) => evaluate(ctx, expr) },
    registers: {
      read: (reg) => {
        const c = needHalted();
        const key = reg.toUpperCase();
        if (key === "R13") return c.regs.get("SP")!;
        if (key === "R14") return c.regs.get("LR")!;
        if (key === "R15") return c.regs.get("PC")!;
        const p = periphReg(reg);
        if (p) return bytesToWords(soc.mem.read(p.address, 4), 32)[0];
        if (!c.regs.has(key)) throw new SimError(`unknown register ${reg}`);
        return c.regs.get(key)!;
      },
      write: (reg, value) => {
        const c = needHalted();
        const key = reg.toUpperCase();
        const p = periphReg(reg);
        if (p) {
          soc.mem.write(p.address, wordsToBytes([value], 32));
          return;
        }
        const k = key === "R13" ? "SP" : key === "R14" ? "LR" : key === "R15" ? "PC" : key;
        if (!c.regs.has(k)) throw new SimError(`unknown register ${reg}`);
        c.regs.set(k, BigInt.asUintN(64, big(value)));
        if (k === "PC") {
          const idx = c.trace.indexOf(Number(big(value)));
          if (idx >= 0) c.traceIdx = idx;
        }
      },
      getRegisterGroups: (groupId) => {
        const g = groupId ?? "";
        const regs = (names: string[]) => names.map((n) => ({ id: n, name: n, readable: true, writable: n !== "CP15_MPU_TYPE" }));
        if (!g) {
          return {
            registers: [],
            groups: [
              { id: "Core Registers", name: "Core Registers" },
              { id: "Banked Registers", name: "Banked Registers" },
              { id: "VFP", name: "VFP Registers" },
              { id: "CP15", name: "CP15" },
              { id: "Peripherals", name: "Peripherals" },
            ],
          };
        }
        if (g === "Core Registers") return { registers: regs(CORE_REGS), groups: [] };
        if (g === "Banked Registers") return { registers: regs(BANKED_REGS), groups: [] };
        if (g === "VFP") return { registers: regs(VFP_REGS), groups: [] };
        if (g === "CP15") return { registers: regs(CP15_REGS), groups: [] };
        if (g === "Peripherals") return { registers: [], groups: SIM_PERIPHERALS.map((p) => ({ id: `Peripherals.${p.name}`, name: p.name })) };
        const per = SIM_PERIPHERALS.find((p) => `Peripherals.${p.name}` === g);
        if (per) {
          return {
            registers: per.registers.map((r) => ({ id: `${per.name}_${r.name}`, name: r.name, location: BigInt(per.base + r.offset), readable: true, writable: r.writable })),
            groups: [],
          };
        }
        throw new SimError(`unknown register group ${g}`);
      },
      getBitfields: (registerId) => {
        const p = periphReg(registerId);
        if (p) return p.reg.bitfields.map((b) => ({ id: `${registerId}.${b.name}`, name: b.name, start: b.start, stop: b.stop, readable: true, writable: b.writable }));
        if (registerId === "CPSR" || registerId === "SPSR") {
          return [
            { id: `${registerId}.M`, name: "M", start: 0, stop: 4, readable: true, writable: true },
            { id: `${registerId}.T`, name: "T", start: 5, stop: 5, readable: true, writable: true },
            { id: `${registerId}.F`, name: "F", start: 6, stop: 6, readable: true, writable: true },
            { id: `${registerId}.I`, name: "I", start: 7, stop: 7, readable: true, writable: true },
            { id: `${registerId}.A`, name: "A", start: 8, stop: 8, readable: true, writable: true },
            { id: `${registerId}.E`, name: "E", start: 9, stop: 9, readable: true, writable: true },
            { id: `${registerId}.GE`, name: "GE", start: 16, stop: 19, readable: true, writable: true },
            { id: `${registerId}.Q`, name: "Q", start: 27, stop: 27, readable: true, writable: true },
            { id: `${registerId}.V`, name: "V", start: 28, stop: 28, readable: true, writable: true },
            { id: `${registerId}.C`, name: "C", start: 29, stop: 29, readable: true, writable: true },
            { id: `${registerId}.Z`, name: "Z", start: 30, stop: 30, readable: true, writable: true },
            { id: `${registerId}.N`, name: "N", start: 31, stop: 31, readable: true, writable: true },
          ];
        }
        return [];
      },
    },
    settings: {
      get: (id) => {
        const v = needCore().settings.get(id);
        if (v === undefined) throw new SimError(`unknown setting ${id}`);
        return v;
      },
      set: (id, v) => {
        if (!needCore().settings.has(id)) throw new SimError(`unknown setting ${id}`);
        needCore().settings.set(id, v);
      },
      getDetailedSettings: () => [...needCore().settings].map(([id, value]) => ({ id, name: id, type: typeof value === "boolean" ? "bool" : typeof value === "number" ? "numeric" : "string", value })),
    },
    globalBreakpoint: {
      enable: () => {
        needCore().globalBp = true;
      },
      disable: () => {
        needCore().globalBp = false;
      },
    },
    armAdvancedFeatures: {
      listSupportedActions: () => [
        { action: "FlushAllCaches", description: "Write back and invalidate all caches" },
        { action: "InvalidateAllCaches", description: "Invalidate all caches" },
      ],
      performAction: () => undefined,
    },
  };
  return api;

  function periphReg(id: string) {
    for (const p of SIM_PERIPHERALS) {
      for (const r of p.registers) {
        if (id === `${p.name}_${r.name}`) return { reg: r, address: p.base + r.offset };
      }
    }
    return undefined;
  }
}

export const initScripting: InitScripting = () => {
  const soc = new SimSoc();
  const sessions = new Map<string, DebugSession>();
  let configured = false;
  const allNames = () => [...soc.cores.map((c) => c.name), soc.dapName];
  const ds: DebuggerScripting = {
    versionInfo: () => ({ version: "21.0.0.0-sim", major: 21, minor: 0, revision: 0, build: 0 }),
    configure: () => {
      if (configured) throw new SimError("debugger already configured; call deconfigure() first");
      configured = true;
      return { cores: allNames(), nonDebugCores: [] };
    },
    deconfigure: () => {
      configured = false;
      sessions.clear();
      soc.stop();
    },
    listCores: () => ({ cores: configured ? allNames() : [], nonDebugCores: [] }),
    openSession: (pattern) => {
      if (!configured) throw new SimError("debugger not configured");
      const re = pattern instanceof RegExp ? pattern : new RegExp(pattern ?? "");
      const name = allNames().find((n) => re.test(n));
      if (!name) throw new SimError(`no core matches ${pattern}`);
      let s = sessions.get(name);
      if (!s) {
        s = makeSession(soc, name, soc.cores.find((c) => c.name === name));
        sessions.set(name, s);
      }
      return s;
    },
    setScriptingTimeout: () => undefined,
    getScriptingTimeout: () => 0,
    shutdown: () => soc.stop(),
    launchCCS: () => {
      throw new SimError("launchCCS is not available in the simulator");
    },
    getInstanceHandle: () => 0,
    simultaneous: {
      run: (targets, waitForHalt = true) => {
        if (waitForHalt) throw new SimError("simulator: simultaneous.run with waitForHalt would block");
        for (const t of targets) {
          const c = soc.cores.find((x) => x.name === t);
          if (!c) throw new SimError(`unknown target ${t}`);
          soc.run(c);
        }
      },
      halt: (targets) => {
        for (const t of targets) {
          const c = soc.cores.find((x) => x.name === t);
          if (c?.running) {
            c.haltReason = "user";
            c.running = false;
          }
        }
      },
      asmStepInto: (targets) => {
        for (const t of targets) soc.cores.find((x) => x.name === t)?.step();
      },
    },
  };
  return ds;
};

// for tests
export { resolveType };
