#!/usr/bin/env node
/**
 * Interrupt-frame bookkeeping — trap()/RTI/RTT position model on the REAL
 * pdp11.js CPU.
 *
 * A return frame is identified by the ADDRESS of the return-PC word trap()
 * pushed (virtual SP plus the physical address it landed at). The CONTENT of
 * that word is never inspected, so a handler that rewrites its own saved PC
 * keeps its level, while a reused stack slot that happens to hold the old
 * value cannot revive an abandoned frame.
 *
 * Liveness carries no address-order heuristic: a record leaves the book when
 * its own RTI/RTT pops it, or when its return-PC word falls outside main
 * memory. Nothing else retires it, and the LAYOUT of the stacks cannot matter
 * — the guest may move to a kernel stack placed above or below the first one,
 * hand control back, and return through both frames in either order.
 *
 * The console DL11 asks hasInterruptHold(vector): it holds input only while a
 * LIVE hardware frame of ITS OWN vector is on the stack. A frame of another
 * device or of the PIR line holds nothing.
 *
 * Covered here:
 *   1. the handler rewrites its saved PC before RTI — the level is held until
 *      the RTI and released by it (address match, not content match);
 *   2. the same stack slot is reused and the new frame carries a
 *      coincidentally equal saved PC — trap() retires the overwritten
 *      record, so one physical slot keeps exactly one record;
 *   2a. the SAME device reuses its own abandoned slot — the second frame's
 *      RTI frees the console instead of leaving the old record holding it;
 *   3. two kernel stacks: A traps, switches SP, B traps, A returns first —
 *      A's record is removed and B's level is intact;
 *   3a. two PRESERVED frames: A traps, SP switches to B, B traps and hands
 *      control back to A without returning; A's RTI removes only A, then B's
 *      RTI removes B — neither frame is thrown away by the switch;
 *   3b. a suspended A: A's handler switches SP to B and a console byte arrives
 *      in that window — reconcile must NOT drop A's frame, the byte waits, and
 *      after A's RTI it is delivered in order;
 *   3c. the same preserved-frames scenario with stack B placed BELOW stack A —
 *      the mirrored layout behaves identically, so nothing depends on the
 *      relative addresses of the two stacks;
 *   4. an EMT taken inside a hardware ISR — its RTI leaves the ISR level;
 *   5. an RTI aborted on its second word (MMU fault) — the frame record, the
 *      level and the console hold all survive;
 *   6. an abandoned PIR frame (vector 240) never holds the console (60);
 *   7. the hold is scoped by vector (a tty1 frame does not hold the console,
 *      the console does), and a stub CPU without the book falls back to the
 *      interrupt depth;
 *   8. the frame book stays bounded: a long series of abandoned HARDWARE
 *      frames is evicted oldest-first once it passes the cap, and
 *      interruptDepth follows the records that survive.
 *
 * Run with:  node tests/interrupt-frames.test.js
 *
 * Exit code 0 = all tests passed, non-zero = failure.
 */
"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const { Machine } = require(path.join(__dirname, "..", "src", "core", "machine.js"));
const { createDeadlineQueue } = require(
  path.join(__dirname, "..", "src", "core", "deadline-queue.js"));
const { ConsoleDL11 } = require(
  path.join(__dirname, "..", "src", "devices", "dl11.js"));

const REPO = path.resolve(__dirname, "..");

// Console DL11 (vector 60) and a second DL11 (vector 300), physical register
// addresses; the guest sees them through the 16-bit virtual aliases.
const CON_RCSR = 0o17777560;
const CON_BASE_VIRT = 0o177560;
const TTY1_BASE = 0o17777570;
const TTY1_BASE_VIRT = 0o177570;
const CON_VECTOR = 0o60;
const TTY_VECTOR = 0o300;
const PIR_VECTOR = 0o240;
const EMT_VECTOR = 0o30;
const DL_RCSR_IE = 0x40;
const DL_RCSR_DONE = 0x80;
const DL_RCSR_BREAK = 0x20;
const DL_XCSR_IE = 0x40;
const DL_INPUT_DELAY = (10 / 9600) * 1000;

// Program layout (kernel, MMU off).
const BG = 0o2000;          // background: BR . (an interrupt here saves o2000)
const BG_ALT = 0o2010;      // second idle loop, the rewritten return address
const STACK = 0o10000;      // kernel stack top (frame words at o7776 / o7774)
const STACK_B = 0o20000;    // a second kernel stack (higher than STACK)
const MIRROR_STACK_B = 0o1000; // the same second stack placed BELOW STACK
const FRAME_PC = STACK - 4; // virtual address of the return-PC word
const CON_ISR = 0o4000;
const CON_BUF = 0o6000;
const MISC_ISR = 0o4200;
const B_CODE = 0o4400;      // guest code that runs on stack B after the switch
const RESUME_B = 0o4500;    // background trampoline that returns through B's frame

// ----------------------------------------------------------------------
// Minimal headless sandbox (same loading contract as
// tools/headless-machine.js and tests/interrupt-cycle.test.js).
// ----------------------------------------------------------------------
function makeSandbox() {
  const noop = () => {};
  const el = () => ({
    style: {}, classList: { add: noop, remove: noop, toggle: noop },
    appendChild: noop, addEventListener: noop, setAttribute: noop,
    getBoundingClientRect: () => ({ width: 0, height: 0 }),
    value: "", textContent: "", innerHTML: "",
  });
  const document = {
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: el,
    createElementNS: el,
    addEventListener: noop,
    removeEventListener: noop,
    dispatchEvent: noop,
    body: el(),
    documentElement: el(),
  };
  const windowStub = {
    addEventListener: noop, removeEventListener: noop, dispatchEvent: noop,
    localStorage: { getItem: () => null, setItem: noop, removeItem: noop },
    navigator: { userAgent: "node-headless", platform: "node" },
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    devicePixelRatio: 1, innerWidth: 1024, innerHeight: 768,
    document,
  };
  windowStub.window = windowStub;
  const sb = {
    console, document, window: windowStub,
    Uint8Array, Uint16Array, Uint32Array, Int8Array, Int16Array, Int32Array,
    Float32Array, Float64Array, ArrayBuffer, DataView, Map, Set, WeakMap,
    Promise, Math, Date, performance, JSON, RegExp, Error, TypeError,
    RangeError, parseInt, parseFloat, isNaN, isFinite, String, Number,
    Boolean, Array, Object, Symbol, setTimeout, clearTimeout, setInterval,
    clearInterval,
  };
  sb.globalThis = sb;
  vm.createContext(sb);
  return sb;
}

function load(sb, relPath) {
  vm.runInContext(fs.readFileSync(path.join(REPO, relPath), "utf8"), sb,
    { filename: relPath });
}

function word(CPU, address, value) {
  CPU.memory[address >>> 1] = value & 0xffff;
}

// Fake monotonic clock + the shared deadline queue devices pace on.
function makeFakeClock() {
  let now = 1000;
  const deadlines = createDeadlineQueue(() => now);
  return {
    io: {
      now: () => now,
      deadlines,
      setTimer: (fn, ms) => setTimeout(fn, ms),
      clearTimer: (h) => clearTimeout(h),
    },
    deadlines,
    now: () => now,
    advance: (ms) => {
      now += ms;
      deadlines.drain();
    },
  };
}

// Bus host glue: the CPU-side services Bus and the devices inject.
function makeHostGlue(sb, CPU) {
  return {
    cpu: CPU,
    get psw() { return CPU.PSW; },
    get pir() { return CPU.PIR; },
    priorityMask: 0o340,
    pswAddress: 0o17777776,
    readPSW: () => sb.readPSW(),
    writePSW: (v) => sb.writePSW(v),
    trap: (v, e) => sb.trap(v, e),
    scheduleCallback: () => {},
  };
}

function attachIopageAdapter(sb, machine, clock) {
  sb.iopage = {
    access: (pa, d, b) => machine.bus.access(pa, d, b),
    poll: () => machine.bus.poll(),
    reset: () => machine.bus.reset(),
    register: (a, c, d) => machine.bus.register(a, c, d),
    scheduleCallback: () => {},
    processPendingCallbacks: () => {},
    processPendingTimers: () => clock.deadlines.drain(),
    nextTimerDelay: () => Math.max(0, clock.deadlines.nextDue - clock.now()),
  };
}

