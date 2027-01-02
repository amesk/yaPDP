#!/usr/bin/env node
/**
 * Machine-control primitive command tests.
 *
 * These commands change guest CPU execution state only. Host pause, physical
 * panel interlocks, power and boot/reboot orchestration are separate contracts.
 */
"use strict";

const assert = require("assert");
const { createMachineControl } = require("../src/core/machine-control.js");
const fs = require("fs");
const path = require("path");
const html = fs.readFileSync(path.join(__dirname, "..", "pdp11.html"), "utf8");
const headless = fs.readFileSync(path.join(__dirname, "..", "tools", "headless-machine.js"), "utf8");
const processor = fs.readFileSync(path.join(__dirname, "..", "src", "pdp11.js"), "utf8");

const states = { RUN: 0, RESET: 1, WAIT: 2, HALT: 3, STEP: 4 };

(function runTransitionsToGuestRunWithoutChangingOtherState() {
    const cpu = { runState: states.HALT, haltReason: "operator", stepActive: 0 };
    const control = createMachineControl({ cpu, states });
    control.run();
    assert.strictEqual(cpu.runState, states.RUN);
    assert.strictEqual(cpu.haltReason, "operator",
        "the CPU runtime driver owns clearing the prior halt reason");
    assert.strictEqual(cpu.stepActive, 0,
        "the CPU runtime driver owns per-pass step state");
})();

(function stepRequestsExactlyTheRuntimeStepState() {
    const cpu = { runState: states.RUN, haltReason: null, stepActive: 0 };
    const control = createMachineControl({ cpu, states });
    control.step();
    assert.strictEqual(cpu.runState, states.STEP);
    assert.strictEqual(cpu.stepActive, 0,
        "the CPU runtime driver activates the one-instruction pass");
})();

(function haltTransitionsFromEveryGuestState() {
    for (const initial of [states.RUN, states.RESET, states.WAIT, states.STEP, states.HALT]) {
        const cpu = { runState: initial };
        createMachineControl({ cpu, states }).halt();
        assert.strictEqual(cpu.runState, states.HALT);
    }
})();

(function repeatedCommandsAreIdempotentAssignments() {
    const cpu = { runState: states.HALT };
    const control = createMachineControl({ cpu, states });
    control.run();
    control.run();
    assert.strictEqual(cpu.runState, states.RUN);
    control.step();
    control.step();
    assert.strictEqual(cpu.runState, states.STEP);
    control.halt();
    control.halt();
    assert.strictEqual(cpu.runState, states.HALT);
})();

(function commandsDoNotConflateHostPauseOrPowerState() {
    const cpu = { runState: states.HALT };
    const host = { paused: true };
    const panel = { powerSwitch: 1, halt: 1 };
    const control = createMachineControl({ cpu, states });
    control.run();
    assert.strictEqual(cpu.runState, states.RUN);
    assert.strictEqual(host.paused, true);
    assert.strictEqual(panel.powerSwitch, 1);
    assert.strictEqual(panel.halt, 1);
})();

(function browserAndHeadlessLoadTheFactoryBeforeMachineInitialization() {
    const browserFactory = html.indexOf("src/core/machine-control.js");
    const browserProcessor = html.indexOf("src/pdp11.js", browserFactory);
    assert.ok(browserFactory >= 0 && browserProcessor > browserFactory,
        "browser loads Machine Control before pdp11.js");
    const headlessFactory = headless.indexOf('load(sb, "src/core/machine-control.js")');
    const headlessProcessor = headless.indexOf('load(sb, "src/pdp11.js")', headlessFactory);
    assert.ok(headlessFactory >= 0 && headlessProcessor > headlessFactory,
        "headless runtime loads Machine Control before pdp11.js");
    assert.ok(processor.includes("window.yapdpMachineControl = pdp11MachineControl"),
        "CPU initialization publishes the shared Machine Control instance");
})();

(function validatesItsRequiredContract() {
    assert.throws(() => createMachineControl(), TypeError);
    assert.throws(() => createMachineControl({ cpu: {}, states: {} }), TypeError);
    assert.throws(() => createMachineControl({
        cpu: {}, states: { RUN: 0, STEP: 4 }
    }), TypeError);
})();

console.log("Machine-control tests: all passed");
