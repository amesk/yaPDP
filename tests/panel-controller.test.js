"use strict";

const assert = require("assert");
const PanelState = require("../src/panel/panel-state.js");
const PanelController = require("../src/panel/panel-controller.js");

(function rotatesBothSelectorsAndWrapsAtTheirDetents() {
    const state = PanelState.createPanelState({
        rotary0: 7, rotary1: 0, autoIncr: 3
    });
    const controller = PanelController.createPanelController({ state });

    assert.strictEqual(controller.rotate(0, 1), 0,
        "the eight-position upper selector wraps forward");
    assert.strictEqual(state.autoIncr, 0,
        "rotating a selector clears EXAM/DEP auto-increment");
    assert.strictEqual(controller.rotate(1, -1), 3,
        "the four-position lower selector wraps backward");
    assert.strictEqual(controller.rotate(0, -1), 7);
    assert.strictEqual(controller.rotate(1, 1), 0);
})();

(function togglesOnlyTheThreeOperatorToggleSettings() {
    const state = PanelState.createPanelState();
    const controller = PanelController.createPanelController({ state });

    assert.strictEqual(controller.toggle("lampTest"), 1);
    assert.strictEqual(controller.toggle("lampTest"), 0);
    assert.strictEqual(controller.toggle("halt"), 1);
    assert.strictEqual(controller.toggle("step"), 1);
    assert.deepStrictEqual(state.getPersistentState(), {
        powerSwitch: 0, rotary0: 0, rotary1: 0,
        lampTest: 0, halt: 1, step: 1
    });
    assert.throws(() => controller.toggle("powerSwitch"), RangeError);
    assert.throws(() => controller.toggle("autoIncr"), RangeError);
    assert.throws(() => controller.toggle("unknown"), RangeError);
})();

(function rejectsUnknownRotariesAndDirections() {
    const state = PanelState.createPanelState();
    const controller = PanelController.createPanelController({ state });
    assert.throws(() => controller.rotate(2, 1), RangeError);
    assert.throws(() => controller.rotate(0, 0), RangeError);
    assert.throws(() => controller.rotate(1, -2), RangeError);
    assert.throws(() => PanelController.createPanelController(), TypeError);
    assert.throws(() => PanelController.createPanelController({ state: {} }), TypeError);
})();

(function loadsAddressFromSwitchRegisterAndClearsAutoIncrement() {
    const state = PanelState.createPanelState({ autoIncr: 3 });
    const calls = [];
    let switchRegister = 0xabcd;
    let displayAddress = 0x1111;
    const controller = PanelController.createPanelController({
        state,
        machine: {
            readSwitchRegister() {
                calls.push(["read"]);
                return switchRegister;
            },
            writeDisplayAddress(address) {
                calls.push(["write", address]);
                displayAddress = address;
            }
        }
    });

    assert.strictEqual(controller.loadAddressFromSwitches(), 0xabcd);
    assert.strictEqual(displayAddress, 0xabcd,
        "LOAD ADRS copies the switch register into the console address");
    assert.strictEqual(state.autoIncr, 0,
        "LOAD ADRS clears the transient EXAM/DEP auto-increment latch");
    assert.deepStrictEqual(calls, [["read"], ["write", 0xabcd]],
        "the controller reads the switch register before writing the display address");

    switchRegister = 0xffff;
    assert.strictEqual(controller.loadAddressFromSwitches(), 0xffff,
        "the full unsigned 16-bit switch-register range is preserved");
    assert.strictEqual(displayAddress, 0xffff);
})();

(function rejectsMissingOrInvalidMachineAddressAccess() {
    const state = PanelState.createPanelState({ autoIncr: 2 });
    const withoutMachine = PanelController.createPanelController({ state });
    assert.throws(() => withoutMachine.loadAddressFromSwitches(), TypeError);
    assert.strictEqual(state.autoIncr, 2,
        "a missing machine port does not mutate operator state");

    for (const invalid of [-1, 0x10000, 1.5, "12", NaN]) {
        let writes = 0;
        const controller = PanelController.createPanelController({
            state,
            machine: {
                readSwitchRegister() { return invalid; },
                writeDisplayAddress() { writes++; }
            }
        });
        assert.throws(() => controller.loadAddressFromSwitches(), RangeError,
            "invalid switch-register value is rejected: " + String(invalid));
        assert.strictEqual(writes, 0,
            "an invalid address must not be written to the machine");
        assert.strictEqual(state.autoIncr, 2,
            "an invalid address must not clear auto-increment");
    }
})();

console.log("Panel controller tests: all passed");
