#!/usr/bin/env node
/**
 * DL11 serial line timing: 9600 baud.
 *
 * The emulator models a 9600-baud DL11 with 10 bits per character
 * (1 start + 8 data + 1 stop), so one character occupies
 * 10 / 9600 s ≈ 1.04 ms of line time. These tests pin that down:
 *
 *   - writing XBUF drops XCSR DONE, and DONE returns only after one
 *     character time (not after a fixed number of CSR reads);
 *   - with XCSR IE the transmit interrupt follows the same delay;
 *   - reset cancels an unfinished transmission and restore re-arms it;
 *   - host pause freezes the transmitter and resume continues it;
 *   - the input feed paces bytes at the same 9600-baud character time.
 *
 * The device under test is the core ConsoleDL11 (src/devices/dl11.js),
 * driven through the same machine.io seam the browser and headless
 * machines provide.
 *
 * Run with:  node tests/dl11-tx-timing.test.js
 *
 * Exit code 0 = all tests passed, non-zero = failure.
 */
"use strict";

const path = require("path");
const assert = require("assert");

const { createDeadlineQueue } = require(
  path.join(__dirname, "..", "src", "core", "deadline-queue.js"));
const DL_BAUD = 9600;
const DL_CHAR_TIME_MS = (10 / DL_BAUD) * 1000; // ≈ 1.0417 ms
const DL_INPUT_DELAY = DL_CHAR_TIME_MS;

const XCSR = 0o4;
const XBUF = 0o6;
const RCSR = 0o0;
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
  // The device arms its line pacing on the shared deadline queue, so the
  // fake IO must expose one on the same fake clock. advance() delivers both
  // paths; advanceClock() moves time WITHOUT delivering, which is how the
  // tests prove delivery comes from the CPU-loop drain.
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
    hostPending: () => timers.size,
    deadlineCount: () => deadlines.size,
    nextDelay() {
      let min = Infinity;
      for (const t of timers.values()) min = Math.min(min, t.due - now);
      return min;
    },
  };
}

// ----------------------------------------------------------------------
// Core stack: src/devices/dl11.js with an injected machine.io.
// ----------------------------------------------------------------------
function makeCoreMachine(io) {
  const cpu = { interruptRequested: 0, runState: 0 };
  return { io, host: { cpu }, cpu };
}

function coreTransmitTiming() {
  const io = makeFakeIo();
  const machine = makeCoreMachine(io);
  const { ConsoleDL11 } = require(path.join(__dirname, "..", "src", "devices", "dl11.js"));
  const dev = new ConsoleDL11(machine, "console", { unit: 0, vector: 0o60 });

  assert.ok(dev.access(XCSR, -1, false) & DL_XCSR_DONE,
    "core: transmitter starts ready");

  dev.access(XBUF, 0x41, false);
  assert.strictEqual(dev.access(XCSR, -1, false) & DL_XCSR_DONE, 0,
    "core: writing XBUF clears XCSR DONE");

  assert.strictEqual(io.hostPending(), 0,
    "core: the completion is not an asynchronous host setTimeout");
  assert.strictEqual(io.deadlineCount(), 1,
    "core: the completion waits on the shared deadline queue");

  io.advanceClock(DL_CHAR_TIME_MS - 0.01);
  io.drain();
  assert.strictEqual(dev.access(XCSR, -1, false) & DL_XCSR_DONE, 0,
    "core: DONE stays clear just before the character time");

  io.advanceClock(0.02);
  io.drain();
  assert.ok(dev.access(XCSR, -1, false) & DL_XCSR_DONE,
    "core: DONE returns exactly at the character-time deadline");
}

function coreTransmitDeadlineDrain() {
  const io = makeFakeIo();
  const machine = makeCoreMachine(io);
  const { ConsoleDL11 } = require(path.join(__dirname, "..", "src", "devices", "dl11.js"));
  const dev = new ConsoleDL11(machine, "console", { unit: 0, vector: 0o60 });

  dev.access(XCSR, DL_XCSR_IE, false); // ready → immediate interrupt
  machine.cpu.interruptRequested = 0;

  dev.access(XBUF, 0x42, false);
  io.advanceClock(DL_CHAR_TIME_MS + 0.01);
  assert.strictEqual(machine.cpu.interruptRequested, 0,
    "core: a mature deadline raises nothing until the CPU loop drains it");
  assert.strictEqual(io.drain(), 1, "core: one deadline matures at the character time");
  assert.strictEqual(machine.cpu.interruptRequested, 1,
    "core: draining the deadline delivers the transmit interrupt");
}

