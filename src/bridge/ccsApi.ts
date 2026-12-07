/**
 * The subset of the TI CCS Scripting API (CCS 20+, JavaScript) used by the bridge.
 * Source: CCS users guide, "Scripting → JavaScript API Reference".
 * The simulator (sim/) implements exactly this surface, so anything used here must
 * exist in the real API.
 */
export type Address = bigint | number | string;
export type Value = bigint | number | string;

export interface CoreList {
  cores: string[];
  nonDebugCores: string[];
}

export interface DebuggerScripting {
  versionInfo(): { version: string; major: number; minor: number; revision: number; build: number };
  configure(ccxml: string): CoreList;
  deconfigure(): void;
  listCores(): CoreList;
  openSession(pattern?: string | RegExp): DebugSession;
  setScriptingTimeout(ms: number): void;
  getScriptingTimeout(): number;
  shutdown(): void;
  launchCCS?(mode?: "waitUntilLaunch" | "waitUntilExit" | "detached"): void;
  getInstanceHandle?(): number;
  simultaneous: {
    run(targets: string[], waitForHalt?: boolean): void;
    halt(targets: string[]): void;
    asmStepInto(targets: string[]): void;
  };
}

export interface BreakpointProperty {
  id: string;
  description: string;
  type: "bool" | "int" | "location" | "string";
  value: boolean | Value;
  allowedValues?: Value[];
  allowedRange?: { min: Value; max: Value };
}

export interface DebugSession {
  getName(): string;
  getPartNum?(): string;
  close?(): void;
  target: {
    connect(): void;
    disconnect(): void;
    isConnected(): boolean;
    getResets(): Record<string, boolean>;
    reset(type?: string): void;
    run(waitForHalt?: boolean): void;
    halt(): void;
    waitForHalt(): void;
    isHalted(): boolean;
    stepInto(explicitlyAsm?: boolean): void;
    stepOver(explicitlyAsm?: boolean): void;
    stepOut(): void;
    restart(): void;
  };
  memory: {
    loadProgram(path: string, args?: string[]): void;
    verifyProgram?(path: string): void;
    read(location: Address, count: number, bitSize?: number): Value[];
    readOne(location: Address, bitSize?: number): Value;
    write(location: Address, values: Value[] | Value, bitSize?: number): void;
    fill?(location: Address, count: number, value: Value, bitSize?: number): void;
  };
  symbols: {
    load(path: string): void;
    add(path: string): void;
    unloadAllSymbols(): void;
    getAddress(symbol: string): Value | null;
    lookupSymbols(start: Address, length?: Value | null): string[];
  };
  breakpoints: {
    add(locOrFile: Address | string, line?: number): number;
    remove(id: number): void;
    removeAll(): void;
    createProperties(type?: number | null): number;
    setProperty(id: number, prop: string, value: boolean | Value): void;
    getProperty(id: number, prop: string): boolean | Value;
    setPropertySourceLocation?(id: number, prop: string, file: string, line: number): void;
    getDetailedProperties(id: number): BreakpointProperty[];
    addWithProperties(id: number): number;
  };
  callstack: {
    fetch(maxLevels?: number): {
      frames: { functionName?: string; sourceLine?: { path: string; line: number; column: number }; pc: string | Value; locals: string[] }[];
      reasonUnwindHalted: string;
    };
  };
  expressions: { evaluate(expr: string): void | Value };
  registers: {
    read(name: string): Value;
    write(name: string, value: Value): void;
    getRegisterGroups(groupId?: string | null): {
      registers: { id: string; name: string; location?: Value; readable: boolean; writable: boolean }[];
      groups: { id: string; name: string }[];
    };
    getBitfields(registerId: string): { id: string; name: string; start: number; stop: number; readable: boolean; writable: boolean }[];
  };
  settings: {
    get(id: string): boolean | number | string;
    set(id: string, v: boolean | number | string): void;
    getDetailedSettings(): { id: string; name: string; type: string; value: unknown }[];
  };
  globalBreakpoint: { enable(): void; disable(): void };
  armAdvancedFeatures?: {
    listSupportedActions(): { action: string; description: string }[];
    performAction(action: string): void;
  };
}

export type InitScripting = (options?: { timeout?: number; ccsRoot?: string; suppressMessages?: boolean; logFile?: string; attach?: number | "auto" }) => DebuggerScripting;
