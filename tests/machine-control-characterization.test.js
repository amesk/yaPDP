#!/usr/bin/env node
"use strict";

/**
 * Characterize the existing front-panel machine-control semantics before
 * introducing a host-neutral Machine Control API.
 */
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const source = fs.readFileSync(
    path.join(__dirname, "..", "src", "pdp11-panel.js"), "utf8");

function extractClickHandler(action) {
    const declaration = "var " + action +
        " = document.querySelector('[data-action=\"" + action + "\"]');";
    const declarationAt = source.indexOf(declaration);
    assert.ok(declarationAt >= 0, "front-panel action exists: " + action);

    const listener = "addEventListener('click', function () {";
    const listenerAt = source.indexOf(listener, declarationAt);
    assert.ok(listenerAt >= 0, "front-panel click handler exists: " + action);

    const bodyStart = listenerAt + listener.length;
    const bodyEnd = source.indexOf("\n    });", bodyStart);
    assert.ok(bodyEnd > bodyStart, "front-panel handler has a stable boundary: " + action);
    return source.slice(bodyStart, bodyEnd);
}

function invoke(action, options) {
    options = options || {};
    const events = [];
    const panel = Object.assign({
        powerSwitch: 0,
        halt: 0,
        step: 0
    }, options.panel);
    const CPU = Object.assign({
        runState: options.runState === undefined ? 3 : options.runState,
        registerVal: new Uint16Array(8),
        displayAddress: 0x1234
    }, options.cpu);

    const sandbox = {
        panel,
        CPU,
        STATE_RUN: 0,
        STATE_RESET: 1,
        STATE_WAIT: 2,
        STATE_HALT: 3,
        STATE_STEP: 4,
        moveSwitch: function () { events.push("moveSwitch"); },
        toggleSwitch: function () { events.push("toggleSwitch"); },
        flushG60Console: function () { events.push("flushConsole"); },
        iopage: { reset: function () { events.push("iopage.reset"); } },
        window: { Hum: { update: function () { events.push("hum.update"); } },
            playPanelToggle: function () { events.push("panel.toggle"); } }
    };

    const handler = vm.runInNewContext(
        "(function () {" + extractClickHandler(action) + "\n})", sandbox);
    handler.call({});
    return { panel, CPU, events };
}

(function continueSelectsRunOrSingleStepOnlyFromHalt() {
    const run = invoke("cont", { panel: { halt: 0 } });
    assert.strictEqual(run.CPU.runState, 0,
        "CONT with ENABLE selected resumes a halted CPU in RUN");
    assert.ok(run.events.includes("toggleSwitch"));

    const step = invoke("cont", { panel: { halt: 1 } });
    assert.strictEqual(step.CPU.runState, 4,
        "CONT with HALT selected requests one instruction in STEP");

    const waiting = invoke("cont", { runState: 2 });
    assert.strictEqual(waiting.CPU.runState, 2,
        "CONT does not change a guest already in WAIT");

    const poweredOff = invoke("cont", { panel: { powerSwitch: -1 } });
    assert.strictEqual(poweredOff.CPU.runState, 3,
        "CONT is ignored while the power lock is OFF");
})();

(function enableHaltIsAStopCommandNotAResumeCommand() {
    const stopped = invoke("enableHalt", { panel: { halt: 0 } });
    assert.strictEqual(stopped.panel.halt, 1);
    assert.strictEqual(stopped.CPU.runState, 3);
    assert.ok(stopped.events.includes("flushConsole"),
        "front-panel HALT flushes pending Model 33 output");

    const enabled = invoke("enableHalt", { panel: { halt: 1 } });
    assert.strictEqual(enabled.panel.halt, 0);
    assert.strictEqual(enabled.CPU.runState, 3,
        "moving the switch back to ENABLE does not itself resume the CPU");
})();

(function startResetsDevicesAndLoadsTheConsoleAddress() {
    const started = invoke("start", { panel: { halt: 0 } });
    assert.deepStrictEqual(started.events.slice(0, 2), ["toggleSwitch", "iopage.reset"]);
    assert.strictEqual(started.CPU.registerVal[7], 0x1234);
    assert.strictEqual(started.CPU.runState, 0,
        "START enters RUN when ENABLE is selected");

    const held = invoke("start", { panel: { halt: 1 } });
    assert.strictEqual(held.CPU.registerVal[7], 0x1234);
    assert.strictEqual(held.CPU.runState, 3,
        "START leaves the CPU halted when the physical HALT switch is selected");

    const notHalted = invoke("start", { runState: 2 });
    assert.ok(!notHalted.events.includes("iopage.reset"),
        "START has no effect unless the CPU is HALTed");
})();

console.log("machine-control-characterization.test.js: all tests passed");
