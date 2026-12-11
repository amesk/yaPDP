#!/usr/bin/env node
/**
 * DL11 serial line speed: per-channel baud support.
 *
 * The DL11 used to be hard-wired to 9600 baud. It is now a per-instance
 * property (src/devices/dl11.js: this.baud / charTimeMs / inputDelayMs) with
 * setBaud()/getBaud()/getCharTimeMs(). These tests pin the contract down:
 *
 *   - the transmitter and the input feed pace a character at
 *     dlCharTimeMs(baud) = 10 * 1000 / baud for every offered rate;
 *   - a rate change mid-character rescales the remaining time (the fraction
 *     of the character already on the line is preserved);
 *   - three DL11 units on one fake IO run independently;
 *   - host pause freezes a rate change, resume continues it;
 *   - invalid rates (including a numeric string) are refused;
 *   - snapshot/restore carries the rate, reset keeps it, old states keep the
 *     constructed rate.
 *
 * Run with:  node tests/dl11-baud.test.js
 *
 * Exit code 0 = all tests passed, non-zero = failure.
 */
"use strict";

const path = require("path");
const assert = require("assert");

const { createDeadlineQueue } = require(
  path.join(__dirname, "..", "src", "core", "deadline-queue.js"));
const {
  ConsoleDL11,
  BAUD_RATES,
  dlCharTimeMs,
} = require(path.join(__dirname, "..", "src", "devices", "dl11.js"));

const XCSR = 0o4;
const XBUF = 0o6;
const RBUF = 0o2;
const DL_XCSR_DONE = 0x80;
const DL_XCSR_IE = 0x40;

// ----------------------------------------------------------------------
// Fake host clock: timers fire only when the test moves the clock.
// ----------------------------------------------------------------------
function makeFakeIo() {
  let now = 1000;
  let nextId = 1;
  const timers = new Map();
  const deadlines = createDeadlineQueue(() => now);
  return {
    now: () => now,
    deadlines: deadlines,
    setTimer(fn, ms) {
      const id = nextId++;
      timers.set(id, { id, fn, due: now + Math.max(0, ms || 0) });
      return id;
    },
    clearTimer(id) {
      timers.delete(id);
    },
    advance(ms) {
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
      deadlines.drain();
    },
    advanceClock(ms) { now += ms; },
    drain() { return deadlines.drain(); },
    pending: () => timers.size + deadlines.size,
    deadlineCount: () => deadlines.size,
  };
}

function makeCoreMachine(io) {
  const cpu = { interruptRequested: 0, runState: 0 };
  return { io, host: { cpu }, cpu };
}

function makeDev(io, baud, extra) {
  const machine = makeCoreMachine(io);
  const config = Object.assign({ unit: 0, vector: 0o60 }, extra || {});
  if (baud !== undefined) config.baud = baud;
  return new ConsoleDL11(machine, "console", config);
}

// ----------------------------------------------------------------------
// 1. Parameterised TX character time over every offered rate
// ----------------------------------------------------------------------
function txTimingForEveryRate() {
  for (const baud of BAUD_RATES) {
    const charMs = dlCharTimeMs(baud);
    const io = makeFakeIo();
    const dev = makeDev(io, baud);
    assert.strictEqual(dev.getBaud(), baud, `tx ${baud}: configured rate`);
    assert.strictEqual(dev.getCharTimeMs(), charMs, `tx ${baud}: character time`);

    dev.access(XBUF, 0x41, false);
    assert.strictEqual(dev.access(XCSR, -1, false) & DL_XCSR_DONE, 0,
      `tx ${baud}: writing XBUF clears DONE`);

    io.advanceClock(charMs - 0.001);
    io.drain();
    assert.strictEqual(dev.access(XCSR, -1, false) & DL_XCSR_DONE, 0,
      `tx ${baud}: DONE stays clear just before the character time`);

    io.advanceClock(0.002);
    io.drain();
    assert.ok(dev.access(XCSR, -1, false) & DL_XCSR_DONE,
      `tx ${baud}: DONE returns at the character-time deadline`);

    // The transmit interrupt follows the same deadline.
    const io2 = makeFakeIo();
    const machine2 = makeCoreMachine(io2);
    const dev2 = new ConsoleDL11(machine2, "console", {
      unit: 0, vector: 0o60, baud: baud,
    });
    dev2.access(XCSR, DL_XCSR_IE, false); // ready -> immediate interrupt
    machine2.cpu.interruptRequested = 0;
    dev2.access(XBUF, 0x42, false);
    io2.advanceClock(charMs - 0.001);
    io2.drain();
    assert.strictEqual(machine2.cpu.interruptRequested, 0,
      `tx ${baud}: no transmit interrupt before the character time`);
    io2.advanceClock(0.002);
    io2.drain();
    assert.strictEqual(machine2.cpu.interruptRequested, 1,
      `tx ${baud}: transmit interrupt follows the character time`);
  }
}