// Kernel mode, MMU off, clean stack, no trap in flight, CPU halted so the
// caller drives it one STATE_STEP at a time.
function primeKernel(sb, CPU) {
  sb.writePSW(0);
  CPU.registerVal.fill(0);
  CPU.registerAlt.fill(0);
  CPU.stackPointer.fill(0);
  CPU.stackLimit = 0xff;
  CPU.mmuEnable = 0;
  CPU.MMR0 = 0;
  CPU.mmuMode = 0;
  CPU.trapMask = 0;
  CPU.trapPSW = -1;
  CPU.trapDepth = 0;
  CPU.interruptRequested = 0;
  CPU.interruptDepth = 0;
  CPU.trapFrames.length = 0;
  CPU.trapFrameSP.length = 0;
  CPU.trapFramePhys.length = 0;
  CPU.trapFrameVec.length = 0;
  CPU.registerVal[6] = STACK;   // SP
  CPU.registerVal[7] = BG;      // PC
  vm.runInContext("CPU.runState = STATE_HALT", sb);
}

// One instruction per call; returns the interrupt depth observed after it.
function makeStepper(sb) {
  return () => {
    vm.runInContext("CPU.runState = STATE_STEP; pdp11Processor();", sb);
    return vm.runInContext("CPU.interruptDepth", sb);
  };
}

function trapFrameMarkers(sb) {
  return Array.from(vm.runInContext("CPU.trapFrames", sb));
}

function hasHold(sb, vector) {
  return vm.runInContext("CPU.hasInterruptHold(" + vector + ")", sb);
}

// A machine with one console DL11 at vector 60.
function makeConsoleMachine(sb, CPU) {
  const clock = makeFakeClock();
  const machine = new Machine({}, makeHostGlue(sb, CPU), clock.io);
  const consoleDev = new ConsoleDL11(machine, "console", {
    unit: 0, vector: CON_VECTOR,
    regions: [{ address: CON_RCSR, count: 4 }],
  });
  machine.addDevice(consoleDev);
  consoleDev.install();
  attachIopageAdapter(sb, machine, clock);
  return { clock, machine, consoleDev };
}

// ----------------------------------------------------------------------
// 1. The handler rewrites its own saved PC: the level is held until RTI.
// ----------------------------------------------------------------------
function rewrittenReturnPcCore() {
  const sb = makeSandbox();
  load(sb, "src/pdp11-panel.js");
  load(sb, "src/core/cpu-runtime-driver.js");
  load(sb, "src/panel/panel-state.js");
  load(sb, "src/panel/panel-telemetry.js");
  load(sb, "src/panel/panel-controller.js");
  load(sb, "src/core/front-panel-memory.js");
  load(sb, "src/pdp11.js");
  const CPU = vm.runInContext("CPU", sb);
  const { clock, consoleDev } = makeConsoleMachine(sb, CPU);

  primeKernel(sb, CPU);
  CPU.registerVal[2] = CON_BUF; // (R2)+ → console buffer

  word(CPU, BG, 0o000001);          // WAIT
  word(CPU, BG + 2, 0o000776);      // BR .-2
  word(CPU, BG_ALT, 0o000777);      // BR . (the rewritten return address)
  // Console ISR: MOV @#177562,R0 ; MOV #BG_ALT,@#FRAME_PC ;
  //              MOV R0,(R2)+ ; RTI
  word(CPU, CON_ISR, 0o013700);
  word(CPU, CON_ISR + 2, CON_BASE_VIRT + 2);
  word(CPU, CON_ISR + 4, 0o012737); // MOV #BG_ALT, @#FRAME_PC
  word(CPU, CON_ISR + 6, BG_ALT);
  word(CPU, CON_ISR + 8, FRAME_PC);
  word(CPU, CON_ISR + 10, 0o010022);
  word(CPU, CON_ISR + 12, 0o000002);
  word(CPU, CON_VECTOR, CON_ISR);
  word(CPU, CON_VECTOR + 2, 0);

  consoleDev.access(0, DL_RCSR_IE, false);
  consoleDev.receive([0x41]); // 'A' delivered at once

  const depth = () => vm.runInContext("CPU.interruptDepth", sb);
  const pc = () => vm.runInContext("CPU.registerVal[7]", sb);
  const step = makeStepper(sb);

  assert.strictEqual(step(), 1, "rewritten PC: the IRQ frame raises the depth to 1");
  assert.deepStrictEqual(trapFrameMarkers(sb), [1],
    "rewritten PC: the hardware frame is recorded");
  assert.strictEqual(step(), 1, "rewritten PC: the ISR rewrites its saved PC");
  assert.strictEqual(CPU.memory[FRAME_PC >>> 1], BG_ALT,
    "rewritten PC: the return-PC word no longer holds the original PC");
  assert.strictEqual(step(), 1, "rewritten PC: the ISR stores the byte it read");

  // A queued byte must still wait: the frame is live by ADDRESS, whatever the
  // word now says. The old content check released the level here.
  consoleDev.receive([0x42]);
  clock.advance(DL_INPUT_DELAY + 0.5);
  assert.strictEqual(consoleDev.typeAhead.length, 1,
    "rewritten PC: 'B' stays queued while the live handler runs");
  assert.strictEqual(consoleDev.rcsr & DL_RCSR_DONE, 0,
    "rewritten PC: no byte is handed over at depth 1");

  assert.strictEqual(step(), 0,
    "rewritten PC: the RTI of the live frame releases the level (1 → 0)");
  assert.deepStrictEqual(trapFrameMarkers(sb), [],
    "rewritten PC: the address match removed the frame");
  assert.strictEqual(pc(), BG_ALT,
    "rewritten PC: the RTI returned through the rewritten word");

  clock.advance(DL_INPUT_DELAY + 0.5);
  assert.ok(consoleDev.rcsr & DL_RCSR_DONE,
    "rewritten PC: 'B' is delivered once the depth is back to 0");
  assert.strictEqual(consoleDev.rbuf, 0x42, "rewritten PC: the delivered byte is 'B'");
  assert.strictEqual(depth(), 0, "rewritten PC: the depth stays at 0");
}

