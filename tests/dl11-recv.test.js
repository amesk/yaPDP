#!/usr/bin/env node
/**
 * DL11 console terminal receive-path modular tests.
 *
 * Extracts the real dl11() device emulation (plus its insertData() and
 * requestInterrupt() helpers) straight from src/iopage.js and runs it in an
 * isolated VM context (same pattern as tests/paper-geometry.test.js).
 *
 * These tests verify that a ^C (ETX, 0x03) typed on the operator console is
 * delivered to the guest exactly like real DL11 hardware:
 *   - RCSR DONE is set and RBUF holds 0x03 (polling mode);
 *   - when RCSR IE is enabled a receive interrupt at vector 60 is requested,
 *     and iopage.poll()/poll(true) hands it to the CPU;
 *   - reading RBUF clears DONE and lets the next character through;
 *   - a line is read back in the exact order it was sent even when the guest
 *     stays inside a console ISR for several character times (a nested
 *     handler used to consume the next byte first and swap two characters);
 *   - the input hold has no cap: the byte stays queued for as long as the
 *     guest stays inside an interrupt handler (100 character cycles checked).
 *
 * Run with:  node tests/dl11-recv.test.js
 *
 * Exit code 0 = all tests passed, non-zero = failure.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const SOURCE_PATH = path.join(__dirname, "..", "src", "iopage.js");

const RCSR = 0o17777560;
const RBUF = 0o17777562;
const DL_RCSR_DONE = 0x80;
const DL_RCSR_IE = 0x40;
const DL_VECTOR = 0o60;
const DL_PRIORITY = 4 << 5; // 128

// ------------------------------------------------------------------
// Minimal brace-balancing extractor for a single top-level function.
// ------------------------------------------------------------------
function extractBlock(src, startMarker, tail) {
  const start = src.indexOf(startMarker);
  if (start === -1) {
    throw new Error("marker not found: " + startMarker);
  }
  const braceOpen = src.indexOf("{", start);
  if (braceOpen === -1) {
    throw new Error("no opening brace for: " + startMarker);
  }
  let depth = 0;
  for (let i = braceOpen; i < src.length; i++) {
    const c = src[i];
    if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) {
        if (tail) {
          const rest = src.slice(i + 1, i + 1 + tail.length);
          if (rest !== tail) {
            throw new Error("expected tail '" + tail + "' after " + startMarker);
          }
          return src.slice(start, i + 1 + tail.length);
        }
        return src.slice(start, i + 1);
      }
    }
  }
  throw new Error("unbalanced braces for: " + startMarker);
}

// Fresh sandbox containing a real dl11() console device (unit 0, vector 60)
// with only the helpers it needs stubbed. An optional manual clock replaces
// the host timers so the feed can be stepped one character time at a time.
function loadConsole(clock) {
  const src = fs.readFileSync(SOURCE_PATH, "utf8");
  const dl11 = extractBlock(src, "function dl11(vt52Unit, deviceVector)", "");
  const insertData = extractBlock(src, "function insertData", "");
  const nowMs = extractBlock(src, "function nowMs", "");
  const requestInterrupt = extractBlock(src, "function requestInterrupt", "");

  const sandbox = {};
  sandbox.CPU = { interruptRequested: 0, runState: 0, PSW: 0, registerVal: [0] };
  sandbox.STATE_WAIT = 3;
  sandbox.trap = function () { return -1; };
  sandbox.window = sandbox; // console exposes window.dlReceiveQueue
  sandbox.document = { getElementById: function () { return null; } };
  sandbox.Config = { get: function () { return null; } };
  sandbox.vt52Initialize = function () { return null; };
  sandbox.vt52Write = function () { return null; };
  sandbox.vt52Get = function () { return null; };
  sandbox.setTimeout = clock ? clock.setTimeout : setTimeout;
  sandbox.clearTimeout = clock ? clock.clearTimeout : clearTimeout;

  vm.createContext(sandbox);
  vm.runInContext(
    insertData + "\n" + nowMs + "\n" + requestInterrupt + "\n" + dl11 +
      "\n; this.dev = dl11(0, 0o60);",
    sandbox
  );
  return sandbox;
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A line whose characters are easy to tell apart if two of them ever swap.
const ORDER_LINE = "T.IMG\r";
const orderBytes = Array.from(ORDER_LINE).map((c) => c.charCodeAt(0));

/**
 * coreOrderAcrossInterrupts — the core stack must keep the sent order while
 * the guest is "inside" its console ISR between characters.
 *
 * The emulated CPU needs much longer for its console ISR than the real
 * 1.04 ms character time. A byte handed over in that window is read by a
 * nested handler before the outer one has committed the previous byte, and
 * the guest ends up with two adjacent characters swapped (T.IMG -> TI.MG).
 * The feed therefore holds the next byte while CPU.interruptDepth > 0; this
 * test raises the depth for several character times after every read and
 * fails if a byte slips through (and then checks the final order too).
 */
