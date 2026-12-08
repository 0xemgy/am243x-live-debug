import { EventEmitter } from "events";
import * as fs from "fs";
import * as path from "path";
import { BridgeClient } from "./bridgeClient";
import { DwarfInfo } from "../dwarf/dwarf";
import { defaultTcmMap, localToGlobal, TcmMap } from "../common/addrmap";
import { LogNotification, SamplerBlock, SamplesNotification, StateNotification } from "../common/protocol";

export interface CoreConfig {
  name: string;
  match: string;
  program?: string;
  load?: "program" | "symbols" | "none";
  tcm?: { atcmGlobal?: string; btcmGlobal?: string };
  runToMain?: boolean;
  globalBreakpoint?: boolean;
}

export interface TargetConfig {
  backend: "ccs" | "simulator";
  ccsRoot?: string;
  ccxml?: string;
  initScript?: string;
  dapCore?: string;
  cores: CoreConfig[];
  resetOnConnect?: boolean;
  haltOnConnect?: boolean;
  bridgeLog?: string;
  openCcsSideBySide?: boolean;
  /** Path of dist/bridge.js */
  bridgeScript: string;
  /** Node executable override (defaults: CCS node for 'ccs', current runtime for 'simulator'). */
  nodePath?: string;
}

export type HaltReason = "entry" | "step" | "pause" | "breakpoint" | "data breakpoint" | "exception" | "goto" | "halt";

export class Core {
  halted = true;
  fullName = "";
  dwarf?: DwarfInfo;
  globalBp = false;
  /** Reason to report for the next halt (set by whoever started the operation). */
  pendingReason?: HaltReason;
  lastReason: HaltReason = "entry";
  readonly tcm: TcmMap;
  constructor(public readonly index: number, public readonly config: CoreConfig) {
    this.tcm = defaultTcmMap(config.match + " " + config.name, index, config.tcm);
  }
  get key() {
    return `core${this.index}`;
  }
  get name() {
    return this.config.name;
  }
}

export class TargetError extends Error {}

/** Locate the CCS root: explicit value, else newest C:/ti/ccs* (or ~/ti/ccs*) with scripting support. */
export function findCcsRoot(explicit?: string): string | undefined {
  const ok = (p: string) => fs.existsSync(path.join(p, "ccs", "scripting"));
  if (explicit) return explicit;
  const bases = process.platform === "win32" ? ["C:/ti", "D:/ti"] : [path.join(process.env.HOME ?? "", "ti"), "/opt/ti"];
  const found: string[] = [];
  for (const b of bases) {
    try {
      for (const d of fs.readdirSync(b)) if (/^ccs/i.test(d) && ok(path.join(b, d))) found.push(path.join(b, d));
    } catch {
      /* not there */
    }
  }
  found.sort((a, b) => (path.basename(b).localeCompare(path.basename(a), undefined, { numeric: true })));
  return found[0];
}

export function ccsNodePath(ccsRoot: string): string | undefined {
  const exe = process.platform === "win32" ? "node.exe" : "node";
  for (const p of [path.join(ccsRoot, "ccs", "tools", "node", exe), path.join(ccsRoot, "ccs", "tools", "node", "bin", exe)]) {
    if (fs.existsSync(p)) return p;
  }
  return undefined;
}

/**
 * One debug connection to the SoC: the bridge process, one CCS session per core and one
 * on the debug access port. Events:
 *  - 'state' (core: Core, halted: boolean)
 *  - 'samples' (SamplesNotification)
 *  - 'log' (LogNotification)
 *  - 'exit' (reason: string)
 */
export class Target extends EventEmitter {
  readonly cores: Core[];
  dapKey?: string;
  version = "";
  isSimulator = false;
  private disposed = false;
  private quietCores = new Map<Core, number>();

  /** True while a short internal halt (e.g. to set a breakpoint) is in progress. */
  isQuiet(core: Core): boolean {
    return (this.quietCores.get(core) ?? 0) > 0;
  }