// ----------------------------------------------------------------------
// 2. The slot is reused with a coincidentally equal saved PC. The new
//    frame overwrites the old record's saved words, so trap() retires the
//    old record at push time: one physical slot, one record.
// ----------------------------------------------------------------------
function reusedSlotCore() {
  const sb = makeSandbox();
  load(sb, "src/pdp11-panel.js");
  load(sb, "src/core/cpu-runtime-driver.js");
  load(sb, "src/panel/panel-state.js");
  load(sb, "src/panel/panel-telemetry.js");
  load(sb, "src/panel/panel-controller.js");
  load(sb, "src/core/front-panel-memory.js");
  load(sb, "src/pdp11.js");
  const CPU = vm.runInContext("CPU", sb);
  const { consoleDev } = makeConsoleMachine(sb, CPU);

  primeKernel(sb, CPU);
  CPU.registerVal[2] = CON_BUF;

  word(CPU, BG, 0o000777); // BR . — every interrupt here saves PC = o2000
  // PIR "command": take the stack over and jump into the bootstrap.
  word(CPU, CON_ISR, 0o012706);       // MOV #STACK, SP
  word(CPU, CON_ISR + 2, STACK);
  word(CPU, CON_ISR + 4, 0o000137);   // JMP @#BG
  word(CPU, CON_ISR + 6, BG);
  // Console ISR: MOV @#177562,R0 ; MOV R0,(R2)+ ; RTI
  word(CPU, MISC_ISR, 0o013700);
  word(CPU, MISC_ISR + 2, CON_BASE_VIRT + 2);
  word(CPU, MISC_ISR + 4, 0o010022);
  word(CPU, MISC_ISR + 6, 0o000002);
  word(CPU, PIR_VECTOR, CON_ISR);
  word(CPU, PIR_VECTOR + 2, 0);
  word(CPU, CON_VECTOR, MISC_ISR);
  word(CPU, CON_VECTOR + 2, 0);

  const depth = () => vm.runInContext("CPU.interruptDepth", sb);
  const step = makeStepper(sb);

  // Frame 1: the PIR command, abandoned without an RTI.
  CPU.PIR = 0o200;
  CPU.interruptRequested = 1;
  assert.strictEqual(step(), 1, "reused slot: the PIR command frame owns one level");
  assert.deepStrictEqual(trapFrameMarkers(sb), [1],
    "reused slot: the abandoned frame is recorded");
  // Vector scoping is checked while the abandoned frame is still the only
  // record: it answers for its own vector and not for the console.
  assert.strictEqual(hasHold(sb, PIR_VECTOR), true,
    "reused slot: the live PIR frame answers for its own vector");
  assert.strictEqual(hasHold(sb, CON_VECTOR), false,
    "reused slot: the PIR frame does not hold the console");
  CPU.PIR = 0;
  assert.strictEqual(step(), 1, "reused slot: the command jumps into the bootstrap");
  assert.strictEqual(vm.runInContext("CPU.registerVal[7]", sb), BG,
    "reused slot: the guest is back at the idle loop");

  // Frame 2 lands on the SAME stack slot with the SAME saved PC. Its words
  // overwrite the PIR frame's, so the old record can never be returned
  // through: trap() retires it at push time and the book keeps one record
  // for the slot. The CONTENT of the saved PC is irrelevant to this match.
  consoleDev.access(0, DL_RCSR_IE, false);
  consoleDev.breakSignal(); // a console IRQ without touching the input feed
  assert.strictEqual(step(), 1,
    "reused slot: the new frame replaces the overwritten record at the slot");
  assert.strictEqual(CPU.memory[FRAME_PC >>> 1], BG,
    "reused slot: the new frame holds a coincidentally equal PC");
  assert.deepStrictEqual(trapFrameMarkers(sb), [1],
    "reused slot: one phys — one record");
  assert.strictEqual(vm.runInContext("CPU.trapFrameVec[0]", sb), CON_VECTOR,
    "reused slot: the surviving record belongs to the console");
  assert.strictEqual(hasHold(sb, CON_VECTOR), true,
    "reused slot: the new frame holds the console");
  assert.strictEqual(hasHold(sb, PIR_VECTOR), false,
    "reused slot: the overwritten PIR record is retired, not left answering");

  assert.strictEqual(step(), 1, "reused slot: the console ISR stores its byte");
  assert.strictEqual(step(), 0, "reused slot: the console RTI releases its level");
  assert.deepStrictEqual(trapFrameMarkers(sb), [],
    "reused slot: the RTI removes the only record of the slot");
  assert.strictEqual(depth(), 0, "reused slot: the depth is back to 0");

  // No stale record is left scoped to either vector: the console feed is
  // free and the PIR line has nothing to answer for.
  assert.strictEqual(hasHold(sb, CON_VECTOR), false,
    "reused slot: no stale record holds the console");
  assert.strictEqual(hasHold(sb, PIR_VECTOR), false,
    "reused slot: nor the PIR line");

  consoleDev.receive([0x43]);
  assert.ok(consoleDev.rcsr & DL_RCSR_DONE,
    "reused slot: the console byte is delivered, not held");
  assert.strictEqual(consoleDev.typeAhead.length, 0,
    "reused slot: nothing stays queued behind the stale record");
}

// ----------------------------------------------------------------------
// 2a. The SAME device reuses its own abandoned slot.
//
// Console ISR A (the boot-ROM style takeover): read the byte, put SP back on
// top of the stack and jump away without an RTI — frame 1 is abandoned in
// place. The real handler then takes the vector, the next console IRQ lands
// on the SAME physical slot, and its own RTI must leave the book empty. With
// two records at one phys the old one kept answering hasInterruptHold(60),
// so the console stayed blocked for the rest of the session.
// ----------------------------------------------------------------------
function reusedSlotSameVectorCore() {
  const sb = makeSandbox();
  load(sb, "src/pdp11-panel.js");
  load(sb, "src/core/cpu-runtime-driver.js");
  load(sb, "src/panel/panel-state.js");
  load(sb, "src/panel/panel-telemetry.js");
  load(sb, "src/panel/panel-controller.js");
  load(sb, "src/core/front-panel-memory.js");
  load(sb, "src/pdp11.js");
  const CPU = vm.runInContext("CPU", sb);
  const { clock, consoleDev } = makeConsoleMachine(sb, CPU);

  primeKernel(sb, CPU);
  CPU.registerVal[2] = CON_BUF;

  word(CPU, BG, 0o000777); // BR .
  // First console ISR: MOV @#177562,R0 ; MOV #STACK,SP ; JMP @#BG
  word(CPU, CON_ISR, 0o013700);
  word(CPU, CON_ISR + 2, CON_BASE_VIRT + 2);
  word(CPU, CON_ISR + 4, 0o012706);
  word(CPU, CON_ISR + 6, STACK);
  word(CPU, CON_ISR + 8, 0o000137);
  word(CPU, CON_ISR + 10, BG);
  // Second console ISR: MOV @#177562,R0 ; MOV R0,(R2)+ ; RTI
  word(CPU, MISC_ISR, 0o013700);
  word(CPU, MISC_ISR + 2, CON_BASE_VIRT + 2);
  word(CPU, MISC_ISR + 4, 0o010022);
  word(CPU, MISC_ISR + 6, 0o000002);
  word(CPU, CON_VECTOR, CON_ISR);
  word(CPU, CON_VECTOR + 2, 0);

  consoleDev.access(0, DL_RCSR_IE, false);
  consoleDev.receive([0x41]); // first byte, delivered at once

  const depth = () => vm.runInContext("CPU.interruptDepth", sb);
  const sp = () => vm.runInContext("CPU.registerVal[6]", sb);
  const pc = () => vm.runInContext("CPU.registerVal[7]", sb);
  const phys = () => Array.from(vm.runInContext("CPU.trapFramePhys", sb));
  const vecs = () => Array.from(vm.runInContext("CPU.trapFrameVec", sb));
  const step = makeStepper(sb);

  // Frame 1: the console IRQ, abandoned without an RTI.
  assert.strictEqual(step(), 1,
    "same vector slot: the first console frame owns one level");
  assert.deepStrictEqual(trapFrameMarkers(sb), [1],
    "same vector slot: frame 1 is recorded");
  assert.strictEqual(sp(), FRAME_PC,
    "same vector slot: SP sits at the return-PC word");
  assert.strictEqual(hasHold(sb, CON_VECTOR), true,
    "same vector slot: frame 1 holds the console");
  assert.strictEqual(step(), 1, "same vector slot: the takeover ISR resets SP");
  assert.strictEqual(sp(), STACK, "same vector slot: SP is back on top of the stack");
  assert.strictEqual(step(), 1, "same vector slot: the takeover ISR jumps away");
  assert.strictEqual(pc(), BG, "same vector slot: the guest is at the idle loop");
  assert.strictEqual(hasHold(sb, CON_VECTOR), true,
    "same vector slot: the abandoned frame is still live by address");

  // The real handler takes the vector over; the second IRQ reuses the slot.
  word(CPU, CON_VECTOR, MISC_ISR);
  const firstPhys = phys()[0];

  consoleDev.breakSignal(); // a console IRQ without touching the input feed
  assert.strictEqual(step(), 1,
    "same vector slot: the second frame reuses the slot and replaces the record");
  assert.deepStrictEqual(phys(), [firstPhys],
    "same vector slot: one phys — one record");
  assert.deepStrictEqual(vecs(), [CON_VECTOR],
    "same vector slot: the surviving record belongs to the console");
  assert.strictEqual(depth(), 1,
    "same vector slot: the old level was released and the new frame owns one");
  assert.strictEqual(hasHold(sb, CON_VECTOR), true,
    "same vector slot: the new frame holds the console");

  assert.strictEqual(step(), 1, "same vector slot: the handler stores the byte");
  assert.strictEqual(step(), 0, "same vector slot: its RTI releases the console");
  assert.deepStrictEqual(trapFrameMarkers(sb), [],
    "same vector slot: the book is empty");
  assert.deepStrictEqual(phys(), [],
    "same vector slot: no record keeps the reused slot");
  assert.strictEqual(hasHold(sb, CON_VECTOR), false,
    "same vector slot: the console is released");
  assert.strictEqual(depth(), 0, "same vector slot: the depth is back to 0");

  consoleDev.receive([0x43]);
  clock.advance(DL_INPUT_DELAY + 0.5); // the receiver was pacing the first byte
  assert.ok(consoleDev.rcsr & DL_RCSR_DONE,
    "same vector slot: the next byte is delivered");
  assert.strictEqual(consoleDev.rbuf, 0x43,
    "same vector slot: the delivered byte is 'C'");
  assert.strictEqual(consoleDev.typeAhead.length, 0,
    "same vector slot: nothing stays queued");
}