async function coreOrderAcrossInterrupts() {
  const { ConsoleDL11 } = require(
    path.join(__dirname, "..", "src", "devices", "dl11.js"));
  const cpu = { interruptRequested: 0, runState: 0, interruptDepth: 0 };
  const machine = {
    io: {
      setTimer: (fn, ms) => setTimeout(fn, ms),
      clearTimer: (h) => clearTimeout(h),
    },
    host: { cpu },
  };
  const dev = new ConsoleDL11(machine, "console", { unit: 0, vector: 0o60 });

  dev.receive(orderBytes);
  const got = [];
  for (let i = 0; i < orderBytes.length; i++) {
    let waited = 0;
    while (!(dev.access(0o0, -1, false) & DL_RCSR_DONE)) {
      if (waited > 2000) throw new Error("core: byte " + i + " never arrived");
      await delay(5);
      waited += 5;
    }
    cpu.interruptDepth = 1;                // the guest enters its ISR
    got.push(dev.access(0o2, -1, false));  // ...and reads the character
    await delay(40);                       // the ISR outlasts several char times
    assert.strictEqual(dev.access(0o0, -1, false) & DL_RCSR_DONE, 0,
      "core: no byte may be handed over while the guest is inside an " +
      "interrupt handler — a nested handler would reorder it");
    cpu.interruptDepth = 0;                // RTI
  }
  assert.deepStrictEqual(got, orderBytes,
    "core: RBUF delivers the line in the exact order it was sent");
}

/**
 * legacyOrderAcrossInterrupts — the same contract on the iopage.js stack
 * (the rollback path), driven through the bridge and its own CPU global.
 */
async function legacyOrderAcrossInterrupts() {
  const s = loadConsole();
  const dev = s.dev;

  s.window.__yapdpBridge.dlReceiveQueue(0, orderBytes);
  const got = [];
  for (let i = 0; i < orderBytes.length; i++) {
    let waited = 0;
    while (!(dev.access(RCSR, -1, false) & DL_RCSR_DONE)) {
      if (waited > 2000) throw new Error("legacy: byte " + i + " never arrived");
      await delay(5);
      waited += 5;
    }
    s.CPU.interruptDepth = 1;              // the guest enters its ISR
    got.push(dev.access(RBUF, -1, false)); // ...and reads the character
    await delay(40);
    assert.strictEqual(dev.access(RCSR, -1, false) & DL_RCSR_DONE, 0,
      "legacy: no byte may be handed over while the guest is inside an " +
      "interrupt handler — a nested handler would reorder it");
    s.CPU.interruptDepth = 0;              // RTI
  }
  assert.deepStrictEqual(got, orderBytes,
    "legacy: RBUF delivers the line in the exact order it was sent");
}

/**
 * makeManualClock — host clock whose timers fire only when the test moves
 * it. The console feed re-arms one character-time timer per pump cycle, so
 * counting advances counts character cycles exactly.
 */
