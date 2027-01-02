#!/usr/bin/env node
/**
 * DL11 BREAK signal timing.
 *
 * The operator BREAK is represented as a 150 ms line-open interval. A repeated
 * BREAK restarts that interval; host pause freezes its remaining guest time.
 * The interval is delivered by the shared machine deadline queue.
 *
 * Run with: node tests/dl11-break.test.js
 */
"use strict";

const path = require("path");
const assert = require("assert");
const { createDeadlineQueue } = require(
  path.join(__dirname, "..", "src", "core", "deadline-queue.js"));
const { ConsoleDL11 } = require(
  path.join(__dirname, "..", "src", "devices", "dl11.js"));

const RCSR = 0o0;
const DL_RCSR_BREAK = 0x20;
const BREAK_MS = 150;

function makeIo() {
  let now = 1000;
  let nextId = 1;
  const timers = new Map();
  const deadlines = createDeadlineQueue(() => now);
  return {
    io: {
      now: () => now,
      deadlines,
      setTimer(fn, ms) {
        const id = nextId++;
        timers.set(id, { fn, due: now + Math.max(0, ms || 0) });
        return id;
      },
      clearTimer(id) { timers.delete(id); },
    },
    advanceClock(ms) { now += ms; },
    drain() { return deadlines.drain(); },
    advance(ms) {
      now += ms;
      for (let guard = 0; guard < 100; guard++) {
        const ready = [...timers.entries()]
          .filter(([, timer]) => timer.due <= now)
          .sort((a, b) => a[1].due - b[1].due);
        if (!ready.length) break;
        const [id, timer] = ready[0];
        timers.delete(id);
        timer.fn();
      }
      deadlines.drain();
    },
    hostPending: () => timers.size,
    deadlineCount: () => deadlines.size,
  };
}

function makeDevice(clock) {
  const machine = {
    io: clock.io,
    host: { cpu: { interruptRequested: 0, runState: 0 } },
  };
  return new ConsoleDL11(machine, "console", { unit: 0, vector: 0o60 });
}

function breakUsesSharedDeadline() {
  const clock = makeIo();
  const dev = makeDevice(clock);
  dev.breakSignal();
  assert.ok(dev.access(RCSR, -1, false) & DL_RCSR_BREAK,
    "BREAK is visible immediately");
  assert.strictEqual(clock.hostPending(), 0,
    "BREAK does not create a host timer");
  assert.strictEqual(clock.deadlineCount(), 1,
    "BREAK uses one shared machine deadline");

  clock.advanceClock(BREAK_MS - 1);
  clock.drain();
  assert.ok(dev.access(RCSR, -1, false) & DL_RCSR_BREAK,
    "BREAK remains set just before its deadline");

  clock.advanceClock(1);
  assert.strictEqual(clock.drain(), 1,
    "the shared queue delivers the BREAK clear");
  assert.strictEqual(dev.access(RCSR, -1, false) & DL_RCSR_BREAK, 0,
    "BREAK clears at 150 ms");
}

function repeatedBreakRestartsInterval() {
  const clock = makeIo();
  const dev = makeDevice(clock);
  dev.breakSignal();
  clock.advanceClock(100);
  dev.breakSignal();

  assert.strictEqual(clock.deadlineCount(), 1,
    "a repeated BREAK replaces, rather than duplicates, its deadline");
  clock.advanceClock(100);
  clock.drain();
  assert.ok(dev.access(RCSR, -1, false) & DL_RCSR_BREAK,
    "the first signal's old deadline cannot clear the repeated BREAK");

  clock.advanceClock(49);
  clock.drain();
  assert.ok(dev.access(RCSR, -1, false) & DL_RCSR_BREAK,
    "BREAK remains set 149 ms after the repeated signal");

  clock.advanceClock(1);
  clock.drain();
  assert.strictEqual(dev.access(RCSR, -1, false) & DL_RCSR_BREAK, 0,
    "BREAK clears 150 ms after the most recent signal");
}

function breakIntervalFreezesWhilePaused() {
  const previous = globalThis.EmulationControl;
  const handlers = {};
  globalThis.EmulationControl = {
    isPaused: () => false,
    register(name, handler) {
      handlers[name] = handler;
      return () => { delete handlers[name]; };
    },
  };

  try {
    const clock = makeIo();
    const dev = makeDevice(clock);
    const handler = handlers["dl11:console"];
    assert.ok(handler, "the DL11 pause handler is registered");

    dev.breakSignal();
    clock.advanceClock(50);
    handler.pause();
    assert.strictEqual(clock.deadlineCount(), 0,
      "pause removes the live BREAK deadline");

    clock.advanceClock(500);
    clock.drain();
    assert.ok(dev.access(RCSR, -1, false) & DL_RCSR_BREAK,
      "BREAK remains asserted while host time advances during pause");

    handler.resume();
    assert.strictEqual(clock.deadlineCount(), 1,
      "resume re-arms the remaining BREAK interval");
    clock.advanceClock(99);
    clock.drain();
    assert.ok(dev.access(RCSR, -1, false) & DL_RCSR_BREAK,
      "the remaining interval has not yet elapsed");
    clock.advanceClock(1);
    clock.drain();
    assert.strictEqual(dev.access(RCSR, -1, false) & DL_RCSR_BREAK, 0,
      "BREAK clears after its remaining 100 ms of guest time");
  } finally {
    if (previous === undefined) delete globalThis.EmulationControl;
    else globalThis.EmulationControl = previous;
  }
}

function resetCancelsBreak() {
  const clock = makeIo();
  const dev = makeDevice(clock);
  dev.breakSignal();
  dev.reset();
  assert.strictEqual(dev.access(RCSR, -1, false) & DL_RCSR_BREAK, 0,
    "reset clears the BREAK condition");
  assert.strictEqual(clock.deadlineCount(), 0,
    "reset cancels the BREAK deadline");
  clock.advance(BREAK_MS * 2);
  clock.drain();
  assert.strictEqual(dev.access(RCSR, -1, false) & DL_RCSR_BREAK, 0,
    "a stale deadline cannot affect the reset device");
}

breakUsesSharedDeadline();
repeatedBreakRestartsInterval();
breakIntervalFreezesWhilePaused();
resetCancelsBreak();

console.log("dl11 BREAK timing tests: all passed");