// ----------------------------------------------------------------------
// 2. Parameterised RX pacing over every offered rate
// ----------------------------------------------------------------------
function rxPacingForEveryRate() {
  for (const baud of BAUD_RATES) {
    const charMs = dlCharTimeMs(baud);
    const io = makeFakeIo();
    const dev = makeDev(io, baud);

    dev.receive([0x41, 0x42]);
    assert.strictEqual(dev.rbuf, 0x41, `rx ${baud}: first byte arrives at once`);

    io.advance(charMs / 2);
    dev.access(RBUF, -1, false); // guest takes the byte
    assert.strictEqual(dev.rbuf, 0x41,
      `rx ${baud}: the next byte waits for the character time`);

    io.advance(charMs / 2 - 0.001);
    assert.strictEqual(dev.rbuf, 0x41,
      `rx ${baud}: the queued byte is not on the line just before the deadline`);

    io.advance(0.002);
    assert.strictEqual(dev.rbuf, 0x42,
      `rx ${baud}: the queued byte lands at the character-time deadline`);
  }
}

// ----------------------------------------------------------------------
// 3. Live retune mid-transmission keeps the progress fraction
// ----------------------------------------------------------------------
function retuneMidTransmission() {
  const io = makeFakeIo();
  const dev = makeDev(io, 9600);
  const oldChar = dlCharTimeMs(9600);
  const newChar = dlCharTimeMs(300);

  dev.access(XBUF, 0x41, false);
  io.advanceClock(oldChar * 0.5); // half the character is on the line
  assert.strictEqual(dev.setBaud(300), true, "retune accepted");
  assert.strictEqual(dev.getBaud(), 300, "new rate applied");

  // Remaining half of the character, scaled to the new character time.
  const expected = newChar * 0.5;
  io.advanceClock(expected - 0.01);
  io.drain();
  assert.strictEqual(dev.access(XCSR, -1, false) & DL_XCSR_DONE, 0,
    "DONE stays clear until the scaled remainder elapses");

  io.advanceClock(0.02);
  io.drain();
  assert.ok(dev.access(XCSR, -1, false) & DL_XCSR_DONE,
    "DONE returns after the scaled remainder, not at the old deadline");
}

// ----------------------------------------------------------------------
// 4. Live retune mid-feed keeps the progress fraction, onDrained still fires
// ----------------------------------------------------------------------
function retuneMidFeed() {
  const io = makeFakeIo();
  let drained = 0;
  const dev = makeDev(io, 9600, { onDrained: () => { drained++; } });
  const oldChar = dlCharTimeMs(9600);
  const newChar = dlCharTimeMs(300);

  dev.receive([0x41, 0x42]);
  assert.strictEqual(dev.rbuf, 0x41, "first byte arrives at once");
  io.advanceClock(oldChar * 0.5);
  dev.access(RBUF, -1, false); // guest takes the byte, feed still paced
  assert.strictEqual(dev.setBaud(300), true, "retune accepted");
  assert.strictEqual(drained, 0, "the queue is not empty yet");

  const expected = newChar * 0.5;
  io.advanceClock(expected - 0.01);
  io.drain();
  assert.strictEqual(dev.rbuf, 0x41, "queued byte waits for the scaled remainder");

  io.advanceClock(0.02);
  io.drain();
  assert.strictEqual(dev.rbuf, 0x42, "queued byte lands at the scaled remainder");
  assert.strictEqual(drained, 1, "onDrained still fires when the queue empties");
}