function makeManualClock() {
  let now = 1000;
  let nextId = 1;
  const timers = new Map();
  function schedule(fn, ms) {
    const id = nextId++;
    timers.set(id, { id, fn, due: now + Math.max(0, ms || 0) });
    return id;
  }
  function cancel(id) { timers.delete(id); }
  function advance(ms) {
    now += ms;
    for (let guard = 0; guard < 100; guard++) {
      const ready = [...timers.values()]
        .filter((t) => t.due <= now)
        .sort((a, b) => a.due - b.due);
      if (!ready.length) break;
      const t = ready[0];
      timers.delete(t.id);
      t.fn();
    }
  }
  return {
    now: () => now,
    setTimeout: schedule,
    clearTimeout: cancel,
    setTimer: schedule,
    clearTimer: cancel,
    advance: advance,
  };
}

// One character on the 9600-baud line: 10 bits (start + 8 data + stop).
const DL_INPUT_DELAY = (10 / 9600) * 1000;

// Hold a byte for this many character cycles, well past the 64-cycle cap the
// device used to impose (64 × DL_INPUT_DELAY ≈ 66.7 ms).
const HOLD_CYCLES = 100;

/**
 * coreHoldWithoutCap — the core stack must keep holding a byte for as long
 * as the guest stays inside an interrupt handler.
 *
 * The old device leaked the byte after a fixed 64 character delays; a guest
 * whose ISR outlasts that window then got the next character delivered into
 * a nested handler and reordered the line. There is no cap now: the byte
 * waits until interruptDepth returns to 0, however long that takes.
 */
async function coreHoldWithoutCap() {
  const { ConsoleDL11 } = require(
    path.join(__dirname, "..", "src", "devices", "dl11.js"));
  const clock = makeManualClock();
  const cpu = { interruptRequested: 0, runState: 0, interruptDepth: 1 };
  const machine = {
    io: { now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer },
    host: { cpu },
  };
  const dev = new ConsoleDL11(machine, "console", { unit: 0, vector: 0o60 });

  dev.receive([0x41]);
  for (let cycle = 1; cycle <= HOLD_CYCLES; cycle++) {
    clock.advance(DL_INPUT_DELAY + 0.05);
    assert.strictEqual(dev.access(0o0, -1, false) & DL_RCSR_DONE, 0,
      "core: the byte must stay held on cycle " + cycle + " of " +
      HOLD_CYCLES + " (no cap at 64 character times)");
    assert.strictEqual(dev.typeAhead.length, 1,
      "core: the held byte is still queued on cycle " + cycle);
  }

  cpu.interruptDepth = 0; // RTI
  clock.advance(DL_INPUT_DELAY + 0.05);
  assert.ok(dev.access(0o0, -1, false) & DL_RCSR_DONE,
    "core: the byte arrives on the first cycle after interruptDepth returns to 0");
  assert.strictEqual(dev.access(0o2, -1, false), 0x41,
    "core: the held byte is the one that was sent");
}

/**
 * legacyHoldWithoutCap — the same no-cap contract on the iopage.js stack,
 * driven through the bridge and its own CPU global.
 */
async function legacyHoldWithoutCap() {
  const clock = makeManualClock();
  const s = loadConsole(clock);
  const dev = s.dev;

  s.CPU.interruptDepth = 1; // the guest enters its ISR
  s.window.__yapdpBridge.dlReceiveQueue(0, [0x41]);
  for (let cycle = 1; cycle <= HOLD_CYCLES; cycle++) {
    clock.advance(DL_INPUT_DELAY + 0.05);
    assert.strictEqual(dev.access(RCSR, -1, false) & DL_RCSR_DONE, 0,
      "legacy: the byte must stay held on cycle " + cycle + " of " +
      HOLD_CYCLES + " (no cap at 64 character times)");
  }

  s.CPU.interruptDepth = 0; // RTI
  clock.advance(DL_INPUT_DELAY + 0.05);
  assert.ok(dev.access(RCSR, -1, false) & DL_RCSR_DONE,
    "legacy: the byte arrives on the first cycle after interruptDepth returns to 0");
  assert.strictEqual(dev.access(RBUF, -1, false), 0x41,
    "legacy: the held byte is the one that was sent");
}

