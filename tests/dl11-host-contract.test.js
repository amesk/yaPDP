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
const fs = require("fs");
const vm = require("vm");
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
  const adapterEvents = [];
  const dev = new ConsoleDL11(clock.machine, "console", {
    unit: 0,
    onDrained: () => observations.push({
      rbuf: dev.rbuf,
      queued: dev.typeAhead.length,
      done: !!(dev.rcsr & 0x80),
    }),
    onQueueDrained: (unit) => adapterEvents.push({
      unit, rbuf: dev.rbuf, queued: dev.typeAhead.length,
      done: !!(dev.rcsr & 0x80),
    }),
  });

  dev.receive([0x41]);
  assert.deepStrictEqual(observations, [
    { rbuf: 0x41, queued: 0, done: true },
  ], "legacy onDrained fires synchronously after the last byte enters RBUF");
  assert.deepStrictEqual(adapterEvents, [
    { unit: 0, rbuf: 0x41, queued: 0, done: true },
  ], "adapter callback observes the same RBUF-acceptance boundary");
  assert.strictEqual(dev.access(RBUF, -1, false), 0x41,
    "the guest can read the byte only after the drain notification");
  assert.strictEqual(observations.length, 1,
    "reading RBUF does not emit a second legacy drain notification");
  assert.strictEqual(adapterEvents.length, 1,
    "reading RBUF does not emit a second adapter notification");

  const legacy = [];
  const tty = new ConsoleDL11(clock.machine, "tty1", {
    unit: 1,
    onDrained: () => legacy.push("legacy"),
    onQueueDrained: (unit) => adapterEvents.push({ unit }),
  });
  tty.receive([0x42]);
  assert.deepStrictEqual(legacy, [],
    "the legacy drain callback remains unit-0-only");
  assert.deepStrictEqual(adapterEvents[1], { unit: 1 },
    "adapter callback is available on unit 1");

  const tty2 = new ConsoleDL11(clock.machine, "tty2", {
    unit: 2,
    onDrained: () => legacy.push("legacy-2"),
    onQueueDrained: (unit) => adapterEvents.push({ unit }),
  });
  tty2.receive([0x43]);
  assert.deepStrictEqual(legacy, [],
    "the legacy callback is not widened to unit 2");
  assert.deepStrictEqual(adapterEvents[2], { unit: 2 },
    "adapter callback is available on unit 2");
}

