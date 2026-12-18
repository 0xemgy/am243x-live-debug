import { test } from "node:test";
import assert from "node:assert/strict";
import { analyzeFault, bankOf, decodeFaultStatus, vectorBase } from "../../src/debug/fault";

test("fault status decoding (FS[4] is bit 10)", () => {
  assert.match(decodeFaultStatus(0x001).text, /^Alignment/);
  assert.match(decodeFaultStatus(0x00d).text, /^Permission/);
  assert.match(decodeFaultStatus(0x000).text, /^Background/);
  assert.match(decodeFaultStatus(0x008).text, /^Synchronous external/);
  const imp = decodeFaultStatus(0x406);
  assert.match(imp.text, /^Asynchronous external/);
  assert.equal(imp.addressValid, false);
  assert.equal(imp.precise, false);
  assert.match(decodeFaultStatus(0x00f).text, /^Unknown fault status \(FS=0b01111\)/);
});

test("data abort: faulting pc = LR - 8, access direction, address", () => {
  const r = analyzeFault({ kind: "dataAbort", lr: 0x1008, spsr: 0x6000011f, fsr: 0x80d, far: 0x70100000 });
  assert.equal(r.pc, 0x1000);
  assert.equal(r.mode, "SYS");
  assert.equal(r.access, "write");
  assert.equal(r.address, 0x70100000);
  assert.equal(r.title, "Data Abort: Permission fault (MPU access permissions) (write at 0x70100000)");
  // an imprecise abort has no valid address
  const i = analyzeFault({ kind: "dataAbort", lr: 0x2008, spsr: 0x13, fsr: 0x406, far: 0x1234 });
  assert.equal(i.address, undefined);
  assert.equal(i.precise, false);
  assert.match(i.lines.join("\n"), /DFAR = 0x00001234 \(not valid for this fault\)/);
  // bus error: decode vs slave error
  assert.match(analyzeFault({ kind: "dataAbort", lr: 8, spsr: 0x1f, fsr: 0x1808, far: 0 }).lines.join("\n"), /SLVERR/);
  assert.match(analyzeFault({ kind: "dataAbort", lr: 8, spsr: 0x1f, fsr: 0x0008, far: 0 }).lines.join("\n"), /DECERR/);
});

test("prefetch abort and undefined instruction (ARM, Thumb 16/32-bit)", () => {
  assert.equal(analyzeFault({ kind: "prefetchAbort", lr: 0x2004, spsr: 0x13, fsr: 0x00d, far: 0x2000 }).pc, 0x2000);
  assert.equal(analyzeFault({ kind: "undefined", lr: 0x3004, spsr: 0x1f }).pc, 0x3000);
  assert.equal(analyzeFault({ kind: "undefined", lr: 0x3002, spsr: 0x3f, thumbHalfBefore: 0x4600 }).pc, 0x3000);
  assert.equal(analyzeFault({ kind: "undefined", lr: 0x3004, spsr: 0x3f, thumbHalfBefore: 0xf7f0 }).pc, 0x3000);
});

test("vector base and register banks", () => {
  assert.equal(vectorBase(0x00c50878), 0);
  assert.equal(vectorBase(0x00c52878), 0xffff0000);
  assert.equal(vectorBase(undefined), 0);
  assert.equal(bankOf(0x1f), "USR");
  assert.equal(bankOf(0x13), "SVC");
  assert.equal(bankOf(0x05), undefined);
});
