# AM243x Multicore Live Debug (VS Code)

A VS Code debugger for the TI **AM243x / AM2434**. It debugs all four **Cortex-R5F** cores (R5FSS0_0, R5FSS0_1,
R5FSS1_0, R5FSS1_1) through a **Blackhawk** (XDS560v2-class) probe, or any other probe that TI's debug server
supports. It adds **non-intrusive live variables and live graphs** while the cores run, in the style of
PLS UDE and SEGGER Ozone.

![Simulator demo: 4 core sessions, live graph, live watch, live peripherals](docs/images/demo.png)

It drives the TI debug server that ships with Code Composer Studio 20+, through the CCS Scripting API. VS Code
gets one debug session per core, all under one launch.

## Features

**A debugger for each core**
- Launch (load) or attach to running cores. One parent session holds one child session per core.
- Continue, pause, restart, and step over/into/out at source or instruction level.
- **Run to Cursor** and **Jump to Cursor** (set next statement).
- Source, function, instruction, conditional, hit-count and log point breakpoints, plus **data breakpoints**
  (hardware watchpoints) from the Variables view.
- **Exceptions**: Data Abort, Prefetch Abort and Undefined Instruction halt the core on their vector (Breakpoints
  view, on by default). The stop shows the cause decoded from DFSR/IFSR (alignment, MPU permission, background,
  bus error …), the faulting address (DFAR/IFAR), read or write, and the faulting instruction. The call stack
  continues below the vector with the **interrupted code**, with its locals. `.fault` in the debug console
  prints the analysis.
- Call stack, locals and globals (struct, array, enum, bitfield and pointer), hover, the Watch view, and setting
  values. Locals are shown in **every frame** of the call stack: callee-saved registers are recovered from the
  program's call frame information (`.debug_frame`).
