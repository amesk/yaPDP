#!/usr/bin/env node
/**
 * Interrupt cycle integration test — poll → trap → ISR → RTI/RTT on the
 * REAL pdp11.js CPU, the core Bus and two ConsoleDL11 devices.
 *
 * The device unit tests drive registers directly and raise the interrupt
 * flag by hand; this test runs the whole sequence instead:
 *
 *   - Bus.poll() arbitrates between pending device interrupts and trap()
 *     pushes PSW/PC on the real CPU stack;
 *   - every accepted interrupt increments CPU.interruptDepth, and a second
 *     interrupt taken from inside a handler (the handler executes WAIT —
 *     the CPU's own poll) raises the depth above 1;
 *   - a SYNCHRONOUS trap (EMT) taken inside a hardware ISR pushes its own
 *     return frame, so RTI from that nested handler leaves the depth above
 *     zero: the depth follows the frames, not the interrupt source, and only
 *     a hardware interrupt frame owns a level;
 *   - every RTI and RTT drops the depth by exactly one;
 *   - the console input feed holds the next character while the depth is
 *     above zero, so after the handlers return the bytes are read in the
 *     exact order they were sent (no swap, no loss).
 *
 * The nested-frame scenario runs twice: on the core Machine/Bus stack and on
 * the legacy iopage.js stack, because both derive the depth from the one
 * trap()/RTI pair in pdp11.js and must stay in sync.
 *
 * The frame stack itself is checked too: CPU.trapFrames must stay a balanced
 * LIFO (IRQ → EMT inside the handler → IRQ → three returns) on both stacks,
 * and a guest that throws its EMT frame away (SP reset, no RTI) must leave
 * only an abandoned marker 0 that owns no level and cannot hold a later live
 * ISR.
 *
 * The sandbox is a minimal headless machine: pdp11-panel.js + pdp11.js in a
 * VM context (same loading contract as tools/headless-machine.js), a Bus
 * with two DL11s, and a fake monotonic clock driving the shared deadline
 * queue. The CPU is stepped one instruction at a time, so every depth
 * transition is observed, not inferred.
 *
 * Run with:  node tests/interrupt-cycle.test.js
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

// Console DL11 unit 0 (vector 60) and a second DL11 (vector 0300), both at
// physical register addresses. The program accesses them through the 16-bit
// virtual addresses the CPU maps into the 11/70 I/O page.
const CON_RCSR = 0o17777560;
const CON_BASE_VIRT = 0o177560; // → CON_RCSR & 0o17777562 for RBUF
const TTY_BASE = 0o17777570;
const TTY_BASE_VIRT = 0o177570;
const CON_VECTOR = 0o60;
const TTY_VECTOR = 0o300;
const DL_RCSR_IE = 0x40;
const DL_RCSR_DONE = 0x80;
const DL_INPUT_DELAY = (10 / 9600) * 1000;

// Program layout (kernel, MMU off, all physical except the I/O operands).
const BG = 0o2000;        // background: WAIT; BR .-2
// Note the octal layout: the RTI word of an ISR that starts at o3000 sits at
// o3010 (o3006 + 2), so the second handler starts at o3020 — eight decimal
// addresses are ten octal ones.
const CON_ISR = 0o3000;   // console ISR: MOV RBUF,R0; WAIT; MOV R0,(R2)+; RTI
const TTY_ISR = 0o3020;   // tty ISR:     MOV RBUF,R1; WAIT; MOV R1,(R3)+; RTT
const CON_BUF = 0o4000;   // console ISR write pointer (R2)
const TTY_BUF = 0o5000;   // tty ISR write pointer (R3)
const STACK = 0o10000;    // kernel stack top
// Synchronous trap used by the nested-frame scenario: the console ISR runs
// EMT, so the trampoline's RTI happens while the hardware ISR frame is still
// live and has to leave the interrupt depth above zero.
const EMT_VECTOR = 0o30;
const EMT_ISR = 0o3100;   // EMT handler: INC R4; RTI
// Extra pieces for the frame-stack (LIFO) and abandoned-frame scenarios.
const PIR_VECTOR = 0o240; // CPU PIR interrupt vector
const PIR_ISR = 0o3200;   // PIR handler: INC R5; RTI
const GUEST = 0o2100;     // guest code: EMT; JMP @#BG (abandoned-frame test)

// ----------------------------------------------------------------------
// Minimal headless sandbox: pdp11.js needs a document stub for the panel
// lamps and the browser globals for its typed arrays; everything else is
// the real CPU core.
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

// ----------------------------------------------------------------------
// Shared harness pieces (used by the scenarios below)
// ----------------------------------------------------------------------

// Fake monotonic clock + the shared deadline queue devices pace on.
// advance(ms) moves time forward and delivers every deadline that fell due.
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

// The CPU's only view of the I/O page (same adapter contract as
// tools/headless-machine.js).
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
  CPU.registerVal[6] = STACK;   // SP
  CPU.registerVal[7] = BG;      // PC
  vm.runInContext("CPU.runState = STATE_HALT", sb);
}

// One instruction per call; returns the interrupt depth observed after it.
// STATE_STEP runs exactly one instruction (pdp11Processor falls through
// STATE_STEP into the RUN body and leaves the CPU halted), so every depth
// transition is observed, not inferred.
function makeStepper(sb) {
  return () => {
    vm.runInContext("CPU.runState = STATE_STEP; pdp11Processor();", sb);
    return vm.runInContext("CPU.interruptDepth", sb);
  };
}

// Frame-stack snapshot as a host array: the markers pushed by trap() in
// push order (1 = hardware interrupt frame, 0 = synchronous trap frame).
function trapFrameMarkers(sb) {
  return Array.from(vm.runInContext("CPU.trapFrames", sb));
}

/**
 * synchronousTrapInsideIsrCore — hardware IRQ, then a SYNCHRONOUS trap taken
 * inside its handler, then the two RTIs in reverse order.
 *
 * Console ISR: MOV @#177562,R0 ; EMT ; MOV R0,(R2)+ ; RTI
 * EMT handler: INC R4 ; RTI
 *
 * Window with the bug this anchors: poll() used to bump the depth and the
 * EMT pushed a frame behind its back, so the EMT handler's RTI dropped the
 * depth to 0 while the console ISR was still running. The paced feed then
 * handed 'H' into a nested handler and the line came out reordered. The depth
 * must follow the FRAMES: the EMT frame owns no level, so the depth stays at
 * the ISR's own 1 until the ISR's RTI releases it.
 */
