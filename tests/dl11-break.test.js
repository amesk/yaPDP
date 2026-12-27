#!/usr/bin/env node
/**
 * DL11 BREAK signal timing characterization.
 *
 * These tests capture the existing host-timer semantics before moving BREAK
 * onto the machine deadline queue:
 *   - BREAK is visible immediately and clears after 150 ms;
 *   - each breakSignal() call currently owns an independent clear timer;
 *   - host pause does not freeze the BREAK duration.
 *
 * Run with: node tests/dl11-break.test.js
 */
"use strict";

const path = require("path");
const assert = require("assert");
const { ConsoleDL11 } = require(
  path.join(__dirname, "..", "src", "devices", "dl11.js"));

const RCSR = 0o0;
const DL_RCSR_BREAK = 0x20;

function makeClock() {
  let now = 1000;
  let nextId = 1;
  const timers = new Map();

  function setTimer(fn, ms) {
    const id = nextId++;
    timers.set(id, { fn, due: now + Math.max(0, ms || 0) });
    return id;
  }

  function clearTimer(id) {
    timers.delete(id);
  }

  function advance(ms) {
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
  }

  return {
    io: {
      now: () => now,
      setTimer,
      clearTimer,
    },
    advance,
    pending: () => timers.size,
  };
}

function makeDevice(clock) {
  const machine = {
    io: clock.io,
    host: { cpu: { interruptRequested: 0, runState: 0 } },
  };
  return new ConsoleDL11(machine, "console", { unit: 0, vector: 0o60 });
}

function breakClearsAfter150ms() {
  const clock = makeClock();
  const dev = makeDevice(clock);

  dev.breakSignal();
  assert.ok(dev.access(RCSR, -1, false) & DL_RCSR_BREAK,
    "BREAK is visible immediately");
  assert.strictEqual(clock.pending(), 1,
    "BREAK schedules one host timer");

  clock.advance(149);
  assert.ok(dev.access(RCSR, -1, false) & DL_RCSR_BREAK,
    "BREAK remains set before 150 ms");

  clock.advance(1);
  assert.strictEqual(dev.access(RCSR, -1, false) & DL_RCSR_BREAK, 0,
    "BREAK clears at 150 ms");
  assert.strictEqual(clock.pending(), 0,
    "the clear timer is consumed");
}

function repeatedBreakUsesIndependentTimers() {
  const clock = makeClock();
  const dev = makeDevice(clock);

  dev.breakSignal();
  clock.advance(100);
  dev.breakSignal();
  assert.strictEqual(clock.pending(), 2,
    "each BREAK call currently schedules its own clear timer");

  clock.advance(50);
  assert.strictEqual(dev.access(RCSR, -1, false) & DL_RCSR_BREAK, 0,
    "the first timer clears BREAK 50 ms after the second signal");
  assert.strictEqual(clock.pending(), 1,
    "the second timer remains pending even though BREAK is already clear");

  clock.advance(100);
  assert.strictEqual(clock.pending(), 0,
    "the second timer expires at 150 ms after the second signal");
}

function breakTimerContinuesWhilePaused() {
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
    const clock = makeClock();
    const dev = makeDevice(clock);
    const handler = handlers["dl11:console"];
    assert.ok(handler, "the DL11 pause handler is registered");

    dev.breakSignal();
    handler.pause();
    clock.advance(150);

    assert.strictEqual(dev.access(RCSR, -1, false) & DL_RCSR_BREAK, 0,
      "the existing BREAK timer continues during host pause");
    assert.strictEqual(clock.pending(), 0,
      "the BREAK timer expires while paused");
  } finally {
    if (previous === undefined) delete globalThis.EmulationControl;
    else globalThis.EmulationControl = previous;
  }
}

breakClearsAfter150ms();
repeatedBreakUsesIndependentTimers();
breakTimerContinuesWhilePaused();

console.log("dl11 BREAK timing tests: all passed");
