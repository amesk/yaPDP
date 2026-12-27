#!/usr/bin/env node
/**
 * CPU runtime orchestration characterization.
 *
 * Execute the production processor with a deterministic WAIT/HALT host. This
 * pins device-deadline, asynchronous-completion, wake-up and presentation
 * ordering before the orchestration is extracted from pdp11.js.
 */
"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.join(__dirname, "..");
const source = fs.readFileSync(path.join(ROOT, "src", "pdp11.js"), "utf8");

function extractProcessor() {
    const start = source.indexOf("function pdp11Processor() {");
    const endMarker = "\n\n\nvar panel =";
    const end = source.indexOf(endMarker, start);
    assert.ok(start >= 0 && end > start,
        "the production CPU processor has a stable extraction boundary");
    return source.slice(start, end);
}

function createHarness(runState, paused, resetDue) {
    const events = [];
    const cpu = {
        runState,
        haltReason: null,
        stepActive: 0,
    };
    const sandbox = {
        CPU: cpu,
        STATE_RESET: 1,
        STATE_WAIT: 2,
        STATE_HALT: 3,
        STATE_STEP: 4,
        STATE_RUN: 0,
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
        schedulePdp11Processor(delay) {
            events.push("schedule:" + delay);
        },
        updateLights() { events.push("updateLights"); },
    };

    vm.createContext(sandbox);
    vm.runInContext(extractProcessor() +
        "\nthis.runProcessor = pdp11Processor;", sandbox, {
            filename: "src/pdp11.js",
        });

    return { events, cpu, run: () => sandbox.runProcessor() };
}

function waitingGuestDispatchesDeadlinesBeforeAsyncCompletions() {
    const h = createHarness(2, false);
    h.run();

    assert.deepStrictEqual(h.events, [
        "deviceDeadlines",
        "asyncCallbacks",
        "nextDeadline",
        "schedule:1.5",
        "updateLights",
    ], "WAIT pass preserves machine-event, callback, wake-up and presentation order");
    assert.strictEqual(h.cpu.runState, 2,
        "a WAIT pass remains in guest WAIT unless a machine callback wakes it");
    console.log("PASS CPU orchestration: WAIT dispatch order");
}

function haltedGuestDoesNotDispatchAsyncGuestCallbacks() {
    const h = createHarness(3, false);
    h.run();

    assert.deepStrictEqual(h.events, [
        "deviceDeadlines",
        "nextDeadline",
        "schedule:1.5",
        "updateLights",
    ], "HALT services device deadlines without checking RESET or dispatching guest callbacks");
    assert.strictEqual(h.cpu.runState, 3,
        "a HALT pass does not change the guest run state");
    console.log("PASS CPU orchestration: HALT callback isolation");
}


function resettingGuestChecksCompletionWithoutDispatchingGuestCallbacks() {
    const h = createHarness(1, false, false);
    h.run();

    assert.deepStrictEqual(h.events, [
        "resetDue",
        "deviceDeadlines",
        "nextDeadline",
        "schedule:1.5",
        "updateLights",
    ], "RESET checks its delay at the safe point but does not dispatch guest callbacks");
    assert.strictEqual(h.cpu.runState, 1,
        "an incomplete RESET interval keeps the guest in RESET");
    console.log("PASS CPU orchestration: RESET safe-point ordering");
}

function hostPauseStopsBeforeMachineOrPresentationWork() {
    const h = createHarness(2, true);
    h.run();

    assert.deepStrictEqual(h.events, [],
        "host pause returns before deadlines, callbacks, scheduling or lamp updates");
    assert.strictEqual(h.cpu.stepActive, 0,
        "a paused host does not arm a guest STEP pass");
    console.log("PASS CPU orchestration: host-pause early return");
}

waitingGuestDispatchesDeadlinesBeforeAsyncCompletions();
haltedGuestDoesNotDispatchAsyncGuestCallbacks();
resettingGuestChecksCompletionWithoutDispatchingGuestCallbacks();
hostPauseStopsBeforeMachineOrPresentationWork();
console.log("\nAll CPU runtime orchestration tests passed.");