async function synchronousTrapInsideIsrCore() {
  const sb = makeSandbox();
  load(sb, "src/pdp11-panel.js");
  load(sb, "src/pdp11.js");
  const CPU = vm.runInContext("CPU", sb);

  const clock = makeFakeClock();
  const machine = new Machine({}, makeHostGlue(sb, CPU), clock.io);
  const consoleDev = new ConsoleDL11(machine, "console", {
    unit: 0, vector: CON_VECTOR,
    regions: [{ address: CON_RCSR, count: 4 }],
  });
  machine.addDevice(consoleDev);
  consoleDev.install();
  attachIopageAdapter(sb, machine, clock);

  primeKernel(sb, CPU);
  CPU.registerVal[2] = CON_BUF;   // (R2) → console buffer, post-increment

  // Background: WAIT; BR .-2
  word(CPU, BG, 0o000001);
  word(CPU, BG + 2, 0o000776);
  // Console ISR: MOV @#177562,R0 ; EMT ; MOV R0,(R2)+ ; RTI
  word(CPU, CON_ISR, 0o013700);
  word(CPU, CON_ISR + 2, CON_BASE_VIRT + 2);
  word(CPU, CON_ISR + 4, 0o104000);   // EMT 0 → synchronous trap, vector 30
  word(CPU, CON_ISR + 6, 0o010022);   // MOV R0, (R2)+
  word(CPU, CON_ISR + 8, 0o000002);   // RTI
  // EMT handler: INC R4 ; RTI
  word(CPU, EMT_ISR, 0o005204);       // INC R4
  word(CPU, EMT_ISR + 2, 0o000002);   // RTI
  word(CPU, EMT_VECTOR, EMT_ISR);
  word(CPU, EMT_VECTOR + 2, 0);
  word(CPU, CON_VECTOR, CON_ISR);
  word(CPU, CON_VECTOR + 2, 0);

  consoleDev.access(0, DL_RCSR_IE, false);
  consoleDev.receive([0x41, 0x48]);   // 'A' at once, 'H' paced behind it

  const depth = () => vm.runInContext("CPU.interruptDepth", sb);
  const step = makeStepper(sb);

  assert.strictEqual(depth(), 0, "core EMT: depth starts at 0");
  assert.strictEqual(step(), 1,
    "core EMT: the hardware IRQ frame raises the depth to 1");
  assert.strictEqual(consoleDev.rcsr & DL_RCSR_DONE, 0,
    "core EMT: the ISR read RBUF and cleared DONE");

  assert.strictEqual(step(), 1,
    "core EMT: the EMT frame belongs to no interrupt, the ISR level stays 1");
  assert.strictEqual(step(), 1,
    "core EMT: the EMT handler runs inside the still-open hardware ISR");
  assert.strictEqual(step(), 1,
    "core EMT: RTI from the EMT handler must NOT release the ISR's level");
  assert.strictEqual(vm.runInContext("CPU.registerVal[4]", sb), 1,
    "core EMT: the EMT handler really ran (INC R4)");

  // The hardware ISR is still live: the paced feed must keep holding 'H'.
  clock.advance(DL_INPUT_DELAY + 0.5);
  assert.strictEqual(consoleDev.typeAhead.length, 1,
    "core EMT: 'H' stays queued after the nested trap handler returned");
  assert.strictEqual(consoleDev.rcsr & DL_RCSR_DONE, 0,
    "core EMT: no byte is handed over while the outer ISR is still running");

  assert.strictEqual(step(), 1, "core EMT: the outer ISR stores its byte");
  assert.strictEqual(step(), 0,
    "core EMT: RTI from the outer ISR drops the depth to 0");
  assert.strictEqual(vm.runInContext("CPU.registerVal[7]", sb), BG,
    "core EMT: the outer RTI returned to the background program");
  assert.strictEqual(CPU.memory[CON_BUF >>> 1], 0x41,
    "core EMT: the console ISR stored the byte it read");

  clock.advance(DL_INPUT_DELAY + 0.5);
  assert.ok(consoleDev.rcsr & DL_RCSR_DONE,
    "core EMT: 'H' is delivered once the depth is back to 0");
  assert.strictEqual(consoleDev.rbuf, 0x48,
    "core EMT: the delivered byte is 'H'");

  // A trap that pushes NO frame (console abort mode, trapPSW === -2) must
  // not inflate the depth — a leaked level would stall the console feed.
  const before = depth();
  CPU.trapPSW = -2;                 // console abort mode: no frame is pushed
  sb.trap(EMT_VECTOR, 0);
  CPU.trapPSW = -1;
  assert.strictEqual(depth(), before,
    "core EMT: a trap without a return frame does not count");
}

/**
 * synchronousTrapInsideIsrLegacy — the same nested-frame contract on the
 * iopage.js stack (the rollback path), driven through the real legacy
 * iopage poll() and its own console DL11 closure.
 */
async function synchronousTrapInsideIsrLegacy() {
  const sb = makeSandbox();
  load(sb, "src/core/deadline-queue.js");
  load(sb, "src/pdp11-panel.js");
  load(sb, "src/pdp11.js");
  load(sb, "src/iopage.js");
  const CPU = vm.runInContext("CPU", sb);
  const iopage = vm.runInContext("iopage", sb);

  primeKernel(sb, CPU);
  CPU.registerVal[2] = CON_BUF;

  // Background: WAIT; BR .-2
  word(CPU, BG, 0o000001);
  word(CPU, BG + 2, 0o000776);
  // Console ISR: MOV @#177562,R0 ; EMT ; MOV R0,(R2)+ ; RTI
  word(CPU, CON_ISR, 0o013700);
  word(CPU, CON_ISR + 2, CON_BASE_VIRT + 2);
  word(CPU, CON_ISR + 4, 0o104000);   // EMT 0 → synchronous trap, vector 30
  word(CPU, CON_ISR + 6, 0o010022);   // MOV R0, (R2)+
  word(CPU, CON_ISR + 8, 0o000002);   // RTI
  // EMT handler: INC R4 ; RTI
  word(CPU, EMT_ISR, 0o005204);       // INC R4
  word(CPU, EMT_ISR + 2, 0o000002);   // RTI
  word(CPU, EMT_VECTOR, EMT_ISR);
  word(CPU, EMT_VECTOR + 2, 0);
  word(CPU, CON_VECTOR, CON_ISR);     // the legacy console DL11 vector
  word(CPU, CON_VECTOR + 2, 0);

  // Enable receive interrupts, then queue 'A' and 'H' through the bridge.
  iopage.access(CON_RCSR, DL_RCSR_IE, false);
  sb.window.__yapdpBridge.dlReceiveQueue(0, [0x41, 0x48]);
  assert.ok(CPU.interruptRequested !== 0,
    "legacy EMT: the console receive raised the CPU interrupt request");

  const depth = () => vm.runInContext("CPU.interruptDepth", sb);
  const step = makeStepper(sb);
  const rcsr = () => iopage.access(CON_RCSR, -1, false);

  assert.strictEqual(depth(), 0, "legacy EMT: depth starts at 0");
  assert.strictEqual(step(), 1,
    "legacy EMT: the hardware IRQ frame raises the depth to 1");
  assert.strictEqual(rcsr() & DL_RCSR_DONE, 0,
    "legacy EMT: the ISR read RBUF and cleared DONE");

  assert.strictEqual(step(), 1,
    "legacy EMT: the EMT frame belongs to no interrupt, the ISR level stays 1");
  assert.strictEqual(step(), 1,
    "legacy EMT: the EMT handler runs inside the still-open hardware ISR");
  assert.strictEqual(step(), 1,
    "legacy EMT: RTI from the EMT handler must NOT release the ISR's level");
  assert.strictEqual(vm.runInContext("CPU.registerVal[4]", sb), 1,
    "legacy EMT: the EMT handler really ran (INC R4)");

  // The hardware ISR is live, so the paced feed must keep holding 'H'. The
  // legacy device paces on real milliseconds: give the deadline time to fall
  // due, then drain the queue the CPU loop drains.
  await new Promise((resolve) => setTimeout(resolve, 5));
  iopage.processPendingTimers();
  assert.strictEqual(rcsr() & DL_RCSR_DONE, 0,
    "legacy EMT: no byte is handed over while the outer ISR is still running");

  assert.strictEqual(step(), 1, "legacy EMT: the outer ISR stores its byte");
  assert.strictEqual(CPU.memory[CON_BUF >>> 1], 0x41,
    "legacy EMT: the console ISR stored the byte it read");
  assert.strictEqual(step(), 0,
    "legacy EMT: RTI from the outer ISR drops the depth to 0");
  assert.strictEqual(vm.runInContext("CPU.registerVal[7]", sb), BG,
    "legacy EMT: the outer RTI returned to the background program");

  await new Promise((resolve) => setTimeout(resolve, 5));
  iopage.processPendingTimers();
  assert.ok(rcsr() & DL_RCSR_DONE,
    "legacy EMT: 'H' is delivered once the depth is back to 0");
  assert.strictEqual(iopage.access(CON_RCSR + 2, -1, false), 0x48,
    "legacy EMT: the delivered byte is 'H'");
}

