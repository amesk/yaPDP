#!/usr/bin/env node
/**
 * CPU host-wakeup lifecycle characterization.
 *
 * Execute the production schedule/cancel functions with deterministic host
 * timer stubs. This pins the single-pending-wakeup contract before the
 * scheduling lifecycle is extracted from pdp11.js.
 */
"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { createHostScheduler } = require("../src/core/host-scheduler.js");

const ROOT = path.join(__dirname, "..");
const source = fs.readFileSync(path.join(ROOT, "src", "pdp11.js"), "utf8");

function extractFunction(name, nextName) {
    const start = source.indexOf("function " + name + "(");
    const end = source.indexOf("\nfunction " + nextName + "(", start);
    assert.ok(start >= 0 && end > start,
        name + " production function is present and has an extraction boundary");
    return source.slice(start, end);
}

function createHarness() {
    let nextId = 1;
    const timers = new Map();
    const cleared = [];
    let paused = false;
    let processorCalls = 0;
    let onProcessor = null;

    const sandbox = {
        // The production wrappers delegate to the real host scheduler module.
        pdp11HostScheduler: null,
        setTimeout(callback, delay) {
            const handle = { id: nextId++, callback, delay };
            timers.set(handle.id, handle);
            return handle;
        },
        clearTimeout(handle) {
            if (handle && timers.delete(handle.id)) cleared.push(handle.id);
        },
        EmulationControl: { isPaused: () => paused },
        pdp11Processor() {
            processorCalls++;
            if (onProcessor) onProcessor();
        },
    };

    sandbox.pdp11HostScheduler = createHostScheduler({
        setTimeout: sandbox.setTimeout,
        clearTimeout: sandbox.clearTimeout,
        isPaused: () => paused,
        onWake: () => sandbox.pdp11Processor(),
    });

    vm.runInNewContext(
        extractFunction("schedulePdp11Processor", "cancelPdp11Processor") +
        extractFunction("cancelPdp11Processor", "pdp11Processor") +
        "\nthis.schedulePdp11Processor = schedulePdp11Processor;" +
        "\nthis.cancelPdp11Processor = cancelPdp11Processor;",
        sandbox
    );

    return {
        schedule: (delay) => sandbox.schedulePdp11Processor(delay),
        cancel: () => sandbox.cancelPdp11Processor(),
        timers,
        cleared,
        setPaused(value) { paused = value; },
        get processorCalls() { return processorCalls; },
        onProcessor(callback) { onProcessor = callback; },
    };
}

function singleOutstandingWakeup() {
    const h = createHarness();

    h.schedule(4);
    h.schedule(2);
    assert.strictEqual(h.timers.size, 1,
        "repeated scheduling does not create a second pending host wake-up");
    assert.strictEqual([...h.timers.values()][0].delay, 4,
        "a duplicate request does not replace the already armed deadline");

    h.cancel();
    assert.strictEqual(h.timers.size, 0, "cancel removes the pending wake-up");
    assert.strictEqual(h.cleared.length, 1, "the host timer is cancelled exactly once");

    h.schedule(1);
    assert.strictEqual(h.timers.size, 1,
        "a new wake-up can be scheduled after cancellation");

    console.log("PASS CPU scheduler: one outstanding host wake-up and cancellation");
}

function pauseGuard() {
    const h = createHarness();
    h.setPaused(true);
    h.schedule(0);
    assert.strictEqual(h.timers.size, 0,
        "the host scheduler refuses to arm a wake-up while emulation is paused");

    h.setPaused(false);
    h.schedule(0);
    assert.strictEqual(h.timers.size, 1,
        "the host scheduler can arm a wake-up after resume");

    console.log("PASS CPU scheduler: host pause guard");
}

function callbackLifecycle() {
    const h = createHarness();
    h.schedule(7);
    const first = [...h.timers.values()][0];

    // The timer is detached before pdp11Processor() runs. A processor pass
    // may therefore schedule the next slice without being blocked as a
    // duplicate of the callback that is currently executing.
    h.onProcessor(() => h.schedule(3));
    h.timers.delete(first.id);
    first.callback();

    assert.strictEqual(h.processorCalls, 1,
        "the host timer dispatches exactly one processor pass");
    assert.strictEqual(h.timers.size, 1,
        "the processor can arm its next wake-up from inside the callback");
    assert.strictEqual([...h.timers.values()][0].delay, 3,
        "the next wake-up uses the newly requested delay");

    console.log("PASS CPU scheduler: callback clears the old handle before dispatch");
}

singleOutstandingWakeup();
pauseGuard();
callbackLifecycle();
console.log("\nAll CPU scheduler wake-up tests passed.");