// ----------------------------------------------------------------------
// 3. Two kernel stacks: A traps, SP switches, B traps, A returns first.
// ----------------------------------------------------------------------
function twoKernelStacksCore() {
  const sb = makeSandbox();
  load(sb, "src/pdp11-panel.js");
  load(sb, "src/core/cpu-runtime-driver.js");
  load(sb, "src/panel/panel-state.js");
  load(sb, "src/panel/panel-telemetry.js");
  load(sb, "src/panel/panel-controller.js");
  load(sb, "src/core/front-panel-memory.js");
  load(sb, "src/pdp11.js");
  const CPU = vm.runInContext("CPU", sb);

  const clock = makeFakeClock();
  const machine = new Machine({}, makeHostGlue(sb, CPU), clock.io);
  // Equal-priority devices are scanned from the END of the poll list, so the
  // tty is registered first and the console interrupt is taken first.
  const tty1 = new ConsoleDL11(machine, "tty1", {
    unit: 1, vector: TTY_VECTOR,
    regions: [{ address: TTY1_BASE, count: 4 }],
  });
  machine.addDevice(tty1);
  tty1.install();
  const consoleDev = new ConsoleDL11(machine, "console", {
    unit: 0, vector: CON_VECTOR,
    regions: [{ address: CON_RCSR, count: 4 }],
  });
  machine.addDevice(consoleDev);
  consoleDev.install();
  attachIopageAdapter(sb, machine, clock);

  primeKernel(sb, CPU);
  CPU.registerVal[2] = CON_BUF;

  // o4000: MOV @#177562,R0 ; MOV #STACK_B,SP
  // o4010: WAIT ; MOV #FRAME_PC,SP ; RTI
  word(CPU, CON_ISR, 0o013700);
  word(CPU, CON_ISR + 2, CON_BASE_VIRT + 2);
  word(CPU, CON_ISR + 4, 0o012706);
  word(CPU, CON_ISR + 6, STACK_B);
  word(CPU, CON_ISR + 8, 0o000001);  // WAIT at o4010
  word(CPU, CON_ISR + 10, 0o012706); // MOV #FRAME_PC, SP
  word(CPU, CON_ISR + 12, FRAME_PC);
  word(CPU, CON_ISR + 14, 0o000002); // RTI
  // TTY ISR: MOV @#177572,R1 ; JMP @#(CON_ISR+10) — abandons its own frame.
  word(CPU, MISC_ISR, 0o013701);
  word(CPU, MISC_ISR + 2, TTY1_BASE_VIRT + 2);
  word(CPU, MISC_ISR + 4, 0o000137);
  word(CPU, MISC_ISR + 6, CON_ISR + 10);
  word(CPU, CON_VECTOR, CON_ISR);
  word(CPU, CON_VECTOR + 2, 0);
  word(CPU, TTY_VECTOR, MISC_ISR);
  word(CPU, TTY_VECTOR + 2, 0);

  consoleDev.access(0, DL_RCSR_IE, false);
  tty1.access(0, DL_RCSR_IE, false);
  consoleDev.receive([0x41]); // taken first
  tty1.receive([0x42]);       // stays pending for the WAIT

  const depth = () => vm.runInContext("CPU.interruptDepth", sb);
  const pc = () => vm.runInContext("CPU.registerVal[7]", sb);
  const sp = () => vm.runInContext("CPU.registerVal[6]", sb);
  const step = makeStepper(sb);

  assert.strictEqual(step(), 1, "two stacks: A's frame raises the depth to 1");
  assert.strictEqual(step(), 1, "two stacks: A switches to the second stack");
  assert.strictEqual(sp(), STACK_B, "two stacks: SP now points into stack B");
  assert.strictEqual(step(), 2, "two stacks: the WAIT takes B's interrupt");
  assert.strictEqual(step(), 2, "two stacks: B's ISR reads its byte");
  assert.strictEqual(tty1.rcsr & DL_RCSR_DONE, 0, "two stacks: B's ISR read RBUF");
  assert.strictEqual(step(), 2, "two stacks: B's handler abandons its frame");
  assert.strictEqual(pc(), CON_ISR + 10, "two stacks: control is back in A's handler");
  assert.strictEqual(step(), 2, "two stacks: A restores its own frame pointer");
  assert.strictEqual(sp(), FRAME_PC, "two stacks: SP points at A's return-PC word");

  assert.strictEqual(step(), 1,
    "two stacks: A's RTI removes A's frame and leaves B's level (2 → 1)");
  assert.deepStrictEqual(trapFrameMarkers(sb), [1],
    "two stacks: only B's hardware frame is left");
  assert.strictEqual(pc(), BG, "two stacks: A returned to the background");
  assert.strictEqual(hasHold(sb, CON_VECTOR), false,
    "two stacks: A's console frame is gone");
  assert.strictEqual(depth(), 1, "two stacks: B's level is intact");
}

