# First hardware session: checklist

This extension was built and tested against a simulator of the CCS Scripting API. Several debug server details
could only be taken from TI's documentation (see *unverified* in [LIMITATIONS.md](LIMITATIONS.md)). This checklist
walks through every feature on real hardware. Each failed or awkward step is valuable feedback.

**Setup for the session**
- Set `"bridgeLog": "${workspaceFolder}/bridge.log"` in your launch configuration.
- Open *View → Output → AM243x Debug* as well.
- For each finding, open an issue (bug or usability template) with the step number, what you expected, what
  happened, `bridge.log`, and a screenshot if it is a UI issue.

## 0. Without hardware (5 min)
- [ ] 0.1 Run **AM243x: Start Simulator Demo**. You get 4 core sessions in Call Stack, a source editor at `main`,
      the Live Graph beside it, and Live Watch and Peripherals in the *R5F Live* panel.
- [ ] 0.2 Press **Run All** in the debug toolbar. The graph moves and live watch values change.
- [ ] 0.3 Try the UI: add/remove expressions, rates, formats, trigger, cursors, CSV export, live peripheral refresh.
      Note anything confusing.
- [ ] 0.4 *RTOS Tasks* view: 4 demo tasks per core, tick and CPU load move while running. Halt all, expand the
      `sensor` thread under a core in Call Stack, and select `prvSensorTask`: source and locals of the task.

## 1. Connect
- [ ] 1.1 Create the `.ccxml` in CCS (AM2434 + Blackhawk XDS560v2), and check that CCS connects to all R5F cores.
- [ ] 1.2 Close CCS (or at least its debug session). Add the 4-core launch configuration from the README and
      press F5. The progress notification shows *Starting debugger bridge…*, *Configuring debugger…*, then
      *Connecting R5FSS…* for each core.
- [ ] 1.3 The debug console prints `Connected: <version>; cores: …`. **Please send this line.** It contains the
      exact core names of your `.ccxml`.
- [ ] 1.4 Debug access port: does the line end with *live access via debug access port*? If it says *NO debug
      access port*, look in `bridge.log` for the list of cores and set `dapCore` to the matching entry.
- [ ] 1.5 If your setup needs SOC init (sciclient/GEL), set `initScript` and repeat.
- [ ] 1.6 Time to connect and load: ________ s

## 2. Run control (per core)
- [ ] 2.1 Each core stops at `main` (entry) and the source opens at the right line.
- [ ] 2.2 Step over / into / out at source level, on each core.
- [ ] 2.3 Open the disassembly view (right-click → *Open Disassembly View*) and step by instruction.
      Are ARM/Thumb decoded correctly?
- [ ] 2.4 Continue and Pause each core individually. The other cores are not affected.
- [ ] 2.5 **Halt All / Run All** (debug toolbar). Do all cores stop and start together? Is there visible skew?
- [ ] 2.6 Reset (R5F Cores view, reset icon). Which reset types are offered? **Please send the list** (the
      system reset is picked by the word "System", the CPU reset by "CPU" or "Core").
- [ ] 2.6a Restart (debug toolbar) with the default `"restart": "systemReset"`: the SoC is reset, `initScript`
      runs again, all cores are reloaded and stop at `main`. Do all cores reconnect after the system reset? Do
      the GEL scripts from the `.ccxml` run (e.g. `OnReset`, `OnTargetConnect` output in the bridge log)?
- [ ] 2.6b Repeat with `"restart": "cpuReset"` and `"restart": "pc"`.
- [ ] 2.6c `runTo` per core: a function other than `main`, `false` (stops at the entry point) and `"run"` (core
      runs after launch; a breakpoint set before F5 is still hit).
- [ ] 2.7 Cross-trigger: enable it on two cores (link icon in R5F Cores), set a breakpoint on one, run both.
      Does the other core halt too?

## 3. Breakpoints
- [ ] 3.1 Source breakpoint in each core's code. Verified (red) on the right core only. Hit.
- [ ] 3.2 Conditional (`g_x > 10`), hit count (`>= 5`) and log point (`x={g_x}`).
- [ ] 3.3 Function breakpoint (Breakpoints view → `+`).
- [ ] 3.4 Breakpoint in the disassembly view.
- [ ] 3.5 **Run to Cursor** (right-click in the editor).
- [ ] 3.6 **Jump to Cursor** (right-click → *Jump to Cursor*). PC moves without running.
- [ ] 3.7 Data breakpoint: Variables view → right-click a global → *Break on Value Change*, then
      *Break on Value Read* / *Access*. **If it fails, please send `bridge.log`.** It lists the property names
      that the debug server offers.
- [ ] 3.8 Breakpoint in code running from flash (if any). Is it set as a hardware breakpoint (hover shows
      *Hardware breakpoint*, R5F Cores shows *HW BP 1/8*) and is it hit?
- [ ] 3.9 Breakpoint mode per breakpoint: right-click a breakpoint → *Edit Mode* → *Hardware*, then *Software*.
      Hover text and the *HW BP n/8* count in R5F Cores follow. Both kinds are hit.
