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
 *   - each accepted interrupt increments CPU.interruptDepth, and a second
 *     interrupt taken from inside a handler (the handler executes WAIT —
 *     the CPU's own poll) raises the depth above 1;
 *   - every RTI and RTT drops the depth by exactly one;
 *   - the console input feed holds the next character while the depth is
 *     above zero, so after the handlers return the bytes are read in the
 *     exact order they were sent (no swap, no loss).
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

async function run() {
  const sb = makeSandbox();
  // CPU_TYPE lives in pdp11-panel.js and the core reads it at load time.
  load(sb, "src/pdp11-panel.js");
  load(sb, "src/pdp11.js");
  const CPU = vm.runInContext("CPU", sb);

  // ---- Fake clock + shared deadline queue (the device timer seam) -----
  let now = 1000;
  const deadlines = createDeadlineQueue(() => now);
  const io = {
    now: () => now,
    deadlines,
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (h) => clearTimeout(h),
  };
  function advance(ms) {
    now += ms;
    deadlines.drain();
  }

  // ---- Bus host glue: the CPU object behind the emulator's poll() -----
  const host = {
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
  sb.iopage = {
    access: (pa, d, b) => machine.bus.access(pa, d, b),
    poll: () => machine.bus.poll(),
    reset: () => machine.bus.reset(),
    register: (a, c, d) => machine.bus.register(a, c, d),
    scheduleCallback: () => {},
    processPendingCallbacks: () => {},
    processPendingTimers: () => { deadlines.drain(); },
    nextTimerDelay: () => Math.max(0, deadlines.nextDue - now),
  };

  // ---- Prime the CPU: kernel mode, MMU off, fresh stack --------------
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
  CPU.registerVal[2] = CON_BUF; // console ISR buffer pointer
  CPU.registerVal[3] = TTY_BUF; // tty ISR buffer pointer
  vm.runInContext("CPU.runState = STATE_HALT", sb);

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

  console.log("interrupt-cycle tests: all passed");
  process.exit(0); // the sandbox schedules the CPU loop — exit explicitly
}

run().catch((err) => {
  console.error("FAIL:", err.message);
  process.exit(1);
});
