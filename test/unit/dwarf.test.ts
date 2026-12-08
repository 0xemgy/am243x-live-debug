import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DwarfInfo, resolveType, typeName } from "../../src/dwarf/dwarf";
import { decodeScalar, encodeScalar, formatScalar } from "../../src/dwarf/values";

const fx = (n: string) => join(__dirname, "../fixtures/elf", n);

for (const file of ["core0.out", "dwarf5_thumb.out"]) {
  test(`DWARF parse: ${file}`, () => {
    const d = DwarfInfo.fromBytes(readFileSync(fx(file)));
    assert.deepEqual(d.warnings, []);
    const motor = d.global("g_motor")!;
    assert.ok(motor, "g_motor found");
    assert.equal(typeName(motor.type), "volatile motor_t");
    const st = resolveType(motor.type);
    assert.equal(st.kind, "struct");
    assert.deepEqual(st.members!.map((m) => m.name), ["ticks", "current_mA", "flags", "mode", "pid", "speed_rpm", "enabled", "dir"]);
    const en = st.members!.find((m) => m.name === "enabled")!;
    const dir = st.members!.find((m) => m.name === "dir")!;
    assert.equal(en.bitSize, 1);
    assert.equal(dir.bitSize, 2);
    assert.equal(dir.bitOffset! + dir.offset * 8, en.bitOffset! + en.offset * 8 + 1);
    const mode = resolveType(st.members!.find((m) => m.name === "mode")!.type);
    assert.equal(mode.kind, "enum");
    assert.deepEqual(mode.enumerators!.map((e) => e.value), [0, 1, 7]);
    const samples = resolveType(d.global("g_samples")!.type);
    assert.equal(samples.kind, "array");
    assert.equal(samples.count, 8);
    assert.equal(d.global("g_tcm_counter")!.address, 0x100);
    const main = d.functionByName("main")!;
    assert.ok(main.locals.some((v) => v.name === "local_loops"));
    const pid = d.functionByName("pid_step")!;
    if (file === "core0.out") assert.deepEqual(pid.params.map((p) => p.name), ["p", "err"]);
    // line mapping round trip
    const loc = d.addressesForLine("app.c", 70)!; // g_counter++
    assert.ok(loc && loc.addresses.length >= 1, "line 70 has code");
    const row = d.lineForAddress(loc.addresses[0])!;
    assert.equal(row.line, loc.line);
    assert.equal(d.findFunction(loc.addresses[0])?.name, "main");
    assert.ok(d.resolveSourceFile("C:\\somewhere\\else\\src\\app.c"));
  });
}

test("value encode/decode incl. bitfields", () => {
  const d = DwarfInfo.fromBytes(readFileSync(fx("core0.out")));
  const st = resolveType(d.global("g_motor")!.type);
  const dir = st.members!.find((m) => m.name === "dir")!;
  const buf = new Uint8Array(32);
  const enc = encodeScalar("3", dir.type, dir, buf.subarray(dir.offset, dir.offset + 4));
  buf.set(enc, dir.offset);
  assert.equal(decodeScalar(buf, dir.offset, dir.type, dir), 3);
  const sp = st.members!.find((m) => m.name === "speed_rpm")!;
  buf.set(encodeScalar("-2.5", sp.type), sp.offset);
  assert.equal(decodeScalar(buf, sp.offset, sp.type), -2.5);
  const cur = st.members!.find((m) => m.name === "current_mA")!;
  buf.set(encodeScalar("-300", cur.type), cur.offset);
  assert.equal(decodeScalar(buf, cur.offset, cur.type), -300);
  assert.equal(formatScalar(-300, cur.type, "hex"), "0xFED4");
  const mode = st.members!.find((m) => m.name === "mode")!;
  buf.set(encodeScalar("MODE_FAULT", mode.type), mode.offset);
  assert.equal(formatScalar(decodeScalar(buf, mode.offset, mode.type), mode.type), "MODE_FAULT (7)");
});