function coreTransmitInterrupt() {
  const io = makeFakeIo();
  const machine = makeCoreMachine(io);
  const { ConsoleDL11 } = require(path.join(__dirname, "..", "src", "devices", "dl11.js"));
  const dev = new ConsoleDL11(machine, "console", { unit: 0, vector: 0o60 });

  dev.access(XCSR, DL_XCSR_IE, false); // ready → immediate interrupt
  machine.cpu.interruptRequested = 0;

  dev.access(XBUF, 0x42, false);
  assert.strictEqual(machine.cpu.interruptRequested, 0,
    "core: no transmit interrupt while the character is still on the line");

  io.advance(DL_CHAR_TIME_MS + 0.01);
  assert.strictEqual(machine.cpu.interruptRequested, 1,
    "core: transmit interrupt follows the character time");
  assert.strictEqual(dev.poll(false) & 1, 1, "core: transmit interrupt is pending");
  assert.strictEqual(dev.poll(true), 0o60 + 4, "core: transmit vector is 64");
}

function coreResetAndRestore() {
  const io = makeFakeIo();
  const machine = makeCoreMachine(io);
  const { ConsoleDL11 } = require(path.join(__dirname, "..", "src", "devices", "dl11.js"));
  const dev = new ConsoleDL11(machine, "console", { unit: 0, vector: 0o60 });

  dev.access(XBUF, 0x43, false);
  const state = dev.snapshot();
  assert.strictEqual(state.xmitPending, true,
    "core: a mid-character state records that a transmission is in flight");

  dev.reset();
  assert.ok(dev.access(XCSR, -1, false) & DL_XCSR_DONE,
    "core: reset leaves the transmitter ready");
  assert.strictEqual(io.pending(), 0, "core: reset cancels the completion timer");

  dev.restore(state);
  assert.strictEqual(dev.access(XCSR, -1, false) & DL_XCSR_DONE, 0,
    "core: restoring a mid-character state keeps DONE clear");
  assert.ok(io.pending() >= 1, "core: restore re-arms the completion timer");

  io.advance(DL_CHAR_TIME_MS + 0.01);
  assert.ok(dev.access(XCSR, -1, false) & DL_XCSR_DONE,
    "core: DONE returns after the re-armed timer fires");
}

function corePauseFreezesTransmitter() {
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
    const machine = makeCoreMachine(io);
    const { ConsoleDL11 } = require(path.join(__dirname, "..", "src", "devices", "dl11.js"));
    const dev = new ConsoleDL11(machine, "console", { unit: 0, vector: 0o60 });
    const handler = handlers["dl11:console"];
    assert.ok(handler, "core: the device registers a pause handler");

    dev.access(XBUF, 0x44, false);
    handler.pause();
    io.advance(100);
    assert.strictEqual(dev.access(XCSR, -1, false) & DL_XCSR_DONE, 0,
      "core: a paused character does not finish behind the operator's back");
    assert.strictEqual(io.pending(), 0, "core: pause cancels the completion timer");

    handler.resume();
    assert.ok(io.pending() >= 1, "core: resume re-arms the completion timer");
    io.advance(DL_CHAR_TIME_MS + 0.01);
    assert.ok(dev.access(XCSR, -1, false) & DL_XCSR_DONE,
      "core: DONE returns after resume and the remaining character time");
  } finally {
    if (previous === undefined) delete globalThis.EmulationControl;
    else globalThis.EmulationControl = previous;
  }
}

