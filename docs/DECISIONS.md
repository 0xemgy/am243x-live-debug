# Decisions

| # | Question | Status | Answer |
|---|---|---|---|
| D1 | Which CCS API? | closed | CCS 20+ Scripting API (JavaScript); no legacy DSS |
| D2 | Host OS | closed | Windows |
| D3 | Delivery | closed | GitHub repo with CI building the .vsix |
| D4 | Cores | closed | All 4 R5F cores, generic N cores from the .ccxml |
| D5 | GitHub repo owner/name | closed | https://github.com/0xemgy/am243x-live-debug |
| D6 | RTOS (FreeRTOS) task awareness after M4? | closed | Yes, FreeRTOS |
| D7 | License of this extension | closed | MIT (LICENSE in the repo) |
| D8 | Which debug-feature ideas to build? | closed | Build: per-breakpoint HW/SW type + HW breakpoint budget display; exception catch (vector catch) + fault analysis (DFSR/IFSR/DFAR/IFAR); breakpoint core filter; core groups with global vs local actions (as in CCS). Later: watchpoint options (read/write/access, size, value condition). Not needed: core start order, load options/flashing, preLaunchTask template, launch.json wizard |
| D9 | Start behaviour after load | closed | Per-core `runTo`: `"main"` (default) \| `"<symbol>"` \| `false` (halt at entry) \| `"run"` (run free) |
| D10 | What does the Restart button do? | closed | Configurable (`restart` in launch.json): PC to entry \| CPU reset + reload \| system reset + reload all cores; default system reset + reload, then `runTo` |
| D11 | GEL hotmenu functions in the UI? | closed | No (GEL stays available via the `gel` console command) |
| D12 | Register export | closed | Yes, low priority: CSV and JSON, per peripheral and all core registers, plus "Copy Value" |
| D13 | Multiple live watch windows | closed | Both: groups inside a watch view, and several watch panels that can be undocked and placed side by side |
| D14 | Core groups | closed | Freely definable |
| D16 | Are core groups also the cross-trigger (global breakpoint) groups? | closed | Yes, one group concept for both |
| D17 | Where are core groups defined? | closed | In launch.json |
| D18 | Rerun initScript after a system reset (restart)? | closed | Yes, always (a system reset undoes the SoC init) |
| D19 | Where is the hardware breakpoint/watchpoint budget shown? | closed | R5F Cores view: in the row once any is in use, always in the tooltip |
| D20 | Exception filters on by default? | closed | Yes, all three (Data Abort, Prefetch Abort, Undefined Instruction) |
| D15 | LICENSE deleted in working tree | closed | Not intentional; LICENSE restored, stays in the repo |
