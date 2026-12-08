#!/usr/bin/env node
/**
 * DL11 console terminal receive-path tests (core device).
 *
 * Drives the real ConsoleDL11 from src/devices/dl11.js with only the machine
 * seams it needs stubbed, so the test exercises the production device rather
 * than a copy extracted from a source file.
 *
 * These tests verify that a ^C (ETX, 0x03) typed on the operator console is
 * delivered to the guest exactly like real DL11 hardware:
 *   - RCSR DONE is set and RBUF holds 0x03 (polling mode);
 *   - when RCSR IE is enabled a receive interrupt at vector 60 is requested,
 *     and device.poll()/poll(true) hands it to the CPU;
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

const path = require("path");
const assert = require("assert");

const { ConsoleDL11 } = require(
  path.join(__dirname, "..", "src", "devices", "dl11.js"));

const RCSR = 0o0;
const RBUF = 0o2;
const DL_RCSR_DONE = 0x80;
const DL_RCSR_IE = 0x40;
const DL_VECTOR = 0o60;
const DL_PRIORITY = 4 << 5; // 128

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Fresh console DL11 (unit 0, vector 60) whose only host seams are a CPU
// stand-in and the timers. An optional manual clock replaces the host timers
// so the feed can be stepped one character time at a time.
function makeConsole(clock) {
  const cpu = { interruptRequested: 0, runState: 0, interruptDepth: 0 };
  const machine = {
    io: clock
      ? { now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer }
      : {
        setTimer: (fn, ms) => setTimeout(fn, ms),
        clearTimer: (h) => clearTimeout(h),
      },
    host: { cpu },
  };
  return { cpu, dev: new ConsoleDL11(machine, "console", { unit: 0, vector: 0o60 }) };
}

// A line whose characters are easy to tell apart if two of them ever swap.
const ORDER_LINE = "T.IMG\r";
const orderBytes = Array.from(ORDER_LINE).map((c) => c.charCodeAt(0));

/**
 * orderAcrossInterrupts — the feed must keep the sent order while the guest
 * is "inside" its console ISR between characters.
 *
 * The emulated CPU needs much longer for its console ISR than the real
 * 1.04 ms character time. A byte handed over in that window is read by a
 * nested handler before the outer one has committed the previous byte, and
 * the guest ends up with two adjacent characters swapped (T.IMG -> TI.MG).
 * The feed therefore holds the next byte while CPU.interruptDepth > 0; this
 * test raises the depth for several character times after every read and
 * fails if a byte slips through (and then checks the final order too).
 */
