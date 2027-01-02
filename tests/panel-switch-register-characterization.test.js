"use strict";

/**
 * Characterize the switch-register path from the production rocker helper
 * through Panel Controller to the CPU-owned machine field.
 */
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const PanelState = require("../src/panel/panel-state.js");
const PanelController = require("../src/panel/panel-controller.js");

const panelSource = fs.readFileSync(
    path.join(__dirname, "..", "src", "pdp11-panel.js"), "utf8");
const cpuSource = fs.readFileSync(
    path.join(__dirname, "..", "src", "pdp11.js"), "utf8");

(function rockerClickDelegatesToPanelControllerAndKeepsMechanicalFeedback() {
    const start = panelSource.indexOf("function moveSwitch(id, position)");
    const end = panelSource.indexOf("\nfunction toggleSwitch(id)", start);
    assert.ok(start >= 0 && end > start,
        "production rocker helper block exists");

    const calls = [];
    const panel = {
        toggleDataBit(bit) {
            calls.push(["toggleDataBit", bit]);
            return bit === 0 ? 0x8001 : 0x0001;
        }
    };
    const window = {
        yapdpMachinePanel: panel,
        getComputedStyle() { return {}; },
        playPanelToggle() { calls.push(["sound"]); }
    };
    const sandbox = { window };
    vm.runInNewContext(panelSource.slice(start, end), sandbox);

    const rocker = { style: {} };
    sandbox.setSwitch(rocker, 0);
    assert.deepStrictEqual(calls, [
        ["toggleDataBit", 0], ["sound"]
    ]);
    assert.strictEqual(rocker.style.borderTopWidth,
        "calc(var(--unitHeight) * 4)");
    assert.strictEqual(rocker.style.borderBottomWidth,
        "calc(var(--unitHeight) * 11)");

    calls.length = 0;
    sandbox.setSwitch(rocker, 15);
    assert.deepStrictEqual(calls, [
        ["toggleDataBit", 15], ["sound"]
    ]);
    assert.strictEqual(rocker.style.borderTopWidth,
        "calc(var(--unitHeight) * 8)");
    assert.strictEqual(rocker.style.borderBottomWidth,
        "calc(var(--unitHeight) * 7)");
})();

(function productionMachineAdapterKeepsSwitchRegisterInCpuAndSnapshotField() {
    const start = cpuSource.indexOf(
        "var frontPanelMemory = window.yapdpCore.createFrontPanelMemoryAccess({");
    const end = cpuSource.indexOf("\n\n\nfunction initPanel", start);
    assert.ok(start >= 0 && end > start,
        "production machine panel adapter block exists");

    const cpu = { switchRegister: 0x1234, displayAddress: 0 };
    const panelState = PanelState.createPanelState();
    const window = {
        yapdpCore: {
            createFrontPanelMemoryAccess() {
                return { examineDeposit() {} };
            }
        },
        yapdpPanelController: PanelController
    };
    const sandbox = {
        window,
        CPU: cpu,
        panel: {},
        panelState,
        CPU_TYPE: 70,
        STATE_HALT: 3,
        STATE_RUN: 0,
        STATE_STEP: 4,
        IOBASE_18BIT: 0o760000,
        IOBASE_22BIT: 0o17760000,
        IOBASE_UNIBUS: 0o17000000,
        MAX_MEMORY: 0o17000000 - 16384,
        readWordByVirtual() {},
        writeWordByVirtual() {},
        readWordByPhysical() {},
        writeWordByPhysical() {},
        readPSW() {},
        writePSW() {},
        iopage: { reset() {} },
        pdp11MachineControl: {
            run() {},
            step() {},
            halt() {}
        }
    };

    vm.runInNewContext(cpuSource.slice(start, end), sandbox);
    const machinePanel = window.yapdpMachinePanel;

    assert.strictEqual(machinePanel.setSwitchRegister(0xa55a), 0xa55a);
    assert.strictEqual(cpu.switchRegister, 0xa55a,
        "the adapter stores the register on CPU, preserving its serialization owner");
    assert.strictEqual(machinePanel.toggleDataBit(15), 0x255a);
    assert.strictEqual(cpu.switchRegister, 0x255a);
    assert.strictEqual(machinePanel.toggleDataBit(0), 0x255b);
    assert.strictEqual(cpu.switchRegister, 0x255b);

    assert.strictEqual(machinePanel.loadAddressFromSwitches(), true);
    assert.strictEqual(cpu.displayAddress, 0x255b,
        "LOAD ADRS reads the same CPU-owned register used by the rocker adapter");
})();

console.log("Panel switch-register characterization tests: all passed");
