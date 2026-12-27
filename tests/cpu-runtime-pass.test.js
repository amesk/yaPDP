#!/usr/bin/env node
/**
 * CPU runtime-pass characterization.
 *
 * Execute the production instruction callback through the host-neutral
 * runtime driver with a deterministic CPU and host boundary. These tests pin
 * the integrated state dispatch and service ordering.
 */
"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { createCpuRuntimeDriver } = require("../src/core/cpu-runtime-driver.js");

const ROOT = path.join(__dirname, "..");
const source = fs.readFileSync(path.join(ROOT, "src", "pdp11.js"), "utf8");

function loadProcessor(h) {
    const start = source.indexOf("function executePdp11Instructions()");
    const end = source.indexOf("\n\nvar panel", start);
    assert.ok(start >= 0 && end > start,
        "production pdp11Processor() has a stable extraction boundary");

    const sandbox = {
        CPU: h.cpu,
        window: { yapdpCore: { createCpuRuntimeDriver } },
        STATE_RUN: 0,
        STATE_RESET: 1,
        STATE_WAIT: 2,
        STATE_HALT: 3,
        STATE_STEP: 4,
        EmulationControl: { isPaused: () => h.paused },
        resetDelayController: {
            isDue: () => h.resetDue,
            clear: () => h.events.push("reset-clear")
        },
        iopage: {
            processPendingTimers: () => h.events.push("timers"),
            processPendingCallbacks: () => h.events.push("callbacks"),
            nextTimerDelay: () => 4,
            poll: () => {
                h.events.push("poll");
                return false;
            }
        },
        pdp11MonotonicNow: () => 0,
        readWordByVirtual: () => {
            h.events.push("instruction");
            return 1; // WAIT: ends RUN and is a safe one-instruction STEP probe.
        },
        schedulePdp11Processor: (delay) => h.events.push("schedule:" + delay),
        updateLights: () => h.events.push("lights"),
        trap: () => { throw new Error("unexpected trap in characterization pass"); },
        console
    };

    vm.runInNewContext(source.slice(start, end) +
        "\n" + source.slice(source.indexOf("function pdp11Processor()"), source.indexOf("\n\nvar panel")) +
        "\nthis.runPass = pdp11Processor;", sandbox);
    return () => sandbox.runPass();
}

function harness(state, options) {
    options = options || {};
    const events = [];
    const cpu = {
        runState: state,
        stepActive: 0,
        haltReason: options.haltReason || null,
        interruptRequested: 0,
        trapMask: 0,
        MMR0: 0,
        MMR1: 0,
        MMR2: 0,
        PSW: 0,
        registerVal: new Uint16Array(8),
        displayBusReg: 0,
        displayMicroAdrs: 0,
        displayDataPaths: 0,
        displayAddress: 0
    };
    const h = {
        cpu,
        events,
        paused: !!options.paused,
        resetDue: !!options.resetDue
    };
    return { h, run: loadProcessor(h) };
}

function pausedHostDoesNotAdvanceGuest() {
    const x = harness(0, { paused: true });
    x.run();
    assert.deepStrictEqual(x.h.events, [],
        "host pause returns before deadlines, guest callbacks or scheduling");
}

function haltedGuestServicesDeadlinesOnly() {
    const x = harness(3);
    x.run();
    assert.deepStrictEqual(x.h.events, [
        "timers", "schedule:4", "lights"
    ], "HALT services device deadlines but not guest callbacks");
}

function waitingGuestDispatchesCompletionsAfterDeadlines() {
    const x = harness(2);
    x.run();
    assert.deepStrictEqual(x.h.events, [
        "timers", "callbacks", "schedule:4", "lights"
    ], "WAIT dispatches asynchronous completions after due device deadlines");
}

function runningGuestEntersInstructionLoop() {
    const x = harness(0, { haltReason: { reason: "previous-stop" } });
    x.run();
    assert.strictEqual(x.h.cpu.runState, 2,
        "the WAIT instruction moves a running guest into WAIT");
    assert.strictEqual(x.h.cpu.haltReason, null,
        "resuming RUN clears the previous stop record");
    assert.deepStrictEqual(x.h.events, [
        "timers", "callbacks", "timers", "instruction", "poll",
        "schedule:4", "lights"
    ], "RUN dispatches callbacks and deadlines before executing an instruction and polling devices");
}

function stepExecutesExactlyOneInstruction() {
    const x = harness(4);
    x.run();
    assert.strictEqual(x.h.cpu.runState, 3,
        "STEP remains HALT after exactly one instruction");
    assert.strictEqual(x.h.cpu.stepActive, 1,
        "the processor marks the one-instruction batch as active");
    assert.strictEqual(x.h.cpu.registerVal[7], 2,
        "STEP advances PC by one word");
    assert.strictEqual(x.h.events.filter((event) => event === "instruction").length, 1,
        "STEP executes exactly one instruction");
}

function resetCompletesOnlyAtTheSchedulerSafePoint() {
    const waiting = harness(1);
    waiting.run();
    assert.strictEqual(waiting.h.cpu.runState, 1,
        "RESET remains active while its guest delay is not due");
    assert.deepStrictEqual(waiting.h.events, [
        "timers", "schedule:4", "lights"
    ], "an incomplete RESET does not dispatch guest callbacks");

    const due = harness(1, { resetDue: true });
    due.run();
    assert.strictEqual(due.h.cpu.runState, 2,
        "a due RESET resumes instruction execution at the scheduler safe point");
    assert.deepStrictEqual(due.h.events, [
        "reset-clear", "timers", "callbacks", "timers", "instruction", "poll",
        "schedule:4", "lights"
    ], "RESET completes at pass entry, then the resumed RUN pass services deadlines and executes");
}

pausedHostDoesNotAdvanceGuest();
haltedGuestServicesDeadlinesOnly();
waitingGuestDispatchesCompletionsAfterDeadlines();
runningGuestEntersInstructionLoop();
stepExecutesExactlyOneInstruction();
resetCompletesOnlyAtTheSchedulerSafePoint();
console.log("\nAll CPU runtime-pass characterization tests passed.");