async function orderAcrossInterrupts() {
  const { cpu, dev } = makeConsole();

  dev.receive(orderBytes);
  const got = [];
  for (let i = 0; i < orderBytes.length; i++) {
    let waited = 0;
    while (!(dev.access(RCSR, -1, false) & DL_RCSR_DONE)) {
      if (waited > 2000) throw new Error("byte " + i + " never arrived");
      await delay(5);
      waited += 5;
    }
    cpu.interruptDepth = 1;                // the guest enters its ISR
    got.push(dev.access(RBUF, -1, false)); // ...and reads the character
    await delay(40);                       // the ISR outlasts several char times
    assert.strictEqual(dev.access(RCSR, -1, false) & DL_RCSR_DONE, 0,
      "no byte may be handed over while the guest is inside an " +
      "interrupt handler — a nested handler would reorder it");
    cpu.interruptDepth = 0;                // RTI
  }
  assert.deepStrictEqual(got, orderBytes,
    "RBUF delivers the line in the exact order it was sent");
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
 * holdWithoutCap — the device must keep holding a byte for as long as the
 * guest stays inside an interrupt handler.
 *
 * The old device leaked the byte after a fixed 64 character delays; a guest
 * whose ISR outlasts that window then got the next character delivered into
 * a nested handler and reordered the line. There is no cap now: the byte
 * waits until interruptDepth returns to 0, however long that takes.
 */
function holdWithoutCap() {
  const clock = makeManualClock();
  const { cpu, dev } = makeConsole(clock);
  cpu.interruptDepth = 1;

  dev.receive([0x41]);
  for (let cycle = 1; cycle <= HOLD_CYCLES; cycle++) {
    clock.advance(DL_INPUT_DELAY + 0.05);
    assert.strictEqual(dev.access(RCSR, -1, false) & DL_RCSR_DONE, 0,
      "the byte must stay held on cycle " + cycle + " of " +
      HOLD_CYCLES + " (no cap at 64 character times)");
    assert.strictEqual(dev.typeAhead.length, 1,
      "the held byte is still queued on cycle " + cycle);
  }

  cpu.interruptDepth = 0; // RTI
  clock.advance(DL_INPUT_DELAY + 0.05);
  assert.ok(dev.access(RCSR, -1, false) & DL_RCSR_DONE,
    "the byte arrives on the first cycle after interruptDepth returns to 0");
  assert.strictEqual(dev.access(RBUF, -1, false), 0x41,
    "the held byte is the one that was sent");
}

async function run() {
  // ------------------------------------------------------------------
  // Test 1: polling mode — ^C sets DONE, RBUF holds 0x03, no interrupt.
  // ------------------------------------------------------------------
  {
    const { cpu, dev } = makeConsole();
    cpu.interruptRequested = 0;
    dev.receive([3]);

    let rcsr = dev.access(RCSR, -1, false);
    assert.ok(rcsr & DL_RCSR_DONE, "polling ^C should set RCSR DONE");
    assert.ok(!(rcsr & DL_RCSR_IE), "IE must not be set yet");

    const pending = dev.poll(false);
    assert.strictEqual(pending & 1, 0, "no interrupt pending without IE");

    const rbuf = dev.access(RBUF, -1, false);
    assert.strictEqual(rbuf, 3, "RBUF should hold the ^C byte 0x03");
    rcsr = dev.access(RCSR, -1, false);
    assert.ok(!(rcsr & DL_RCSR_DONE), "reading RBUF clears DONE");
  }

  // ------------------------------------------------------------------
  // Test 2: interrupt mode — RCSR IE + ^C raises receive vector 60.
  // ------------------------------------------------------------------
  {
    const { cpu, dev } = makeConsole();
    dev.access(RCSR, DL_RCSR_IE, false); // enable receive interrupts
    cpu.interruptRequested = 0;
    dev.receive([3]);

    assert.strictEqual(cpu.interruptRequested, 1,
      "the receive interrupt must be raised");

    const rcsr = dev.access(RCSR, -1, false);
    assert.ok(rcsr & DL_RCSR_DONE, "interrupt-mode ^C sets DONE");

    const pending = dev.poll(false);
    assert.strictEqual(pending & 1, 1, "receive interrupt must be pending");
    // Device poll returns priority already in PSW format (bits 5-7 = mask 0xE0).
    assert.strictEqual(pending & 0xE0, DL_PRIORITY, "receive priority is 4");

    const vec = dev.poll(true);
    assert.strictEqual(vec, DL_VECTOR, "receive interrupt uses vector 60");
  }

  // ------------------------------------------------------------------
  // Test 3: typeahead — a second byte is delivered after RBUF is read.
  // ------------------------------------------------------------------
  {
    const { dev } = makeConsole();
    dev.receive([3, 4]); // ^C then ^D
    assert.strictEqual(dev.access(RBUF, -1, false), 3, "first byte is ^C");
    await delay(20);
    assert.strictEqual(dev.access(RBUF, -1, false), 4,
      "second byte is ^D after RBUF read");
  }

  // Test 4: order is preserved while the guest is inside its console ISR.
  await orderAcrossInterrupts();

  // Test 5: the hold has no cap — 100 character cycles inside an ISR keep
  // the byte queued, and it arrives the moment the handler returns.
  holdWithoutCap();

  console.log("dl11 receive tests: all passed");
}

run().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
