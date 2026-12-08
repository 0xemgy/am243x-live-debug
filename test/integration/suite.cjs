// Integration suite executed inside VS Code's extension host.
const vscode = require("vscode");
const assert = require("assert");
const path = require("path");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(what, cond, ms = 15000) {
  const t0 = Date.now();
  for (;;) {
    const v = await cond();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`timeout: ${what}`);
    await sleep(50);
  }
}

exports.run = async function run() {
  const log = (m) => console.log(`[it] ${m}`);
  const ext = vscode.extensions.getExtension("0xemgy.am243x-live-debug");
  assert.ok(ext, "extension present");
  const api = await ext.activate();

  // capture DAP traffic of every session
  const stops = new Map(); // session name -> [reason]
  const outputs = [];
  vscode.debug.registerDebugAdapterTrackerFactory("am243x", {
    createDebugAdapterTracker: (s) => ({
      onDidSendMessage: (m) => {
        if (m.type === "event" && m.event === "stopped") (stops.get(s.name) ?? stops.set(s.name, []).get(s.name)).push(m.body.reason);
        if (m.type === "event" && m.event === "output") outputs.push(m.body.output);
      },
    }),
  });
  const sessions = [];
  vscode.debug.onDidStartDebugSession((s) => sessions.push(s));

  log("start demo");
  await vscode.commands.executeCommand("am243x.startDemo");
  await waitFor("4 core sessions", () => sessions.filter((s) => s.configuration.__core !== undefined).length === 4);
  const cores = sessions.filter((s) => s.configuration.__core !== undefined).sort((a, b) => a.configuration.__core - b.configuration.__core);
  assert.equal(cores[0].parentSession, sessions.find((s) => s.configuration.__core === undefined));
  await waitFor("entry stops", () => cores.every((s) => (stops.get(s.name) ?? []).includes("entry")));

  // stack of core 0 at main
  const st = await cores[0].customRequest("stackTrace", { threadId: 1 });
  assert.equal(st.stackFrames[0].name.replace(/\(.*$/, ""), "main");
  assert.ok(st.stackFrames[0].source.path.endsWith(path.join("dist", "demo", "src", "app.c")), st.stackFrames[0].source.path);
  log(`core0 at ${st.stackFrames[0].name} ${st.stackFrames[0].source.path}:${st.stackFrames[0].line}`);

  // breakpoint in the shared source → verified in every core's session
  const appC = vscode.Uri.file(path.join(ext.extensionPath, "dist/demo/src/app.c"));
  const bp = new vscode.SourceBreakpoint(new vscode.Location(appC, new vscode.Position(69, 0))); // line 70: g_counter++
  vscode.debug.addBreakpoints([bp]);
  await sleep(300);
  for (const s of cores) stops.set(s.name, []);
  await vscode.commands.executeCommand("am243x.cores.runAll");
  await waitFor("breakpoint hit on all cores", () => cores.every((s) => (stops.get(s.name) ?? []).includes("breakpoint")));
  const st2 = await cores[2].customRequest("stackTrace", { threadId: 1 });
  assert.equal(st2.stackFrames[0].line, 70);
  log("breakpoint hit on all 4 cores");

  // variables / evaluate while halted
  const ev = await cores[0].customRequest("evaluate", { expression: "g_motor.pid.kp", context: "watch", frameId: st.stackFrames[0].id });
  assert.ok(ev.result.length > 0);
  const scopes = await cores[0].customRequest("scopes", { frameId: (await cores[0].customRequest("stackTrace", { threadId: 1 })).stackFrames[0].id });
  assert.ok(scopes.scopes.some((s) => s.name === "Registers"));

  // disassembly around PC
  const pcRef = st2.stackFrames[0].instructionPointerReference;
  const dis = await cores[2].customRequest("disassemble", { memoryReference: pcRef, instructionOffset: -4, instructionCount: 12, resolveSymbols: true });
  assert.equal(dis.instructions.length, 12);
  assert.ok(dis.instructions.some((i) => i.address.toLowerCase() === pcRef.toLowerCase()));

  // remove breakpoint, run; live watch must update while running
  vscode.debug.removeBreakpoints([bp]);
  await sleep(300);
  await vscode.commands.executeCommand("am243x.cores.runAll");
  await waitFor("all running", () => api.target.cores.every((c) => !c.halted));
  const lw = api.liveWatch;
  const counter = lw.entries.find((e) => e.spec.expr === "g_counter");
  assert.ok(counter, "demo adds g_counter");
  const v1 = await waitFor("first live value", () => counter.value !== undefined && Number(counter.value));
  await sleep(500);
  assert.ok(Number(counter.value) > v1, `live value increases (${v1} -> ${counter.value})`);
  const sine = lw.entries.find((e) => e.spec.expr === "g_sine");
  assert.ok(sine.value !== undefined && Math.abs(Number(sine.value)) <= 1.0001);
  log(`live watch g_counter ${v1} -> ${counter.value}`);

  // memory view read while running goes through the debug access port
  const mem = await cores[1].customRequest("readMemory", { memoryReference: "0x700A0000", count: 64 });
  assert.ok(mem.data && Buffer.from(mem.data, "base64").length === 64);

  // peripherals view: GTC counter read live
  const groups = await api.peripherals.getChildren();
  const gtc = groups.find((g) => g.name === "GTC0");
  assert.ok(gtc, `GTC0 in ${groups.map((g) => g.name)}`);
  const regs = await api.peripherals.getChildren(gtc);
  const cv = regs.find((r) => r.name === "CNTCV_LO");
  const c1 = cv.value;
  await sleep(200);
  await api.peripherals.readGroup(gtc, false);
  assert.ok(cv.value !== undefined && cv.value !== c1, "GTC counter moves");

  // RTOS Tasks view: live while running (tick count moves), one group per core
  await api.rtos.refresh();
  const rtosCores = api.rtos.getChildren();
  assert.equal(rtosCores.length, 4, JSON.stringify(rtosCores.map((n) => n.kind)));
  const taskNodes = api.rtos.getChildren(rtosCores[0]);
  assert.deepEqual(taskNodes.map((n) => n.task && n.task.name), ["main", "IDLE", "sensor", "comm"]);
  const tick1 = api.rtos.getTreeItem(rtosCores[0]).description;
  await sleep(300);
  await api.rtos.refresh([rtosCores[0].core]);
  assert.notEqual(api.rtos.getTreeItem(rtosCores[0]).description, tick1, "tick moves while running");
  assert.match(api.rtos.getTreeItem(taskNodes[2]).description, /Blocked · P3 · stack \d+%, max \d+% · CPU/);

  // halt all, then stop
  for (const s of cores) stops.set(s.name, []);
  await vscode.commands.executeCommand("am243x.cores.haltAll");
  await waitFor("halt all", () => cores.every((s) => (stops.get(s.name) ?? []).length > 0));
  // FreeRTOS tasks are threads of the core session
  const threads = (await cores[0].customRequest("threads")).threads;
  assert.equal(threads.length, 4, JSON.stringify(threads));
  const sensorThread = threads.find((t) => t.name.startsWith("sensor"));
  const sensorStack = await cores[0].customRequest("stackTrace", { threadId: sensorThread.id });
  assert.deepEqual(sensorStack.stackFrames.map((f) => f.name), ["vPortYield", "vTaskDelay", "prvSensorTask"]);
  await vscode.debug.stopDebugging(cores[0].parentSession);
  await waitFor("disconnected", () => !api.target);
  log("done");
};