  /**
   * Run fn with the core halted. If it was running it is halted, fn runs, and the core is
   * resumed; listeners see isQuiet(core) === true for the whole operation so the UI does not
   * report a stop.
   */
  async withCoreHalted<T>(core: Core, fn: () => Promise<T>): Promise<T> {
    if (core.halted && !this.isQuiet(core)) return fn();
    this.quietCores.set(core, (this.quietCores.get(core) ?? 0) + 1);
    const wasRunning = !core.halted;
    try {
      if (wasRunning) {
        await this.call(core.key, "target.halt");
        core.halted = true;
      }
      return await fn();
    } finally {
      if (wasRunning) await this.call(core.key, "target.run", false).catch(() => undefined);
      // keep quiet until the bridge's state reports for this operation have arrived
      setTimeout(() => this.quietCores.set(core, Math.max(0, (this.quietCores.get(core) ?? 1) - 1)), 150);
    }
  }

  private constructor(public readonly client: BridgeClient, public readonly config: TargetConfig) {
    super();
    this.cores = config.cores.map((c, i) => new Core(i, c));
    client.on("notification", (method: string, params: any) => this.onNotification(method, params));
    client.on("exit", () => {
      if (!this.disposed) this.emit("exit", "debugger bridge exited");
    });
    client.on("stderr", (t: string) => this.emit("log", { level: "warn", message: t.trimEnd() } satisfies LogNotification));
  }

  static async connect(config: TargetConfig, progress?: (msg: string) => void): Promise<Target> {
    const say = (m: string) => progress?.(m);
    let nodePath = config.nodePath;
    const args: string[] = [];
    let ccsRoot: string | undefined;
    if (config.backend === "simulator") {
      args.push("--sim");
      nodePath ??= process.execPath;
    } else {
      ccsRoot = findCcsRoot(config.ccsRoot);
      if (!ccsRoot) throw new TargetError("CCS installation not found. Set \"ccsRoot\" in launch.json or the am243x.ccsRoot setting (e.g. C:/ti/ccs2100).");
      if (!fs.existsSync(path.join(ccsRoot, "ccs", "scripting"))) throw new TargetError(`${ccsRoot} has no ccs/scripting folder. CCS 20 or newer is required.`);
      if (!config.ccxml) throw new TargetError("\"ccxml\" (target configuration file) is required for the ccs backend.");
      if (!fs.existsSync(config.ccxml)) throw new TargetError(`ccxml not found: ${config.ccxml}`);
      args.push("--ccs-root", ccsRoot);
      nodePath ??= ccsNodePath(ccsRoot) ?? process.execPath;
    }
    if (config.bridgeLog) args.push("--log", config.bridgeLog);
    for (const c of config.cores) {
      if (c.program && (c.load ?? "program") !== "none" && !fs.existsSync(c.program)) throw new TargetError(`${c.name}: program not found: ${c.program}`);
    }

    say("Starting debugger bridge…");
    const client = await BridgeClient.start({
      nodePath,
      bridgeScript: config.bridgeScript,
      args,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      startTimeoutMs: 30000,
    });
    const t = new Target(client, config);
    try {
      await t.setup(ccsRoot, say);
    } catch (e) {
      await t.dispose();
      throw e;
    }
    return t;
  }