async function coreInputPacing() {
  const io = makeFakeIo();
  const machine = makeCoreMachine(io);
  const { ConsoleDL11 } = require(path.join(__dirname, "..", "src", "devices", "dl11.js"));
  const dev = new ConsoleDL11(machine, "console", { unit: 0, vector: 0o60 });

  dev.receive([0x41, 0x42]);
  assert.strictEqual(dev.rbuf, 0x41, "core: the first byte is delivered at once");
  assert.strictEqual(io.hostPending(), 0,
    "core: the feed is not an asynchronous host setTimeout");
  assert.strictEqual(io.deadlineCount(), 1,
    "core: the feed waits on the shared deadline queue");
  io.advance(DL_CHAR_TIME_MS / 2);
  dev.access(RBUF, -1, false); // guest takes the byte
  assert.strictEqual(dev.rbuf, 0x41,
    "core: the next byte waits for the receiver's character time");
  io.advance(DL_CHAR_TIME_MS);
  assert.strictEqual(dev.rbuf, 0x42,
    "core: the next byte arrives after one character time");
}

async function coreReceiveDeadline() {
  const io = makeFakeIo();
  const machine = makeCoreMachine(io);
  const { ConsoleDL11 } = require(path.join(__dirname, "..", "src", "devices", "dl11.js"));
  const dev = new ConsoleDL11(machine, "console", { unit: 0, vector: 0o60 });

  dev.access(RCSR, 0x40, false); // receive IE
  machine.cpu.interruptRequested = 0;
  dev.receive([0x41, 0x42]);
  assert.strictEqual(dev.access(RBUF, -1, false), 0x41,
    "core: the first byte arrives at once");
  dev.poll(true); // take the receive interrupt raised by the first byte
  machine.cpu.interruptRequested = 0;
  assert.strictEqual(io.hostPending(), 0,
    "core: the feed is not an asynchronous host setTimeout");
  assert.strictEqual(io.deadlineCount(), 1,
    "core: the next byte waits on the shared deadline queue");

  io.advanceClock(DL_INPUT_DELAY - 0.01);
  io.drain();
  assert.strictEqual(io.deadlineCount(), 1,
    "core: the feed deadline is not due just before the character time");

  io.advanceClock(0.02);
  io.drain();
  assert.strictEqual(dev.access(RBUF, -1, false), 0x42,
    "core: the queued byte lands when the deadline is drained");
  assert.strictEqual(machine.cpu.interruptRequested, 1,
    "core: RCSR DONE with IE raises the receive interrupt");
}

// ----------------------------------------------------------------------
// Transmitter holding register (shift register + holding register)
// ----------------------------------------------------------------------
function coreTransmitHolding() {
  const io = makeFakeIo();
  const machine = makeCoreMachine(io);
  const { ConsoleDL11 } = require(path.join(__dirname, "..", "src", "devices", "dl11.js"));
  const out = [];
  const dev = new ConsoleDL11(machine, "console", {
    unit: 0, vector: 0o60, onOutput: (ch) => out.push(ch),
  });

  dev.access(XBUF, 0x41); // 'A' goes out at once
  dev.access(XBUF, 0x42); // 'B' waits in the holding register
  dev.access(XBUF, 0x43); // 'C' replaces it: the last write wins
  assert.deepStrictEqual(out, [0x41],
    "core holding: only 'A' is on the line so far");
  assert.strictEqual(io.deadlineCount(), 1,
    "core holding: a write to the busy transmitter adds no deadline");

  io.advanceClock(DL_CHAR_TIME_MS + 0.01);
  io.drain();
  assert.deepStrictEqual(out, [0x41, 0x43],
    "core holding: 'C' follows 'A', the overwritten 'B' is never sent");
  assert.strictEqual(dev.access(XCSR, -1, false) & DL_XCSR_DONE, 0,
    "core holding: DONE stays clear while the held character is on the line");
  assert.strictEqual(io.deadlineCount(), 1,
    "core holding: one deadline at a time, not one per write");

  io.advanceClock(DL_CHAR_TIME_MS + 0.01);
  io.drain();
  assert.ok(dev.access(XCSR, -1, false) & DL_XCSR_DONE,
    "core holding: DONE only after both character times");
  assert.deepStrictEqual(out, [0x41, 0x43], "core holding: nothing else was sent");
}

