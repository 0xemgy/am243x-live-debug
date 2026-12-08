# Changelog

## 0.1.0 (unreleased)
First testable version.
- Multicore launch/attach: one debug session per R5F core under a parent session.
- Run control, source/instruction stepping, Run to Cursor, Jump to Cursor, Halt All / Run All, cross-trigger.
- Source, function, instruction, conditional, hit-count, log point and data breakpoints.
- Variables, Watch, hover, Registers scope, Core Registers view, Memory view, Disassembly view (Capstone).
- Live Watch (non-intrusive through the debug access port), live edit, per-entry rate and format.
- Live Graph: trigger, cursors, stats, gain/offset, CSV export, recording.
- Peripherals view from the debug server's register database or SVD, with live refresh and bitfield editing.
- FreeRTOS awareness: tasks as threads in the Call Stack (unwound from their saved context), live RTOS Tasks
  view with state, priority, stack usage and CPU load.
- Locals in all call-stack frames (own `.debug_frame` unwinder, cross-checked with the debug server's stack).
- Built-in 4-core simulator and demo.
