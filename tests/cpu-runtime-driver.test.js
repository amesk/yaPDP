#!/usr/bin/env node
/**
 * CPU runtime-driver orchestration tests.
 *
 * These tests pin the host-neutral pass contract independently of the PDP-11
 * instruction decoder.
 */
"use strict";

const assert = require("assert");
const { createCpuRuntimeDriver } = require("../src/core/cpu-runtime-driver.js");

function harness(state, options) {
    options = options || {};
    const events = [];
    const cpu = {
        runState: state,
        stepActive: 0,
        haltReason: options.haltReason || null
    };
    const resetDelayController = {
        isDue: () => !!options.resetDue,
        clear: () => events.push("reset-clear")
    };
    const driver = createCpuRuntimeDriver({
        cpu,
        states: { RUN: 0, RESET: 1, WAIT: 2, HALT: 3, STEP: 4 },
        isPaused: () => !!options.paused,
        resetDelayController,
        processPendingTimers: () => events.push("timers"),
        processPendingCallbacks: () => {
            events.push("callbacks");
            if (options.wakeWait) cpu.runState = 0;
        },
        executeInstructions: () => events.push("instructions"),
        nextTimerDelay: () => options.nextDelay === undefined ? 4 : options.nextDelay,
        schedule: (delay) => events.push("schedule:" + delay),
        updateLights: () => events.push("lights")
    });
    return { cpu, events, run: driver.runPass };
}

(function hostPauseDoesNotAdvanceGuest() {
    const h = harness(0, { paused: true });
    h.run();
    assert.deepStrictEqual(h.events, []);
})();

(function resetCompletesBeforeDeadlineServiceAndRuns() {
    const h = harness(1, { resetDue: true });
    h.run();
    assert.strictEqual(h.cpu.runState, 0);
    assert.deepStrictEqual(h.events, [
        "reset-clear", "timers", "instructions", "schedule:4", "lights"
    ]);
})();

(function waitCompletionsFollowDeadlinesAndCanWakeCpu() {
    const h = harness(2, { wakeWait: true });
    h.run();
    assert.deepStrictEqual(h.events, [
        "timers", "callbacks", "instructions", "schedule:4", "lights"
    ]);
})();

(function haltDoesNotDispatchGuestCallbacksOrInstructions() {
    const h = harness(3);
    h.run();
    assert.deepStrictEqual(h.events, ["timers", "schedule:4", "lights"]);
})();

(function stepAndRunDelegateInstructionExecution() {
    const run = harness(0, { haltReason: { reason: "stop" }, nextDelay: 1 });
    run.run();
    assert.strictEqual(run.cpu.haltReason, null);
    assert.deepStrictEqual(run.events, [
        "timers", "instructions", "schedule:1", "lights"
    ]);

    const step = harness(4);
    step.run();
    assert.strictEqual(step.cpu.stepActive, 1);
    assert.deepStrictEqual(step.events, [
        "timers", "instructions", "schedule:4", "lights"
    ]);
})();

(function validatesRequiredMachineBoundary() {
    assert.throws(() => createCpuRuntimeDriver({}), TypeError);
})();

console.log("CPU runtime-driver tests: all passed");
