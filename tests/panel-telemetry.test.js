#!/usr/bin/env node
"use strict";

/**
 * Unit tests for the DOM-independent PDP-11/70 panel telemetry projection.
 */
const assert = require("assert");
const { projectPanelTelemetry } = require("../src/panel/panel-telemetry.js");

function panel(overrides) {
    return Object.assign({
        LIGHTS_MODE: [0x10, 0x20, 0, 0x40],
        LIGHTS_STATE: [0x280, 0x300, 0x200, 0x80],
        powerSwitch: 0,
        lampTest: 0,
        rotary0: 0,
        rotary1: 0
    }, overrides);
}

function cpu(overrides) {
    return Object.assign({
        displayPhysical: 0,
        displayAddress: 0,
        displayDataPaths: 0,
        displayMicroAdrs: 0,
        displayRegister: 0,
        displayBusReg: 0,
        mmuEnable: false,
        MMR3: 0,
        mmuLastPage: 0,
        runState: 3,
        mmuMode: 0
    }, overrides);
}

(function projectsPowerOffAndLampTest() {
    assert.deepStrictEqual(projectPanelTelemetry(
        cpu(), panel({ powerSwitch: -1, lampTest: 1 })
    ), { addressLights: 0, displayLights: 0, statusLights: 0 });

    assert.deepStrictEqual(projectPanelTelemetry(
        cpu(), panel({ lampTest: 1 })
    ), {
        addressLights: 0x3fffff,
        displayLights: 0xffff,
        statusLights: 0x3ffffff
    });
})();

(function projectsAddressAndDisplayRotarySelections() {
    const machine = cpu({
        displayPhysical: 0x612345,
        displayAddress: 0x1234,
        displayDataPaths: 0x1111,
        displayMicroAdrs: 0x2222,
        displayRegister: 0x3333,
        displayBusReg: 0x4444
    });
    assert.strictEqual(projectPanelTelemetry(machine, panel({ rotary0: 1 })).addressLights,
        0x212345);
    assert.strictEqual(projectPanelTelemetry(machine, panel({ rotary0: 2 })).addressLights,
        0x1234);

    const fields = ["displayDataPaths", "displayMicroAdrs", "displayRegister", "displayBusReg"];
    const expected = [0x1111, 0x2222, 0x3333, 0x4444];
    fields.forEach((field, index) => {
        assert.strictEqual(
            projectPanelTelemetry(machine, panel({ rotary1: index })).displayLights,
            expected[index],
            "rotary1 selects " + field
        );
    });
})();

(function projectsStatusIndicatorsFromMmuAndCpuState() {
    const state = panel({ rotary0: 3, rotary1: 2 });
    const machine = cpu({
        displayPhysical: 0x400000,
        mmuEnable: true,
        MMR3: 0x10,
        mmuLastPage: 8,
        runState: 2,
        mmuMode: 1
    });
    const expected = (0x400000 << 2) | (0x4000 << 3) | 0x3000 |
        1 | 8 | 0x200 | 0x20 | 0x400;
    assert.strictEqual(projectPanelTelemetry(machine, state).statusLights, expected);
})();

(function projectionIsDeterministicAndDoesNotMutateInputs() {
    const machine = cpu({ displayAddress: 0x4567, displayRegister: 0xabcd });
    const state = panel({ rotary1: 2 });
    const machineBefore = Object.assign({}, machine);
    const stateBefore = Object.assign({}, state);
    const first = projectPanelTelemetry(machine, state);
    const second = projectPanelTelemetry(machine, state);
    assert.deepStrictEqual(first, second);
    assert.deepStrictEqual(machine, machineBefore);
    assert.deepStrictEqual(state, stateBefore);
    first.addressLights = -1;
    assert.strictEqual(projectPanelTelemetry(machine, state).addressLights, 0x4567,
        "returned telemetry is a detached plain object");
})();

(function validatesRequiredInputs() {
    assert.throws(() => projectPanelTelemetry(null, panel()), TypeError);
    assert.throws(() => projectPanelTelemetry(cpu(), null), TypeError);
})();

console.log("Panel telemetry tests: all passed");
