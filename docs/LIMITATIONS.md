# Known limitations

These limits are stated up front. Where something depends on the TI debug server, the item says whether it has
been **verified on hardware** or is **unverified**: built from TI's documentation and tested only against the
built-in simulator. Unverified items are the first things to check in [TESTING.md](TESTING.md).

## Live access (live watch, graph, live peripherals, memory view while running)

### Cache coherency: values can lag behind
Live reads go through the SoC's debug access port (CS_DAP_0) on the system bus. They do not go through the core.
A variable in memory that the R5F caches **write-back** (typically MSRAM and DDR in MCU+ SDK MPU configurations)
can hold a newer value in the core's data cache than in RAM. The live view then shows the RAM value, which
can be stale.

Workarounds, in order of preference:
1. Put the variables you watch in a non-cached or write-through region. Example: a dedicated MPU region or
   section such as `.bss.debug` placed in a non-cached MSRAM region. **TCM is always coherent**, because the R5F
   does not cache TCM.
2. Set `am243x.liveWatch.accessMode` to `haltReadResume`. Each sample halts the core for a moment, reads through
   the core (coherent) and resumes it. This is **intrusive**: it disturbs real-time behaviour and the sample rate
   drops to about 20 Hz.
3. Type `.flush` in the debug console to write back and invalidate the caches once, while halted. *Unverified:*
   it uses the debug server action `FlushAllCaches` through `armAdvancedFeatures.performAction`. The exact action
   name may differ.

The Live Watch tooltip shows the memory region of each expression (TCM / MSRAM / DDR / peripheral) as a hint.

### TCM addresses
Each R5F sees its own ATCM at `0x00000000` and BTCM at `0x41010000`. On the system bus they appear at
per-core global aliases. The default map follows the AM64x/AM243x memory map:

| Core | ATCM global | BTCM global |
|---|---|---|
| R5FSS0_0 | `0x78000000` | `0x78100000` |
| R5FSS0_1 | `0x78200000` | `0x78300000` |
| R5FSS1_0 | `0x78400000` | `0x78500000` |
| R5FSS1_1 | `0x78600000` | `0x78700000` |

The core is identified from its `name`/`match` (e.g. `R5FSS0_1`, `Cortex_R5_0_1`). If your TRM revision or
cluster mode (lockstep, TCM size) differs, override it per core with `"tcm": { "atcmGlobal": "0x…", "btcmGlobal": "0x…" }`.
*Unverified on hardware.*

### Sample rate
The sample rate is bounded by the debug server's round-trip time per batch, not by the probe's JTAG clock. All
watched expressions are read in one batch per tick, merged into as few block reads as possible. Expect roughly
100 Hz to the low kHz range with a Blackhawk XDS560v2. Timestamps come from the host when the batch completes, so
jitter of a few ms is normal. The status line of the graph shows the achieved rate. The R5F has no SWO/trace
streaming. Lossless high-rate data would need a target-side ring buffer (RTT-like). That is not part of this
extension and would be a separate decision.

### Live expressions
- An expression is resolved **once**, to an address and a type, when it is added or the program is reloaded.
  Expressions that dereference pointers (`p->x`, `*p`, `a[i]`) are re-resolved each time their core halts. While
  the core runs, the pointer is not followed live.
- Locals cannot be watched live. Only objects with a static address can.
- Objects larger than 4 KB are truncated to their first 4 KB.

## Debugging

- **Locals of upper call-stack frames** are not shown. Only the top frame has locals, because there is no CFI
  unwinding of callee-saved registers yet. The call stack itself comes from the debug server.
- **Breakpoint conditions, hit counts and log points** are evaluated by the extension. The core halts briefly at
  each hit and resumes when the condition is false. This changes timing, unlike a hardware comparator.
- **Data breakpoints** use the R5F hardware watchpoints (normally 8 per core). The debug server's property names
  for watchpoints are discovered at runtime. *Unverified on hardware.* If setting one fails, the bridge log lists
  the properties the debug server offers. Please attach it to an issue.
- **Instruction stepping** uses the debug server's assembly step. The disassembly decodes ARM and Thumb with
  Capstone, using the ELF's mapping symbols. It falls back to the CPSR T bit.
- **Halt All / Run All** use the debug server's synchronous run/halt when it is available, and otherwise act core
  by core with skew in the µs to ms range. *Unverified on hardware.* **Cross-trigger** (global breakpoint) uses
  the debug server's global-breakpoint setting.
- Only one AM243x debug connection at a time, because there is one debug server per VS Code window.

## Peripherals view
- Register definitions come from the debug server's register database (the targetdb that CCS uses) or from an
  SVD file. TI does not publish an official SVD for AM243x. *The group layout of the debug server database is
  unverified on hardware.* If it differs, the view may show unexpected groups. Please report it.
- Registers with read side effects (FIFOs, clear-on-read) are never refreshed automatically. This is detected by
  name or by the SVD `readAction`. Use the refresh button to read them.

## Platform
- Windows is the primary target. The bridge runs on the Node.js that ships with CCS. If CCS has none at
  `ccs/tools/node`, the extension falls back to VS Code's own Node.js runtime.
