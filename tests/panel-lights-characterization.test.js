#!/usr/bin/env node
"use strict";

/**
 * Characterize the existing PDP-11/70 panel lamp masks before separating
 * their calculation from the DOM-backed panel renderer.
 */
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const panelTelemetry = require("../src/panel/panel-telemetry.js");

const source = fs.readFileSync(
    path.join(__dirname, "..", "src", "pdp11.js"), "utf8");

function loadUpdateLights(panel, CPU) {
    const start = source.indexOf("function updateLights() {");
    const endMarker = source.indexOf("\n}\n\n// Reset processor", start);
    const end = endMarker < 0 ? -1 : endMarker + 2;
    assert.ok(start >= 0 && end > start, "production updateLights function exists");

    const lamps = { address: [], display: [], status: [] };
    const calls = [];
    function makeLamps(group, count) {
        return Array.from({ length: count }, function (_, index) {
            const lamp = { group, index, lit: false };
            lamps[group].push(lamp);
            return lamp;
        });
    }
    panel.addressId = makeLamps("address", 22);
    panel.displayId = makeLamps("display", 16);
    panel.statusId = makeLamps("status", 26);

    const sandbox = {
        panel,
        CPU,
        window: {
            yapdpPanelTelemetry: panelTelemetry,
            yapdpMachinePanel: {
                getTelemetry: function () {
                    return panelTelemetry.projectPanelTelemetry(CPU, panel);
                }
            }
        },
        setLamp: function (lamp, lit) {
            calls.push([lamp.group, lamp.index, lit]);
            lamp.lit = lit;
        }
    };
    vm.runInNewContext(source.slice(start, end) +
        "\nthis.updateLights = updateLights;", sandbox);
    return { update: sandbox.updateLights, lamps, calls };
}

function createPanel(overrides) {
    return Object.assign({
        LIGHTS_MODE: [0x10, 0x20, 0, 0x40],
        LIGHTS_STATE: [0x280, 0x300, 0x200, 0x80],
        addressLights: 0,
        displayLights: 0,
        statusLights: 0,
        powerSwitch: 0,
        lampTest: 0,
        rotary0: 0,
        rotary1: 0
    }, overrides);
}

function createCpu(overrides) {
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

(function powerOffExtinguishesEveryLamp() {
    const panel = createPanel({ powerSwitch: -1, lampTest: 1 });
    const harness = loadUpdateLights(panel, createCpu());
    harness.update();
    assert.strictEqual(panel.addressLights, 0);
    assert.strictEqual(panel.displayLights, 0);
    assert.strictEqual(panel.statusLights, 0);
    assert.strictEqual(harness.calls.length, 0,
        "an initially dark panel requires no redundant DOM writes");
})();

(function lampTestLightsAllThreeGroups() {
    const panel = createPanel({ lampTest: 1 });
    loadUpdateLights(panel, createCpu()).update();
    assert.strictEqual(panel.addressLights, 0x3fffff);
    assert.strictEqual(panel.displayLights, 0xffff);
    assert.strictEqual(panel.statusLights, 0x3ffffff);
})();

(function addressRotarySelectsPhysicalOrVirtualAddress() {
    const physical = createCpu({
        displayPhysical: 0x612345,
        displayAddress: 0x1234
    });
    const physicalPanel = createPanel({ rotary0: 1 });
    loadUpdateLights(physicalPanel, physical).update();
    assert.strictEqual(physicalPanel.addressLights, 0x212345,
        "physical address mode displays the low 22 bits");

    const virtualPanel = createPanel({ rotary0: 2 });
    loadUpdateLights(virtualPanel, physical).update();
    assert.strictEqual(virtualPanel.addressLights, 0x1234,
        "all other rotary positions display the virtual/console address");
})();

(function dataRotarySelectsTheFourDisplaySources() {
    const values = [0x1234, 0x2345, 0x3456, 0x4567];
    const fields = ["displayDataPaths", "displayMicroAdrs",
        "displayRegister", "displayBusReg"];
    for (let rotary = 0; rotary < fields.length; rotary++) {
        const panel = createPanel({ rotary1: rotary });
        const cpu = createCpu({ [fields[rotary]]: values[rotary] });
        loadUpdateLights(panel, cpu).update();
        assert.strictEqual(panel.displayLights, values[rotary],
            "rotary1 position " + rotary + " selects " + fields[rotary]);
    }
})();

(function statusLightsCombineRotariesMmuModeAndRunState() {
    const panel = createPanel({ rotary0: 3, rotary1: 2 });
    const cpu = createCpu({
        displayPhysical: 0x400000,
        mmuEnable: true,
        MMR3: 0x10,
        mmuLastPage: 8,
        runState: 2,
        mmuMode: 1
    });
    loadUpdateLights(panel, cpu).update();
    const expected = (0x400000 << 2) | (0x4000 << 3) | 0x3000 |
        1 | 8 | 0x200 | 0x20 | 0x400;
    assert.strictEqual(panel.statusLights, expected,
        "status mask includes rotary detents, MMU, parity, WAIT and mode");
})();

(function lampUpdatesAreDiffedAgainstTheCachedMasks() {
    const panel = createPanel();
    const harness = loadUpdateLights(panel, createCpu({
        displayAddress: 1,
        displayDataPaths: 1
    }));
    harness.update();
    const firstCount = harness.calls.length;
    assert.strictEqual(firstCount, 9,
        "only the set address, data and status lamps are updated");
    harness.update();
    assert.strictEqual(harness.calls.length, firstCount,
        "unchanged masks produce no additional lamp writes");
})();

console.log("Panel-lights characterization tests: all passed");