function coreHoldingSuppressesTxInterrupt() {
  const io = makeFakeIo();
  const machine = makeCoreMachine(io);
  const { ConsoleDL11 } = require(path.join(__dirname, "..", "src", "devices", "dl11.js"));
  const dev = new ConsoleDL11(machine, "console", { unit: 0, vector: 0o60 });

  dev.access(XCSR, DL_XCSR_IE, false); // ready → immediate interrupt
  machine.cpu.interruptRequested = 0;

  dev.access(XBUF, 0x41);
  dev.access(XBUF, 0x42);
  io.advanceClock(DL_CHAR_TIME_MS + 0.01);
  io.drain();
  assert.strictEqual(machine.cpu.interruptRequested, 0,
    "core holding: no TX interrupt while the holding register feeds the line");

  io.advanceClock(DL_CHAR_TIME_MS + 0.01);
  io.drain();
  assert.strictEqual(machine.cpu.interruptRequested, 1,
    "core holding: the TX interrupt waits until the line is idle again");
}

function coreResetClearsHolding() {
  const io = makeFakeIo();
  const machine = makeCoreMachine(io);
  const { ConsoleDL11 } = require(path.join(__dirname, "..", "src", "devices", "dl11.js"));
  const out = [];
  const dev = new ConsoleDL11(machine, "console", {
    unit: 0, vector: 0o60, onOutput: (ch) => out.push(ch),
  });

  dev.access(XBUF, 0x41);
  dev.access(XBUF, 0x42);
  dev.reset();
  assert.strictEqual(io.deadlineCount(), 0,
    "core holding: reset drops the line deadline");
  assert.ok(dev.access(XCSR, -1, false) & DL_XCSR_DONE,
    "core holding: reset leaves the transmitter ready");

  io.advance(DL_CHAR_TIME_MS * 3);
  assert.deepStrictEqual(out, [0x41],
    "core holding: reset discards the held character");

  dev.access(XBUF, 0x44);
  assert.deepStrictEqual(out, [0x41, 0x44],
    "core holding: a fresh write after reset goes out at once");
}

function coreRestoreDropsHolding() {
  const io = makeFakeIo();
  const machine = makeCoreMachine(io);
  const { ConsoleDL11 } = require(path.join(__dirname, "..", "src", "devices", "dl11.js"));
  const out = [];
  const dev = new ConsoleDL11(machine, "console", {
    unit: 0, vector: 0o60, onOutput: (ch) => out.push(ch),
  });

  dev.access(XBUF, 0x41);
  dev.access(XBUF, 0x42);
  const state = dev.snapshot();
  assert.strictEqual(Object.prototype.hasOwnProperty.call(state, "xbufNext"), false,
    "core holding: the holding register is not part of the saved state");
  assert.strictEqual(Object.prototype.hasOwnProperty.call(state, "_xbufNext"), false,
    "core holding: the internal holding slot is not serialised either");

  dev.reset();
  dev.restore(state);
  io.advance(DL_CHAR_TIME_MS + 0.01);
  assert.deepStrictEqual(out, [0x41],
    "core holding: restore does not resurrect the held character");
  assert.ok(dev.access(XCSR, -1, false) & DL_XCSR_DONE,
    "core holding: DONE returns after the re-armed character time");
}

async function run() {
  coreTransmitTiming();
  console.log("OK  core:   XBUF write drops DONE for one 9600-baud character time");

  coreTransmitInterrupt();
  console.log("OK  core:   transmit interrupt follows the character time");

  coreTransmitDeadlineDrain();
  console.log("OK  core:   transmit interrupt is delivered by the deadline drain");

  coreResetAndRestore();
  console.log("OK  core:   reset cancels and restore re-arms the transmitter");

  corePauseFreezesTransmitter();
  console.log("OK  core:   pause freezes the transmitter, resume continues it");

  await coreInputPacing();
  console.log("OK  core:   input feed is paced at the character time");

  await coreReceiveDeadline();
  console.log("OK  core:   receive DONE is delivered by the feed deadline");

  coreTransmitHolding();
  console.log("OK  core:   a busy transmitter buffers the last write and keeps DONE clear");

  coreHoldingSuppressesTxInterrupt();
  console.log("OK  core:   the TX interrupt waits for the holding register to empty");

  coreResetClearsHolding();
  console.log("OK  core:   reset drops the held character");

  coreRestoreDropsHolding();
  console.log("OK  core:   restore does not resurrect the held character");

  console.log("dl11 transmit timing tests: all passed");
}

run().catch((err) => {
  console.error(err.stack || err.message);
  process.exit(1);
});