- [ ] 3.10 Set 9 hardware breakpoints on one core: the 9th is unverified with *No free hardware breakpoint … (8 of
      8 in use)*. Does the debug server really offer 8, or does it refuse earlier (it may use comparators itself,
      e.g. for stepping)? **Please note the number.**
- [ ] 3.11 A software breakpoint (mode *Software*) in flash: does the debug server refuse it, or silently use a
      hardware breakpoint? (In the second case the *HW BP* count is too low.)
- [ ] 3.12 Exceptions (Breakpoints view: *Data Abort*, *Prefetch Abort*, *Undefined Instruction* are checked by
      default). Provoke a data abort, e.g. `*(volatile uint32_t *)0xFFFFFFF0 = 1;` or a write to an MPU read-only
      region. Does the core halt on the vector with *Paused on exception*? Is the description right (cause,
      address, write)? Does the call stack show the vector, then the faulting function with the right line and
      locals? **If the registers are not found** (message *LR_ABT/SPSR_ABT are not readable*), please send the
      register names of the *Core Registers* view (banked and CP15 groups).
- [ ] 3.13 Undefined instruction, e.g. `__asm volatile (".word 0xE7F000F0");` (ARM) or `.short 0xDE00` (Thumb). Is the
      faulting line right?
- [ ] 3.14 Exceptions after Restart (system reset + reload): are the vector breakpoints still active?

## 4. Data views (halted)
- [ ] 4.1 Variables: locals, globals of the file, struct/array/enum/bitfield/pointer values. Edit a value.
- [ ] 4.2 Hover in the editor and the Watch view.
- [ ] 4.3 Registers scope and *Core Registers* view: R0–R15, CPSR with bitfields, banked, VFP, CP15. Edit R0.
- [ ] 4.4 Memory view: click the binary icon next to a variable. Edit a byte.
- [ ] 4.5 Debug console: `help`, `g_x`, `g_x = 5`, `.mem 0x70000000 64`, `gel <expr>`, `.resets`, `.flush`, `.fault`.

## 5. Live (cores running)
For each of these, the cores keep running. Check that timing-critical code is not disturbed.
- [ ] 5.1 Live Watch on a variable in **TCM** (ATCM/BTCM). Values update while running.
- [ ] 5.2 Live Watch on a variable in **MSRAM**. Values update. Are they current, or stale because of the cache?
- [ ] 5.3 Live Watch on a variable in **DDR** (if used). Same question.
- [ ] 5.4 Struct and array expansion, and a struct member (`g_motor.pid.kp`).
- [ ] 5.5 Edit a value while running (pencil icon). Does the firmware see it?
- [ ] 5.6 Live Graph with 1–8 signals. Rates **10 / 100 / 1000 Hz**: which rate is actually reached (status line
      *S/s*)? ________
- [ ] 5.7 Graph trigger (normal, rising edge, level), cursors A/B, CSV export, Record.
- [ ] 5.8 Memory view while running (refresh with the view's refresh icon).
- [ ] 5.9 Peripherals: expand groups (from the debug server database). Are the names, addresses and bitfields right?
      Toggle live refresh on a timer peripheral. Edit a GPIO output bitfield.
- [ ] 5.10 `haltReadResume` mode (setting `am243x.liveWatch.accessMode`). Values in cached RAM are current.

## 5a. FreeRTOS (if your firmware uses it)
- [ ] 5a.1 *RTOS Tasks* view (panel R5F Live): all tasks of each core with the right names, states and
      priorities, while running. Does the tick count move?
- [ ] 5a.2 Stack usage: compare "max" with `uxTaskGetStackHighWaterMark()` of one task. CPU load (if run-time
      stats are on) roughly as expected?
- [ ] 5a.3 Halt a core. The Call Stack lists the tasks as threads. Expand a **blocked** task (e.g. one in
      `vTaskDelay` or a queue receive): is the call stack right, down to the task function?
- [ ] 5a.4 Select the task function's frame. Are its locals plausible? Same for a task with FPU context
      (one that uses float math), if you have one.
- [ ] 5a.5 Break in a function called from a task function. Do upper frames (the caller) show locals?

## 6. Attach
- [ ] 6.1 With firmware running (e.g. flashed, or after a disconnect), use the attach configuration. The cores
      are **not halted**, and live watch works right away.
- [ ] 6.2 Pause/continue after attaching. Source-level stepping works (symbols loaded).

## 7. Disconnect / reconnect
- [ ] 7.1 Stop the session. Do the cores keep running (no breakpoints left behind)?
- [ ] 7.2 Start again without power-cycling. Does it connect cleanly?
- [ ] 7.3 Unplug the probe while connected. VS Code reports the lost connection instead of hanging.

## Usability questions
- What did you look for and not find?
- Which view is in the wrong place, or too crowded? (The layout can be changed: drag views between the side
  bar and the panel.)
- Compared with UDE/Ozone: what do you miss most?
