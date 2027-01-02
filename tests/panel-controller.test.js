#!/usr/bin/env node
"use strict";

const assert = require("assert");
const PanelState = require("../src/panel/panel-state.js");
const PanelController = require("../src/panel/panel-controller.js");

(function readMethodsReturnDefensiveSnapshots() {
    const state = PanelState.createPanelState({ rotary0: 3, autoIncr: 2 });
    const telemetry = {
        addressLights: 0x123456,
        displayLights: 0xabcd,
        statusLights: 0x654321
    };
    const controller = PanelController.createPanelController({
        state,
        getTelemetry: () => telemetry
    });

    const stateSnapshot = controller.getState();
    const telemetrySnapshot = controller.getTelemetry();
    stateSnapshot.rotary0 = 7;
    stateSnapshot.autoIncr = 0;
    telemetrySnapshot.addressLights = 0;
    telemetrySnapshot.displayLights = 0;

    assert.strictEqual(state.rotary0, 3);
    assert.strictEqual(state.autoIncr, 2);
    assert.strictEqual(telemetry.addressLights, 0x123456);
    assert.strictEqual(telemetry.displayLights, 0xabcd);
    assert.deepStrictEqual(controller.getState(), {
        powerSwitch: 0,
        rotary0: 3,
        rotary1: 0,
        lampTest: 0,
        halt: 0,
        step: 0,
        autoIncr: 2
    });
    assert.deepStrictEqual(controller.getTelemetry(), {
        addressLights: 0x123456,
        displayLights: 0xabcd,
        statusLights: 0x654321
    });
})();

(function telemetryReadRequiresAnObjectSnapshotWhenProviderExists() {
    const state = PanelState.createPanelState();
    const controller = PanelController.createPanelController({
        state,
        getTelemetry: () => null
    });
    assert.throws(() => controller.getTelemetry(), /must return an object/);

    const withoutProvider = PanelController.createPanelController({ state });
    assert.throws(() => withoutProvider.getTelemetry(), /provider is unavailable/);
})();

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

