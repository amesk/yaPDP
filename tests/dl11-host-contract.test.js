#!/usr/bin/env node
/**
 * DL11 host-observation characterization.
 *
 * Pins the existing callback boundaries before introducing a browser-side
 * Console Adapter. These tests deliberately assert current behavior; they do
 * not prescribe new scheduling or acknowledgement semantics.
 *
 * Run with: node tests/dl11-host-contract.test.js
 */
"use strict";

const path = require("path");
const assert = require("assert");
const { createDeadlineQueue } = require(
  path.join(__dirname, "..", "src", "core", "deadline-queue.js"));
const { ConsoleDL11 } = require(
  path.join(__dirname, "..", "src", "devices", "dl11.js"));

const RCSR = 0o0;
const RBUF = 0o2;
const XCSR = 0o4;
const XBUF = 0o6;
const DL_RCSR_IE = 0x40;
const DL_RCSR_BREAK = 0x20;
const DL_XCSR_DONE = 0x80;
const DL_CHAR_TIME_MS = (10 / 9600) * 1000;

function makeMachine() {
  let now = 1000;
  const deadlines = createDeadlineQueue(() => now);
  const cpu = { interruptRequested: 0, runState: 0 };
  return {
    machine: { io: { now: () => now, deadlines }, host: { cpu }, cpu },
    advance(ms) {
      now += ms;
      return deadlines.drain();
    },
    pending: () => deadlines.size,
  };
}

function drainedMeansMovedIntoRbuf() {
  const clock = makeMachine();
  const observations = [];
  const dev = new ConsoleDL11(clock.machine, "console", {
    unit: 0,
    onDrained: () => observations.push({
      rbuf: dev.rbuf,
      queued: dev.typeAhead.length,
      done: !!(dev.rcsr & 0x80),
    }),
  });

  dev.receive([0x41]);
  assert.deepStrictEqual(observations, [
    { rbuf: 0x41, queued: 0, done: true },
  ], "onDrained fires synchronously after the last byte enters RBUF");
  assert.strictEqual(dev.access(RBUF, -1, false), 0x41,
    "the guest can read the byte only after the drain notification");
  assert.strictEqual(observations.length, 1,
    "reading RBUF does not emit a second drain notification");

  const other = [];
  const tty = new ConsoleDL11(clock.machine, "tty1", {
    unit: 1,
    onDrained: () => other.push("drained"),
  });
  tty.receive([0x42]);
  assert.deepStrictEqual(other, [],
    "the legacy drain callback is unit-0-only");
}

function breakFlushAndReceiveInterrupt() {
  const clock = makeMachine();
  let flushes = 0;
  const dev = new ConsoleDL11(clock.machine, "console", {
    unit: 0,
    onFlush: () => { flushes++; },
  });

  dev.access(RCSR, DL_RCSR_IE, false);
  clock.machine.cpu.interruptRequested = 0;
  dev.breakSignal();

  assert.ok(dev.access(RCSR, -1, false) & DL_RCSR_BREAK,
    "BREAK status is asserted immediately");
  assert.strictEqual(flushes, 1,
    "operator BREAK invokes the host flush callback synchronously");
  assert.strictEqual(clock.machine.cpu.interruptRequested, 1,
    "BREAK requests a receive interrupt when RCSR IE is enabled");
  assert.strictEqual(dev.poll(false) & 1, 1,
    "the receive interrupt is pending in the DL11 interrupt mask");

  dev.reset();
  assert.strictEqual(dev.access(RCSR, -1, false) & DL_RCSR_BREAK, 0,
    "reset clears BREAK status");
  assert.strictEqual(clock.pending(), 0,
    "reset cancels the BREAK deadline");
}

function outputObserverOrderAndIsolation() {
  const clock = makeMachine();
  const events = [];
  const dev = new ConsoleDL11(clock.machine, "console", {
    unit: 0,
    onOutput: (ch) => {
      events.push("onOutput:" + ch);
      throw new Error("observer failure must be isolated");
    },
  });

  dev.installOutputHook((ch) => {
    events.push("first:" + ch);
    throw new Error("first hook failure must be isolated");
  });
  dev.installOutputHook((ch) => events.push("second:" + ch));

  dev.access(XBUF, 0x41, false);
  assert.deepStrictEqual(events, [
    "onOutput:65",
    "first:65",
    "second:65",
  ], "onOutput runs before hooks; hooks retain installation order");
  assert.strictEqual(dev.access(XCSR, -1, false) & DL_XCSR_DONE, 0,
    "the observer exceptions do not abort the transmitter");

  clock.advance(DL_CHAR_TIME_MS + 0.01);
  dev.clearOutputHook();
  events.length = 0;
  dev.access(XBUF, 0x42, false);
  assert.deepStrictEqual(events, ["onOutput:66"],
    "clearOutputHook removes the complete installed chain");
}

function outputEmissionPrecedesTransmitCompletion() {
  const clock = makeMachine();
  const emitted = [];
  const dev = new ConsoleDL11(clock.machine, "console", {
    unit: 0,
    onOutput: (ch) => emitted.push(ch),
  });

  dev.access(XBUF, 0x43, false);
  assert.deepStrictEqual(emitted, [0x43],
    "printable output is observed synchronously on XBUF write");
  assert.strictEqual(dev.access(XCSR, -1, false) & DL_XCSR_DONE, 0,
    "XCSR DONE remains clear while the character is on the line");
  assert.strictEqual(clock.pending(), 1,
    "transmitter completion is scheduled independently of output emission");

  clock.advance(DL_CHAR_TIME_MS + 0.01);
  assert.ok(dev.access(XCSR, -1, false) & DL_XCSR_DONE,
    "XCSR DONE appears only after the character-time deadline");
  assert.deepStrictEqual(emitted, [0x43],
    "transmitter completion does not emit the same byte again");
}

drainedMeansMovedIntoRbuf();
breakFlushAndReceiveInterrupt();
outputObserverOrderAndIsolation();
outputEmissionPrecedesTransmitCompletion();

console.log("dl11 host contract tests: all passed");
