#!/usr/bin/env bash
# Builds the Cortex-R5 test fixture ELFs (one per simulated core).
# Requires clang and ld.lld (LLVM >= 14). The outputs are committed, so this is only
# needed when app.c changes.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
out="$here/elf"
mkdir -p "$out"
# MSRAM base per core: keeps the four images apart in the shared address space.
bases=(0x70080000 0x700A0000 0x700C0000 0x700E0000)
for core in 0 1 2 3; do
  base=${bases[$core]}
  cat > "$out/link$core.ld" <<EOF
ENTRY(_start)
SECTIONS {
  . = 0x00000100;
  .tcm_data : { KEEP(*(.tcm_data)) }
  . = $base;
  .text : { *(.text*) }
  .rodata : { *(.rodata*) }
  .data : { *(.data*) }
  .bss : { *(.bss*) *(COMMON) }
}
EOF
  clang --target=armv7r-none-eabihf -mcpu=cortex-r5 -mfpu=vfpv3-d16 -mfloat-abi=hard -marm \
    -g -gdwarf-4 -O0 -ffreestanding -nostdlib -fno-builtin -DCORE_ID=$core \
    -fdebug-prefix-map="$here/src"=/am243x-demo/src -c "$here/src/app.c" -o "$out/app$core.o"
  # FreeRTOS-shaped kernel data (linked after app.o so app's addresses do not move)
  clang --target=armv7r-none-eabihf -mcpu=cortex-r5 -mfpu=vfpv3-d16 -mfloat-abi=hard -marm \
    -g -gdwarf-4 -O0 -ffreestanding -nostdlib -fno-builtin \
    -fdebug-prefix-map="$here/src"=/am243x-demo/src -c "$here/src/rtos.c" -o "$out/rtos$core.o"
  ld.lld -T "$out/link$core.ld" "$out/app$core.o" "$out/rtos$core.o" -o "$out/core$core.out"
  rm -f "$out/app$core.o" "$out/rtos$core.o" "$out/link$core.ld"
done
# A DWARF 5 variant to exercise the v5 code paths.
clang --target=armv7r-none-eabihf -mcpu=cortex-r5 -mfpu=vfpv3-d16 -mfloat-abi=hard -mthumb \
  -g -gdwarf-5 -O1 -ffreestanding -nostdlib -fno-builtin -fdebug-prefix-map="$here/src"=/am243x-demo/src -c "$here/src/app.c" -o "$out/app5.o"
cat > "$out/link5.ld" <<EOF
ENTRY(_start)
SECTIONS { . = 0x00000100; .tcm_data : { KEEP(*(.tcm_data)) } . = 0x70100000; .text : { *(.text*) } .rodata : { *(.rodata*) } .data : { *(.data*) } .bss : { *(.bss*) } }
EOF
ld.lld -T "$out/link5.ld" "$out/app5.o" -o "$out/dwarf5_thumb.out"
rm -f "$out/app5.o" "$out/link5.ld"
ls -l "$out"