(function switchRegisterOperationsValidateAndDelegateToMachine() {
    const calls = [];
    let switchRegister = 0x8001;
    const state = PanelState.createPanelState();
    const controller = PanelController.createPanelController({
        state,
        machine: {
            getSwitchRegister: () => switchRegister,
            setSwitchRegister: value => {
                calls.push(value);
                switchRegister = value;
            }
        }
    });

    assert.strictEqual(controller.toggleDataBit(0), 0x8000);
    assert.strictEqual(controller.toggleDataBit(15), 0x0000);
    assert.strictEqual(controller.setSwitchRegister(0xffff), 0xffff);
    assert.deepStrictEqual(calls, [0x8000, 0x0000, 0xffff]);

    for (const bit of [-1, 16, 1.5]) {
        assert.throws(() => controller.toggleDataBit(bit), RangeError);
    }
    assert.throws(() => controller.toggleDataBit("1"), TypeError);
    for (const value of [-1, 0x10000, 1.5]) {
        assert.throws(() => controller.setSwitchRegister(value), RangeError);
    }
    assert.throws(() => controller.setSwitchRegister("1"), TypeError);

    const unavailable = PanelController.createPanelController({ state });
    assert.strictEqual(unavailable.setSwitchRegister(0), false);
    assert.strictEqual(unavailable.toggleDataBit(0), false);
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

(function continueHonoursPowerGuestHaltAndPhysicalHaltInterlocks() {
    const calls = [];
    const state = PanelState.createPanelState({ powerSwitch: 0 });
    const machine = {
        isHalted: () => true,
        run: () => calls.push("run"),
        step: () => calls.push("step")
    };
    const controller = PanelController.createPanelController({ state, machine });

    assert.strictEqual(controller.continue(), true);
    assert.deepStrictEqual(calls, ["run"]);

    state.halt = 1;
    assert.strictEqual(controller.continue(), true);
    assert.deepStrictEqual(calls, ["run", "step"]);

    state.powerSwitch = -1;
    assert.strictEqual(controller.continue(), false);
    state.powerSwitch = 1;
    assert.strictEqual(controller.continue(), false);

    state.powerSwitch = 0;
    const running = PanelController.createPanelController({
        state,
        machine: Object.assign({}, machine, { isHalted: () => false })
    });
    assert.strictEqual(running.continue(), false);
    assert.deepStrictEqual(calls, ["run", "step"]);
})();

(function continueRequiresMachineControlOperations() {
    const state = PanelState.createPanelState({ powerSwitch: 0 });
    const controller = PanelController.createPanelController({
        state,
        machine: { isHalted: () => true }
    });

    assert.strictEqual(controller.continue(), false);
})();

(function startRequiresPoweredUnlockedHaltedMachineAndDelegatesRuntimeEffects() {
    const calls = [];
    const state = PanelState.createPanelState({ powerSwitch: 0, halt: 0 });
    const machine = {
        isHalted: () => true,
        start: (address, shouldRun) => calls.push([address, shouldRun])
    };
    const controller = PanelController.createPanelController({ state, machine });

    assert.strictEqual(controller.start(0x123456), true);
    assert.deepStrictEqual(calls, [[0x123456, true]]);

    state.halt = 1;
    assert.strictEqual(controller.start(0xabcd), true);
    assert.deepStrictEqual(calls, [[0x123456, true], [0xabcd, false]]);

    state.powerSwitch = -1;
    assert.strictEqual(controller.start(0x1111), false);
    state.powerSwitch = 1;
    assert.strictEqual(controller.start(0x2222), false);

    state.powerSwitch = 0;
    const running = PanelController.createPanelController({
        state,
        machine: Object.assign({}, machine, { isHalted: () => false })
    });
    assert.strictEqual(running.start(0x3333), false);
    assert.deepStrictEqual(calls, [[0x123456, true], [0xabcd, false]],
        "rejected START commands must not reset devices, load PC or run");
})();

(function startRequiresRuntimeOperation() {
    const state = PanelState.createPanelState({ powerSwitch: 0 });
    const controller = PanelController.createPanelController({
        state,
        machine: { isHalted: () => true }
    });
    assert.strictEqual(controller.start(0x1234), false);
})();

(function loadAddressCopiesSwitchRegisterAndClearsAutoIncrement() {
    const calls = [];
    const state = PanelState.createPanelState({ autoIncr: 3 });
    const controller = PanelController.createPanelController({
        state,
        machine: {
            loadAddressFromSwitches: () => calls.push("loadAddress")
        }
    });

    assert.strictEqual(controller.loadAddressFromSwitches(), true);
    assert.deepStrictEqual(calls, ["loadAddress"]);
    assert.strictEqual(state.autoIncr, 0,
        "LOAD ADRS clears the transient EXAM/DEP auto-increment latch");

    const unavailable = PanelController.createPanelController({ state });
    assert.strictEqual(unavailable.loadAddressFromSwitches(), false);
})();

(function resetControlsResetsOperatorStateAndMachineOwnedSwitchRegister() {
    const calls = [];
    const state = PanelState.createPanelState({
        powerSwitch: 1,
        rotary0: 7,
        rotary1: 3,
        lampTest: 1,
        halt: 1,
        step: 1,
        autoIncr: 3
    });
    let switchRegister = 0xffff;
    const controller = PanelController.createPanelController({
        state,
        machine: {
            setSwitchRegister: value => {
                calls.push(value);
                switchRegister = value;
            }
        }
    });

    assert.strictEqual(controller.resetControls(), true);
    assert.deepStrictEqual(calls, [0]);
    assert.strictEqual(switchRegister, 0);
    assert.deepStrictEqual(state.getState(), {
        powerSwitch: 0,
        rotary0: 0,
        rotary1: 0,
        lampTest: 0,
        halt: 0,
        step: 0,
        autoIncr: 0
    });
    assert.deepStrictEqual(state.getPersistentState(), {
        powerSwitch: 0,
        rotary0: 0,
        rotary1: 0,
        lampTest: 0,
        halt: 0,
        step: 0
    });
})();

(function resetControlsDoesNotPartiallyResetWithoutMachineAdapter() {
    const state = PanelState.createPanelState({
        powerSwitch: 1,
        rotary0: 5,
        halt: 1,
        autoIncr: 2
    });
    const before = state.getState();
    const controller = PanelController.createPanelController({ state });

    assert.strictEqual(controller.resetControls(), false);
    assert.deepStrictEqual(state.getState(), before);
})();

(function resetControlsDoesNotMutatePanelStateWhenMachineAdapterFails() {
    const state = PanelState.createPanelState({
        powerSwitch: 1,
        rotary0: 5,
        halt: 1,
        autoIncr: 2
    });
    const before = state.getState();
    const controller = PanelController.createPanelController({
        state,
        machine: {
            setSwitchRegister: () => { throw new Error("machine unavailable"); }
        }
    });

    assert.throws(() => controller.resetControls(), /machine unavailable/);
    assert.deepStrictEqual(state.getState(), before);
})();

(function memoryCommandsAreUnavailableWithoutMachineAccess() {
    const state = PanelState.createPanelState({ powerSwitch: 0 });
    const controller = PanelController.createPanelController({ state });

    assert.strictEqual(controller.examine(), false);
    assert.strictEqual(controller.deposit(0x1234), false);
})();

console.log("Panel controller tests: all passed");
