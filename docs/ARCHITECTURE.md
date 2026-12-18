# Architecture

```
VS Code extension host (Node, TypeScript)                       CCS-bundled Node.js
┌──────────────────────────────────────────────┐                ┌───────────────────────────────┐
│ TargetDebugSession (parent DAP session)      │                │ dist/bridge.js                │
│ CoreDebugSession × N (child DAP sessions)    │  newline-JSON  │  initScripting() (CCS API)    │
│ LiveWatchEngine ── Live Watch view           │◄──────────────►│  one session per core         │
│                 └─ Live Graph webview (uPlot)│  TCP loopback  │  one session on CS_DAP_0      │
│ Cores / Core Registers / Peripherals views   │                │  sampler (block reads), poll  │
│ Target (BridgeClient)                        │                └──────────────┬────────────────┘
└──────────────────────────────────────────────┘                               │ TI debug server
                                                                    Blackhawk probe ── AM2434
```

## Why a bridge process
The TI debug server is the only software that drives Blackhawk/XDS560 probes. OpenOCD and the GDB-based extensions
cannot. CCS 20+ exposes it through the **CCS Scripting API**, a synchronous JavaScript API loaded with
`require("<ccs>/ccs/scripting/node_modules/scripting").initScripting()`. It must run on the Node.js shipped with
CCS (native modules), so the extension starts `dist/bridge.js` there and talks to it over a loopback socket. One
connection carries newline-delimited JSON. `bigint` and `Uint8Array` are tagged
(`src/common/protocol.ts`).

The bridge serializes all debug server calls. Between requests it runs:
- the **state poll** (40 ms): `target.isHalted` per core, which drives *stopped/continued* events;
- the **sampler**: block reads on the debug access port session, `samples` notifications. Blocks can have
  rate dividers (`every`).

## Sessions
- One **parent** DAP session per launch owns the `Target` (bridge connection). After connecting, the extension starts
  one **child** session per core with `vscode.debug.startDebugging(…, { parentSession, lifecycleManagedByParent })`.
  The children run inline in the extension host and share the `Target`.
- Each child is a full debugger for its core: breakpoints map source lines to addresses with the extension's own
  DWARF parser (`src/dwarf`), then go to the debug server by address. Conditions, hit counts and log points
  are evaluated client-side.
- Memory access: a halted core is read through its own session. A running core is read through the debug access
  port, with TCM addresses translated to their global aliases (`src/common/addrmap.ts`).

## Symbols and expressions
`src/dwarf` parses ELF and DWARF 2–5 (types, variables, location lists, line tables, ranges).
`src/debug/expr.ts` evaluates C expressions to values or lvalues (address + type) against that model and
target memory/registers. Live watch, hover, Watch, setVariable and the console use it. GEL expressions can be
evaluated by the debug server with `gel <expr>`.

## Call stacks and RTOS
- `src/dwarf/cfi.ts` parses `.debug_frame` and unwinds ARM frames (CFA rules, callee-saved registers, return
  address in LR). `CoreDebugSession` takes the frame list from the debug server and attaches the unwound register
  sets where the two agree, so upper frames get locals (`LocContext` with registers and CFA per frame).
- `src/rtos/freertos.ts` finds FreeRTOS through the debug info (TCB/list member offsets) and reads a snapshot of
  all tasks (block-cached reads, also while running through the debug access port) and a task's saved context.
  In the DAP session, a halted core reports one thread per task: thread 1 is the core's current context, other
  tasks keep a stable thread id per TCB. Their stacks are unwound from the saved context with the same CFI
  unwinder. `src/ext/rtosView.ts` is the live *RTOS Tasks* view.

## Exceptions
`src/debug/fault.ts` decodes an exception from the banked LR/SPSR of the exception mode and DFSR/DFAR or
IFSR/IFAR (Cortex-R5 encodings). `CoreDebugSession` puts breakpoints on the vectors for the enabled exception
filters. When the core halts on one, it builds the interrupted code's register set (R0–R12 as they are, SP/LR
from the interrupted mode's bank, PC = faulting instruction) and unwinds it with the CFI unwinder. The call
stack is the vector frame followed by those frames.

## Live watch
`src/live/liveWatch.ts` resolves each expression once to (address, size, type), merges all entries into word-
aligned blocks (per rate divider), and programs the bridge sampler. Each `samples` notification is decoded into
values for the tree view (throttled to ~3 Hz, see `REFRESH_MS`) and into numeric series for the graph (every
sample).

## Simulator
`src/bridge/sim` implements the same CCS Scripting API surface as the real bridge uses, with 4 cores that walk the
line table of the fixture ELFs, a firmware model that updates globals, peripherals and failure modes. For
FreeRTOS, `rtosModel.ts` writes saved task contexts and CFI-consistent frames (`frames.ts`) for the fixture's
blocked tasks (`test/fixtures/src/rtos.c`) and advances the kernel's counters while a core runs. The
simulator-only GEL function `SimFault(dataAbort|prefetchAbort|undefined[, address[, fsr]])` makes a core take
that exception at its next step (banked LR/SPSR, mode switch, DFSR/DFAR or IFSR/IFAR, jump to the vector), for
the exception tests. The bridge
runs it with `--sim`, so the simulator tests exercise the real bridge code.

## Directory map
| Path | Content |
|---|---|
| `src/extension.ts` | activation, debug configuration provider, adapter factory, commands |
| `src/debug/` | DAP sessions, expression evaluator, variables, disassembler, memory cache |
| `src/backend/` | `Target` (connection, run control, memory, registers), `BridgeClient` |
| `src/bridge/` | bridge process (`main.ts`), CCS API types, simulator |
| `src/live/` | live watch engine |
| `src/ext/` | VS Code views and the graph panel host |
| `src/dwarf/` | ELF/DWARF parser, CFI unwinder, value encoding/formatting |
| `src/rtos/` | FreeRTOS awareness (task list, saved contexts) |
| `src/common/` | protocol, address map, SVD parser |
| `webview/` | graph webview (HTML + TypeScript) |
| `test/unit` | node:test suites (parser, target, DAP, live watch, RTOS) against the simulator |
| `test/webview` | Playwright check of the graph webview |
| `test/integration` | end-to-end run in a real VS Code (`@vscode/test-electron`) |
| `test/fixtures` | fixture firmware (`app.c`, FreeRTOS-shaped `rtos.c`) and its ELFs |