function producerOwnedInputCancellation() {
  const clock = makeMachine();
  const dev = new ConsoleDL11(clock.machine, "console", { unit: 0 });
  const pasteOwner = {};
  const otherOwner = {};

  dev.receive([0x41, 0x42], pasteOwner);
  assert.strictEqual(dev.rbuf, 0x41,
    "the first Paste byte is accepted immediately into RBUF");
  dev.receive([0x43], otherOwner);
  assert.deepStrictEqual(dev.typeAhead, [0x42, 0x43],
    "pending bytes from distinct producers retain FIFO order");

  assert.strictEqual(dev.cancelReceive(pasteOwner), 1,
    "cancellation removes the Paste-owned byte still waiting in typeAhead");
  assert.deepStrictEqual(dev.typeAhead, [0x43],
    "cancellation preserves another producer's pending input");
  assert.strictEqual(dev.cancelReceive(pasteOwner), 0,
    "repeated cancellation is harmless");
  assert.strictEqual(dev.rbuf, 0x41,
    "a byte already accepted into RBUF is not retractable");

  // The remaining producer byte continues through the ordinary receiver path.
  assert.strictEqual(dev.access(RBUF, -1, false), 0x41);
  clock.advance(DL_CHAR_TIME_MS + 0.01);
  assert.strictEqual(dev.rbuf, 0x43,
    "unowned/other-owner input continues after the cancelled Paste byte");
  assert.deepStrictEqual(dev.typeAhead, []);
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


function inputQueueDrainedObserverFifoAndIsolation() {
  const source = fs.readFileSync(
    path.join(__dirname, "..", "src", "browser-machine.js"), "utf8");
  const start = source.indexOf("    function createInputQueueDrainedObserverRegistry(schedule) {");
  const end = source.indexOf("\n    var inputQueueDrainedObservers =", start);
  assert.ok(start >= 0 && end > start,
    "the production input queue-drained observer registry must remain discoverable");
  const registryFactory = vm.runInNewContext(
    "(" + source.slice(start, end).trim() + ")",
    { queueMicrotask: undefined, Promise },
    { filename: "src/browser-machine.js" });

  const scheduled = [];
  const registry = registryFactory((fn) => scheduled.push(fn));
  const events = [];
  const disposeFirst = registry.subscribe((unit) => {
    events.push("first:" + unit);
    throw new Error("observer failure must be isolated");
  }, 0);
  registry.subscribe((unit) => events.push("second:" + unit), 0);
  registry.subscribe((unit) => events.push("tty1:" + unit), 1);
  registry.subscribe((unit) => events.push("tty2:" + unit), 2);

  registry.publish(0);
  registry.publish(1);
  registry.publish(2);
  assert.strictEqual(scheduled.length, 1,
    "multiple drain events share one scheduled delivery task");
  scheduled.shift()();
  assert.deepStrictEqual(events, [
    "first:0", "second:0", "tty1:1", "tty2:2",
  ], "records retain FIFO order, unit filtering and exception isolation");

  events.length = 0;
  registry.publish(0);
  disposeFirst();
  disposeFirst();
  scheduled.shift()();
  assert.deepStrictEqual(events, ["second:0"],
    "disposing an observer prevents delivery of queued events and is idempotent");
  assert.throws(() => registry.subscribe(null, 0),
    (error) => error && error.name === "TypeError",
    "non-function observers are rejected");
}

function browserQueueDrainedBridgeWiring() {
  const source = fs.readFileSync(
    path.join(__dirname, "..", "src", "browser-machine.js"), "utf8");
  assert.ok(source.includes("onQueueDrained: function (drainedUnit) {"),
    "each DL11 receives the adapter-owned queue-drained callback");
  assert.ok(source.includes("inputQueueDrainedObservers.publish(drainedUnit);"),
    "device drain events are published with their unit identity");
  assert.ok(source.includes("dev.receive(bytes, owner);"),
    "the bridge preserves producer ownership when enqueueing bytes");
  assert.ok(source.includes("cancelInput: function (unit, owner)"),
    "the bridge exposes producer-scoped pending-input cancellation");
  assert.ok(source.includes("subscribeInputQueueDrained: function (fn, unit) {"),
    "the browser bridge exposes an independent subscription API");
  assert.ok(source.includes("if (!dev) throw new RangeError(\"serial unit is not configured\");"),
    "subscriptions reject serial units that are not configured");
  assert.ok(source.includes("window.onConsoleInputDrained();"),
    "the legacy PaperTape AUTO callback remains present");
}

function browserConsoleOutputRouting() {
  const source = fs.readFileSync(
    path.join(__dirname, "..", "src", "browser-machine.js"), "utf8");
  const start = source.indexOf("    function consoleOutput(unit, cfg, ch) {");
  const end = source.indexOf("\n    var cfg =", start);
  assert.ok(start >= 0 && end > start,
    "the production browser consoleOutput function must remain discoverable");

  function loadConsoleOutput(overrides) {
    const events = [];
    const sandbox = Object.assign({
      vt52Write: (unit, ch) => events.push("vt:" + unit + ":" + ch),
      g60ConsoleWrite: (ch) => events.push("paper:" + ch),
      outputHook: (ch) => events.push("hook:" + ch),
      outputObservers: {
        publish: (unit, ch) => events.push("queued:" + unit + ":" + ch),
      },
      NavActivity: {
        pulseConsole: (type) => events.push("console:" + type),
        pulseTerminal: (unit) => events.push("terminal:" + unit),
      },
    }, overrides || {});
    const fn = vm.runInNewContext(
      "(" + source.slice(start, end).trim() + ")",
      sandbox,
      { filename: "src/browser-machine.js" });
    return { fn, events };
  }

  {
    const h = loadConsoleOutput();
    h.fn(0, { consoleType: "vt52" }, 0x41);
    assert.deepStrictEqual(h.events, [
      "vt:0:65", "hook:65", "queued:0:65", "console:vt52",
    ], "video console output preserves the legacy hook lane and queues adapter observers");
  }
  {
    const h = loadConsoleOutput();
    h.fn(0, { consoleType: "model33" }, 0x42);
    assert.deepStrictEqual(h.events, [
      "paper:66", "hook:66", "queued:0:66", "console:model33",
    ], "Model 33 output preserves the legacy hook lane and queues adapter observers");
  }
  {
    const h = loadConsoleOutput();
    h.fn(1, { consoleType: "vt52" }, 0x43);
    assert.deepStrictEqual(h.events, [
      "vt:1:67", "queued:1:67", "terminal:1",
    ], "user terminal output reaches its own writer, queued observers and activity");
  }
  {
    const h = loadConsoleOutput();
    h.fn(2, { consoleType: "vt100" }, 0x45);
    assert.deepStrictEqual(h.events, [
      "vt:2:69", "queued:2:69", "terminal:2",
    ], "the second user terminal has an independent VT output route and observer stream");
  }
  {
    const h = loadConsoleOutput({
      vt52Write: () => { h.events.push("render"); throw new Error("render failed"); },
    });
    assert.doesNotThrow(() => h.fn(0, { consoleType: "vt52" }, 0x44));
    assert.deepStrictEqual(h.events, [
      "render", "hook:68", "queued:0:68", "console:vt52",
    ], "renderer failure is isolated from legacy hook, queued observers and activity");
  }
  {
    const h = loadConsoleOutput({
      outputHook: () => { throw new Error("legacy hook failed"); },
    });
    assert.doesNotThrow(() => h.fn(0, { consoleType: "vt52" }, 0x46));
    assert.deepStrictEqual(h.events, [
      "vt:0:70", "queued:0:70", "console:vt52",
    ], "legacy-hook failure is isolated from queued observers and activity");
  }
}

drainedMeansMovedIntoRbuf();
producerOwnedInputCancellation();
breakFlushAndReceiveInterrupt();
outputObserverOrderAndIsolation();
inputQueueDrainedObserverFifoAndIsolation();
browserQueueDrainedBridgeWiring();
outputEmissionPrecedesTransmitCompletion();
browserConsoleOutputRouting();

console.log("dl11 host contract tests: all passed");