- **Disassembly view** (ARM/Thumb, interleaved with source, breakpoints in the disassembly).
- **Memory view** (VS Code's hex editor). While the core runs, reads go through the debug access port, so
  the view keeps refreshing.
- **Core registers** (Variables → Registers, and the *Core Registers* view) with bitfields. You can edit them.
- **Halt All / Run All** (synchronous where the debug server supports it) and **cross-trigger** (global
  breakpoint) groups.

**FreeRTOS task awareness** (detected automatically from the program's debug info)
- Each task is a **thread** in the Call Stack: the running task is the core's thread, the others are unwound
  from the context the kernel saved on their stacks. You get their full call stack with locals.
- **RTOS Tasks** view (panel *R5F Live*): the tasks of every core with state, priority, stack usage (now and
  maximum from the 0xA5 stack fill) and CPU load (with `configGENERATE_RUN_TIME_STATS`). It refreshes
  **while the cores run**, through the debug access port.

![FreeRTOS: tasks as threads with their call stacks and locals, live RTOS Tasks view](docs/images/rtos.png)

**Live data while running, without halting**
- **Live Watch** (panel *R5F Live*). Add any global expression at any time, e.g. `g_motor.pid.kp`,
  `g_samples[3]` or `*(uint32_t*)0x70000000`. You can expand structs and arrays and set the rate and format per
  expression. You can **edit values while running**. Stale and failed reads are marked.
- **Live Graph**:
  - Strip chart with up to 8 signals and the sample rate set from the graph.
  - Window from 1 s to all, zoom and pause.
  - Scope trigger (auto/normal/single, edge, level, pre-trigger).
  - Cursors A/B with Δt and per-signal min/max/mean/Δ.
  - Per-signal gain/offset, CSV export, and continuous **recording to CSV**.
- **Peripherals**: registers and bitfields come from the TI debug server (targetdb) or from an SVD file. A
  group can refresh **live** while running. You can edit registers and bitfields (read-modify-write).
- All reads go through the SoC's debug access port (CS_DAP_0). TCM addresses are translated to their global
  aliases automatically.

**No hardware? Run the simulator demo.** Run the command **AM243x: Start Simulator Demo**, or press F5 and pick **AM243x** in a
folder with no `launch.json`. It simulates 4 cores running a small firmware, so every feature can be tried
without a board.

## Requirements

- VS Code 1.90 or newer, on Windows (the primary target). Linux should work with a Linux CCS install, but this
  is untested.
- For hardware: **Code Composer Studio 20.x or newer** with the Blackhawk drivers installed, and a `.ccxml` target
  configuration for your board and probe. Create it once in CCS and test that CCS can connect with it.
- Firmware built with debug info (`-g`), e.g. MCU+ SDK projects built with TI Arm Clang.

## Install

1. Download `am243x-live-debug-<version>.vsix` from the GitHub Actions build artifacts or the Releases page.
2. In VS Code, open Extensions, choose `…`, then **Install from VSIX…**. Or run
   `code --install-extension am243x-live-debug-<version>.vsix`.

## Quick start (hardware)

Add a `.vscode/launch.json` (IntelliSense offers snippets: type `AM243x`):

```jsonc
{
  "version": "0.2.0",
  "configurations": [
    {
      "type": "am243x",
      "request": "launch",
      "name": "AM2434: 4× R5F",
      "ccsRoot": "C:/ti/ccs2100",                       // or the am243x.ccsRoot setting
      "ccxml": "${workspaceFolder}/targetConfigs/AM2434_Blackhawk.ccxml",
      "cores": [
        { "name": "R5FSS0_0", "match": "Cortex_R5_0_0$", "program": "${workspaceFolder}/r5fss0-0/Debug/app.out" },
        { "name": "R5FSS0_1", "match": "Cortex_R5_0_1$", "program": "${workspaceFolder}/r5fss0-1/Debug/app.out" },
        { "name": "R5FSS1_0", "match": "Cortex_R5_1_0$", "program": "${workspaceFolder}/r5fss1-0/Debug/app.out" },
        { "name": "R5FSS1_1", "match": "Cortex_R5_1_1$", "program": "${workspaceFolder}/r5fss1-1/Debug/app.out" }
      ]
    },
    {
      "type": "am243x",
      "request": "attach",
      "name": "AM2434: attach (no halt, no load)",
      "ccxml": "${workspaceFolder}/targetConfigs/AM2434_Blackhawk.ccxml",
      "cores": [
        { "name": "R5FSS0_0", "match": "Cortex_R5_0_0$", "program": "${workspaceFolder}/r5fss0-0/Debug/app.out" }
      ]
    }
  ]
}
```

- `match` is a regular expression for the core's name in the `.ccxml`. The names appear in the debug console
  when connecting and in the bridge log. With the Blackhawk XDS560v2 they look like
  `Blackhawk XDS560v2-USB System Trace Emulator_0/MAIN_Cortex_R5_0_0`.
- If your SDK needs a SOC init script before the R5F cores can be accessed (like the GEL/JS init of the MCU+ SDK),
  pass it as `initScript`.
- Attach uses `load: "symbols"` and does not halt by default. That gives a fully non-intrusive attach to code that
  is already running.

### Launch attributes

| Attribute | Default | Meaning |
|---|---|---|
| `backend` | `ccs` | `ccs` = real hardware through CCS; `simulator` = built-in 4-core simulator |
| `ccsRoot` | setting / auto | CCS install root (contains `ccs/`), e.g. `C:/ti/ccs2100` |
| `ccxml` | – | Target configuration file |
| `cores[]` | – | `name`, `match` (regex), `program` (ELF), `load` (`program`\|`symbols`\|`none`), `tcm` override, `runTo`, `globalBreakpoint` |
| `dapCore` | `CS_DAP_0` | Regex of the debug access port entry, used for live access while cores run |
| `initScript` | – | CCS Scripting file run before connecting the cores: `module.exports = (ds, sessions, require) => …` |
| `cores[].runTo` | `"main"` | After loading and after each restart: `"main"` or another symbol (run there and halt), `false` (halt at the entry point), `"run"` (run freely once the breakpoints are set) |
| `restart` | `systemReset` | Restart button: `systemReset` (SoC reset, rerun `initScript`, reload all cores), `cpuReset` (reset and reload each core), `pc` (no reset, PC to the entry point); then `runTo` |
| `resetOnConnect` | `false` | CPU reset before loading |
| `haltOnConnect` | `true` (attach: `false`) | Halt cores after connecting |
| `breakpointType` | `auto` | Default for all breakpoints: `auto` (hardware in flash XIP, software in RAM) \| `hardware` \| `software`. Per breakpoint: right-click the breakpoint → *Edit Mode* → Hardware/Software |
| `sourceMap` | – | `{ "<compile-time prefix>": "<local path>" }` |
| `svdFile` | – | SVD file for the Peripherals view (otherwise the debug server's register database is used) |
| `openCcsSideBySide` | `false` | Also start the CCS IDE on the same debug server |
| `rtos` | `auto` | `auto` = FreeRTOS task awareness when the program contains the kernel; `none` = off |
| `bridgeLog` | – | Log file of the debugger bridge. Please attach it to bug reports |

### Settings

| Setting | Default | |
|---|---|---|
| `am243x.ccsRoot` | auto | CCS root used when `ccsRoot` is not in launch.json |
| `am243x.liveWatch.defaultRateHz` | 20 | Default refresh rate of new live watch expressions |
| `am243x.liveWatch.accessMode` | `dap` | `dap` = non-intrusive; `haltReadResume` = briefly halts the core for cache-coherent reads |
| `am243x.graph.maxPoints` | 200000 | Samples kept per graph signal |
| `am243x.memory.runningReads` | `true` | Memory/disassembly views read while the core runs |
| `am243x.rtos.refreshMs` | 1000 | Refresh period of the RTOS Tasks view while cores run (0 = only on halt) |

## Using it

- **Call Stack**: one entry per core, under the launch. Select a core to step it. The Core Registers view follows
  the selected core. With FreeRTOS, a halted core lists its tasks as threads (`name · state · prio`). The
  first one is the task that was running. Expand another task to see where it waits. Its frames show the
  task's saved registers (Variables → *Registers (saved task context)*) instead of the core's.
- **R5F Cores** (Run and Debug side bar) shows each core's state and location. It has buttons for halt, run,
  reset and cross-trigger. The debug toolbar has **Halt All / Run All**.
- **R5F Live** (bottom panel):
  - Live Watch: `+` adds an expression, or right-click a variable in the editor or Variables view and choose
    **Add to Live Watch**. Inline buttons: graph, edit, remove. Right-click for format and rate.
  - Peripherals: the filter icon, refresh, and the pulse icon on a peripheral for live refresh.
  - RTOS Tasks: hover a task for its TCB, stack range and stack usage in bytes.
- **Live Graph**: use the graph icon on a live watch entry, or **AM243x: Open Live Graph**.
  - Click sets cursor A, Shift+click sets cursor B. Dragging zooms (the view pauses). Double-click returns to
    live.
- **Debug Console**: C expressions in the context of the selected core and frame, plus commands (`help`):
  `gel <expr>`, `.mem <addr> [n]`, `.reset [type]`, `.resets`, `.restart`, `.script <file>`, `.flush`, `.fault`,
  `.hex on|off`.

## Limitations

Read [docs/LIMITATIONS.md](docs/LIMITATIONS.md), especially **cached memory**. Live values of variables in
write-back cached RAM (MSRAM/DDR) can lag behind what the core sees.

## Testing on hardware and reporting feedback

[docs/TESTING.md](docs/TESTING.md) is a step-by-step checklist for a first hardware session. Report bugs and
usability feedback as GitHub issues with the templates provided. Please attach the bridge log
(`"bridgeLog": "${workspaceFolder}/bridge.log"`) and the **AM243x Debug** output channel.

## Development

See [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