// ----------------------------------------------------------------------
// 5. Independence of three units on one fake IO
// ----------------------------------------------------------------------
function threeUnitsIndependent() {
  const io = makeFakeIo();
  const machine = makeCoreMachine(io);
  const consoleDev = new ConsoleDL11(machine, "console", {
    unit: 0, vector: 0o60, baud: 110,
  });
  const tty1 = new ConsoleDL11(machine, "tty1", {
    unit: 1, vector: 0o310, baud: 9600,
  });
  const tty2 = new ConsoleDL11(machine, "tty2", {
    unit: 2, vector: 0o320, baud: 300,
  });
  const cChar = dlCharTimeMs(110);
  const t1Char = dlCharTimeMs(9600);
  const t2Char = dlCharTimeMs(300);

  consoleDev.access(XBUF, 0x41);
  tty1.access(XBUF, 0x42);
  tty2.access(XBUF, 0x43);
  assert.strictEqual(io.deadlineCount(), 3, "one deadline per unit");

  io.advanceClock(t1Char + 0.01);
  io.drain();
  assert.ok(tty1.access(XCSR, -1, false) & DL_XCSR_DONE,
    "tty1 at 9600 finishes first");
  assert.strictEqual(consoleDev.access(XCSR, -1, false) & DL_XCSR_DONE, 0,
    "the 110-baud console is still transmitting");
  assert.strictEqual(tty2.access(XCSR, -1, false) & DL_XCSR_DONE, 0,
    "tty2 at 300 is still transmitting");

  io.advanceClock(t2Char - t1Char);
  io.drain();
  assert.ok(tty2.access(XCSR, -1, false) & DL_XCSR_DONE,
    "tty2 finishes at its own character time");
  assert.strictEqual(consoleDev.access(XCSR, -1, false) & DL_XCSR_DONE, 0,
    "the console is still transmitting");

  io.advanceClock(cChar - t2Char);
  io.drain();
  assert.ok(consoleDev.access(XCSR, -1, false) & DL_XCSR_DONE,
    "the 110-baud console finishes at its own character time");
}

function retuneLeavesOtherUnitsAlone() {
  const io = makeFakeIo();
  const machine = makeCoreMachine(io);
  const consoleDev = new ConsoleDL11(machine, "console", {
    unit: 0, vector: 0o60, baud: 110,
  });
  const tty1 = new ConsoleDL11(machine, "tty1", {
    unit: 1, vector: 0o310, baud: 9600,
  });
  const tty2 = new ConsoleDL11(machine, "tty2", {
    unit: 2, vector: 0o320, baud: 300,
  });

  consoleDev.access(XBUF, 0x41);
  tty1.access(XBUF, 0x42);
  tty2.access(XBUF, 0x43);
  const consoleDue = consoleDev._xmitDue;
  const tty2Due = tty2._xmitDue;

  assert.strictEqual(tty1.setBaud(1200), true, "retuning tty1 is accepted");
  assert.strictEqual(consoleDev._xmitDue, consoleDue,
    "the console deadline is untouched");
  assert.strictEqual(tty2._xmitDue, tty2Due,
    "the tty2 deadline is untouched");
  assert.strictEqual(io.deadlineCount(), 3, "still one deadline per unit");

  io.advance(dlCharTimeMs(1200) + 0.01);
  assert.ok(tty1.access(XCSR, -1, false) & DL_XCSR_DONE,
    "tty1 finishes at the new rate");
  assert.strictEqual(consoleDev.access(XCSR, -1, false) & DL_XCSR_DONE, 0,
    "the console is unaffected");
}

