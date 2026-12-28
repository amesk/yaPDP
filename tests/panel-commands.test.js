#!/usr/bin/env node
/**
 * Characterization tests for the existing front-panel EXAM/DEP operation.
 *
 * The function is still part of the legacy panel script. These tests pin its
 * observable address, MMU, auto-increment and error-path behaviour before it
 * is moved behind a DOM-independent Panel API.
 */
"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.join(__dirname, "..");
const panelSource = fs.readFileSync(
    path.join(ROOT, "src", "pdp11-panel.js"), "utf8"
);
const match = panelSource.match(/function examineDeposit\(data\) \{[\s\S]*?\n\}/);
assert.ok(match, "the legacy panel must define examineDeposit(data)");

const IOBASE_18BIT = 0o760000;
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

    const context = {
        CPU,
        panel,
        CPU_TYPE: 70,
        IOBASE_18BIT,
        IOBASE_UNIBUS,
        MAX_MEMORY,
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
    };
    vm.runInNewContext(match[0], context);
    return { examineDeposit: context.examineDeposit, CPU, panel, calls, trapStates };
}

function run() {
    // Virtual address mode applies the rotary's MMU mode and its address bank.
    {
        const h = createHarness({
            CPU: { displayAddress: 0x1234 },
            panel: { rotary0: 4, autoIncr: 1 }
        });
        h.examineDeposit(-1);
        assert.strictEqual(h.CPU.displayAddress, 0x1236,
            "virtual EXAM auto-increments before applying the selected bank");
        assert.strictEqual(h.CPU.mmuMode, 3,
            "rotary position 4 selects the supervisor virtual mode");
        assert.strictEqual(h.calls[0].join("|"), "readVirtual|70198");
        assert.strictEqual(h.CPU.displayDataPaths, 0x1357);
        assert.strictEqual(h.panel.autoIncr, 1,
            "a successful EXAM arms the next EXAM auto-increment");
        assert.strictEqual(h.CPU.trapPSW, 0x1234,
            "temporary trap suppression is always restored");
        assert.strictEqual(h.calls[1].join("|"), "writePSW|17767");
    }

    // Physical I/O-page register addresses advance by one byte and wrap.
    {
        const h = createHarness({
            CPU: { displayAddress: 0o17777717 },
            panel: { rotary0: 0, autoIncr: 1 }
        });
        h.examineDeposit(-1);
        assert.strictEqual(h.CPU.displayAddress, 0o17777700,
            "the physical register window wraps after its final register");
        assert.strictEqual(h.calls[0].join("|"), "readPhysical|4194240");
    }

    // An odd physical address below the Unibus I/O page raises ADRS ERR.
    {
        const h = createHarness({
            CPU: { displayAddress: 1 },
            panel: { rotary0: 0, autoIncr: 0 }
        });
        h.examineDeposit(-1);
        assert.strictEqual(h.CPU.displayAddress, 0x400001,
            "an invalid odd physical address sets the address-error indicator bit");
        assert.strictEqual(h.panel.autoIncr, 0,
            "a failed EXAM clears auto-increment");
        assert.strictEqual(h.CPU.displayDataPaths, 0,
            "a failed EXAM does not replace the displayed data");
    }

    // A failed physical write to the PSW is special: the panel reads it back.
    {
        const h = createHarness({
            CPU: { displayAddress: 0o17777776 },
            panel: { rotary0: 0, autoIncr: 0 }
        });
        h.calls.length = 0;
        h.CPU.displayAddress = 0o17777776;
        // Replace the normal write result with the PSW-register write error.
        const context = {
            CPU: h.CPU,
            panel: h.panel,
            CPU_TYPE: 70,
            IOBASE_18BIT,
            IOBASE_UNIBUS,
            MAX_MEMORY,
            readWordByVirtual() { throw new Error("unexpected virtual read"); },
            writeWordByVirtual() { throw new Error("unexpected virtual write"); },
            readWordByPhysical() { throw new Error("unexpected physical read"); },
            writeWordByPhysical(address, value) {
                h.calls.push(["writePhysical", address, value]);
                return -1;
            },
            readPSW() {
                h.calls.push(["readPSW"]);
                return 0x00e5;
            },
            writePSW(value) {
                h.calls.push(["writePSW", value]);
            }
        };
        vm.runInNewContext(match[0], context);
        context.examineDeposit(0xaaaa);
        assert.strictEqual(h.calls[0].join("|"), "writePhysical|4194302|43690");
        assert.strictEqual(h.calls[1].join("|"), "readPSW");
        assert.strictEqual(h.CPU.displayDataPaths, 0x00e5,
            "the PSW value is displayed after the special write path");
    }


    // DEP uses its own auto-increment latch and masks the deposited value to
    // one PDP-11 word, including in virtual address mode.
    {
        const h = createHarness({
            CPU: { displayAddress: 0xfffe },
            panel: { rotary0: 4, autoIncr: 2 }
        });
        h.examineDeposit(0x1abcd);
        assert.strictEqual(h.calls[0].join("|"), "writeVirtual|65536|43981");
        assert.strictEqual(h.CPU.displayAddress, 0,
            "virtual address display is reduced to 16 bits after access");
        assert.strictEqual(h.CPU.mmuMode, 3);
        assert.strictEqual(h.CPU.displayDataPaths, 0xabcd);
        assert.strictEqual(h.panel.autoIncr, 2,
            "a successful DEP arms only the DEP auto-increment latch");
        assert.deepStrictEqual(h.trapStates, [-2, 0x1234],
            "trap handling is suppressed for the access and restored before PSW mode writeback");
    }

    // EXAM must not consume a DEP-only auto-increment latch.
    {
        const h = createHarness({
            CPU: { displayAddress: 0x2000 },
            panel: { rotary0: 0, autoIncr: 2 }
        });
        h.examineDeposit(-1);
        assert.strictEqual(h.calls[0].join("|"), "readPhysical|8192");
        assert.strictEqual(h.CPU.displayAddress, 0x2000);
        assert.strictEqual(h.panel.autoIncr, 1,
            "successful EXAM replaces the latch with the EXAM mask");
    }

    // DEP must not consume an EXAM-only auto-increment latch.
    {
        const h = createHarness({
            CPU: { displayAddress: 0x3000 },
            panel: { rotary0: 0, autoIncr: 1 }
        });
        h.examineDeposit(0x55aa);
        assert.strictEqual(h.calls[0].join("|"), "writePhysical|12288|21930");
        assert.strictEqual(h.CPU.displayAddress, 0x3000);
        assert.strictEqual(h.panel.autoIncr, 2,
            "successful DEP replaces the latch with the DEP mask");
    }

    console.log("panel-commands: all tests passed");
}

run();
