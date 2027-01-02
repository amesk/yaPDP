#!/usr/bin/env node
"use strict";

// Unit tests for the extracted front-panel memory command implementation.
const assert = require("assert");
const memory = require("../src/core/front-panel-memory.js");

const IOBASE_18BIT = 0o760000;
const IOBASE_22BIT = 0o17760000;
const IOBASE_UNIBUS = 0o17000000;
const MAX_MEMORY = IOBASE_UNIBUS - 16384;

function createHarness(overrides) {
    const calls = [];
    const trapStates = [];
    const CPU = Object.assign({
        trapPSW: 0x1234,
        displayAddress: 0,
        mmuMode: 0,
        displayDataPaths: 0,
        PSW: 0x4567
    }, overrides && overrides.CPU);
    const panel = Object.assign({
        rotary0: 0,
        autoIncr: 0
    }, overrides && overrides.panel);

    const access = Object.assign({
        readWordByVirtual(address) {
            trapStates.push(CPU.trapPSW);
            calls.push(["readVirtual", address]);
            return 0x1357;
        },
        writeWordByVirtual(address, value) {
            trapStates.push(CPU.trapPSW);
            calls.push(["writeVirtual", address, value]);
            return 0;
        },
        readWordByPhysical(address) {
            trapStates.push(CPU.trapPSW);
            calls.push(["readPhysical", address]);
            return 0x2468;
        },
        writeWordByPhysical(address, value) {
            trapStates.push(CPU.trapPSW);
            calls.push(["writePhysical", address, value]);
            return 0;
        },
        readPSW() {
            trapStates.push(CPU.trapPSW);
            calls.push(["readPSW"]);
            return 0x00e5;
        },
        writePSW(value) {
            trapStates.push(CPU.trapPSW);
            calls.push(["writePSW", value]);
        }
    }, overrides && overrides.access);

    const operation = memory.createFrontPanelMemoryAccess(Object.assign({
        cpu: CPU,
        panel,
        cpuType: 70,
        IOBASE_18BIT,
        IOBASE_22BIT,
        IOBASE_UNIBUS,
        MAX_MEMORY
    }, access));

    return {
        CPU,
        panel,
        calls,
        trapStates,
        examineDeposit: operation.examineDeposit
    };
}

(function virtualExamineUsesSelectedMmuModeAndRestoresTrapState() {
    const h = createHarness({
        CPU: { displayAddress: 0x1234 },
        panel: { rotary0: 4, autoIncr: 1 }
    });

    h.examineDeposit(-1);

    assert.strictEqual(h.CPU.displayAddress, 0x1236);
    assert.strictEqual(h.CPU.mmuMode, 3);
    assert.deepStrictEqual(h.calls[0], ["readVirtual", 70198]);
    assert.strictEqual(h.CPU.displayDataPaths, 0x1357);
    assert.strictEqual(h.panel.autoIncr, 1);
    assert.deepStrictEqual(h.trapStates, [-2, 0x1234]);
    assert.strictEqual(h.CPU.trapPSW, 0x1234);
    assert.deepStrictEqual(h.calls[1], ["writePSW", 0x4567]);
})();

(function physicalIoPageAutoIncrementWrapsAtLastRegister() {
    const h = createHarness({
        CPU: { displayAddress: 0o17777717 },
        panel: { autoIncr: 1 }
    });

    h.examineDeposit(-1);

    assert.strictEqual(h.CPU.displayAddress, 0o17777700);
    assert.deepStrictEqual(h.calls[0], ["readPhysical", 4194240]);
})();

(function invalidOddPhysicalAddressSetsAddressErrorWithoutReplacingData() {
    const h = createHarness({
        CPU: { displayAddress: 1, displayDataPaths: 0x7777 }
    });

    h.examineDeposit(-1);

    assert.strictEqual(h.CPU.displayAddress, 0x400001);
    assert.strictEqual(h.panel.autoIncr, 0);
    assert.strictEqual(h.CPU.displayDataPaths, 0x7777);
    assert.deepStrictEqual(h.calls, [["writePSW", 0x4567]]);
    assert.strictEqual(h.CPU.trapPSW, 0x1234);
})();

