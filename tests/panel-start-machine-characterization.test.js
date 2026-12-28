"use strict";

/**
 * Characterization tests for the machine-side START operation wired by pdp11.js.
 *
 * The source adapter is evaluated in isolation so the test pins the production
 * reset -> PC load -> optional RUN ordering without constructing a browser.
 */
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const source = fs.readFileSync(
    path.join(__dirname, "..", "src", "pdp11.js"), "utf8");
const startMarker = "        start: function (address, shouldRun) {";
const startIndex = source.indexOf(startMarker);
const endIndex = source.indexOf("\n        examineDeposit:", startIndex);
assert.ok(startIndex >= 0 && endIndex > startIndex,
    "production machine START adapter exists");
const property = source.slice(startIndex, endIndex).trim().replace(/,$/, "");

function createMachine() {
    const calls = [];
    let pc = null;
    const registerVal = [];
    Object.defineProperty(registerVal, 7, {
        configurable: true,
        get() { return pc; },
        set(value) {
            pc = value;
            calls.push(["pc", value]);
        }
    });
    const sandbox = {
        calls,
        iopage: { reset() { calls.push(["reset"]); } },
        CPU: { registerVal, runState: 3 },
        STATE_RUN: 1,
        pdp11MachineControl: {
            run() { calls.push(["run"]); }
        }
    };
    const machine = vm.runInNewContext("({" + property + "})", sandbox);
    return { machine, sandbox, calls, registerVal };
}

(function startResetsIoLoadsLowPcAndRunsInOrder() {
    const c = createMachine();
    c.machine.start(0x123456, true);
    assert.deepStrictEqual(c.calls, [
        ["reset"],
        ["pc", 0x3456],
        ["run"]
    ]);
    assert.strictEqual(c.registerVal[7], 0x3456);
})();

(function startKeepsMachineHaltedWhenPhysicalHaltInterlockIsSet() {
    const c = createMachine();
    c.machine.start(0xabcd, false);
    assert.deepStrictEqual(c.calls, [
        ["reset"],
        ["pc", 0xabcd]
    ]);
    assert.strictEqual(c.sandbox.CPU.runState, 3);
})();

(function startUsesLegacyRunStateFallbackWithoutMachineControl() {
    const c = createMachine();
    c.sandbox.pdp11MachineControl = null;
    c.machine.start(0x4321, true);
    assert.deepStrictEqual(c.calls, [
        ["reset"],
        ["pc", 0x4321]
    ]);
    assert.strictEqual(c.sandbox.CPU.runState, c.sandbox.STATE_RUN);
})();

console.log("Panel START machine characterization tests: all passed");
