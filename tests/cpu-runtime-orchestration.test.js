#!/usr/bin/env node
/**
 * CPU runtime orchestration characterization through the production wrapper
 * and the real CPU Runtime Driver.
 */
"use strict";
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { createCpuRuntimeDriver } = require("../src/core/cpu-runtime-driver.js");
const ROOT = path.join(__dirname, "..");
const source = fs.readFileSync(path.join(ROOT, "src", "pdp11.js"), "utf8");
function extractProcessor() {
    const start = source.indexOf("function pdp11Processor() {");
    const end = source.indexOf("\n\n\nvar panel =", start);
    assert.ok(start >= 0 && end > start, "production CPU processor has a stable boundary");
    return "var pdp11CpuRuntimeDriver = null;\n" + source.slice(start, end);
}
function createHarness(runState, paused, resetDue) {
    const events = [], cpu = { runState, haltReason: null, stepActive: 0 };
    const sandbox = {
        CPU: cpu, window: { yapdpCore: { createCpuRuntimeDriver } },
        STATE_RESET: 1, STATE_WAIT: 2, STATE_HALT: 3, STATE_STEP: 4, STATE_RUN: 0,
        EmulationControl: { isPaused: () => !!paused },
        resetDelayController: {
            isDue() { events.push("resetDue"); return !!resetDue; },
            clear() { events.push("resetClear"); },
        },
        iopage: {
            processPendingTimers() { events.push("deviceDeadlines"); },
            processPendingCallbacks() { events.push("asyncCallbacks"); },
            nextTimerDelay() { events.push("nextDeadline"); return 1.5; },
        },
        executePdp11Instructions() { events.push("executeInstructions"); },
        schedulePdp11Processor(delay) { events.push("schedule:" + delay); },
        updateLights() { events.push("updateLights"); },
    };
    vm.createContext(sandbox);
    vm.runInContext(extractProcessor() + "\nthis.runProcessor = pdp11Processor;", sandbox);
    return { events, cpu, run: () => sandbox.runProcessor() };
}
function waitingGuestDispatchesDeadlinesBeforeAsyncCompletions() {
    const h = createHarness(2, false); h.run();
    assert.deepStrictEqual(h.events, ["deviceDeadlines", "asyncCallbacks",
        "nextDeadline", "schedule:1.5", "updateLights"]);
    assert.strictEqual(h.cpu.runState, 2);
    console.log("PASS CPU orchestration: WAIT dispatch order");
}
function haltedGuestDoesNotDispatchAsyncGuestCallbacks() {
    const h = createHarness(3, false); h.run();
    assert.deepStrictEqual(h.events, ["deviceDeadlines", "nextDeadline",
        "schedule:1.5", "updateLights"]);
    assert.strictEqual(h.cpu.runState, 3);
    console.log("PASS CPU orchestration: HALT callback isolation");
}
function resettingGuestChecksCompletionWithoutDispatchingGuestCallbacks() {
    const h = createHarness(1, false, false); h.run();
    assert.deepStrictEqual(h.events, ["resetDue", "deviceDeadlines",
        "nextDeadline", "schedule:1.5", "updateLights"]);
    assert.strictEqual(h.cpu.runState, 1);
    const due = createHarness(1, false, true); due.run();
    assert.deepStrictEqual(due.events, ["resetDue", "resetClear", "deviceDeadlines",
        "asyncCallbacks", "executeInstructions", "nextDeadline", "schedule:1.5", "updateLights"]);
    assert.strictEqual(due.cpu.runState, 0);
    console.log("PASS CPU orchestration: RESET safe-point ordering");
}
function hostPauseStopsBeforeMachineOrPresentationWork() {
    const h = createHarness(2, true); h.run();
    assert.deepStrictEqual(h.events, []);
    assert.strictEqual(h.cpu.stepActive, 0);
    console.log("PASS CPU orchestration: host-pause early return");
}
waitingGuestDispatchesDeadlinesBeforeAsyncCompletions();
haltedGuestDoesNotDispatchAsyncGuestCallbacks();
resettingGuestChecksCompletionWithoutDispatchingGuestCallbacks();
hostPauseStopsBeforeMachineOrPresentationWork();
console.log("\nAll CPU runtime orchestration tests passed.\n");