// ----------------------------------------------------------------------
// 3a. Two PRESERVED frames: A and B both stay in the book until their RTIs.
//
// Guest:      JMP @#RESUME_B
// Console ISR: MOV RBUF,R0 ; MOV #STACK_B,SP ; JMP @#B_CODE
// B_CODE:      WAIT ; BR .
// TTY ISR:     MOV RBUF,R1 ; MOV #FRAME_PC,SP ; JMP @#(CON_ISR+12)
// RESUME_B:    MOV #B_FRAME_SP,SP ; RTI
//
// A's handler leaves its context for stack B, B's handler takes its own
// hardware frame there and hands control back to A WITHOUT returning through
// its frame. A's RTI must remove only A's record; B's record must survive the
// switch and be removed by B's own RTI later.
//
// The run is repeated with stack B ABOVE stack A and BELOW it (3c): a frame is
// keyed by the address of its OWN return-PC word, never by the order of the
// addresses against each other, so the layout of the stacks cannot matter.
// ----------------------------------------------------------------------
function preservedFramesCore(stackB, label) {
  const sb = makeSandbox();
  load(sb, "src/pdp11-panel.js");
  load(sb, "src/core/cpu-runtime-driver.js");
  load(sb, "src/panel/panel-state.js");
  load(sb, "src/panel/panel-telemetry.js");
  load(sb, "src/panel/panel-controller.js");
  load(sb, "src/core/front-panel-memory.js");
  load(sb, "src/pdp11.js");
  const CPU = vm.runInContext("CPU", sb);

  const clock = makeFakeClock();
  const machine = new Machine({}, makeHostGlue(sb, CPU), clock.io);
  // Equal-priority devices are scanned from the END of the poll list, so the
  // tty is registered first and the console interrupt is taken first.
  const tty1 = new ConsoleDL11(machine, "tty1", {
    unit: 1, vector: TTY_VECTOR,
    regions: [{ address: TTY1_BASE, count: 4 }],
  });
  machine.addDevice(tty1);
  tty1.install();
  const consoleDev = new ConsoleDL11(machine, "console", {
    unit: 0, vector: CON_VECTOR,
    regions: [{ address: CON_RCSR, count: 4 }],
  });
  machine.addDevice(consoleDev);
  consoleDev.install();
  attachIopageAdapter(sb, machine, clock);

  primeKernel(sb, CPU);

  const bFrameSP = stackB - 4; // SP after B's trap pushed its two words

  // Background: JMP @#RESUME_B — runs after A's RTI.
  word(CPU, BG, 0o000137);
  word(CPU, BG + 2, RESUME_B);
  // Console ISR A: MOV @#177562,R0 ; MOV #STACK_B,SP ; JMP @#B_CODE ; RTI
  word(CPU, CON_ISR, 0o013700);
  word(CPU, CON_ISR + 2, CON_BASE_VIRT + 2);
  word(CPU, CON_ISR + 4, 0o012706);
  word(CPU, CON_ISR + 6, stackB);
  word(CPU, CON_ISR + 8, 0o000137);
  word(CPU, CON_ISR + 10, B_CODE);
  word(CPU, CON_ISR + 12, 0o000002); // A's RTI (A_CONTINUE)
  // Code that runs on stack B: WAIT takes B's interrupt, BR . is where B's
  // own RTI returns.
  word(CPU, B_CODE, 0o000001);
  word(CPU, B_CODE + 2, 0o000777);
  // TTY ISR B: MOV @#177572,R1 ; MOV #FRAME_PC,SP ; JMP @#(CON_ISR+12)
  word(CPU, MISC_ISR, 0o013701);
  word(CPU, MISC_ISR + 2, TTY1_BASE_VIRT + 2);
  word(CPU, MISC_ISR + 4, 0o012706);
  word(CPU, MISC_ISR + 6, FRAME_PC);
  word(CPU, MISC_ISR + 8, 0o000137);
  word(CPU, MISC_ISR + 10, CON_ISR + 12);
  // RESUME_B: MOV #B_FRAME_SP,SP ; RTI
  word(CPU, RESUME_B, 0o012706);
  word(CPU, RESUME_B + 2, bFrameSP);
  word(CPU, RESUME_B + 4, 0o000002);
  word(CPU, CON_VECTOR, CON_ISR);
  word(CPU, CON_VECTOR + 2, 0);
  word(CPU, TTY_VECTOR, MISC_ISR);
  word(CPU, TTY_VECTOR + 2, 0);

  consoleDev.access(0, DL_RCSR_IE, false);
  tty1.access(0, DL_RCSR_IE, false);
  consoleDev.receive([0x41]); // taken first; the tty interrupt comes later

  const depth = () => vm.runInContext("CPU.interruptDepth", sb);
  const pc = () => vm.runInContext("CPU.registerVal[7]", sb);
  const sp = () => vm.runInContext("CPU.registerVal[6]", sb);
  const step = makeStepper(sb);

  // A step takes a pending interrupt AND runs the handler's first instruction.
  assert.strictEqual(step(), 1, label + ": A's frame raises the depth to 1");
  assert.strictEqual(vm.runInContext("CPU.registerVal[0]", sb), 0x41,
    label + ": A's handler read the console byte");
  assert.strictEqual(step(), 1, label + ": A switches to stack B");
  assert.strictEqual(sp(), stackB, label + ": SP points into stack B");
  assert.strictEqual(step(), 1, label + ": A jumps into the stack-B code");
  assert.strictEqual(pc(), B_CODE, label + ": the guest runs on stack B");
  // B takes its own hardware interrupt on the second stack (an operator
  // BREAK is a genuine tty IRQ through the bus, not a hand-set flag).
  tty1.breakSignal();
  assert.strictEqual(step(), 2, label + ": the tty BREAK raises B's frame");
  assert.strictEqual(tty1.rcsr & DL_RCSR_BREAK, DL_RCSR_BREAK,
    label + ": the tty interrupt is the BREAK condition");
  assert.strictEqual(pc(), MISC_ISR + 4,
    label + ": B's handler started on its own stack");
  assert.deepStrictEqual(trapFrameMarkers(sb), [1, 1],
    label + ": BOTH hardware frames are recorded");
  assert.strictEqual(step(), 2, label + ": B hands control back to A");
  assert.strictEqual(sp(), FRAME_PC,
    label + ": SP points at A's return-PC word");
  assert.strictEqual(step(), 2, label + ": control is at A's continuation");
  assert.strictEqual(pc(), CON_ISR + 12, label + ": A is about to RTI");

  // A's RTI removes A alone: B is still open, on whichever stack it sits, and
  // its own RTI will remove it later.
  assert.strictEqual(step(), 1,
    label + ": A's RTI removes A and leaves B's level (2 → 1)");
  assert.deepStrictEqual(trapFrameMarkers(sb), [1],
    label + ": only B's frame is left after A returned");
  assert.strictEqual(depth(), 1, label + ": B's level is intact");
  assert.strictEqual(pc(), BG, label + ": A returned to the background");
  assert.strictEqual(hasHold(sb, CON_VECTOR), false,
    label + ": A's console frame is gone");
  // B belongs to another device: it keeps its OWN feed waiting while its
  // handler is open, and it must not hold the console.
  assert.strictEqual(hasHold(sb, TTY_VECTOR), true,
    label + ": B's open frame still holds the tty feed");

  // The console feed really is free: a byte typed now is handed over on the
  // next feed cycle, not parked behind the remaining frame. (The first byte of
  // the run left the receiver pacing, hence the clock advance.)
  consoleDev.receive([0x43]);
  clock.advance(DL_INPUT_DELAY + 0.5);
  assert.strictEqual(consoleDev.typeAhead.length, 0,
    label + ": the console byte is not held by the remaining tty frame");
  assert.ok(consoleDev.rcsr & DL_RCSR_DONE,
    label + ": the console byte was delivered");
  // Drop that byte and its pending interrupt: the trampoline below must run.
  consoleDev.access(0, 0, false);
  consoleDev.iMask = 0;
  CPU.interruptRequested = 0;

  // The background trampoline returns through B's preserved frame.
  assert.strictEqual(step(), 1, label + ": the background enters RESUME_B");
  assert.strictEqual(step(), 1, label + ": RESUME_B restores B's frame pointer");
  assert.strictEqual(sp(), bFrameSP, label + ": SP points at B's return-PC word");
  assert.strictEqual(step(), 0,
    label + ": B's own RTI removes B's frame and the depth falls to 0");
  assert.deepStrictEqual(trapFrameMarkers(sb), [],
    label + ": both frames were removed by their own RTIs");
  assert.strictEqual(depth(), 0, label + ": the book is balanced");
  assert.strictEqual(pc(), B_CODE,
    label + ": B returned through its own frame");
}

