#!/usr/bin/env node
"use strict";

const assert = require("assert");
const PanelState = require("../src/panel/panel-state.js");
const PanelController = require("../src/panel/panel-controller.js");

(function rotarySelectorsWrapAndClearAutoIncrement() {
    const state = PanelState.createPanelState({
        rotary0: 7,
        rotary1: 0,
        autoIncr: 3
    });
    const controller = PanelController.createPanelController({ state });

    assert.strictEqual(controller.rotate(0, 1), 0);
    assert.strictEqual(state.autoIncr, 0);
    assert.strictEqual(controller.rotate(1, -1), 3);
    assert.strictEqual(controller.rotate(0, -1), 7);
    assert.strictEqual(controller.rotate(1, 1), 0);
})();

(function togglesOnlyAcceptPhysicalToggleControls() {
    const state = PanelState.createPanelState();
    const controller = PanelController.createPanelController({ state });

    assert.strictEqual(controller.toggle("lampTest"), 1);
    assert.strictEqual(controller.toggle("lampTest"), 0);
    assert.strictEqual(controller.toggle("halt"), 1);
    assert.strictEqual(controller.toggle("step"), 1);
    assert.throws(() => controller.toggle("powerSwitch"), RangeError);
    assert.throws(() => controller.toggle("autoIncr"), RangeError);
})();

(function examineAndDepositRequirePoweredUnlockedHaltedMachine() {
    const calls = [];
    const state = PanelState.createPanelState({ powerSwitch: 0 });
    const controller = PanelController.createPanelController({
        state,
        machine: {
            isHalted: () => true,
            examineDeposit: value => calls.push(value)
        }
    });

    assert.strictEqual(controller.examine(), true);
    assert.strictEqual(controller.deposit(0x1234), true);
    assert.deepStrictEqual(calls, [-1, 0x1234]);

    state.powerSwitch = -1;
    assert.strictEqual(controller.examine(), false);
    state.powerSwitch = 1;
    assert.strictEqual(controller.deposit(0x5678), false);

    state.powerSwitch = 0;
    const running = PanelController.createPanelController({
        state,
        machine: {
            isHalted: () => false,
            examineDeposit: value => calls.push(value)
        }
    });
    assert.strictEqual(running.examine(), false);
    assert.deepStrictEqual(calls, [-1, 0x1234]);
})();

(function memoryCommandsAreUnavailableWithoutMachineAccess() {
    const state = PanelState.createPanelState({ powerSwitch: 0 });
    const controller = PanelController.createPanelController({ state });

    assert.strictEqual(controller.examine(), false);
    assert.strictEqual(controller.deposit(0x1234), false);
})();

console.log("Panel controller tests: all passed");