  private async setup(ccsRoot: string | undefined, say: (m: string) => void) {
    const c = this.client;
    const info = await c.request("init", { ccsRoot, timeoutMs: 60000, logFile: this.config.bridgeLog });
    this.version = info.version;
    this.isSimulator = !!info.simulator;
    say(`Configuring debugger (${info.version})…`);
    await c.request("configure", { ccxml: this.config.ccxml ?? "simulator.ccxml" });

    for (const core of this.cores) {
      const r = await c.request("open", { key: core.key, pattern: core.config.match });
      core.fullName = r.name;
    }
    const dapPattern = this.config.dapCore ?? "CS_DAP_0";
    if (dapPattern) {
      try {
        await c.request("open", { key: "dap", pattern: dapPattern });
        this.dapKey = "dap";
      } catch (e) {
        this.emit("log", { level: "warn", message: `No debug access port session (${(e as Error).message}). Live watch and running memory reads are disabled.` });
      }
    }
    if (this.config.initScript) {
      say("Running init script…");
      await c.request("runScript", { path: this.config.initScript });
    }
    if (this.dapKey) {
      try {
        await this.call(this.dapKey, "target.connect");
      } catch (e) {
        this.emit("log", { level: "warn", message: `DAP connect: ${(e as Error).message}` });
      }
    }
    for (const core of this.cores) {
      say(`Connecting ${core.name}…`);
      await this.call(core.key, "target.connect");
      core.halted = await this.call(core.key, "target.isHalted");
    }
    if (this.config.resetOnConnect) {
      for (const core of this.cores) {
        await this.halt(core).catch(() => undefined);
        await this.call(core.key, "target.reset");
      }
    }
    for (const core of this.cores) {
      const mode = core.config.load ?? "program";
      if (core.config.runToMain === false) await this.call(core.key, "settings.set", "AutoRunToLabelOnRestart", false).catch(() => undefined);
      if (core.config.program && mode !== "none") {
        try {
          core.dwarf = DwarfInfo.fromBytes(fs.readFileSync(core.config.program));
          for (const w of core.dwarf.warnings) this.emit("log", { level: "warn", message: `${core.name}: ${w}` });
        } catch (e) {
          this.emit("log", { level: "warn", message: `${core.name}: cannot read debug info: ${(e as Error).message}` });
        }
      }
      if (mode === "program" && core.config.program) {
        say(`Loading ${path.basename(core.config.program)} on ${core.name}…`);
        if (!core.halted) await this.halt(core);
        await this.call(core.key, "memory.loadProgram", core.config.program);
      } else if (mode === "symbols" && core.config.program) {
        await this.call(core.key, "symbols.load", core.config.program);
      }
      if (this.config.haltOnConnect !== false && !(await this.call(core.key, "target.isHalted"))) await this.halt(core);
      if (core.config.globalBreakpoint) await this.setGlobalBreakpoint(core, true);
      core.halted = await this.call(core.key, "target.isHalted");
    }
    await c.request("poll", { keys: this.cores.map((x) => x.key), intervalMs: 40 });
    if (this.config.openCcsSideBySide) await c.request("launchCCS").catch((e: Error) => this.emit("log", { level: "warn", message: e.message }));
  }

  private onNotification(method: string, params: any) {
    if (method === "state") {
      const p = params as StateNotification;
      const core = this.cores.find((c) => c.key === p.key);
      if (!core || core.halted === p.halted) return; // initial/duplicate report
      core.halted = p.halted;
      if (p.halted) {
        core.lastReason = core.pendingReason ?? "halt";
        core.pendingReason = undefined;
      }
      this.emit("state", core, p.halted);
    } else if (method === "samples") {
      this.emit("samples", params as SamplesNotification);
    } else if (method === "log") {
      this.emit("log", params as LogNotification);
    }
  }

  core(key: string | number): Core {
    const c = typeof key === "number" ? this.cores[key] : this.cores.find((x) => x.key === key || x.name === key);
    if (!c) throw new TargetError(`unknown core ${key}`);
    return c;
  }

  call<T = any>(key: string, apiPath: string, ...args: unknown[]): Promise<T> {
    return this.client.request<T>("call", { key, path: apiPath, args });
  }

  // ------------------------------------------------------------ run control

  async run(core: Core) {
    core.pendingReason = undefined;
    await this.call(core.key, "target.run", false);
  }

  async halt(core: Core) {
    core.pendingReason = "pause";
    await this.call(core.key, "target.halt");
  }

  async runAll(cores = this.cores) {
    const targets = cores.filter((c) => c.halted);
    if (!targets.length) return;
    for (const c of targets) c.pendingReason = undefined;
    try {
      await this.client.request("ds", { path: "simultaneous.run", args: [targets.map((c) => c.fullName), false] });
    } catch {
      for (const c of targets) await this.run(c);
    }
  }

  async haltAll(cores = this.cores) {
    const targets = cores.filter((c) => !c.halted);
    if (!targets.length) return;
    for (const c of targets) c.pendingReason = "pause";
    try {
      await this.client.request("ds", { path: "simultaneous.halt", args: [targets.map((c) => c.fullName)] });
    } catch {
      for (const c of targets) await this.halt(c);
    }
  }

  async step(core: Core, kind: "into" | "over" | "out", instruction = false) {
    core.pendingReason = "step";
    if (kind === "out") await this.call(core.key, "target.stepOut");
    else await this.call(core.key, kind === "into" ? "target.stepInto" : "target.stepOver", instruction);
    core.pendingReason = undefined;
    core.lastReason = "step";
  }

  async reset(core: Core, type?: string) {
    if (!core.halted) await this.halt(core);
    await this.call(core.key, "target.reset", ...(type ? [type] : []));
  }

  async restart(core: Core) {
    if (!core.halted) await this.halt(core);
    await this.call(core.key, "target.restart");
  }

  async resetTypes(core: Core): Promise<string[]> {
    const r = await this.call<Record<string, boolean>>(core.key, "target.getResets");
    return Object.entries(r).filter(([, ok]) => ok).map(([k]) => k);
  }