// ----------------------------------------------------------------------
// 3b. A suspended A: a console byte that arrives while A's handler sits on
//     ANOTHER kernel stack (no trap there yet) must be HELD, not delivered.
//
// Guest:       BR .
// Console ISR: MOV RBUF,R0 ; MOV R0,(R2)+ ; MOV #STACK_B,SP ;
//              MOV #FRAME_PC,SP ; RTI
//
// The SP switch alone proves nothing: the guest may come back, and A's frame
// is still open. Only the RTI closes it. A positional "SP above the frame"
// rule dropped A's record in this window, so the next byte was delivered
// inside the handler out of order.
// ----------------------------------------------------------------------
function suspendedStackDeliveryCore() {
  const sb = makeSandbox();
  load(sb, "src/pdp11-panel.js");
  load(sb, "src/core/cpu-runtime-driver.js");
  load(sb, "src/panel/panel-state.js");
  load(sb, "src/panel/panel-telemetry.js");
  load(sb, "src/panel/panel-controller.js");
  load(sb, "src/core/front-panel-memory.js");
  load(sb, "src/pdp11.js");
  const CPU = vm.runInContext("CPU", sb);
  const { clock, consoleDev } = makeConsoleMachine(sb, CPU);

  primeKernel(sb, CPU);
  CPU.registerVal[2] = CON_BUF; // (R2)+ → console buffer

  word(CPU, BG, 0o000777); // BR .
  // Console ISR: MOV @#177562,R0 ; MOV R0,(R2)+ ; MOV #STACK_B,SP ;
  //              MOV #FRAME_PC,SP ; RTI
  word(CPU, CON_ISR, 0o013700);
  word(CPU, CON_ISR + 2, CON_BASE_VIRT + 2);
  word(CPU, CON_ISR + 4, 0o010022);
  word(CPU, CON_ISR + 6, 0o012706);
  word(CPU, CON_ISR + 8, STACK_B);
  word(CPU, CON_ISR + 10, 0o012706);
  word(CPU, CON_ISR + 12, FRAME_PC);
  word(CPU, CON_ISR + 14, 0o000002);
  word(CPU, CON_VECTOR, CON_ISR);
  word(CPU, CON_VECTOR + 2, 0);

  consoleDev.access(0, DL_RCSR_IE, false);
  consoleDev.receive([0x41]); // 'A' delivered at once

  const depth = () => vm.runInContext("CPU.interruptDepth", sb);
  const sp = () => vm.runInContext("CPU.registerVal[6]", sb);
  const step = makeStepper(sb);

  // A step takes a pending interrupt AND runs the handler's first instruction.
  assert.strictEqual(step(), 1, "suspended A: the IRQ frame raises the depth to 1");
  assert.strictEqual(vm.runInContext("CPU.registerVal[0]", sb), 0x41,
    "suspended A: the ISR read 'A'");
  assert.strictEqual(step(), 1, "suspended A: the ISR stores 'A'");
  assert.strictEqual(CPU.memory[CON_BUF >>> 1], 0x41, "suspended A: 'A' is in the buffer");
  assert.strictEqual(step(), 1, "suspended A: the ISR switches to the other stack");
  assert.strictEqual(sp(), STACK_B, "suspended A: SP now points into stack B");

  // The suspension window: no trap on stack B, the guest just continues.
  consoleDev.receive([0x42]);
  assert.strictEqual(consoleDev.typeAhead.length, 1,
    "suspended A: 'B' is held while A's frame is still open");
  assert.strictEqual(consoleDev.rcsr & DL_RCSR_DONE, 0,
    "suspended A: no byte is handed over on the stack switch alone");
  clock.advance(DL_INPUT_DELAY + 0.5);
  assert.strictEqual(consoleDev.typeAhead.length, 1,
    "suspended A: 'B' stays queued across feed cycles");
  assert.strictEqual(consoleDev.rcsr & DL_RCSR_DONE, 0,
    "suspended A: the receiver stays free of 'B'");
  assert.strictEqual(depth(), 1, "suspended A: A's level survives the switch");
  assert.deepStrictEqual(trapFrameMarkers(sb), [1],
    "suspended A: reconcile did NOT delete A's frame at the stack switch");
  assert.strictEqual(hasHold(sb, CON_VECTOR), true,
    "suspended A: the console still holds through A's live frame");

  assert.strictEqual(step(), 1, "suspended A: the ISR restores A's frame pointer");
  assert.strictEqual(sp(), FRAME_PC, "suspended A: SP points at A's return-PC word");
  assert.strictEqual(step(), 0, "suspended A: A's RTI releases the level (1 → 0)");
  assert.deepStrictEqual(trapFrameMarkers(sb), [],
    "suspended A: the frame is removed by the address match");
  assert.strictEqual(hasHold(sb, CON_VECTOR), false, "suspended A: no frame, no hold");

  clock.advance(DL_INPUT_DELAY + 0.5);
  assert.ok(consoleDev.rcsr & DL_RCSR_DONE,
    "suspended A: the held byte is delivered once the frame is closed");
  assert.strictEqual(consoleDev.rbuf, 0x42, "suspended A: the delivered byte is 'B'");
  assert.strictEqual(consoleDev.typeAhead.length, 0, "suspended A: the queue is drained");

  // The delivered byte raises the next console interrupt; its handler stores
  // the byte after 'A', so the order is preserved end to end.
  assert.strictEqual(step(), 1, "suspended A: the delivered byte raises the next IRQ");
  assert.strictEqual(vm.runInContext("CPU.registerVal[0]", sb), 0x42,
    "suspended A: the second ISR reads 'B'");
  assert.strictEqual(step(), 1, "suspended A: the second ISR stores 'B'");
  assert.strictEqual(CPU.memory[(CON_BUF + 2) >>> 1], 0x42,
    "suspended A: 'B' lands right after 'A' — no swap, no loss");
  assert.strictEqual(step(), 1, "suspended A: the second ISR switches stacks");
  assert.strictEqual(step(), 1, "suspended A: the second ISR restores its frame pointer");
  assert.strictEqual(step(), 0, "suspended A: the second RTI balances the book");
  assert.deepStrictEqual(trapFrameMarkers(sb), [],
    "suspended A: the book is empty again");
}

// ----------------------------------------------------------------------
// 4. An EMT inside a hardware ISR leaves the outer level alone.
// ----------------------------------------------------------------------
function emtInsideIsrCore() {
  const sb = makeSandbox();
  load(sb, "src/pdp11-panel.js");
  load(sb, "src/core/cpu-runtime-driver.js");
  load(sb, "src/panel/panel-state.js");
  load(sb, "src/panel/panel-telemetry.js");
  load(sb, "src/panel/panel-controller.js");
  load(sb, "src/core/front-panel-memory.js");
  load(sb, "src/pdp11.js");
  const CPU = vm.runInContext("CPU", sb);
  const { clock, consoleDev } = makeConsoleMachine(sb, CPU);

  primeKernel(sb, CPU);
  CPU.registerVal[2] = CON_BUF;

  word(CPU, BG, 0o000001);
  word(CPU, BG + 2, 0o000776);
  // Console ISR: MOV @#177562,R0 ; EMT ; MOV R0,(R2)+ ; RTI
  word(CPU, CON_ISR, 0o013700);
  word(CPU, CON_ISR + 2, CON_BASE_VIRT + 2);
  word(CPU, CON_ISR + 4, 0o104000); // EMT 0
  word(CPU, CON_ISR + 6, 0o010022);
  word(CPU, CON_ISR + 8, 0o000002);
  // EMT handler: INC R4 ; RTI
  word(CPU, MISC_ISR, 0o005204);
  word(CPU, MISC_ISR + 2, 0o000002);
  word(CPU, EMT_VECTOR, MISC_ISR);
  word(CPU, EMT_VECTOR + 2, 0);
  word(CPU, CON_VECTOR, CON_ISR);
  word(CPU, CON_VECTOR + 2, 0);

  consoleDev.access(0, DL_RCSR_IE, false);
  consoleDev.receive([0x41, 0x42]); // 'A' at once, 'B' paced behind it

  const depth = () => vm.runInContext("CPU.interruptDepth", sb);
  const step = makeStepper(sb);

  assert.strictEqual(step(), 1, "EMT in ISR: the IRQ frame raises the depth to 1");
  assert.strictEqual(step(), 1, "EMT in ISR: the synchronous frame owns no level");
  assert.deepStrictEqual(trapFrameMarkers(sb), [1, 0],
    "EMT in ISR: the EMT frame sits above the hardware frame");
  assert.strictEqual(hasHold(sb, CON_VECTOR), true,
    "EMT in ISR: the hardware frame still holds the console");
  assert.strictEqual(step(), 1, "EMT in ISR: the EMT handler runs");
  assert.strictEqual(vm.runInContext("CPU.registerVal[4]", sb), 1,
    "EMT in ISR: the EMT handler really ran (INC R4)");
  assert.strictEqual(step(), 1,
    "EMT in ISR: the EMT handler's RTI leaves the outer level alone");
  assert.deepStrictEqual(trapFrameMarkers(sb), [1],
    "EMT in ISR: only the hardware frame is left");
  assert.strictEqual(step(), 1, "EMT in ISR: the ISR stores its byte");

  clock.advance(DL_INPUT_DELAY + 0.5);
  assert.strictEqual(consoleDev.typeAhead.length, 1,
    "EMT in ISR: 'B' stays queued while the ISR is still open");
  assert.strictEqual(depth(), 1, "EMT in ISR: the depth is still the ISR's own level");

  assert.strictEqual(step(), 0, "EMT in ISR: the outer RTI releases the level");
  clock.advance(DL_INPUT_DELAY + 0.5);
  assert.ok(consoleDev.rcsr & DL_RCSR_DONE, "EMT in ISR: 'B' is delivered");
}

// ----------------------------------------------------------------------
// 5. An RTI aborted on its second word keeps the frame and the level.
// ----------------------------------------------------------------------
const FAULT_SP = 0o17776;   // second word falls in the non-resident D page 9
const FAULT_PAGE = 1;
const MMU_VECTOR = 0o250;

function enableKernelMmu(CPU, nonResidentPage) {
  CPU.mmuEnable = 16 | 32;       // MMU_READ | MMU_WRITE
  CPU.MMR3 = 0;                  // no I/D separation: D page 8+k uses page k
  CPU.mmuMode = 0;
  CPU.mmuPageMask = 0x37;
  for (let page = 0; page < 8; page++) {
    if (page === nonResidentPage) {
      CPU.mmuPAR[page] = 0;
      CPU.mmuPDR[page] = 0;      // non-resident
    } else {
      CPU.mmuPAR[page] = page << 7; // identity: offset + PAR*64
      CPU.mmuPDR[page] = 0o77406;   // read/write, full page upward
    }
  }
}

