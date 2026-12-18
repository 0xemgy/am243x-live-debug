import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { Core, CoreConfig, Target, TargetConfig } from "./backend/target";
import { parseSvd } from "./common/svd";
import { CoreDebugSession } from "./debug/coreSession";
import { TargetDebugSession } from "./debug/targetSession";
import { NumFormat } from "./dwarf/values";
import { CoresView } from "./ext/coresView";
import { GraphPanel } from "./ext/graphPanel";
import { LiveWatchView, LwNode } from "./ext/liveWatchView";
import { CoreRegistersView, PeripheralsView, RGroup, RNode } from "./ext/registerTree";
import { RtosTasksView } from "./ext/rtosView";
import { LiveWatchEngine, WatchSpec } from "./live/liveWatch";

const TYPE = "am243x";

interface Connection {
  target: Target;
  args: any;
  parent: vscode.DebugSession;
  children: Map<number, { session?: vscode.DebugSession; adapter: CoreDebugSession }>;
}

let conn: Connection | undefined;
let connecting = false;

/** Returned from activate() for integration tests and other extensions. */
export interface Am243xApi {
  liveWatch: LiveWatchEngine;
  peripherals: PeripheralsView;
  registers: CoreRegistersView;
  rtos: RtosTasksView;
  readonly target: Target | undefined;
}

