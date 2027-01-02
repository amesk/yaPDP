#!/usr/bin/env node
/**
 * CPU runtime driver wake-up policy characterization.
 * Exercise the production driver directly instead of extracting an obsolete
 * implementation block from pdp11.js.
 */
"use strict";
const assert = require("assert");
const { createCpuRuntimeDriver } = require("../src/core/cpu-runtime-driver.js");
function calculateWakeup(nextTimerDelay, omitProvider) {
    const scheduled = [];
    const driver = createCpuRuntimeDriver({
        cpu: { runState: 3, stepActive: 0, haltReason: null },
        states: { RUN: 0, RESET: 1, WAIT: 2, HALT: 3, STEP: 4 },
        isPaused: () => false,
        resetDelayController: { isDue: () => false, clear() {} },
        processPendingTimers() {}, processPendingCallbacks() {}, executeInstructions() {},
        ...(omitProvider ? {} : { nextTimerDelay }),
        schedule: (delay) => scheduled.push(delay), updateLights() {},
    });
    driver.runPass();
    assert.strictEqual(scheduled.length, 1, "one wake-up is scheduled per completed pass");
    return scheduled[0];
}
function fixedIdlePollWithoutDeadlineProvider() {
    assert.strictEqual(calculateWakeup(undefined, true), 4);
    for (const [fn, label] of [
        [() => undefined, "undefined"], [() => null, "null"], [() => "1", "numeric string"],
        [() => NaN, "NaN"], [() => Infinity, "infinity"], [() => -1, "negative"],
        [() => 4, "equal"], [() => 8, "later"],
    ]) assert.strictEqual(calculateWakeup(fn), 4, label + " deadline keeps fixed poll");
    console.log("PASS CPU idle wake-up: fixed 4 ms fallback");
}
function nearerDeviceDeadline() {
    for (const value of [0, 0.25, 2, 3.999])
        assert.strictEqual(calculateWakeup(() => value), value,
            "nearer nonnegative deadline is preserved: " + value);
    console.log("PASS CPU idle wake-up: nearest nonnegative device deadline");
}
fixedIdlePollWithoutDeadlineProvider();
nearerDeviceDeadline();
console.log("\nAll CPU idle wake-up tests passed.\n");