function abortedRtiCore() {
  const sb = makeSandbox();
  load(sb, "src/pdp11-panel.js");
  load(sb, "src/core/cpu-runtime-driver.js");
  load(sb, "src/panel/panel-state.js");
  load(sb, "src/panel/panel-telemetry.js");
  load(sb, "src/panel/panel-controller.js");
  load(sb, "src/core/front-panel-memory.js");
  load(sb, "src/pdp11.js");
  const CPU = vm.runInContext("CPU", sb);
  const { clock, consoleDev } = makeConsoleMachine(sb, CPU);

  primeKernel(sb, CPU);

  word(CPU, BG, 0o000001);
  word(CPU, BG + 2, 0o000776);
  // Console ISR: MOV @#177562,R0 ; MOV #FAULT_SP,SP ; RTI ; RTI
  word(CPU, CON_ISR, 0o013700);
  word(CPU, CON_ISR + 2, CON_BASE_VIRT + 2);
  word(CPU, CON_ISR + 4, 0o012706);
  word(CPU, CON_ISR + 6, FAULT_SP);
  word(CPU, CON_ISR + 8, 0o000002);
  word(CPU, CON_ISR + 10, 0o000002);
  // MMU handler: INC R4 ; RTI
  word(CPU, MISC_ISR, 0o005204);
  word(CPU, MISC_ISR + 2, 0o000002);
  word(CPU, MMU_VECTOR, MISC_ISR);
  word(CPU, MMU_VECTOR + 2, 0);
  word(CPU, CON_VECTOR, CON_ISR);
  word(CPU, CON_VECTOR + 2, 0);

  consoleDev.access(0, DL_RCSR_IE, false);
  consoleDev.receive([0x41, 0x42]);

  const depth = () => vm.runInContext("CPU.interruptDepth", sb);
  const step = makeStepper(sb);

  assert.strictEqual(step(), 1, "aborted RTI: the IRQ frame raises the depth to 1");
  assert.strictEqual(step(), 1, "aborted RTI: the ISR points SP at the faulting page");
  enableKernelMmu(CPU, FAULT_PAGE);

  assert.strictEqual(step(), 1,
    "aborted RTI: the faulting PSW pop must not release the ISR level");
  assert.deepStrictEqual(trapFrameMarkers(sb), [1, 0],
    "aborted RTI: the hardware record survives below the MMU trap frame");
  assert.strictEqual(hasHold(sb, CON_VECTOR), true,
    "aborted RTI: the hardware frame still holds the console");

  clock.advance(DL_INPUT_DELAY + 0.5);
  assert.strictEqual(consoleDev.typeAhead.length, 1,
    "aborted RTI: 'B' stays queued while the aborted frame is open");
  assert.strictEqual(consoleDev.rcsr & DL_RCSR_DONE, 0,
    "aborted RTI: no byte is handed over at depth 1");

  assert.strictEqual(step(), 1, "aborted RTI: the MMU handler runs INC R4");
  assert.strictEqual(step(), 1,
    "aborted RTI: the fault handler's RTI leaves the hardware level");
  assert.deepStrictEqual(trapFrameMarkers(sb), [1],
    "aborted RTI: only the hardware record is left");

  // The fault handler repaired SP; the original frame is intact and returns.
  CPU.registerVal[6] = FRAME_PC;
  assert.strictEqual(step(), 0, "aborted RTI: the retried RTI releases the level");
  assert.deepStrictEqual(trapFrameMarkers(sb), [],
    "aborted RTI: the frame book is balanced again");

  clock.advance(DL_INPUT_DELAY + 0.5);
  assert.ok(consoleDev.rcsr & DL_RCSR_DONE, "aborted RTI: 'B' is delivered");
  assert.strictEqual(depth(), 0, "aborted RTI: the depth is back to 0");
}

// ----------------------------------------------------------------------
// 6. An abandoned PIR frame never holds the console.
// ----------------------------------------------------------------------
function abandonedPirCore() {
  const sb = makeSandbox();
  load(sb, "src/pdp11-panel.js");
  load(sb, "src/core/cpu-runtime-driver.js");
  load(sb, "src/panel/panel-state.js");
  load(sb, "src/panel/panel-telemetry.js");
  load(sb, "src/panel/panel-controller.js");
  load(sb, "src/core/front-panel-memory.js");
  load(sb, "src/pdp11.js");
  const CPU = vm.runInContext("CPU", sb);
  const { consoleDev } = makeConsoleMachine(sb, CPU);

  primeKernel(sb, CPU);

  word(CPU, BG, 0o000777); // BR .
  // PIR "command": the boot ROM dispatches through PIR, takes the stack over
  // and never returns through the frame.
  word(CPU, CON_ISR, 0o012706); // MOV #STACK, SP
  word(CPU, CON_ISR + 2, STACK);
  word(CPU, CON_ISR + 4, 0o000137); // JMP @#BG
  word(CPU, CON_ISR + 6, BG);
  word(CPU, PIR_VECTOR, CON_ISR);
  word(CPU, PIR_VECTOR + 2, 0);

  const depth = () => vm.runInContext("CPU.interruptDepth", sb);
  const step = makeStepper(sb);

  CPU.PIR = 0o200;
  CPU.interruptRequested = 1;
  assert.strictEqual(step(), 1, "abandoned PIR: the command frame owns one level");
  assert.deepStrictEqual(trapFrameMarkers(sb), [1],
    "abandoned PIR: the frame is recorded");
  CPU.PIR = 0;
  assert.strictEqual(step(), 1, "abandoned PIR: the command jumps into the bootstrap");

  // The hold is scoped by vector: the console asks about vector 60 and this
  // frame belongs to the PIR line (240).
  assert.strictEqual(hasHold(sb, CON_VECTOR), false,
    "abandoned PIR: a PIR frame does not hold the console");
  consoleDev.receive([0x41]);
  assert.ok(consoleDev.rcsr & DL_RCSR_DONE,
    "abandoned PIR: the console byte is delivered, not held");
  assert.strictEqual(consoleDev.typeAhead.length, 0,
    "abandoned PIR: nothing stays queued behind the PIR frame");
  // The record itself stays: SP above a frame is not proof of an unwind (the
  // guest may just have moved SP onto another stack), so reconcile keeps it.
  // The console cannot stall on it because the hold is vector-scoped; the
  // record leaves through an RTI, a return-PC address outside memory, or the
  // accumulation cap.
  assert.strictEqual(depth(), 1,
    "abandoned PIR: the record survives — an SP move alone is not an unwind");
  assert.deepStrictEqual(trapFrameMarkers(sb), [1],
    "abandoned PIR: the unreachable record is kept, not dropped on SP");
}