async function run() {
  // ------------------------------------------------------------------
  // Test 1: polling mode — ^C sets DONE, RBUF holds 0x03, no interrupt.
  // ------------------------------------------------------------------
  const s1 = loadConsole();
  const dev = s1.dev;
  s1.CPU.interruptRequested = 0;
  s1.window.__yapdpBridge.dlReceiveQueue(0, [3]);
  await delay(20);

  let rcsr = dev.access(RCSR, -1, false);
  assert.ok(rcsr & DL_RCSR_DONE, "polling ^C should set RCSR DONE");
  assert.ok(!(rcsr & DL_RCSR_IE), "IE must not be set yet");

  const pending1 = dev.poll(false);
  assert.strictEqual(pending1 & 1, 0, "no interrupt pending without IE");

  const rbuf = dev.access(RBUF, -1, false);
  assert.strictEqual(rbuf, 3, "RBUF should hold the ^C byte 0x03");
  rcsr = dev.access(RCSR, -1, false);
  assert.ok(!(rcsr & DL_RCSR_DONE), "reading RBUF clears DONE");

  // ------------------------------------------------------------------
  // Test 2: interrupt mode — RCSR IE + ^C raises receive vector 60.
  // ------------------------------------------------------------------
  const s2 = loadConsole();
  const dev2 = s2.dev;
  dev2.access(RCSR, DL_RCSR_IE, false); // enable receive interrupts
  s2.CPU.interruptRequested = 0;
  s2.window.__yapdpBridge.dlReceiveQueue(0, [3]);
  await delay(20);

  assert.strictEqual(s2.CPU.interruptRequested, 1, "requestInterrupt must be raised");

  const rcsr2 = dev2.access(RCSR, -1, false);
  assert.ok(rcsr2 & DL_RCSR_DONE, "interrupt-mode ^C sets DONE");

  const pending2 = dev2.poll(false);
  assert.strictEqual(pending2 & 1, 1, "receive interrupt must be pending");
  // Device poll returns priority already in PSW format (bits 5-7 = mask 0xE0).
  assert.strictEqual(pending2 & 0xE0, DL_PRIORITY, "receive priority is 4");

  const vec = dev2.poll(true);
  assert.strictEqual(vec, DL_VECTOR, "receive interrupt uses vector 60");

  // ------------------------------------------------------------------
  // Test 3: typeahead — a second byte is delivered after RBUF is read.
  // ------------------------------------------------------------------
  const s3 = loadConsole();
  const dev3 = s3.dev;
  s3.window.__yapdpBridge.dlReceiveQueue(0, [3, 4]); // ^C then ^D
  await delay(20);
  assert.strictEqual(dev3.access(RBUF, -1, false), 3, "first byte is ^C");
  await delay(20);
  assert.strictEqual(dev3.access(RBUF, -1, false), 4, "second byte is ^D after RBUF read");

  // ------------------------------------------------------------------
  // Test 4: order is preserved while the guest is inside its console ISR.
  // ------------------------------------------------------------------
  await coreOrderAcrossInterrupts();

  // ------------------------------------------------------------------
  // Test 5: the same contract on the legacy iopage.js stack.
  // ------------------------------------------------------------------
  await legacyOrderAcrossInterrupts();

  // ------------------------------------------------------------------
  // Test 6: the hold has no cap — 100 character cycles inside an ISR keep
  // the byte queued, and it arrives the moment the handler returns.
  // ------------------------------------------------------------------
  await coreHoldWithoutCap();

  // ------------------------------------------------------------------
  // Test 7: the same no-cap hold on the legacy iopage.js stack.
  // ------------------------------------------------------------------
  await legacyHoldWithoutCap();

  console.log("dl11 receive tests: all passed");
}

try {
  run().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