// ----------------------------------------------------------------------
// 6. Pause interaction: a rate change while paused arms nothing
// ----------------------------------------------------------------------
function pauseAcrossRetune() {
  const handlers = {};
  const previous = globalThis.EmulationControl;
  globalThis.EmulationControl = {
    isPaused: () => false,
    register(name, handler) {
      handlers[name] = handler;
      return () => { delete handlers[name]; };
    },
  };
  try {
    const io = makeFakeIo();
    const dev = makeDev(io, 9600);
    const handler = handlers["dl11:console"];
    assert.ok(handler, "the device registers a pause handler");

    dev.access(XBUF, 0x41);
    handler.pause();
    assert.strictEqual(dev.setBaud(110), true, "retune accepted while paused");
    io.advance(1000);
    assert.strictEqual(dev.access(XCSR, -1, false) & DL_XCSR_DONE, 0,
      "a paused character does not finish behind the operator's back");
    assert.strictEqual(io.deadlineCount(), 0, "no deadline is armed while paused");

    handler.resume();
    assert.ok(io.deadlineCount() >= 1, "resume arms the scaled remainder");
    io.advanceClock(dlCharTimeMs(110) - 0.01);
    io.drain();
    assert.strictEqual(dev.access(XCSR, -1, false) & DL_XCSR_DONE, 0,
      "still clear just before the new character time");
    io.advanceClock(0.02);
    io.drain();
    assert.ok(dev.access(XCSR, -1, false) & DL_XCSR_DONE,
      "DONE returns after resume and the scaled remainder");
  } finally {
    if (previous === undefined) delete globalThis.EmulationControl;
    else globalThis.EmulationControl = previous;
  }
}

// ----------------------------------------------------------------------
// 7. Validation and character time
// ----------------------------------------------------------------------
function validationAndCharTime() {
  const io = makeFakeIo();
  const dev = makeDev(io, 9600);
  const bad = [0, -1, 7777, 38400, 57600, 115200, 110.5, NaN, Infinity,
    null, undefined, "9600", "fast", {}];
  for (const value of bad) {
    assert.strictEqual(dev.setBaud(value), false,
      `setBaud(${String(value)}) is refused`);
    assert.strictEqual(dev.getBaud(), 9600,
      "a refused rate leaves the current rate in place");
  }
  assert.strictEqual(dev.setBaud(9600), true,
    "an unchanged rate is a no-op success");
  assert.strictEqual(dev.setBaud(300), true, "a legal rate is accepted");
  assert.strictEqual(dev.getBaud(), 300, "getBaud reports the new rate");
  assert.ok(Math.abs(dev.getCharTimeMs() - 10000 / 300) < 1e-9,
    "getCharTimeMs matches 10 * 1000 / baud");

  assert.ok(Object.isFrozen(BAUD_RATES), "the rate list is frozen");
  assert.strictEqual(BAUD_RATES, ConsoleDL11.BAUD_RATES,
    "tests and the browser read one list");
  assert.deepStrictEqual(Array.from(BAUD_RATES),
    [110, 150, 300, 600, 1200, 2400, 4800, 9600, 19200],
    "offered rates match the design document");
}