// ----------------------------------------------------------------------
// 7. Vector scoping and the stub-CPU fallback.
// ----------------------------------------------------------------------
function vectorScopingCore() {
  const sb = makeSandbox();
  load(sb, "src/pdp11-panel.js");
  load(sb, "src/core/cpu-runtime-driver.js");
  load(sb, "src/panel/panel-state.js");
  load(sb, "src/panel/panel-telemetry.js");
  load(sb, "src/panel/panel-controller.js");
  load(sb, "src/core/front-panel-memory.js");
  load(sb, "src/pdp11.js");
  const CPU = vm.runInContext("CPU", sb);

  const clock = makeFakeClock();
  const machine = new Machine({}, makeHostGlue(sb, CPU), clock.io);
  const tty1 = new ConsoleDL11(machine, "tty1", {
    unit: 1, vector: TTY_VECTOR,
    regions: [{ address: TTY1_BASE, count: 4 }],
  });
  machine.addDevice(tty1);
  tty1.install();
  const consoleDev = new ConsoleDL11(machine, "console", {
    unit: 0, vector: CON_VECTOR,
    regions: [{ address: CON_RCSR, count: 4 }],
  });
  machine.addDevice(consoleDev);
  consoleDev.install();
  attachIopageAdapter(sb, machine, clock);

  primeKernel(sb, CPU);
  CPU.registerVal[1] = 0;

  word(CPU, BG, 0o000777);
  // TTY1 ISR: MOV @#177572,R1 ; RTI
  word(CPU, MISC_ISR, 0o013701);
  word(CPU, MISC_ISR + 2, TTY1_BASE_VIRT + 2);
  word(CPU, MISC_ISR + 4, 0o000002);
  word(CPU, TTY_VECTOR, MISC_ISR);
  word(CPU, TTY_VECTOR + 2, 0);
  word(CPU, TTY_VECTOR + 4, MISC_ISR); // the TX half of the same DL11
  word(CPU, TTY_VECTOR + 6, 0);

  tty1.access(0, DL_RCSR_IE, false);
  tty1.receive([0x42]);

  const step = makeStepper(sb);
  assert.strictEqual(step(), 1, "vector scoping: the tty1 interrupt raises the depth to 1");
  assert.strictEqual(hasHold(sb, TTY_VECTOR), true,
    "vector scoping: the tty1 frame holds the tty1 RX vector");
  assert.strictEqual(hasHold(sb, CON_VECTOR), false,
    "vector scoping: a tty1 frame does not hold the console");
  assert.strictEqual(hasHold(sb, CON_VECTOR + 4), false,
    "vector scoping: nor the console TX vector");

  consoleDev.receive([0x41]);
  assert.ok(consoleDev.rcsr & DL_RCSR_DONE,
    "vector scoping: the console byte is delivered while tty1 is in its handler");
  assert.strictEqual(consoleDev.typeAhead.length, 0);
  assert.strictEqual(tty1.rcsr & DL_RCSR_DONE, 0,
    "vector scoping: the tty1 ISR consumed its own byte");

  assert.strictEqual(step(), 0, "vector scoping: the tty1 RTI releases the level");
  assert.strictEqual(hasHold(sb, TTY_VECTOR), false,
    "vector scoping: no frame, no hold");

  // A TX frame lands at vector + 4 (the second half of the same DL11); the
  // RX-vector query of that device still covers it.
  tty1.access(0o4, DL_XCSR_IE, false); // DONE + IE → immediate TX interrupt
  assert.strictEqual(step(), 1,
    "vector scoping: the TX interrupt raises the depth to 1");
  assert.strictEqual(hasHold(sb, TTY_VECTOR), true,
    "vector scoping: a frame at the TX vector is covered by the RX query");
  assert.strictEqual(hasHold(sb, CON_VECTOR), false,
    "vector scoping: the console stays free");
  assert.strictEqual(step(), 0, "vector scoping: the TX RTI releases the level");
}

// ----------------------------------------------------------------------
// 8. The frame book stays bounded: the cap evicts the OLDEST records of any
//    marker, hardware frames included, and interruptDepth follows them.
//
// ABANDON_ISR: SUB #4,SP ; JMP @#BG — every console interrupt it takes leaves
// one more hardware frame behind at a LOWER address, and the guest never
// returns through it. When only marker 0 records were evicted from the front,
// a run of abandoned hardware frames grew the book without limit.
// ----------------------------------------------------------------------
function frameBookCapCore() {
  const sb = makeSandbox();
  load(sb, "src/pdp11-panel.js");
  load(sb, "src/core/cpu-runtime-driver.js");
  load(sb, "src/panel/panel-state.js");
  load(sb, "src/panel/panel-telemetry.js");
  load(sb, "src/panel/panel-controller.js");
  load(sb, "src/core/front-panel-memory.js");
  load(sb, "src/pdp11.js");
  const CPU = vm.runInContext("CPU", sb);
  const { consoleDev } = makeConsoleMachine(sb, CPU);

  primeKernel(sb, CPU);

  const SERIES = 300;
  // The series walks SP down ~8 bytes per interrupt, from o7774 towards
  // o3240, so the handler lives well below that: CON_ISR (o4000) would be
  // overwritten by the guest's own abandoned frames.
  const ABANDON_ISR = 0o400;
  word(CPU, BG, 0o000777); // BR . — idle background
  word(CPU, ABANDON_ISR, 0o162706);     // SUB #4, SP
  word(CPU, ABANDON_ISR + 2, 4);
  word(CPU, ABANDON_ISR + 4, 0o000137); // JMP @#BG — never RTI
  word(CPU, ABANDON_ISR + 6, BG);
  word(CPU, CON_VECTOR, ABANDON_ISR);
  word(CPU, CON_VECTOR + 2, 0);

  consoleDev.access(0, DL_RCSR_IE, false);

  const depth = () => vm.runInContext("CPU.interruptDepth", sb);
  const step = makeStepper(sb);

  for (let i = 0; i < SERIES; i++) {
    consoleDev.breakSignal(); // a console IRQ, no input feed involved
    step();                   // takes it and runs SUB #4,SP
    step();                   // JMP @#BG — the frame is abandoned
  }

  const frames = trapFrameMarkers(sb);
  assert.ok(frames.length < SERIES,
    "frame cap: the book does not grow with the abandoned frames (" +
    frames.length + " records after " + SERIES + ")");
  assert.ok(frames.length > 0, "frame cap: the newest frames are kept");
  assert.ok(frames.every((m) => m === 1),
    "frame cap: every surviving record is a hardware frame");
  assert.strictEqual(depth(), frames.length,
    "frame cap: interruptDepth matches the hardware records left");

  // Oldest-first: the surviving records are a contiguous TAIL of the series,
  // so their SPs keep falling and the first frame of the series (STACK - 4) is
  // gone.
  const spans = Array.from(vm.runInContext("CPU.trapFrameSP", sb));
  assert.strictEqual(spans.length, frames.length,
    "frame cap: every marker still has its stack position");
  assert.ok(spans[0] < STACK - 4,
    "frame cap: the oldest hardware record was evicted");
  for (let i = 1; i < spans.length; i++) {
    assert.ok(spans[i] < spans[i - 1],
      "frame cap: the surviving records keep their push order");
  }

  // The newest record still returns: its own RTI leaves the book one shorter
  // and drops the depth by one.
  word(CPU, BG + 2, 0o000002); // RTI, reached by pointing PC at it
  CPU.registerVal[6] = spans[spans.length - 1];
  CPU.registerVal[7] = BG + 2;
  assert.strictEqual(step(), frames.length - 1,
    "frame cap: the RTI of the newest frame drops the depth by one");
  assert.strictEqual(trapFrameMarkers(sb).length, frames.length - 1,
    "frame cap: the newest record left the book");
  assert.strictEqual(vm.runInContext("CPU.registerVal[7]", sb), BG,
    "frame cap: the RTI returned through the newest frame to the background");
}

function stubFallback() {
  const sb = makeSandbox();
  load(sb, "src/pdp11-panel.js");
  load(sb, "src/core/cpu-runtime-driver.js");
  load(sb, "src/panel/panel-state.js");
  load(sb, "src/panel/panel-telemetry.js");
  load(sb, "src/panel/panel-controller.js");
  load(sb, "src/core/front-panel-memory.js");
  load(sb, "src/pdp11.js");

  // A CPU without the frame book is what the device unit tests drive. The
  // property is configurable, so removing it reproduces that stub exactly.
  const holdWith = (depth) => vm.runInContext(
    "CPU.interruptDepth = " + depth +
    "; delete CPU.trapFrames; CPU.hasInterruptHold(0o60)", sb);
  assert.strictEqual(holdWith(1), true,
    "stub CPU: the fallback holds while the interrupt depth is above zero");
  assert.strictEqual(holdWith(0), false,
    "stub CPU: the fallback releases at depth 0");
}

// ----------------------------------------------------------------------
function run() {
  rewrittenReturnPcCore();
  reusedSlotCore();
  reusedSlotSameVectorCore();
  twoKernelStacksCore();
  preservedFramesCore(STACK_B, "preserved frames (stack B above)");
  preservedFramesCore(MIRROR_STACK_B, "preserved frames (stack B below)");
  suspendedStackDeliveryCore();
  emtInsideIsrCore();
  abortedRtiCore();
  abandonedPirCore();
  vectorScopingCore();
  frameBookCapCore();
  stubFallback();

  console.log("interrupt-frame tests: all passed");
  process.exit(0); // the sandbox schedules the CPU loop — exit explicitly
}

run();