(function failedPhysicalPswWriteReadsBackThePswValue() {
    const h = createHarness({
        CPU: { displayAddress: 0o17777776 },
        access: {
            writeWordByPhysical(address, value) {
                h.trapStates.push(h.CPU.trapPSW);
                h.calls.push(["writePhysical", address, value]);
                return -1;
            }
        }
    });

    h.examineDeposit(0xaaaa);

    assert.deepStrictEqual(h.calls, [
        ["writePhysical", 4194302, 0xaaaa],
        ["readPSW"],
        ["writePSW", 0x4567]
    ]);
    assert.strictEqual(h.CPU.displayDataPaths, 0x00e5);
    assert.strictEqual(h.panel.autoIncr, 2);
    assert.deepStrictEqual(h.trapStates, [-2, -2, 0x1234]);
    assert.strictEqual(h.CPU.trapPSW, 0x1234);
})();

(function virtualDepositMasksWordAndPreservesItsOwnAutoIncrementLatch() {
    const h = createHarness({
        CPU: { displayAddress: 0xfffe },
        panel: { rotary0: 4, autoIncr: 2 }
    });

    h.examineDeposit(0x1abcd);

    assert.deepStrictEqual(h.calls[0], ["writeVirtual", 65536, 0xabcd]);
    assert.strictEqual(h.CPU.displayAddress, 0);
    assert.strictEqual(h.CPU.mmuMode, 3);
    assert.strictEqual(h.CPU.displayDataPaths, 0xabcd);
    assert.strictEqual(h.panel.autoIncr, 2);
    assert.deepStrictEqual(h.trapStates, [-2, 0x1234]);
    assert.strictEqual(h.CPU.trapPSW, 0x1234);
})();

(function examineDoesNotConsumeDepositOnlyAutoIncrementLatch() {
    const h = createHarness({
        CPU: { displayAddress: 0x2000 },
        panel: { autoIncr: 2 }
    });

    h.examineDeposit(-1);

    assert.deepStrictEqual(h.calls[0], ["readPhysical", 0x2000]);
    assert.strictEqual(h.CPU.displayAddress, 0x2000);
    assert.strictEqual(h.panel.autoIncr, 1);
})();

(function depositDoesNotConsumeExamineOnlyAutoIncrementLatch() {
    const h = createHarness({
        CPU: { displayAddress: 0x3000 },
        panel: { autoIncr: 1 }
    });

    h.examineDeposit(0x55aa);

    assert.deepStrictEqual(h.calls[0], ["writePhysical", 0x3000, 0x55aa]);
    assert.strictEqual(h.CPU.displayAddress, 0x3000);
    assert.strictEqual(h.panel.autoIncr, 2);
})();

(function legacyEighteenBitCpuMapsIoPageIntoTwentyTwoBitAddressSpace() {
    const h = createHarness({
        CPU: { displayAddress: IOBASE_18BIT }
    });
    const oldCpu = memory.createFrontPanelMemoryAccess({
        cpu: h.CPU,
        panel: h.panel,
        cpuType: 45,
        IOBASE_18BIT,
        IOBASE_22BIT,
        IOBASE_UNIBUS,
        MAX_MEMORY,
        readWordByVirtual() {},
        writeWordByVirtual() {},
        readWordByPhysical(address) {
            h.calls.push(["readPhysical18", address]);
            return 0;
        },
        writeWordByPhysical() {},
        readPSW() { return 0; },
        writePSW() {}
    });

    oldCpu.examineDeposit(-1);

    assert.deepStrictEqual(h.calls[0], ["readPhysical18", IOBASE_18BIT | IOBASE_22BIT]);
})();

(function constructorRejectsMissingMachineDependencies() {
    assert.throws(() => memory.createFrontPanelMemoryAccess(), TypeError);
})();

console.log("panel-commands: all tests passed");
