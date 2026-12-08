#!/usr/bin/env node
/**
 * DL11 serial line timing: 9600 baud on both stacks.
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
 * Both stacks are covered, because ?core=1 is the default and the legacy
 * stack in src/iopage.js is the rollback path.
 *
 * Run with:  node tests/dl11-tx-timing.test.js
 *
 * Exit code 0 = all tests passed, non-zero = failure.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const SOURCE_PATH = path.join(__dirname, "..", "src", "iopage.js");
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
const DL_RCSR_DONE = 0x80;

// ----------------------------------------------------------------------
// Fake host clock: timers fire only when the test moves the clock.
// ----------------------------------------------------------------------
function makeFakeIo() {
  let now = 1000;
  let nextId = 1;
  const timers = new Map();
  // The device now arms its line pacing on the shared deadline queue, so the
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
// Legacy stack: dl11() extracted from src/iopage.js, driven by a fake
// clock so the scheduled delays can be inspected exactly.
// ----------------------------------------------------------------------
function extractBlock(src, startMarker, tail) {
  const start = src.indexOf(startMarker);
  if (start === -1) throw new Error("marker not found: " + startMarker);
  const braceOpen = src.indexOf("{", start);
  let depth = 0;
  for (let i = braceOpen; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") {
      depth--;
      if (depth === 0) {
        if (tail) {
          const rest = src.slice(i + 1, i + 1 + tail.length);
          if (rest !== tail) throw new Error("expected tail after " + startMarker);
          return src.slice(start, i + 1 + tail.length);
        }
        return src.slice(start, i + 1);
      }
    }
  }
  throw new Error("unbalanced braces for: " + startMarker);
}

function loadLegacy({ emulationControl = null } = {}) {
  const src = fs.readFileSync(SOURCE_PATH, "utf8");
  const dl11 = extractBlock(src, "function dl11(vt52Unit, deviceVector)", "");
  const insertData = extractBlock(src, "function insertData", "");
  const nowMs = extractBlock(src, "function nowMs", "");
  const requestInterrupt = extractBlock(src, "function requestInterrupt", "");

  const sandbox = {};
  sandbox.CPU = { interruptRequested: 0, runState: 0, PSW: 0, registerVal: [0] };
  sandbox.STATE_WAIT = 3;
  sandbox.trap = function () { return -1; };
  sandbox.window = sandbox;
  sandbox.document = { getElementById: function () { return null; } };
  sandbox.Config = { get: function () { return null; } };
  sandbox.vt52Initialize = function () { return null; };
  sandbox.vt52Write = function () { return null; };
  sandbox.vt52Get = function () { return null; };
  sandbox.setInterval = setInterval;
  sandbox.clearInterval = clearInterval;
  if (emulationControl) sandbox.EmulationControl = emulationControl;

  // Fake clock shared by the host-timer fallback and the shared deadline
  // queue: the legacy device now arms its line pacing on the queue, so both
  // must read the same time source.
  let now = 1000;
  let nextId = 1;
  const tasks = new Map();
  const deadlines = createDeadlineQueue(() => now);
  sandbox.deadlineQueue = deadlines;
  sandbox.Date = { now: () => now };
  sandbox.setTimeout = function (fn, ms) {
    const id = nextId++;
    tasks.set(id, { id, fn, due: now + Math.max(0, ms || 0) });
    return id;
  };
  sandbox.clearTimeout = function (id) {
    tasks.delete(id);
  };
  const helper = {
    advance(ms) {
      now += ms;
      for (let guard = 0; guard < 100; guard++) {
        const ready = [...tasks.values()]
          .filter((t) => t.due <= now)
          .sort((a, b) => a.due - b.due);
        if (!ready.length) break;
        const t = ready[0];
        tasks.delete(t.id);
        t.fn();
      }
      deadlines.drain();
    },
    advanceClock(ms) { now += ms; },
    drain() { return deadlines.drain(); },
    pending: () => tasks.size + deadlines.size,
    hostPending: () => tasks.size,
    deadlineCount: () => deadlines.size,
    lastDelay() {
      const list = [...tasks.values()];
      if (!list.length) return null;
      const last = list.reduce((a, b) => (a.id > b.id ? a : b));
      return last.due - now;
    },
  };

  vm.createContext(sandbox);
  vm.runInContext(
    insertData + "\n" + nowMs + "\n" + requestInterrupt + "\n" + dl11 +
      "\n; this.dev = dl11(0, 0o60);",
    sandbox
  );
  // Drain the load-time setTimeout(0) that lazily creates the tty0 UI so
  // it cannot be mistaken for a pending line timer.
  helper.advance(0);
  return { sandbox, helper };
}

const readCSR = (dev) => dev.access(XCSR, -1, false);

function legacyTransmitTiming() {
  const { sandbox, helper } = loadLegacy();
  const dev = sandbox.dev;

  assert.ok(readCSR(dev) & DL_XCSR_DONE, "legacy: transmitter starts ready");
  dev.access(XBUF, 0x41, false);
  assert.strictEqual(readCSR(dev) & DL_XCSR_DONE, 0,
    "legacy: writing XBUF clears XCSR DONE");

  assert.strictEqual(helper.hostPending(), 0,
    "legacy: the completion is not an asynchronous host setTimeout");
  assert.strictEqual(helper.deadlineCount(), 1,
    "legacy: the completion waits on the shared deadline queue");

  helper.advanceClock(DL_CHAR_TIME_MS - 0.01);
  helper.drain();
  assert.strictEqual(readCSR(dev) & DL_XCSR_DONE, 0,
    "legacy: DONE stays clear just before the character time");
  helper.advanceClock(0.02);
  helper.drain();
  assert.ok(readCSR(dev) & DL_XCSR_DONE,
    "legacy: DONE returns exactly at the character-time deadline");
}

function legacyTransmitDeadlineDrain() {
  const { sandbox, helper } = loadLegacy();
  const dev = sandbox.dev;

  dev.access(XCSR, DL_XCSR_IE, false); // ready → immediate interrupt
  sandbox.CPU.interruptRequested = 0;

  dev.access(XBUF, 0x42, false);
  helper.advanceClock(DL_CHAR_TIME_MS + 0.01);
  assert.strictEqual(sandbox.CPU.interruptRequested, 0,
    "legacy: a mature deadline raises nothing until the CPU loop drains it");
  assert.strictEqual(helper.drain(), 1, "legacy: one deadline matures at the character time");
  assert.strictEqual(sandbox.CPU.interruptRequested, 1,
    "legacy: draining the deadline delivers the transmit interrupt");
}

function legacyTransmitInterrupt() {
  const { sandbox, helper } = loadLegacy();
  const dev = sandbox.dev;

  dev.access(XCSR, DL_XCSR_IE, false); // ready → immediate interrupt
  sandbox.CPU.interruptRequested = 0;

  dev.access(XBUF, 0x42, false);
  assert.strictEqual(sandbox.CPU.interruptRequested, 0,
    "legacy: no transmit interrupt while the character is still on the line");

  helper.advance(DL_CHAR_TIME_MS + 0.01);
  assert.strictEqual(sandbox.CPU.interruptRequested, 1,
    "legacy: transmit interrupt follows the character time");
  assert.strictEqual(dev.poll(false) & 1, 1, "legacy: transmit interrupt is pending");
  assert.strictEqual(dev.poll(true), 0o60 + 4, "legacy: transmit vector is 64");
}

function legacyResetAndRestore() {
  const { sandbox, helper } = loadLegacy();
  const dev = sandbox.dev;

  dev.access(XBUF, 0x43, false);
  const state = dev.snapshot();
  assert.strictEqual(state.xmitPending, true,
    "legacy: a mid-character state records that a transmission is in flight");

  dev.reset();
  assert.ok(readCSR(dev) & DL_XCSR_DONE, "legacy: reset leaves the transmitter ready");
  assert.strictEqual(helper.pending(), 0, "legacy: reset cancels the completion timer");

  dev.restore(state);
  assert.strictEqual(readCSR(dev) & DL_XCSR_DONE, 0,
    "legacy: restoring a mid-character state keeps DONE clear");
  assert.ok(helper.pending() >= 1, "legacy: restore re-arms the completion timer");
  helper.advance(DL_CHAR_TIME_MS + 0.01);
  assert.ok(readCSR(dev) & DL_XCSR_DONE,
    "legacy: DONE returns after the re-armed timer fires");
}

function legacyPauseFreezesTransmitter() {
  const handlers = {};
  const control = {
    isPaused: () => false,
    register(name, handler) {
      handlers[name] = handler;
      return () => { delete handlers[name]; };
    },
  };
  const { sandbox, helper } = loadLegacy({ emulationControl: control });
  const dev = sandbox.dev;
  const handler = handlers["dl11-legacy-0"];
  assert.ok(handler, "legacy: the device registers a pause handler");

  dev.access(XBUF, 0x44, false);
  handler.pause();
  assert.strictEqual(helper.pending(), 0, "legacy: pause cancels the completion timer");
  helper.advance(100);
  assert.strictEqual(readCSR(dev) & DL_XCSR_DONE, 0,
    "legacy: a paused character does not finish");

  handler.resume();
  assert.ok(helper.pending() >= 1, "legacy: resume re-arms the completion timer");
  helper.advance(DL_CHAR_TIME_MS + 0.01);
  assert.ok(readCSR(dev) & DL_XCSR_DONE,
    "legacy: DONE returns after resume and the remaining character time");
}

async function legacyInputPacing() {
  const { sandbox, helper } = loadLegacy();
  const dev = sandbox.dev;

  sandbox.window.__yapdpBridge.dlReceiveQueue(0, [0x41, 0x42]);
  assert.strictEqual(dev.access(RBUF, -1, false), 0x41,
    "legacy: the first byte is delivered at once");
  assert.strictEqual(helper.hostPending(), 0,
    "legacy: the feed is not an asynchronous host setTimeout");
  assert.strictEqual(helper.deadlineCount(), 1,
    "legacy: the feed waits on the shared deadline queue");
  helper.advance(DL_CHAR_TIME_MS / 2);
  assert.strictEqual(dev.access(RBUF, -1, false), 0x41,
    "legacy: the next byte waits for the receiver's character time");
  // The feed timer that keeps the receiver busy for a full character time
  // has not fired yet at half a character.
  helper.advance(DL_CHAR_TIME_MS);
  assert.strictEqual(dev.access(RBUF, -1, false), 0x42,
    "legacy: the next byte arrives after one character time");
}

async function legacyReceiveDeadline() {
  const { sandbox, helper } = loadLegacy();
  const dev = sandbox.dev;

  dev.access(RCSR, 0x40, false); // receive IE
  sandbox.CPU.interruptRequested = 0;
  sandbox.window.__yapdpBridge.dlReceiveQueue(0, [0x41, 0x42]);
  assert.strictEqual(dev.access(RBUF, -1, false), 0x41,
    "legacy: the first byte arrives at once");
  dev.poll(true); // take the receive interrupt raised by the first byte
  sandbox.CPU.interruptRequested = 0;
  assert.strictEqual(helper.hostPending(), 0,
    "legacy: the feed is not an asynchronous host setTimeout");
  assert.strictEqual(helper.deadlineCount(), 1,
    "legacy: the next byte waits on the shared deadline queue");

  helper.advanceClock(DL_INPUT_DELAY - 0.01);
  helper.drain();
  assert.strictEqual(helper.deadlineCount(), 1,
    "legacy: the feed deadline is not due just before the character time");

  helper.advanceClock(0.02);
  helper.drain();
  assert.strictEqual(dev.access(RBUF, -1, false), 0x42,
    "legacy: the queued byte lands when the deadline is drained");
  assert.strictEqual(sandbox.CPU.interruptRequested, 1,
    "legacy: RCSR DONE with IE raises the receive interrupt");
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

// ----------------------------------------------------------------------
// The same holding-register contract on the legacy iopage.js DL11.
// ----------------------------------------------------------------------
function legacyWithOutput() {
  const { sandbox, helper } = loadLegacy();
  const out = [];
  // The legacy XBUF path writes the console byte through this global.
  sandbox.g60ConsoleWrite = (ch) => out.push(ch);
  return { sandbox, helper, dev: sandbox.dev, out };
}

function legacyTransmitHolding() {
  const { helper, dev, out } = legacyWithOutput();

  dev.access(XBUF, 0x41);
  dev.access(XBUF, 0x42);
  dev.access(XBUF, 0x43);
  assert.deepStrictEqual(out, [0x41],
    "legacy holding: only 'A' is on the line so far");
  assert.strictEqual(helper.deadlineCount(), 1,
    "legacy holding: a write to the busy transmitter adds no deadline");

  helper.advanceClock(DL_CHAR_TIME_MS + 0.01);
  helper.drain();
  assert.deepStrictEqual(out, [0x41, 0x43],
    "legacy holding: 'C' follows 'A', the overwritten 'B' is never sent");
  assert.strictEqual(readCSR(dev) & DL_XCSR_DONE, 0,
    "legacy holding: DONE stays clear while the held character is on the line");
  assert.strictEqual(helper.deadlineCount(), 1,
    "legacy holding: one deadline at a time, not one per write");

  helper.advanceClock(DL_CHAR_TIME_MS + 0.01);
  helper.drain();
  assert.ok(readCSR(dev) & DL_XCSR_DONE,
    "legacy holding: DONE only after both character times");
  assert.deepStrictEqual(out, [0x41, 0x43], "legacy holding: nothing else was sent");
}

function legacyHoldingSuppressesTxInterrupt() {
  const { sandbox, helper } = loadLegacy();
  const dev = sandbox.dev;

  dev.access(XCSR, DL_XCSR_IE, false); // ready → immediate interrupt
  sandbox.CPU.interruptRequested = 0;

  dev.access(XBUF, 0x41);
  dev.access(XBUF, 0x42);
  helper.advanceClock(DL_CHAR_TIME_MS + 0.01);
  helper.drain();
  assert.strictEqual(sandbox.CPU.interruptRequested, 0,
    "legacy holding: no TX interrupt while the holding register feeds the line");

  helper.advanceClock(DL_CHAR_TIME_MS + 0.01);
  helper.drain();
  assert.strictEqual(sandbox.CPU.interruptRequested, 1,
    "legacy holding: the TX interrupt waits until the line is idle again");
}

function legacyResetClearsHolding() {
  const { helper, dev, out } = legacyWithOutput();

  dev.access(XBUF, 0x41);
  dev.access(XBUF, 0x42);
  dev.reset();
  assert.strictEqual(helper.deadlineCount(), 0,
    "legacy holding: reset drops the line deadline");
  assert.ok(readCSR(dev) & DL_XCSR_DONE,
    "legacy holding: reset leaves the transmitter ready");

  helper.advance(DL_CHAR_TIME_MS * 3);
  assert.deepStrictEqual(out, [0x41],
    "legacy holding: reset discards the held character");

  dev.access(XBUF, 0x44);
  assert.deepStrictEqual(out, [0x41, 0x44],
    "legacy holding: a fresh write after reset goes out at once");
}

function legacyRestoreDropsHolding() {
  const { helper, dev, out } = legacyWithOutput();

  dev.access(XBUF, 0x41);
  dev.access(XBUF, 0x42);
  const state = dev.snapshot();
  assert.strictEqual(Object.prototype.hasOwnProperty.call(state, "xbufNext"), false,
    "legacy holding: the holding register is not part of the saved state");

  dev.reset();
  dev.restore(state);
  helper.advance(DL_CHAR_TIME_MS + 0.01);
  assert.deepStrictEqual(out, [0x41],
    "legacy holding: restore does not resurrect the held character");
  assert.ok(readCSR(dev) & DL_XCSR_DONE,
    "legacy holding: DONE returns after the re-armed character time");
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

  legacyTransmitTiming();
  console.log("OK  legacy: XBUF write drops DONE for one 9600-baud character time");

  legacyTransmitInterrupt();
  console.log("OK  legacy: transmit interrupt follows the character time");

  legacyTransmitDeadlineDrain();
  console.log("OK  legacy: transmit interrupt is delivered by the deadline drain");

  legacyResetAndRestore();
  console.log("OK  legacy: reset cancels and restore re-arms the transmitter");

  legacyPauseFreezesTransmitter();
  console.log("OK  legacy: pause freezes the transmitter, resume continues it");

  await legacyInputPacing();
  console.log("OK  legacy: input feed is paced at the character time");

  await legacyReceiveDeadline();
  console.log("OK  legacy: receive DONE is delivered by the feed deadline");

  legacyTransmitHolding();
  console.log("OK  legacy: a busy transmitter buffers the last write and keeps DONE clear");

  legacyHoldingSuppressesTxInterrupt();
  console.log("OK  legacy: the TX interrupt waits for the holding register to empty");

  legacyResetClearsHolding();
  console.log("OK  legacy: reset drops the held character");

  legacyRestoreDropsHolding();
  console.log("OK  legacy: restore does not resurrect the held character");

  console.log("dl11 transmit timing tests: all passed");
}

run().catch((err) => {
  console.error(err.stack || err.message);
  process.exit(1);
});