export function activate(ctx: vscode.ExtensionContext): Am243xApi {
  const out = vscode.window.createOutputChannel("AM243x Debug", { log: true });
  const cfg = () => vscode.workspace.getConfiguration("am243x");

  // ------------------------------------------------------------ live watch
  const lw = new LiveWatchEngine();
  const applySettings = () => {
    lw.defaultRateHz = cfg().get<number>("liveWatch.defaultRateHz", 20);
    lw.accessMode = cfg().get<"dap" | "haltReadResume">("liveWatch.accessMode", "dap");
    lw.refreshSampler();
  };
  applySettings();
  const savedSpecs = ctx.workspaceState.get<WatchSpec[]>("am243x.liveWatch.entries", []);
  void (async () => {
    for (const s of savedSpecs) await lw.add(s);
  })();
  lw.on("changed", () => void ctx.workspaceState.update("am243x.liveWatch.entries", lw.entries.map((e) => e.spec)));
  lw.on("error", (m: string) => out.warn(`live watch: ${m}`));

  const lwView = new LiveWatchView(lw);
  const lwTree = vscode.window.createTreeView("am243x.liveWatch", { treeDataProvider: lwView, showCollapseAll: true, canSelectMany: true });
  const updateLwDescription = () => (lwTree.description = lw.isPaused ? "paused" : lw.accessMode === "haltReadResume" ? "halt-read-resume (intrusive)" : "");
  lw.on("changed", updateLwDescription);
  updateLwDescription();

  const coresView = new CoresView();
  const coresTree = vscode.window.createTreeView("am243x.cores", { treeDataProvider: coresView });
  const regsView = new CoreRegistersView();
  const regsTree = vscode.window.createTreeView("am243x.registers", { treeDataProvider: regsView, showCollapseAll: true });
  regsView.view = regsTree;
  const perView = new PeripheralsView();
  const perTree = vscode.window.createTreeView("am243x.peripherals", { treeDataProvider: perView, showCollapseAll: true });
  perView.view = perTree;
  const rtosView = new RtosTasksView();
  const rtosTree = vscode.window.createTreeView("am243x.rtosTasks", { treeDataProvider: rtosView });
  rtosView.view = rtosTree;
  rtosView.setInterval(cfg().get<number>("rtos.refreshMs", 1000));

  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  status.command = "am243x.cores.focus";
  const updateStatus = () => {
    if (!conn) return status.hide();
    const run = conn.target.cores.filter((c) => !c.halted).length;
    status.text = `$(chip) AM243x ${run}/${conn.target.cores.length} running${conn.target.isSimulator ? " (sim)" : ""}`;
    status.tooltip = `${conn.target.version}\n${conn.target.cores.map((c) => `${c.name}: ${c.halted ? "halted" : "running"}`).join("\n")}`;
    status.show();
  };
  ctx.subscriptions.push(out, lwTree, coresTree, regsTree, perTree, status, { dispose: () => lw.dispose() }, { dispose: () => perView.dispose() }, rtosTree, { dispose: () => rtosView.dispose() });

  // ------------------------------------------------------------- sessions
  const demoConfig = (): vscode.DebugConfiguration => ({
    type: TYPE,
    request: "launch",
    name: "AM243x: simulator demo (no hardware)",
    backend: "simulator",
    cores: [0, 1, 2, 3].map((i) => ({ name: `R5FSS${i >> 1}_${i & 1}`, match: `Cortex_R5_${i >> 1}_${i & 1}`, program: ctx.asAbsolutePath(`dist/demo/core${i}.out`) })),
    sourceMap: { "/am243x-demo/src": ctx.asAbsolutePath("dist/demo/src") },
  });

  ctx.subscriptions.push(
    vscode.debug.registerDebugConfigurationProvider(TYPE, {
      provideDebugConfigurations: () => [
        {
          type: TYPE,
          request: "launch",
          name: "AM243x: 4× R5F (Blackhawk)",
          ccxml: "${workspaceFolder}/targetConfigs/AM2434_Blackhawk.ccxml",
          cores: [0, 1, 2, 3].map((i) => ({ name: `R5FSS${i >> 1}_${i & 1}`, match: `Cortex_R5_${i >> 1}_${i & 1}$`, program: `\${workspaceFolder}/r5fss${i >> 1}-${i & 1}/Debug/app.out` })),
        },
        demoConfig(),
      ],
      resolveDebugConfiguration: (_folder, config) => {
        if (!config.type && !config.request && !config.name) return demoConfig();
        if (config.__core !== undefined) return config;
        if (config.backend === "simulator" && !(config.cores?.length > 0)) {
          const d = demoConfig();
          config.cores = d.cores;
          config.sourceMap = { ...d.sourceMap, ...(config.sourceMap ?? {}) };
        }
        if (!config.ccsRoot && cfg().get<string>("ccsRoot")) config.ccsRoot = cfg().get<string>("ccsRoot");
        if (!Array.isArray(config.cores) || !config.cores.length) {
          void vscode.window.showErrorMessage('AM243x: "cores" is empty. Add one entry per R5F core (name, match, program).');
          return undefined;
        }
        return config;
      },
    }),
    vscode.debug.registerDebugConfigurationProvider(TYPE, { provideDebugConfigurations: () => [demoConfig()] }, vscode.DebugConfigurationProviderTriggerKind.Dynamic),
  );

  const connect = async (args: any, log: (m: string) => void, parent: vscode.DebugSession): Promise<Target> => {
    if (conn || connecting) throw new Error("An AM243x debug session is already active. Stop it first (one debug server connection at a time).");
    connecting = true;
    try {
      const attach = !!args.__attach;
      const cores: CoreConfig[] = (args.cores as CoreConfig[]).map((c) => ({ ...c, load: c.load ?? (attach ? "symbols" : "program") }));
      const tc: TargetConfig = {
        backend: args.backend === "simulator" ? "simulator" : "ccs",
        ccsRoot: args.ccsRoot,
        ccxml: args.ccxml,
        initScript: args.initScript,
        dapCore: args.dapCore,
        cores,
        resetOnConnect: attach ? false : args.resetOnConnect,
        haltOnConnect: attach ? args.haltOnConnect === true : args.haltOnConnect,
        bridgeLog: args.bridgeLog,
        openCcsSideBySide: args.openCcsSideBySide,
        restart: args.restart,
        bridgeScript: ctx.asAbsolutePath("dist/bridge.js"),
      };
      const target = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: "AM243x", cancellable: false },
        async (p) => {
          const say = (m: string) => {
            p.report({ message: m });
            log(m);
            out.info(m);
          };
          return Target.connect(tc, say);
        },
      );
      target.on("log", (l: { level: string; message: string }) => {
        if (l.level === "error") out.error(l.message);
        else if (l.level === "warn") out.warn(l.message);
        else out.info(l.message);
      });
      target.on("state", () => updateStatus());
      target.on("exit", () => void teardown());
      conn = { target, args, parent, children: new Map() };
      void ctx.workspaceState.update("am243x.lastCores", target.cores.map((c) => c.name));
      log(`Connected: ${target.version}; cores: ${target.cores.map((c) => `${c.name} (${c.fullName})`).join(", ")}${target.dapKey ? "; live access via debug access port" : "; NO debug access port: live watch unavailable"}`);
      await vscode.commands.executeCommand("setContext", "am243x.connected", true);
      lw.attach(target);
      GraphPanel.instance?.reset();
      coresView.attach(target);
      regsView.attach(target);
      perView.attach(target);
      rtosView.enabled = args.rtos !== "none";
      rtosView.attach(target);
      if (args.svdFile) loadSvd(args.svdFile);
      updateStatus();
      // the child sessions are started once the parent's launch response is out
      setTimeout(() => void startChildren(), 0);
      return target;
    } finally {
      connecting = false;
    }
  };

  const startChildren = async () => {
    const c = conn;
    if (!c) return;
    for (const core of c.target.cores) {
      await vscode.debug.startDebugging(
        c.parent.workspaceFolder,
        { type: TYPE, request: "attach", name: core.name, __core: core.index },
        { parentSession: c.parent, lifecycleManagedByParent: true, consoleMode: vscode.DebugConsoleMode.MergeWithParent, compact: false, suppressSaveBeforeStart: true },
      );
    }
  };

  const teardown = async () => {
    const c = conn;
    if (!c) return;
    conn = undefined;
    for (const ch of c.children.values()) if (ch.session) void vscode.debug.stopDebugging(ch.session).then(undefined, () => undefined);
    lw.attach(undefined);
    coresView.attach(undefined);
    regsView.attach(undefined);
    perView.attach(undefined);
    rtosView.attach(undefined);
    updateStatus();
    await vscode.commands.executeCommand("setContext", "am243x.connected", false);
    await c.target.dispose();
  };

  ctx.subscriptions.push(
    vscode.debug.registerDebugAdapterDescriptorFactory(TYPE, {
      createDebugAdapterDescriptor: (session) => {
        const ci = session.configuration.__core;
        if (ci !== undefined) {
          if (!conn) throw new Error("not connected");
          const core = conn.target.cores[ci];
          const adapter = new CoreDebugSession({
            target: conn.target,
            core,
            vendorDir: ctx.asAbsolutePath("dist/vendor"),
            sourceMap: conn.args.sourceMap,
            breakpointType: conn.args.breakpointType,
            rtos: conn.args.rtos,
            runningReads: () => cfg().get<boolean>("memory.runningReads", true),
            onStateChange: () => updateStatus(),
          });
          conn.children.set(ci, { session, adapter });
          return new vscode.DebugAdapterInlineImplementation(adapter);
        }
        return new vscode.DebugAdapterInlineImplementation(
          new TargetDebugSession({
            connect: (args, log) => connect(args, log, session),
            disconnect: () => teardown(),
            restartAll: async () => {
              const c = conn;
              if (!c) return;
              await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: "AM243x restart" }, (p) =>
                c.target.restartAll(undefined, (m) => p.report({ message: m })),
              );
            },
          }),
        );
      },
    }),
    vscode.debug.onDidTerminateDebugSession((s) => {
      if (conn && s === conn.parent) void teardown();
    }),
    vscode.debug.onDidChangeActiveDebugSession((s) => followSession(s)),
  );
  if ((vscode.debug as any).onDidChangeActiveStackItem) {
    ctx.subscriptions.push((vscode.debug as any).onDidChangeActiveStackItem((item: any) => followSession(item?.session)));
  }

  function followSession(s: vscode.DebugSession | undefined) {
    const ci = s?.configuration.__core;
    if (conn && ci !== undefined && conn.target.cores[ci]) regsView.setCore(conn.target.cores[ci]);
  }

  /** Core of the focused child session, if any. */
  const activeCore = (): Core | undefined => {
    const s = vscode.debug.activeDebugSession;
    const ci = s?.configuration.__core;
    return conn && ci !== undefined ? conn.target.cores[ci] : undefined;
  };

  const pickCore = async (title: string): Promise<string | undefined> => {
    const names = conn ? conn.target.cores.map((c) => c.name) : ctx.workspaceState.get<string[]>("am243x.lastCores", []);
    const active = activeCore()?.name;
    if (names.length === 1) return names[0];
    if (!names.length) return vscode.window.showInputBox({ title, prompt: "Core name (as in launch.json)", value: "R5FSS0_0" });
    const items = names.map((n) => ({ label: n, description: n === active ? "focused session" : undefined }));
    items.sort((a, b) => Number(!!b.description) - Number(!!a.description));
    return (await vscode.window.showQuickPick(items, { title }))?.label;
  };

  const withConn = <A extends unknown[]>(fn: (c: Connection, ...a: A) => Promise<unknown>) => async (...a: A) => {
    if (!conn) return void vscode.window.showWarningMessage("AM243x: not connected.");
    try {
      await fn(conn, ...a);
    } catch (e) {
      void vscode.window.showErrorMessage(`AM243x: ${(e as Error).message}`);
    }
  };

  const addWatch = async (expr: string | undefined, core?: string) => {
    expr = expr?.trim();
    if (!expr) return;
    core ??= activeCore()?.name ?? (await pickCore(`Core for "${expr}"`));
    if (!core) return;
    const e = await lw.add({ core, expr });
    if (e.error) void vscode.window.showWarningMessage(`Live watch "${expr}": ${e.error}`);
    void lwTree.reveal({ kind: "entry", entry: e } as LwNode, { focus: false, select: false }).then(undefined, () => undefined);
    return e;
  };

  const nodesOf = (n: LwNode | undefined, all: LwNode[] | undefined): LwNode[] => (all?.length ? all : n ? [n] : [...lwTree.selection]);

  // ------------------------------------------------------------ commands
  const reg = (id: string, fn: (...a: any[]) => unknown) => ctx.subscriptions.push(vscode.commands.registerCommand(id, fn));

  reg("am243x.startDemo", async () => {
    if (!lw.entries.length) {
      for (const [core, expr] of [
        ["R5FSS0_0", "g_sine"],
        ["R5FSS0_0", "g_triangle"],
        ["R5FSS0_0", "g_motor.current_mA"],
        ["R5FSS0_0", "g_motor"],
        ["R5FSS0_1", "g_counter"],
        ["R5FSS1_0", "g_samples"],
      ])
        await lw.add({ core, expr });
    }
    // the graph opens beside the source once the first stop has shown it
    const firstStop = new Promise<void>((resolve) => {
      const sub = vscode.window.onDidChangeVisibleTextEditors((eds) => {
        if (eds.some((e) => e.document.uri.fsPath.endsWith("app.c"))) {
          sub.dispose();
          resolve();
        }
      });
      setTimeout(() => (sub.dispose(), resolve()), 8000);
    });
    const ok = await vscode.debug.startDebugging(vscode.workspace.workspaceFolders?.[0], demoConfig());
    if (!ok) return;
    await firstStop;
    const g = GraphPanel.show(ctx, lw);
    for (const e of lw.entries.filter((x) => x.spec.expr === "g_triangle" || x.spec.expr === "g_motor.current_mA")) g.add(e);
    void vscode.commands.executeCommand("am243x.liveWatch.focus", { preserveFocus: true });
  });

  reg("am243x.liveWatch.add", async () => {
    const def = vscode.window.activeTextEditor?.document.getText(vscode.window.activeTextEditor.selection).trim();
    const expr = await vscode.window.showInputBox({
      title: "Add live watch expression",
      prompt: "Global variable, struct member, array element or *pointer (e.g. g_motor.pid.kp, g_samples[3], *(uint32_t*)0x70000000)",
      value: def && def.length < 200 ? def : "",
    });
    await addWatch(expr);
  });
  reg("am243x.liveWatch.addFromEditor", async () => {
    const ed = vscode.window.activeTextEditor;
    if (!ed) return;
    let text = ed.document.getText(ed.selection);
    if (!text) {
      const r = ed.document.getWordRangeAtPosition(ed.selection.active, /[A-Za-z_][\w.\->[\]]*/);
      text = r ? ed.document.getText(r) : "";
    }
    await addWatch(text);
  });
  reg("am243x.liveWatch.addFromVariables", async (arg: any) => {
    const expr = arg?.variable?.evaluateName ?? arg?.variable?.name;
    const s = vscode.debug.activeDebugSession;
    const ci = s?.configuration.__core;
    await addWatch(expr, conn && ci !== undefined ? conn.target.cores[ci].name : undefined);
  });
  reg("am243x.liveWatch.remove", (n?: LwNode, all?: LwNode[]) => {
    for (const x of nodesOf(n, all)) if (x.kind === "entry") lw.remove(x.entry.id);
  });
  reg("am243x.liveWatch.removeAll", async () => {
    if (!lw.entries.length) return;
    const ok = await vscode.window.showWarningMessage(`Remove all ${lw.entries.length} live watch expressions?`, { modal: true }, "Remove");
    if (ok) lw.clear();
  });
  reg("am243x.liveWatch.edit", async (n?: LwNode) => {
    n ??= lwTree.selection[0];
    if (!n || n.kind === "core") return;
    const ev = lwView.evalValueOf(n);
    if (!ev) return;
    const label = n.kind === "entry" ? n.entry.spec.expr : n.expr;
    const text = await vscode.window.showInputBox({ title: `Set ${label}${n.entry.coreIndex >= 0 && conn ? ` (${conn.target.cores[n.entry.coreIndex]?.name})` : ""}`, prompt: "New value (number, enum name, true/false, 'c'); written while running" });
    if (text === undefined) return;
    try {
      await lw.write(n.entry, text, n.kind === "child" ? ev : undefined);
    } catch (e) {
      void vscode.window.showErrorMessage(`Write failed: ${(e as Error).message}`);
    }
  });
  reg("am243x.liveWatch.format", async (n?: LwNode, all?: LwNode[]) => {
    const nodes = nodesOf(n, all).filter((x) => x.kind !== "core");
    if (!nodes.length) return;
    const pick = await vscode.window.showQuickPick(
      [
        { label: "natural", description: "as declared (enum names, floats, chars)" },
        { label: "hex" },
        { label: "dec" },
        { label: "bin" },
        { label: "char" },
        { label: "float", description: "reinterpret 32/64-bit as IEEE float" },
      ],
      { title: "Display format" },
    );
    if (!pick) return;
    for (const x of nodes) lw.setFormat(x.entry.id, pick.label as NumFormat);
    lwView.refresh();
  });
  reg("am243x.liveWatch.rate", async (n?: LwNode, all?: LwNode[]) => {
    const nodes = nodesOf(n, all).filter((x): x is Extract<LwNode, { kind: "entry" }> => x.kind === "entry");
    const items = [1, 5, 10, 20, 50, 100, 200, 500, 1000].map((hz) => ({ label: `${hz} Hz` }));
    const pick = await vscode.window.showQuickPick([...items, { label: "Custom…" }], { title: nodes.length ? "Refresh rate" : "Refresh rate (all entries)" });
    if (!pick) return;
    let hz = parseFloat(pick.label);
    if (pick.label === "Custom…") {
      const t = await vscode.window.showInputBox({ title: "Refresh rate (Hz)", validateInput: (s) => (Number(s) > 0 && Number(s) <= 5000 ? undefined : "0 < rate ≤ 5000") });
      if (!t) return;
      hz = Number(t);
    }
    if (!nodes.length) lw.setAllRates(hz);
    for (const x of nodes) lw.setRate(x.entry.id, hz);
  });
  reg("am243x.liveWatch.pause", () => lw.setPaused(!lw.isPaused));
  reg("am243x.liveWatch.toGraph", async (n?: LwNode, all?: LwNode[]) => {
    const g = GraphPanel.show(ctx, lw);
    for (const x of nodesOf(n, all)) {
      if (x.kind === "entry") g.add(x.entry);
      else if (x.kind === "child") {
        const existing = lw.entries.find((e) => e.spec.core === x.entry.spec.core && e.spec.expr === x.expr);
        const e = existing ?? (await lw.add({ core: x.entry.spec.core, expr: x.expr, rateHz: x.entry.spec.rateHz }));
        if (!e.error) g.add(e);
      }
    }
  });
  reg("am243x.graph.open", () => GraphPanel.show(ctx, lw));

  reg("am243x.cores.haltAll", withConn((c) => c.target.haltAll()));
  reg("am243x.cores.runAll", withConn((c) => c.target.runAll()));
  reg("am243x.cores.halt", withConn((c, core?: Core) => c.target.halt(core ?? activeCore() ?? c.target.cores[0])));
  reg("am243x.cores.run", withConn((c, core?: Core) => c.target.run(core ?? activeCore() ?? c.target.cores[0])));
  reg(
    "am243x.cores.reset",
    withConn(async (c, core?: Core) => {
      core ??= activeCore();
      if (!core) return;
      const types = await c.target.resetTypes(core).catch(() => [] as string[]);
      const pick = types.length ? await vscode.window.showQuickPick(types, { title: `Reset ${core.name}` }) : "default";
      if (!pick) return;
      await c.target.reset(core, pick === "default" ? undefined : pick);
      c.children.get(core.index)?.adapter.notifyExternalStop();
    }),
  );
  reg(
    "am243x.cores.toggleGlobalBreakpoint",
    withConn(async (c, core?: Core) => {
      core ??= activeCore();
      if (!core) return;
      await c.target.setGlobalBreakpoint(core, !core.globalBp);
      coresView.attach(c.target);
    }),
  );
  reg("am243x.cores.reveal", async (core: Core) => {
    if (!conn || !core) return;
    regsView.setCore(core);
    if (!core.halted) return;
    try {
      const pc = Number(await conn.target.readRegister(core, "PC"));
      const ln = core.dwarf?.lineForAddress(pc);
      if (!ln) return;
      let file = ln.file;
      for (const [from, to] of Object.entries<string>(conn.args.sourceMap ?? {})) if (file.startsWith(from)) file = path.join(to, file.slice(from.length));
      if (!fs.existsSync(file)) return;
      const doc = await vscode.workspace.openTextDocument(file);
      const pos = new vscode.Position(ln.line - 1, 0);
      await vscode.window.showTextDocument(doc, { selection: new vscode.Range(pos, pos), preserveFocus: true, preview: true });
    } catch {
      /* best effort */
    }
  });

  reg("am243x.registers.refresh", () => void regsView.refreshAll());
  reg("am243x.registers.edit", (n?: RNode) => n && regsView.edit(n));
  reg(
    "am243x.registers.selectCore",
    withConn(async (c) => {
      const pick = await vscode.window.showQuickPick(c.target.cores.map((x) => x.name), { title: "Show registers of" });
      const core = c.target.cores.find((x) => x.name === pick);
      if (core) regsView.setCore(core);
    }),
  );
  reg("am243x.peripherals.refresh", () => void perView.refreshAll(true));
  reg("am243x.rtos.refresh", () => void rtosView.refresh());
  reg("am243x.peripherals.toggleLive", (g?: RGroup) => g && perView.toggleLive(g));
  reg("am243x.peripherals.edit", (n?: RNode) => n && perView.edit(n));
  reg("am243x.peripherals.filter", async () => {
    const f = await vscode.window.showInputBox({ title: "Filter peripherals", prompt: "Name or regular expression (empty = all)", value: perView.filter });
    if (f !== undefined) perView.setFilter(f.trim());
  });
  reg("am243x.peripherals.loadSvd", async () => {
    const uri = await vscode.window.showOpenDialog({ filters: { SVD: ["svd", "xml"] }, canSelectMany: false, title: "Load SVD file" });
    if (!uri?.[0]) return;
    loadSvd(uri[0].fsPath);
  });
  const loadSvd = (file: string) => {
    try {
      perView.setSvd(parseSvd(fs.readFileSync(file, "utf8")));
      void ctx.workspaceState.update("am243x.svdFile", file);
    } catch (e) {
      void vscode.window.showErrorMessage(`SVD: ${(e as Error).message}`);
    }
  };
  const svdFile = ctx.workspaceState.get<string>("am243x.svdFile");
  if (svdFile && fs.existsSync(svdFile)) loadSvd(svdFile);

  reg("am243x.openCcs", withConn((c) => c.target.launchCcs()));
  reg("am243x.showBridgeLog", () => out.show());

  ctx.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("am243x.rtos")) rtosView.setInterval(cfg().get<number>("rtos.refreshMs", 1000));
      if (e.affectsConfiguration("am243x.liveWatch")) {
        applySettings();
        updateLwDescription();
      }
    }),
  );

  return {
    liveWatch: lw,
    peripherals: perView,
    registers: regsView,
    rtos: rtosView,
    get target() {
      return conn?.target;
    },
  };
}

export async function deactivate() {
  await conn?.target.dispose();
  conn = undefined;
}