/**
 * trapFrameLifoCore — the frame stack stays a balanced LIFO across a hardware
 * IRQ, a SYNCHRONOUS EMT taken inside that handler and a second hardware IRQ
 * taken by the EMT handler's WAIT, then three returns in reverse order.
 *
 * Console ISR:     MOV @#177562,R0 ; EMT ; MOV R0,(R2)+ ; RTI
 * EMT handler:     WAIT ; INC R4 ; RTI
 * Second DL11 ISR: MOV @#177572,R1 ; MOV R1,(R3)+ ; RTT
 *
 * trap() pushes exactly one marker per return frame (1 = hardware interrupt
 * frame, 0 = synchronous trap frame) and only a 1 owns a level of
 * interruptDepth. RTT/RTI pops the marker of the frame it leaves, so the
 * depth is released in strict LIFO order: 1 → 1 → 2 → 1 → 1 → 0.
 */
async function trapFrameLifoCore() {
  const sb = makeSandbox();
  load(sb, "src/pdp11-panel.js");
  load(sb, "src/pdp11.js");
  const CPU = vm.runInContext("CPU", sb);

  const clock = makeFakeClock();
  const machine = new Machine({}, makeHostGlue(sb, CPU), clock.io);
  // Equal-priority devices are scanned from the END of the poll list, so the
  // tty is registered first: the console interrupt is taken at once and the
  // tty byte stays pending for the WAIT inside the EMT handler.
  const tty1 = new ConsoleDL11(machine, "tty1", {
    unit: 1, vector: TTY_VECTOR,
    regions: [{ address: TTY_BASE, count: 4 }],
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
  CPU.registerVal[3] = TTY_BUF;

  // Background: WAIT; BR .-2
  word(CPU, BG, 0o000001);
  word(CPU, BG + 2, 0o000776);
  // Console ISR: MOV @#177562,R0 ; EMT ; MOV R0,(R2)+ ; RTI
  word(CPU, CON_ISR, 0o013700);
  word(CPU, CON_ISR + 2, CON_BASE_VIRT + 2);
  word(CPU, CON_ISR + 4, 0o104000);   // EMT 0 → synchronous trap, vector 30
  word(CPU, CON_ISR + 6, 0o010022);   // MOV R0, (R2)+
  word(CPU, CON_ISR + 8, 0o000002);   // RTI
  // EMT handler: WAIT (takes the nested hardware IRQ) ; INC R4 ; RTI
  word(CPU, EMT_ISR, 0o000001);       // WAIT
  word(CPU, EMT_ISR + 2, 0o005204);   // INC R4
  word(CPU, EMT_ISR + 4, 0o000002);   // RTI
  // Second DL11 ISR: MOV @#177572,R1 ; MOV R1,(R3)+ ; RTT
  word(CPU, TTY_ISR, 0o013701);
  word(CPU, TTY_ISR + 2, TTY_BASE_VIRT + 2);
  word(CPU, TTY_ISR + 4, 0o010123);   // MOV R1, (R3)+
  word(CPU, TTY_ISR + 6, 0o000006);   // RTT
  word(CPU, EMT_VECTOR, EMT_ISR);
  word(CPU, EMT_VECTOR + 2, 0);
  word(CPU, CON_VECTOR, CON_ISR);
  word(CPU, CON_VECTOR + 2, 0);
  word(CPU, TTY_VECTOR, TTY_ISR);
  word(CPU, TTY_VECTOR + 2, 0);

  consoleDev.access(0, DL_RCSR_IE, false);
  tty1.access(0, DL_RCSR_IE, false);
  consoleDev.receive([0x41]);   // pending at once, taken first
  tty1.receive([0x42]);         // stays pending for the nested WAIT

  const depth = () => vm.runInContext("CPU.interruptDepth", sb);
  const frames = () => trapFrameMarkers(sb);
  const step = makeStepper(sb);

  assert.strictEqual(depth(), 0, "LIFO core: depth starts at 0");
  assert.deepStrictEqual(frames(), [], "LIFO core: no frame is pushed yet");

  // 1: hardware IRQ — the console frame owns level 1; the same step runs the
  // ISR's first instruction (the poll happens at the loop top).
  assert.strictEqual(step(), 1, "LIFO core: the hardware IRQ frame raises the depth to 1");
  assert.deepStrictEqual(frames(), [1],
    "LIFO core: the hardware IRQ pushed marker 1");
  assert.strictEqual(consoleDev.rcsr & DL_RCSR_DONE, 0,
    "LIFO core: the console ISR consumed 'A'");

  // 2: EMT inside the ISR — a synchronous frame (marker 0) owns no level.
  assert.strictEqual(step(), 1, "LIFO core: the EMT frame owns no interrupt level");
  assert.deepStrictEqual(frames(), [1, 0],
    "LIFO core: the EMT pushed marker 0 above the ISR frame");

  // 3: the EMT handler's WAIT takes the second hardware IRQ.
  assert.strictEqual(step(), 2, "LIFO core: the second hardware IRQ raises the depth to 2");
  assert.deepStrictEqual(frames(), [1, 0, 1],
    "LIFO core: the second hardware IRQ pushed marker 1 on top");

  // 4-6: the nested DL11 handler reads, stores and RTTs (pops marker 1).
  assert.strictEqual(step(), 2, "LIFO core: the nested ISR reads 'B'");
  assert.strictEqual(tty1.rcsr & DL_RCSR_DONE, 0,
    "LIFO core: the nested ISR consumed 'B'");
  assert.strictEqual(step(), 2, "LIFO core: the nested ISR stores its byte");
  assert.strictEqual(step(), 1, "LIFO core: RTT #1 releases the nested hardware level (2 → 1)");
  assert.deepStrictEqual(frames(), [1, 0],
    "LIFO core: RTT #1 popped marker 1, the EMT frame stays");

  // 7-8: back in the EMT handler; its RTI pops marker 0, depth unchanged.
  assert.strictEqual(step(), 1, "LIFO core: the EMT handler runs INC R4");
  assert.strictEqual(step(), 1, "LIFO core: RTI #2 pops marker 0 and keeps the depth at 1");
  assert.deepStrictEqual(frames(), [1],
    "LIFO core: RTI #2 left only the outer hardware frame");

  // 9-10: the outer console ISR stores its byte and RTIs (pops marker 1).
  assert.strictEqual(step(), 1, "LIFO core: the outer ISR stores 'A'");
  assert.strictEqual(step(), 0, "LIFO core: RTI #3 releases the outer hardware level (1 → 0)");
  assert.deepStrictEqual(frames(), [], "LIFO core: the frame stack is balanced again");

  assert.strictEqual(vm.runInContext("CPU.registerVal[7]", sb), BG,
    "LIFO core: the outer RTI returned to the background program");
  assert.strictEqual(vm.runInContext("CPU.registerVal[4]", sb), 1,
    "LIFO core: the EMT handler ran once (INC R4)");
  assert.strictEqual(CPU.memory[CON_BUF >>> 1], 0x41, "LIFO core: console stored 'A'");
  assert.strictEqual(CPU.memory[TTY_BUF >>> 1], 0x42, "LIFO core: nested ISR stored 'B'");
}

/**
 * trapFrameLifoLegacy — the same LIFO contract on the rollback iopage.js
 * stack. That stack carries only the console DL11, so the second hardware
 * interrupt comes from the CPU PIR line: iopage.poll() hands it to trap()
 * through the same interruptFramePending path a device IRQ uses.
 *
 * Console ISR: MOV @#177562,R0 ; EMT ; MOV R0,(R2)+ ; RTI
 * EMT handler: WAIT ; INC R4 ; RTI
 * PIR handler: INC R5 ; RTI
 */
async function trapFrameLifoLegacy() {
  const sb = makeSandbox();
  load(sb, "src/core/deadline-queue.js");
  load(sb, "src/pdp11-panel.js");
  load(sb, "src/pdp11.js");
  load(sb, "src/iopage.js");
  const CPU = vm.runInContext("CPU", sb);
  const iopage = vm.runInContext("iopage", sb);

  primeKernel(sb, CPU);
  CPU.registerVal[2] = CON_BUF;

  // Background: WAIT; BR .-2
  word(CPU, BG, 0o000001);
  word(CPU, BG + 2, 0o000776);
  // Console ISR: MOV @#177562,R0 ; EMT ; MOV R0,(R2)+ ; RTI
  word(CPU, CON_ISR, 0o013700);
  word(CPU, CON_ISR + 2, CON_BASE_VIRT + 2);
  word(CPU, CON_ISR + 4, 0o104000);
  word(CPU, CON_ISR + 6, 0o010022);
  word(CPU, CON_ISR + 8, 0o000002);
  // EMT handler: WAIT (takes the PIR interrupt) ; INC R4 ; RTI
  word(CPU, EMT_ISR, 0o000001);
  word(CPU, EMT_ISR + 2, 0o005204);
  word(CPU, EMT_ISR + 4, 0o000002);
  // PIR handler: INC R5 ; RTI
  word(CPU, PIR_ISR, 0o005205);
  word(CPU, PIR_ISR + 2, 0o000002);
  word(CPU, EMT_VECTOR, EMT_ISR);
  word(CPU, EMT_VECTOR + 2, 0);
  word(CPU, PIR_VECTOR, PIR_ISR);
  word(CPU, PIR_VECTOR + 2, 0);
  word(CPU, CON_VECTOR, CON_ISR);
  word(CPU, CON_VECTOR + 2, 0);

  iopage.access(CON_RCSR, DL_RCSR_IE, false);
  sb.window.__yapdpBridge.dlReceiveQueue(0, [0x41]);
  assert.ok(CPU.interruptRequested !== 0,
    "LIFO legacy: the console receive raised the CPU interrupt request");

  const depth = () => vm.runInContext("CPU.interruptDepth", sb);
  const frames = () => trapFrameMarkers(sb);
  const step = makeStepper(sb);
  const rcsr = () => iopage.access(CON_RCSR, -1, false);

  assert.strictEqual(depth(), 0, "LIFO legacy: depth starts at 0");
  assert.deepStrictEqual(frames(), [], "LIFO legacy: no frame is pushed yet");

  assert.strictEqual(step(), 1, "LIFO legacy: the hardware IRQ frame raises the depth to 1");
  assert.deepStrictEqual(frames(), [1], "LIFO legacy: the hardware IRQ pushed marker 1");
  assert.strictEqual(rcsr() & DL_RCSR_DONE, 0,
    "LIFO legacy: the console ISR consumed 'A'");

  assert.strictEqual(step(), 1, "LIFO legacy: the EMT frame owns no interrupt level");
  assert.deepStrictEqual(frames(), [1, 0],
    "LIFO legacy: the EMT pushed marker 0 above the ISR frame");

  // The PIR line is the legacy stack's second hardware interrupt source.
  CPU.PIR = 0o200;
  assert.strictEqual(step(), 2, "LIFO legacy: the PIR interrupt raises the depth to 2");
  assert.deepStrictEqual(frames(), [1, 0, 1],
    "LIFO legacy: the PIR frame pushed marker 1 on top");
  CPU.PIR = 0; // acknowledged: the PIR request does not survive the take

  assert.strictEqual(step(), 2, "LIFO legacy: the PIR handler runs INC R5");
  assert.strictEqual(step(), 1, "LIFO legacy: RTI #1 releases the PIR level (2 → 1)");
  assert.deepStrictEqual(frames(), [1, 0],
    "LIFO legacy: RTI #1 popped marker 1, the EMT frame stays");

  assert.strictEqual(step(), 1, "LIFO legacy: the EMT handler runs INC R4");
  assert.strictEqual(step(), 1, "LIFO legacy: RTI #2 pops marker 0 and keeps the depth at 1");
  assert.deepStrictEqual(frames(), [1],
    "LIFO legacy: RTI #2 left only the outer hardware frame");

  assert.strictEqual(step(), 1, "LIFO legacy: the outer ISR stores 'A'");
  assert.strictEqual(step(), 0, "LIFO legacy: RTI #3 releases the outer hardware level (1 → 0)");
  assert.deepStrictEqual(frames(), [], "LIFO legacy: the frame stack is balanced again");

  assert.strictEqual(vm.runInContext("CPU.registerVal[7]", sb), BG,
    "LIFO legacy: the outer RTI returned to the background program");
  assert.strictEqual(vm.runInContext("CPU.registerVal[4]", sb), 1,
    "LIFO legacy: the EMT handler ran once (INC R4)");
  assert.strictEqual(vm.runInContext("CPU.registerVal[5]", sb), 1,
    "LIFO legacy: the PIR handler ran once (INC R5)");
  assert.strictEqual(CPU.memory[CON_BUF >>> 1], 0x41, "LIFO legacy: console stored 'A'");
}

/**
 * abandonedEmtFrameCore — a guest cannot be forced to return from a
 * synchronous trap: it may reset SP and walk away from the EMT frame. The
 * abandoned marker 0 survives the SP move (an SP move alone is not proof that
 * the frame is unreachable, so reconcile keeps it), owns no level and cannot
 * satisfy hasInterruptHold(): a marker 0 is a synchronous trap and only
 * hardware frames (marker 1) hold input. It leaves the book only when a later
 * frame overwrites its PHYSICAL slot — the saved words no longer exist then,
 * so the record can never be returned through. The live IRQ owns exactly one
 * level and its own RTI releases it (depth → 0); the console feed keeps
 * holding input while that live ISR runs.
 *
 * Guest:         EMT ; JMP @#BG
 * EMT handler:   MOV #STACK,SP ; JMP @#BG     (no RTI: the frame is thrown away)
 * Console ISR:   MOV @#177562,R0 ; MOV R0,(R2)+ ; RTI
 */
async function abandonedEmtFrameCore() {
  const sb = makeSandbox();
  load(sb, "src/pdp11-panel.js");
  load(sb, "src/pdp11.js");
  const CPU = vm.runInContext("CPU", sb);

  const clock = makeFakeClock();
  const machine = new Machine({}, makeHostGlue(sb, CPU), clock.io);
  const consoleDev = new ConsoleDL11(machine, "console", {
    unit: 0, vector: CON_VECTOR,
    regions: [{ address: CON_RCSR, count: 4 }],
  });
  machine.addDevice(consoleDev);
  consoleDev.install();
  attachIopageAdapter(sb, machine, clock);

  primeKernel(sb, CPU);
  CPU.registerVal[2] = CON_BUF;   // (R2) → console buffer, post-increment
  CPU.registerVal[7] = GUEST;     // the guest starts with the EMT

  // Background: WAIT; BR .-2
  word(CPU, BG, 0o000001);
  word(CPU, BG + 2, 0o000776);
  // Guest: EMT 0 ; JMP @#BG
  word(CPU, GUEST, 0o104000);
  word(CPU, GUEST + 2, 0o000137);
  word(CPU, GUEST + 4, BG);
  // EMT handler: MOV #STACK,SP ; JMP @#BG — the frame is thrown away
  word(CPU, EMT_ISR, 0o012706);
  word(CPU, EMT_ISR + 2, STACK);
  word(CPU, EMT_ISR + 4, 0o000137);
  word(CPU, EMT_ISR + 6, BG);
  // Console ISR: MOV @#177562,R0 ; MOV R0,(R2)+ ; RTI
  word(CPU, CON_ISR, 0o013700);
  word(CPU, CON_ISR + 2, CON_BASE_VIRT + 2);
  word(CPU, CON_ISR + 4, 0o010022);
  word(CPU, CON_ISR + 6, 0o000002);
  word(CPU, EMT_VECTOR, EMT_ISR);
  word(CPU, EMT_VECTOR + 2, 0);
  word(CPU, CON_VECTOR, CON_ISR);
  word(CPU, CON_VECTOR + 2, 0);

  consoleDev.access(0, DL_RCSR_IE, false);

  const depth = () => vm.runInContext("CPU.interruptDepth", sb);
  const frames = () => trapFrameMarkers(sb);
  const step = makeStepper(sb);

  // ---- The guest takes the EMT: a synchronous frame (marker 0) --------
  assert.strictEqual(step(), 0, "abandoned EMT: a synchronous trap owns no level");
  assert.deepStrictEqual(frames(), [0], "abandoned EMT: the EMT pushed marker 0");

  // ---- The handler resets SP instead of returning: the frame is lost ----
  assert.strictEqual(step(), 0, "abandoned EMT: SP reset does not touch the depth");
  assert.strictEqual(vm.runInContext("CPU.registerVal[6]", sb), STACK,
    "abandoned EMT: SP was reset to the top of the stack");
  assert.deepStrictEqual(frames(), [0],
    "abandoned EMT: the abandoned marker 0 survives the throw");

  // ---- Guest jumps to the idle background (no RTI for the EMT) ---------
  assert.strictEqual(step(), 0, "abandoned EMT: still depth 0 without the frame");
  assert.strictEqual(vm.runInContext("CPU.registerVal[7]", sb), BG,
    "abandoned EMT: the guest is back in the background program");

  // ---- A live hardware IRQ arrives (byte 'H' at depth 0) ---------------
  consoleDev.receive([0x48]);
  assert.ok(consoleDev.rcsr & DL_RCSR_DONE,
    "abandoned EMT: 'H' is delivered at depth 0");
  assert.ok(CPU.interruptRequested !== 0,
    "abandoned EMT: the delivered byte raised a receive interrupt");

  assert.strictEqual(step(), 1,
    "abandoned EMT: the live hardware IRQ raises the depth to 1");
  // The live frame reuses the abandoned EMT frame's physical slot, so trap()
  // retires the old record at push time: its saved words no longer exist.
  // This is NOT the SP-move heuristic (still not used): the record survived
  // the SP reset above and leaves only when its slot is overwritten. The live
  // frame owns the single level.
  assert.deepStrictEqual(frames(), [1],
    "abandoned EMT: the overwritten marker 0 is retired, the live frame owns the slot");
  assert.strictEqual(consoleDev.rcsr & DL_RCSR_DONE, 0,
    "abandoned EMT: the live ISR consumed 'H'");

  // ---- The feed holds the next byte while the live ISR runs ------------
  consoleDev.receive([0x49]);
  clock.advance(DL_INPUT_DELAY + 0.5);
  assert.strictEqual(consoleDev.typeAhead.length, 1,
    "abandoned EMT: 'I' stays queued while the live ISR holds the level");
  assert.strictEqual(consoleDev.rcsr & DL_RCSR_DONE, 0,
    "abandoned EMT: no byte is handed over while the depth is above zero");

  // ---- The live ISR stores its byte and its own RTI releases the level --
  assert.strictEqual(step(), 1, "abandoned EMT: the live ISR stores 'H'");
  assert.strictEqual(CPU.memory[CON_BUF >>> 1], 0x48,
    "abandoned EMT: the live ISR stored the byte it read");
  assert.strictEqual(step(), 0,
    "abandoned EMT: the live ISR's own RTI releases its level (1 → 0)");
  assert.deepStrictEqual(frames(), [],
    "abandoned EMT: the live frame is gone and the overwritten marker 0 was retired");
  assert.strictEqual(vm.runInContext("CPU.registerVal[7]", sb), BG,
    "abandoned EMT: the live RTI returned to the background program");

  clock.advance(DL_INPUT_DELAY + 0.5);
  assert.ok(consoleDev.rcsr & DL_RCSR_DONE,
    "abandoned EMT: the held byte is delivered once the depth is back to 0");
  assert.strictEqual(consoleDev.rbuf, 0x49,
    "abandoned EMT: the delivered byte is 'I'");
}

/**
 * abandonedHardwareFrameCore — a guest may also leave a HARDWARE frame
 * behind without an RTI/RTT and never return to it.
 *
 * The yaPDP boot ROM dispatches a typed command by triggering a PIR interrupt
 * and the command then jumps into the loaded bootstrap (CLR PC in
 * macro-asm/boot.mac). The loaded bootstrap takes the stack over, so the frame
 * can never return. The leaked level used to hold the console feed for the
 * rest of the session: Unix V5 and 2.11BSD stopped accepting input at the '@'
 * prompt after `boot rk0` / `boot rp1`.
 *
 * The console stays alive because the hold is scoped by the vector that
 * created the frame, not by the raw depth: a PIR frame (vector 240) is not the
 * console's (60), so it never stalls console input even while it counts. The
 * record itself is NOT dropped when SP moves above it — an SP move may be a
 * switch to another kernel stack, and the frame there is still live — so it
 * stays in the book until its own RTI removes it, its return-PC address leaves
 * memory, or the frame-book cap drops it.
 *
 * Guest (the "boot ROM command"):
 *   MOV #STACK, SP        ; the bootstrap takes the stack over
 *   JMP @#BG              ; never RTI/RTT
 */
async function abandonedHardwareFrameCore() {
  const sb = makeSandbox();
  load(sb, "src/pdp11-panel.js");
  load(sb, "src/pdp11.js");
  const CPU = vm.runInContext("CPU", sb);

  const clock = makeFakeClock();
  const machine = new Machine({}, makeHostGlue(sb, CPU), clock.io);
  const consoleDev = new ConsoleDL11(machine, "console", {
    unit: 0, vector: CON_VECTOR,
    regions: [{ address: CON_RCSR, count: 4 }],
  });
  machine.addDevice(consoleDev);
  consoleDev.install();
  attachIopageAdapter(sb, machine, clock);

  const ABANDON_ISR = 0o3400;

  primeKernel(sb, CPU);

  // Background: WAIT; BR .-2
  word(CPU, BG, 0o000001);
  word(CPU, BG + 2, 0o000776);
  // The "boot ROM command": abandon the frame, never return through it.
  word(CPU, ABANDON_ISR, 0o012706);      // MOV #STACK, SP
  word(CPU, ABANDON_ISR + 2, STACK);
  word(CPU, ABANDON_ISR + 4, 0o000137);  // JMP @#BG
  word(CPU, ABANDON_ISR + 6, BG);
  word(CPU, PIR_VECTOR, ABANDON_ISR);
  word(CPU, PIR_VECTOR + 2, 0);

  const depth = () => vm.runInContext("CPU.interruptDepth", sb);
  const frames = () => trapFrameMarkers(sb);
  const step = makeStepper(sb);

  // The ROM writes the PIR register: poll() takes the command interrupt. The
  // same step runs the handler's first instruction, MOV #STACK, SP, so the
  // stack pointer is already above the frame it just pushed.
  CPU.PIR = 0o200;
  CPU.interruptRequested = 1;
  assert.strictEqual(step(), 1,
    "abandoned hardware frame: the PIR command frame owns one level");
  assert.deepStrictEqual(frames(), [1],
    "abandoned hardware frame: the command pushed marker 1");
  assert.strictEqual(vm.runInContext("CPU.registerVal[6]", sb), STACK,
    "abandoned hardware frame: the command took the stack over");
  CPU.PIR = 0; // the command acknowledged the PIR line (the ROM clears it)

  // Vector scoping: the console feed asks about ITS vector, and this frame
  // belongs to the PIR line.
  assert.strictEqual(vm.runInContext("CPU.hasInterruptHold(0o60)", sb), false,
    "abandoned hardware frame: a PIR frame does not hold the console vector");
  consoleDev.receive([0x48]);
  assert.ok(consoleDev.rcsr & DL_RCSR_DONE,
    "abandoned hardware frame: the console byte is delivered, not held");
  assert.strictEqual(consoleDev.typeAhead.length, 0,
    "abandoned hardware frame: nothing stays queued behind the PIR frame");

  // That feed cycle also reconciled: the record is kept (SP above a frame is
  // not proof of an unwind), but it is vector-scoped, so the console is free.
  assert.strictEqual(depth(), 1,
    "abandoned hardware frame: the record survives the SP move");
  assert.deepStrictEqual(frames(), [1],
    "abandoned hardware frame: the unreachable record is kept, not dropped");

  // The command jumps into the bootstrap and never returns through the frame.
  assert.strictEqual(step(), 1, "abandoned hardware frame: the guest jumps to the background");
  assert.strictEqual(vm.runInContext("CPU.registerVal[7]", sb), BG,
    "abandoned hardware frame: the guest never returned through the frame");
  assert.strictEqual(consoleDev.rbuf, 0x48,
    "abandoned hardware frame: the delivered byte is 'H'");
}

// ----------------------------------------------------------------------
// A return frame that cannot be read: RTI/RTT bookkeeping
// ----------------------------------------------------------------------

// Kernel pages whose PC slot is resident and whose PSW slot is not: SP =
// o17776 puts the first word in D page 8 and the second in D page 9. With
// MMR3 = 0 the I/D separation bit is off, so the page mask 0x37 makes D page
// 8 alias page register 0 and D page 9 alias page register 1; the instruction
// fetch, the MMU vector and the trap frame all stay in register 0. RTI's
// second popWord therefore traps 250 after the first word already left the
// stack.
const FAULT_SP = 0o17776;
const FAULT_PAGE = 1;          // page register behind D page 9 (D o10000..)
const MMU_VECTOR = 0o250;
const MMU_ISR = 0o3300;        // MMU fault handler: INC R4 ; RTI
// trap() saves PC just past the faulting RTI, so the second RTI sits there.
const ISR_RTI_RETRY = CON_ISR + 10;

/**
 * enableKernelMmu — identity-map the kernel address space except one page.
 *
 * Host-side hardware setup, the same role primeKernel() plays: the guest here
 * never runs a MOV to MMR0/PAR/PDR, it only executes the corrupt-SP ISR and
 * the real RTI. MMR3 = 0 keeps the I/D separation bit off, so one page
 * register serves the same-numbered I page and D page (D page = register + 8
 * masked to 0o37). Every mapped register uses its own 8K block (PAR =
 * page << 7 is the identity translation) and a read/write PDR with a full
 * upward page length. The excluded register is left non-resident, so any
 * access through it takes MMU trap 250.
 */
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

/**
 * stackFaultInRtiCore — the RTI of a hardware ISR cannot read the PSW word of
 * its return frame (the second word falls in a non-resident MMU page). The
 * aborted RTI must NOT leave the hardware frame: CPU.trapFrames keeps its
 * marker 1 and CPU.interruptDepth stays at 1, so the console feed keeps
 * holding the next byte. The MMU handler's RTI pops only its own marker 0;
 * after SP is repaired the retried RTI completes and releases the level.
 *
 * Console ISR: MOV @#177562,R0 ; MOV #FAULT_SP,SP ; RTI ; RTI
 * MMU handler: INC R4 ; RTI
 */
async function stackFaultInRtiCore() {
  const sb = makeSandbox();
  load(sb, "src/pdp11-panel.js");
  load(sb, "src/pdp11.js");
  const CPU = vm.runInContext("CPU", sb);

  const clock = makeFakeClock();
  const machine = new Machine({}, makeHostGlue(sb, CPU), clock.io);
  const consoleDev = new ConsoleDL11(machine, "console", {
    unit: 0, vector: CON_VECTOR,
    regions: [{ address: CON_RCSR, count: 4 }],
  });
  machine.addDevice(consoleDev);
  consoleDev.install();
  attachIopageAdapter(sb, machine, clock);

  primeKernel(sb, CPU);

  // Background: WAIT; BR .-2
  word(CPU, BG, 0o000001);
  word(CPU, BG + 2, 0o000776);
  // Console ISR: MOV @#177562,R0 ; MOV #FAULT_SP,SP ; RTI ; RTI
  word(CPU, CON_ISR, 0o013700);
  word(CPU, CON_ISR + 2, CON_BASE_VIRT + 2);
  word(CPU, CON_ISR + 4, 0o012706);   // MOV #FAULT_SP, SP
  word(CPU, CON_ISR + 6, FAULT_SP);
  word(CPU, CON_ISR + 8, 0o000002);   // RTI — the PSW pop faults
  word(CPU, CON_ISR + 10, 0o000002);  // RTI — retried after the handler
  // MMU handler: INC R4 ; RTI (returns past the faulting RTI)
  word(CPU, MMU_ISR, 0o005204);
  word(CPU, MMU_ISR + 2, 0o000002);
  word(CPU, MMU_VECTOR, MMU_ISR);
  word(CPU, MMU_VECTOR + 2, 0);
  word(CPU, CON_VECTOR, CON_ISR);
  word(CPU, CON_VECTOR + 2, 0);

  consoleDev.access(0, DL_RCSR_IE, false);
  consoleDev.receive([0x41, 0x48]);   // 'A' at once, 'H' paced behind it

  const depth = () => vm.runInContext("CPU.interruptDepth", sb);
  const frames = () => trapFrameMarkers(sb);
  const pc = () => vm.runInContext("CPU.registerVal[7]", sb);
  const sp = () => vm.runInContext("CPU.registerVal[6]", sb);
  const step = makeStepper(sb);

  assert.strictEqual(step(), 1, "stack fault core: the IRQ frame raises the depth to 1");
  assert.deepStrictEqual(frames(), [1], "stack fault core: the IRQ pushed marker 1");
  assert.strictEqual(sp(), STACK - 4,
    "stack fault core: the hardware frame sits at the top of the stack");

  assert.strictEqual(step(), 1, "stack fault core: the ISR moves SP to the faulting pointer");
  assert.strictEqual(sp(), FAULT_SP, "stack fault core: SP now straddles two pages");

  // The MMU is enabled only now; the hardware frame is already in place.
  enableKernelMmu(CPU, FAULT_PAGE);

  assert.strictEqual(step(), 1,
    "stack fault core: the aborted RTI must NOT release the ISR's level");
  assert.deepStrictEqual(frames(), [1, 0],
    "stack fault core: the hardware marker survives below the MMU trap frame");
  assert.strictEqual(pc(), MMU_ISR,
    "stack fault core: control went to the MMU fault handler");
  assert.ok(CPU.MMR0 & 0x8000,
    "stack fault core: the non-resident abort is logged in MMR0");

  // The live hardware frame still owns its level: the feed keeps 'H'.
  clock.advance(DL_INPUT_DELAY + 0.5);
  assert.strictEqual(consoleDev.typeAhead.length, 1,
    "stack fault core: 'H' stays queued while the ISR frame is still open");
  assert.strictEqual(consoleDev.rcsr & DL_RCSR_DONE, 0,
    "stack fault core: no byte is handed over at depth 1");

  assert.strictEqual(step(), 1, "stack fault core: the MMU handler runs INC R4");
  assert.strictEqual(vm.runInContext("CPU.registerVal[4]", sb), 1,
    "stack fault core: the MMU handler really ran");
  assert.strictEqual(step(), 1,
    "stack fault core: the handler's RTI pops marker 0 and keeps the ISR level");
  assert.deepStrictEqual(frames(), [1],
    "stack fault core: only the hardware marker is left");
  assert.strictEqual(pc(), ISR_RTI_RETRY,
    "stack fault core: the handler returned past the faulting RTI");

  // The fault handler repaired SP; the original hardware frame is intact.
  CPU.registerVal[6] = STACK - 4;
  assert.strictEqual(step(), 0,
    "stack fault core: the retried RTI releases the level (1 → 0)");
  assert.deepStrictEqual(frames(), [],
    "stack fault core: the frame stack is balanced again");
  assert.strictEqual(pc(), BG,
    "stack fault core: the RTI returned to the background program");

  clock.advance(DL_INPUT_DELAY + 0.5);
  assert.ok(consoleDev.rcsr & DL_RCSR_DONE,
    "stack fault core: 'H' is delivered once the depth is back to 0");
  assert.strictEqual(consoleDev.rbuf, 0x48,
    "stack fault core: the delivered byte is 'H'");
}

/**
 * stackFaultInRtiLegacy — the same aborted-return contract on the rollback
 * iopage.js stack, driven through its own console DL11 feed (which also holds
 * input on CPU.interruptDepth > 0).
 */
async function stackFaultInRtiLegacy() {
  const sb = makeSandbox();
  load(sb, "src/core/deadline-queue.js");
  load(sb, "src/pdp11-panel.js");
  load(sb, "src/pdp11.js");
  load(sb, "src/iopage.js");
  const CPU = vm.runInContext("CPU", sb);
  const iopage = vm.runInContext("iopage", sb);

  primeKernel(sb, CPU);

  // Background: WAIT; BR .-2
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
  word(CPU, MMU_ISR, 0o005204);
  word(CPU, MMU_ISR + 2, 0o000002);
  word(CPU, MMU_VECTOR, MMU_ISR);
  word(CPU, MMU_VECTOR + 2, 0);
  word(CPU, CON_VECTOR, CON_ISR);
  word(CPU, CON_VECTOR + 2, 0);

  iopage.access(CON_RCSR, DL_RCSR_IE, false);
  sb.window.__yapdpBridge.dlReceiveQueue(0, [0x41, 0x48]);
  assert.ok(CPU.interruptRequested !== 0,
    "stack fault legacy: the console receive raised the CPU interrupt request");

  const depth = () => vm.runInContext("CPU.interruptDepth", sb);
  const frames = () => trapFrameMarkers(sb);
  const pc = () => vm.runInContext("CPU.registerVal[7]", sb);
  const sp = () => vm.runInContext("CPU.registerVal[6]", sb);
  const step = makeStepper(sb);
  const rcsr = () => iopage.access(CON_RCSR, -1, false);
  const settle = async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    iopage.processPendingTimers();
  };

  assert.strictEqual(step(), 1, "stack fault legacy: the IRQ frame raises the depth to 1");
  assert.deepStrictEqual(frames(), [1], "stack fault legacy: the IRQ pushed marker 1");
  assert.strictEqual(sp(), STACK - 4,
    "stack fault legacy: the hardware frame sits at the top of the stack");

  assert.strictEqual(step(), 1, "stack fault legacy: the ISR moves SP to the faulting pointer");
  assert.strictEqual(sp(), FAULT_SP, "stack fault legacy: SP now straddles two pages");

  enableKernelMmu(CPU, FAULT_PAGE);

  assert.strictEqual(step(), 1,
    "stack fault legacy: the aborted RTI must NOT release the ISR's level");
  assert.deepStrictEqual(frames(), [1, 0],
    "stack fault legacy: the hardware marker survives below the MMU trap frame");
  assert.strictEqual(pc(), MMU_ISR,
    "stack fault legacy: control went to the MMU fault handler");
  assert.strictEqual(depth(), 1, "stack fault legacy: the depth stays at 1");

  // The live hardware frame still owns its level: the legacy feed keeps 'H'.
  await settle();
  assert.strictEqual(rcsr() & DL_RCSR_DONE, 0,
    "stack fault legacy: no byte is handed over at depth 1");

  assert.strictEqual(step(), 1, "stack fault legacy: the MMU handler runs INC R4");
  assert.strictEqual(vm.runInContext("CPU.registerVal[4]", sb), 1,
    "stack fault legacy: the MMU handler really ran");
  assert.strictEqual(step(), 1,
    "stack fault legacy: the handler's RTI pops marker 0 and keeps the ISR level");
  assert.deepStrictEqual(frames(), [1],
    "stack fault legacy: only the hardware marker is left");
  assert.strictEqual(pc(), ISR_RTI_RETRY,
    "stack fault legacy: the handler returned past the faulting RTI");

  CPU.registerVal[6] = STACK - 4;
  assert.strictEqual(step(), 0,
    "stack fault legacy: the retried RTI releases the level (1 → 0)");
  assert.deepStrictEqual(frames(), [],
    "stack fault legacy: the frame stack is balanced again");
  assert.strictEqual(pc(), BG,
    "stack fault legacy: the RTI returned to the background program");

  await settle();
  assert.ok(rcsr() & DL_RCSR_DONE,
    "stack fault legacy: 'H' is delivered once the depth is back to 0");
  assert.strictEqual(iopage.access(CON_RCSR + 2, -1, false), 0x48,
    "stack fault legacy: the delivered byte is 'H'");
}

async function run() {
  const sb = makeSandbox();
  // CPU_TYPE lives in pdp11-panel.js and the core reads it at load time.
  load(sb, "src/pdp11-panel.js");
  load(sb, "src/pdp11.js");
  const CPU = vm.runInContext("CPU", sb);

  // ---- Fake clock + shared deadline queue (the device timer seam) -----
  const clock = makeFakeClock();
  const io = clock.io;
  const advance = clock.advance;

  // ---- Bus host glue: the CPU object behind the emulator's poll() -----
  const host = makeHostGlue(sb, CPU);

  const machine = new Machine({}, host, io);
  const consoleDev = new ConsoleDL11(machine, "console", {
    unit: 0, vector: CON_VECTOR,
    regions: [{ address: CON_RCSR, count: 4 }],
  });
  machine.addDevice(consoleDev);
  consoleDev.install();
  const tty1 = new ConsoleDL11(machine, "tty1", {
    unit: 1, vector: TTY_VECTOR,
    regions: [{ address: TTY_BASE, count: 4 }],
  });
  machine.addDevice(tty1);
  tty1.install();

  // The CPU's only view of the I/O page (same adapter contract as
  // tools/headless-machine.js).
  attachIopageAdapter(sb, machine, clock);

  // ---- Prime the CPU: kernel mode, MMU off, fresh stack --------------
  primeKernel(sb, CPU);
  CPU.registerVal[2] = CON_BUF; // console ISR buffer pointer
  CPU.registerVal[3] = TTY_BUF; // tty ISR buffer pointer

  // ---- Vectors -------------------------------------------------------
  word(CPU, CON_VECTOR, CON_ISR);
  word(CPU, CON_VECTOR + 2, 0);       // PSW 0: priority 0, so nesting is allowed
  word(CPU, TTY_VECTOR, TTY_ISR);
  word(CPU, TTY_VECTOR + 2, 0);

  // ---- Background: WAIT; BR .-2 --------------------------------------
  word(CPU, BG, 0o000001);       // WAIT (the idle guest polls here)
  word(CPU, BG + 2, 0o000776);   // BR back to BG

  // ---- Console ISR: RTI ----------------------------------------------
  word(CPU, CON_ISR, 0o013700);       // MOV @#177562, R0   (read RBUF)
  word(CPU, CON_ISR + 2, CON_BASE_VIRT + 2);
  word(CPU, CON_ISR + 4, 0o000001);   // WAIT → poll (may take a nested interrupt)
  word(CPU, CON_ISR + 6, 0o010022);   // MOV R0, (R2)+
  word(CPU, CON_ISR + 8, 0o000002);   // RTI (o3006 + 2 = o3010)

  // ---- Second DL11 ISR: RTT ------------------------------------------
  word(CPU, TTY_ISR, 0o013701);       // MOV @#177572, R1   (read RBUF)
  word(CPU, TTY_ISR + 2, TTY_BASE_VIRT + 2);
  word(CPU, TTY_ISR + 4, 0o000001);   // WAIT → poll
  word(CPU, TTY_ISR + 6, 0o010123);   // MOV R1, (R3)+
  word(CPU, TTY_ISR + 8, 0o000006);   // RTT (o3026 + 2 = o3030)

  // ---- Enable receive interrupts and queue the bytes -----------------
  consoleDev.access(0, DL_RCSR_IE, false);
  tty1.access(0, DL_RCSR_IE, false);
  // Console: 'A' is accepted at once, 'H' waits behind it on the paced
  // feed. Both DL11s now have a pending receive interrupt.
  consoleDev.receive([0x41, 0x48]);
  tty1.receive([0x42]);
  assert.ok(CPU.interruptRequested !== 0, "device receive raised the CPU request");

  const depth = () => vm.runInContext("CPU.interruptDepth", sb);
  // STATE_STEP runs exactly one instruction (pdp11Processor falls through
  // STATE_STEP into the RUN body and leaves the CPU halted), so the depth
  // is sampled after every instruction.
  const step = () => {
    vm.runInContext("CPU.runState = STATE_STEP; pdp11Processor();", sb);
    return depth();
  };

  // ---- Step 1: poll() takes one interrupt (depth 0 → 1) --------------
  assert.strictEqual(depth(), 0, "depth starts at 0");
  assert.strictEqual(step(), 1,
    "poll() hands a device interrupt to trap() and increments interruptDepth");
  // The handler's first instruction consumed the byte for its device.
  assert.ok((consoleDev.rcsr & DL_RCSR_DONE) === 0 ||
    (tty1.rcsr & DL_RCSR_DONE) === 0,
    "the ISR's first instruction read RBUF and cleared DONE");

  // ---- Step 2: the handler executes WAIT, taking the nested interrupt
  assert.strictEqual(step(), 2,
    "an interrupt taken from inside a handler raises interruptDepth above 1");

  // ---- While depth > 1 the console feed must keep holding 'H' --------
  advance(DL_INPUT_DELAY + 0.5);
  assert.strictEqual(consoleDev.typeAhead.length, 1,
    "the console feed holds 'H' while the guest is inside an interrupt handler");
  assert.strictEqual(consoleDev.rbuf, 0x41,
    "no byte is handed over while interruptDepth > 0");

  // ---- Steps 3-6: the nested handler reads, stores and returns ------
  assert.strictEqual(step(), 2, "nested handler: read RBUF keeps the depth");
  assert.strictEqual(step(), 2, "nested handler: its WAIT finds nothing pending");
  assert.strictEqual(step(), 2, "nested handler: stores its byte");
  const afterNested = step();
  assert.strictEqual(afterNested, 1,
    "RTI/RTT drops the depth by exactly one (2 → 1)");

  // ---- Steps 7-8: the outer handler stores and returns --------------
  assert.strictEqual(step(), 1, "outer handler: stores its byte");
  assert.strictEqual(step(), 0,
    "the outer RTI/RTT drops the depth by exactly one (1 → 0)");
  assert.strictEqual(vm.runInContext("CPU.registerVal[7]", sb), BG,
    "the outer RTI/RTT returned to the background program");

  // Each handler stored the byte it read, in its own buffer.
  assert.strictEqual(CPU.memory[CON_BUF >>> 1], 0x41,
    "the console handler read 'A'");
  assert.strictEqual(CPU.memory[TTY_BUF >>> 1], 0x42,
    "the second DL11 handler read 'B'");

  // ---- Back in the background: 'H' is delivered and read in order ----
  advance(DL_INPUT_DELAY + 0.5);
  assert.ok(consoleDev.rcsr & DL_RCSR_DONE,
    "the held byte is handed over once interruptDepth is back to 0");
  assert.strictEqual(consoleDev.rbuf, 0x48, "the held byte is 'H'");
  assert.ok(CPU.interruptRequested !== 0,
    "the delivered byte raised a new receive interrupt");

  assert.strictEqual(step(), 1, "the next byte interrupts the background (0 → 1)");
  assert.strictEqual(step(), 1, "console handler: WAIT finds nothing pending");
  assert.strictEqual(step(), 1, "console handler: stores the second byte");
  assert.strictEqual(step(), 0, "RTI returns the depth to 0");

  assert.strictEqual(CPU.memory[CON_BUF >>> 1], 0x41,
    "the console buffer holds the first byte");
  assert.strictEqual(CPU.memory[(CON_BUF + 2) >>> 1], 0x48,
    "the console buffer holds the second byte in order ('A', then 'H')");

  // ---- Synchronous trap inside a hardware ISR (core + legacy) --------
  await synchronousTrapInsideIsrCore();
  await synchronousTrapInsideIsrLegacy();

  // ---- Frame-stack LIFO balance (core + legacy) and a thrown EMT frame --
  await trapFrameLifoCore();
  await trapFrameLifoLegacy();
  await abandonedEmtFrameCore();
  await abandonedHardwareFrameCore();

  // ---- An aborted RTI must keep the hardware frame and its level ----
  await stackFaultInRtiCore();
  await stackFaultInRtiLegacy();

  console.log("interrupt-cycle tests: all passed");
  process.exit(0); // the sandbox schedules the CPU loop — exit explicitly
}

run().catch((err) => {
  console.error("FAIL:", err.message);
  process.exit(1);
});