  async setGlobalBreakpoint(core: Core, enable: boolean) {
    await this.call(core.key, enable ? "globalBreakpoint.enable" : "globalBreakpoint.disable");
    core.globalBp = enable;
  }

  // ----------------------------------------------------------------- memory

  /**
   * Read memory as the core sees it. Halted cores are read through the core (cache-coherent,
   * local TCM addresses). Running cores are read through the DAP on the system bus (TCM
   * addresses translated to their global alias); this is non-intrusive.
   */
  async readMemory(core: Core, address: number, length: number): Promise<Uint8Array> {
    const out = new Uint8Array(length);
    const CHUNK = 0x4000;
    for (let off = 0; off < length; off += CHUNK) {
      const n = Math.min(CHUNK, length - off);
      const part = await this.readRaw(core, address + off, n);
      out.set(part, off);
    }
    return out;
  }

  private async readRaw(core: Core, address: number, length: number): Promise<Uint8Array> {
    if (core.halted) {
      try {
        return await this.client.request<Uint8Array>("readMem", { key: core.key, address, length });
      } catch (e) {
        if (!this.dapKey) throw e;
        // fall through to the DAP (e.g. the core just started running)
      }
    }
    if (!this.dapKey) throw new TargetError(`${core.name} is running and no debug access port session is available`);
    return this.client.request<Uint8Array>("readMem", { key: this.dapKey, address: localToGlobal(core.tcm, address), length });
  }

  async writeMemory(core: Core, address: number, data: Uint8Array) {
    if (core.halted) {
      await this.client.request("writeMem", { key: core.key, address, data });
      return;
    }
    if (!this.dapKey) throw new TargetError(`${core.name} is running and no debug access port session is available`);
    await this.client.request("writeMem", { key: this.dapKey, address: localToGlobal(core.tcm, address), data });
  }

  /** System-bus (global) addresses, regardless of core state. */
  readGlobal(address: number, length: number): Promise<Uint8Array> {
    if (!this.dapKey) return Promise.reject(new TargetError("no debug access port session"));
    return this.client.request<Uint8Array>("readMem", { key: this.dapKey, address, length });
  }

  /** Several system-bus blocks in one round trip; a failing block yields an Error in its slot. */
  async readGlobalMany(blocks: { address: number; length: number }[]): Promise<(Uint8Array | Error)[]> {
    if (!this.dapKey) throw new TargetError("no debug access port session");
    const r: any[] = await this.client.request("readMany", { key: this.dapKey, blocks });
    return r.map((x) => (x instanceof Uint8Array ? x : new TargetError(x?.error ?? "read failed")));
  }

  writeGlobal(address: number, data: Uint8Array): Promise<void> {
    if (!this.dapKey) return Promise.reject(new TargetError("no debug access port session"));
    return this.client.request("writeMem", { key: this.dapKey, address, data });
  }

  // -------------------------------------------------------------- registers

  async readRegister(core: Core, name: string): Promise<bigint> {
    return BigInt(await this.call(core.key, "registers.read", name));
  }

  async readRegisters(core: Core, names: string[]): Promise<(bigint | undefined)[]> {
    const r: any[] = await this.client.request("readRegs", { key: core.key, names });
    return r.map((v) => (v && typeof v === "object" && "error" in v ? undefined : BigInt(v)));
  }

  async writeRegister(core: Core, name: string, value: bigint) {
    await this.call(core.key, "registers.write", name, value);
  }

  async evaluate(core: Core, expr: string): Promise<bigint | number | string | undefined> {
    const r = await this.call(core.key, "expressions.evaluate", expr);
    return r ?? undefined;
  }

  // ---------------------------------------------------------------- sampler

  /** Start/stop the non-intrusive sampler. Addresses are global (system bus). */
  async setSampler(blocks: SamplerBlock[], intervalMs: number) {
    if (!this.dapKey) throw new TargetError("live sampling needs a debug access port session (dapCore)");
    await this.client.request("sampler", blocks.length ? { key: this.dapKey, intervalMs, blocks } : null);
  }

  async runScript(file: string) {
    return this.client.request("runScript", { path: file });
  }

  async launchCcs() {
    return this.client.request("launchCCS");
  }

  async dispose() {
    if (this.disposed) return;
    this.disposed = true;
    await this.client.close();
  }
}