// ----------------------------------------------------------------------
// 8. Snapshot / restore / reset
// ----------------------------------------------------------------------
function snapshotRoundTrip() {
  // (a) snapshot carries the rate; reset() keeps it.
  {
    const io = makeFakeIo();
    const dev = makeDev(io, 9600);
    dev.setBaud(300);
    assert.strictEqual(dev.snapshot().baud, 300, "snapshot carries baud");
    dev.reset();
    assert.strictEqual(dev.getBaud(), 300,
      "reset does not touch the wire-wrap line speed");
  }

  // (b) restoring a mid-character state re-arms at the saved rate.
  {
    const io = makeFakeIo();
    const dev = makeDev(io, 1200);
    dev.access(XBUF, 0x41);
    const state = dev.snapshot();
    dev.reset();
    dev.restore(state);
    assert.strictEqual(dev.getBaud(), 1200, "restore keeps the saved rate");
    io.advanceClock(dlCharTimeMs(1200) - 0.01);
    io.drain();
    assert.strictEqual(dev.access(XCSR, -1, false) & DL_XCSR_DONE, 0,
      "the re-armed transmission waits a full 1200-baud character");
    io.advanceClock(0.02);
    io.drain();
    assert.ok(dev.access(XCSR, -1, false) & DL_XCSR_DONE,
      "DONE returns after the restored character time");
  }

  // (c) a device state with a different rate wins on restore.
  {
    const io = makeFakeIo();
    const dev = makeDev(io, 9600);
    dev.access(XBUF, 0x41);
    const state = dev.snapshot();
    state.baud = 110;
    dev.reset();
    dev.restore(state);
    assert.strictEqual(dev.getBaud(), 110,
      "the device state wins for the lifetime of the restore");
    io.advanceClock(dlCharTimeMs(110) - 0.01);
    io.drain();
    assert.strictEqual(dev.access(XCSR, -1, false) & DL_XCSR_DONE, 0,
      "the transmission is paced at the restored rate");
    io.advanceClock(0.02);
    io.drain();
    assert.ok(dev.access(XCSR, -1, false) & DL_XCSR_DONE,
      "DONE returns after the restored character time");
  }

  // (d) an old state without baud keeps the constructed rate.
  {
    const io = makeFakeIo();
    const dev = makeDev(io, 300);
    const legacy = {
      rcsr: 0,
      rbuf: 0,
      xcsr: 0, // DONE clear: a character was on the line
      xbuf: 0x41,
      xmitPending: true,
      iMask: 0,
      typeAhead: [],
      receiverBusy: false,
      pasteCR: true,
    };
    dev.restore(legacy);
    assert.strictEqual(dev.getBaud(), 300,
      "a state written before the field existed keeps the constructed rate");
    io.advance(dlCharTimeMs(300) + 0.01);
    assert.ok(dev.access(XCSR, -1, false) & DL_XCSR_DONE,
      "DONE returns after the constructed character time");
  }
}

// ----------------------------------------------------------------------
// 9. Constructor fallback
// ----------------------------------------------------------------------
function constructorFallback() {
  const io = makeFakeIo();
  const machine = makeCoreMachine(io);
  assert.strictEqual(new ConsoleDL11(machine, "a", { baud: 7777 }).getBaud(),
    9600, "an illegal constructor baud falls back to 9600");
  assert.strictEqual(new ConsoleDL11(machine, "b", {}).getBaud(), 9600,
    "a missing baud falls back to 9600");
  assert.strictEqual(new ConsoleDL11(machine, "c", { baud: 300 }).getBaud(),
    300, "a legal constructor baud is honoured");
  assert.strictEqual(new ConsoleDL11(machine, "d", { baud: "300" }).getBaud(),
    9600, "a numeric string is refused");
}

function run() {
  txTimingForEveryRate();
  console.log("OK  baud:   TX character time follows every offered rate");

  rxPacingForEveryRate();
  console.log("OK  baud:   RX feed pacing follows every offered rate");

  retuneMidTransmission();
  console.log("OK  baud:   a live retune keeps the fraction of the character left");

  retuneMidFeed();
  console.log("OK  baud:   a live retune rescales the input feed");

  threeUnitsIndependent();
  console.log("OK  baud:   three units at different rates are independent");

  retuneLeavesOtherUnitsAlone();
  console.log("OK  baud:   retuning one unit leaves the others untouched");

  pauseAcrossRetune();
  console.log("OK  baud:   pause freezes a rate change, resume continues it");

  validationAndCharTime();
  console.log("OK  baud:   invalid rates are refused, character time is exact");

  snapshotRoundTrip();
  console.log("OK  baud:   snapshot/restore/reset carry the right rate");

  constructorFallback();
  console.log("OK  baud:   constructor falls back to 9600 for a bad baud");

  console.log("\nAll DL11 baud tests passed.");
}

run();
