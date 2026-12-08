#!/usr/bin/env node
/**
 * LP11 ON LINE operator-key tests (core device).
 *
 * Drives the real Lp11 Device from src/devices/lp11.js — the production core
 * printer — instead of extracting the old closure, and adds a
 * few source-level guards on the same module for the OFF LINE / sticky ERROR
 * wiring and the READY LED pacing.
 *
 * Behaviour under test:
 *   - the printer starts ON LINE;
 *   - the ON LINE key flips the state and syncs the LED/key ".off" class;
 *   - going OFF LINE mid-print stops the renderer and releases a throttled
 *     guest (DONE restored, receive/transmit interrupt still honoured);
 *   - an LPDB write while OFF LINE is consumed instantly: DONE stays set and
 *     the sticky ERROR bit is latched so the OS driver can report an error;
 *   - reading LPCS clears that sticky ERROR bit;
 *   - an LPCS write preserves DONE/ERROR (only IE is updated);
 *   - returning ON LINE clears a latched ERROR.
 *
 * Run with:  node tests/lp11-online.test.js
 *
 * Exit code 0 = all tests passed, non-zero = failure.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const assert = require("assert");

const { Lp11 } = require(path.join(__dirname, "..", "src", "devices", "lp11.js"));
const DEVICE_PATH = path.join(__dirname, "..", "src", "devices", "lp11.js");
const G60_PATH = path.join(__dirname, "..", "src", "g60printer.js");

const LPCS = 0o4;
const LPDB = 0o6;
const LP_LPCS_DONE = 0x80;
const LP_LPCS_IE = 0x40;
const LP_LPCS_ERR = 0x20;

function makeDevice() {
    const cpu = { interruptRequested: 0, runState: 0 };
    const machine = { host: { cpu } };
    return { cpu, dev: new Lp11(machine, "lp11", { regions: [] }) };
}

function run() {
    const src = fs.readFileSync(DEVICE_PATH, "utf8");

    // --- The ON LINE state starts enabled ------------------------------------
    {
        const { dev } = makeDevice();
        assert.strictEqual(dev.lp11Online, true,
            "the printer must be on line at power-on");
    }

    // --- Pure toggle behaviour: flips the state ------------------------------
    {
        const { dev } = makeDevice();
        dev.onLine();
        assert.strictEqual(dev.lp11Online, false, "ON LINE → OFF LINE");
        dev.onLine();
        assert.strictEqual(dev.lp11Online, true, "OFF LINE → ON LINE");
    }

    // --- Going OFF LINE mid-print stops the renderer -------------------------
    {
        const { dev } = makeDevice();
        let stopped = 0;
        dev.lp11Printer = { stop() { stopped++; }, isBusy() { return true; } };

        dev.onLine(); // OFF LINE
        assert.strictEqual(stopped, 1,
            "going OFF LINE mid-print must stop the current print cycle");
        assert.ok(dev.lpcs & LP_LPCS_DONE,
            "going OFF LINE must release a throttled guest (DONE restored)");
    }

    // --- OFF LINE with IE still raises the printer interrupt -----------------
    {
        const { cpu, dev } = makeDevice();
        dev.access(LPCS, LP_LPCS_IE, false);
        cpu.interruptRequested = 0;

        dev.onLine(); // OFF LINE
        assert.strictEqual(cpu.interruptRequested, 1,
            "restoring DONE while LPCS IE is set must request the interrupt");
    }

    // --- The operator key syncs the LED and key ".off" classes ---------------
    {
        const { dev } = makeDevice();
        const classes = [];
        const led = { classList: { toggle(name, on) { classes.push(["led", name, on]); } } };
        const key = { classList: { toggle(name, on) { classes.push(["key", name, on]); } } };
        const previous = globalThis.document;
        globalThis.document = {
            getElementById(id) {
                if (id === "lp11-online-led") return led;
                if (id === "lp11-online-key") return key;
                return null;
            },
        };
        try {
            dev.onLine(); // OFF LINE
            assert.deepStrictEqual(classes, [["led", "off", true], ["key", "off", true]],
                "OFF LINE must add the .off class to the LED and the key");
            classes.length = 0;
            dev.onLine(); // ON LINE
            assert.deepStrictEqual(classes, [["led", "off", false], ["key", "off", false]],
                "ON LINE must remove the .off class from the LED and the key");
        } finally {
            if (previous === undefined) delete globalThis.document;
            else globalThis.document = previous;
        }
    }

    // --- An LPDB write while OFF LINE is consumed instantly ------------------
    {
        const { dev } = makeDevice();
        dev.onLine(); // OFF LINE
        dev.access(LPDB, "A".charCodeAt(0), false);

        assert.ok(dev.lpcs & LP_LPCS_DONE,
            "an OFF LINE byte is consumed instantly: DONE stays set");
        assert.ok(dev.lpcs & LP_LPCS_ERR,
            "an OFF LINE byte latches the sticky ERROR bit");
        assert.deepStrictEqual(dev.lp11Buffer, [],
            "nothing reaches the paper copy while OFF LINE");
        assert.strictEqual(dev.lp11CurrentLine, "",
            "nothing reaches the current line while OFF LINE");
    }

    // --- A printable LPDB write while ON LINE still reaches the paper copy ---
    {
        const { dev } = makeDevice();
        dev.access(LPDB, "A".charCodeAt(0), false);
        dev.access(LPDB, 0o12, false); // LF completes the line
        assert.deepStrictEqual(dev.lp11Buffer, ["A"],
            "an ON LINE byte prints into the paper copy");
    }

    // --- Reading LPCS clears the sticky ERROR flag ---------------------------
    {
        const { dev } = makeDevice();
        dev.onLine(); // OFF LINE
        dev.access(LPDB, 0x41, false); // latches ERROR
        const lpcs = dev.access(LPCS, -1, false);
        assert.ok(lpcs & LP_LPCS_DONE, "the read still reports DONE");
        assert.ok(!(dev.lpcs & LP_LPCS_ERR),
            "an LPCS read clears the sticky ERROR flag");
    }

    // --- An LPCS write preserves DONE and ERROR (only IE is updated) --------
    {
        const { dev } = makeDevice();
        dev.onLine(); // OFF LINE
        dev.access(LPDB, 0x41, false); // latches ERROR
        assert.ok(dev.lpcs & LP_LPCS_ERR, "ERROR is latched before the write");
        dev.access(LPCS, LP_LPCS_IE, false);
        assert.ok(dev.lpcs & LP_LPCS_DONE,
            "an LPCS write must preserve DONE");
        assert.ok(dev.lpcs & LP_LPCS_ERR,
            "an LPCS write must preserve ERROR");
        assert.ok(dev.lpcs & LP_LPCS_IE, "an LPCS write updates IE");
    }

    // --- Returning ON LINE clears a latched ERROR flag ----------------------
    {
        const { dev } = makeDevice();
        dev.onLine(); // OFF LINE
        dev.access(LPDB, 0x41, false); // latches ERROR
        dev.onLine(); // ON LINE
        assert.ok(!(dev.lpcs & LP_LPCS_ERR),
            "returning ON LINE must clear the latched ERROR flag");
    }

    // --- Source-level wiring of the OFF LINE / READY paths -----------------
    assert.ok(/this\.lp11Online\s*=\s*true\s*;/.test(src),
        "the device must start with lp11Online = true");
    assert.ok(/if\s*\(\s*this\.lp11Online\s*\)\s*\{/.test(src),
        "the LPDB print path must be gated on lp11Online");
    assert.ok(/lpcs\s*&=\s*~LP_LPCS_DONE/.test(src),
        "an LPDB write of a printable byte must clear DONE (throttle the CPU)");
    assert.ok(/lpcs\s*\|=\s*LP_LPCS_DONE/.test(src),
        "DONE must be re-asserted on character consumption / instant drop");
    assert.ok(/const\s+LP_LPCS_ERR\s*=/.test(src),
        "LPCS must define a sticky ERROR bit");
    assert.ok(/LP_LPCS_DONE\s*\|\s*LP_LPCS_ERR/.test(src),
        "the not-ready LPDB write must latch the ERROR flag (DONE stays set)");
    assert.ok(/lpcs\s*&=\s*~LP_LPCS_ERR/.test(src),
        "an LPCS read must clear the sticky ERROR flag");
    assert.ok(/\(this\.lpcs\s*&\s*\(LP_LPCS_DONE\s*\|\s*LP_LPCS_ERR\)\)/.test(src),
        "an LPCS write must preserve DONE and ERROR (only IE is updated)");
    assert.ok(/wasOnline\s*=\s*this\.lp11Online/.test(src) &&
        /lp11Printer\.stop\(\)/.test(src),
        "going OFF LINE mid-print must stop the current print cycle");
    assert.ok(/classList\.toggle\("off",\s*!this\.lp11Online\)/.test(src),
        "the ON LINE toggle must sync the LED/key .off class");

    // --- The READY LED is driven from the printer's busy state --------------
    const g60 = fs.readFileSync(G60_PATH, "utf8");
    assert.ok(/this\.isBusy\s*=\s*function\s*\(\)/.test(g60),
        "G60Printer must expose isBusy() so the READY LED can track printing");
    assert.ok(/lp11Printer\.isBusy/.test(src),
        "the LP11 ready ticker must poll lp11Printer.isBusy()");
    assert.ok(/setInterval\(tick,\s*120\)/.test(src),
        "the LP11 ready ticker must poll on an interval to sync the READY LED");
    assert.ok(/classList\.toggle\("busy",\s*busy\)/.test(src),
        "the READY LED must get the .busy class while the printer is printing");

    // --- The G60 instance keeps the fast pacing and composes glyphs ---------
    {
        const optsStart = src.indexOf('new window.G60Printer("lp11_printer"');
        assert.ok(optsStart !== -1, "the LP11 must create its G60Printer instance");
        const optsEnd = src.indexOf("});", optsStart);
        assert.ok(optsEnd !== -1 && optsEnd > optsStart,
            "the LP11 G60 options block must be closed");
        const opts = src.slice(optsStart, optsEnd);
        assert.ok(/onChar:\s*function\s*\(\s*\)/.test(opts),
            "the LP11 G60 instance must wire an onChar callback that re-asserts DONE");
        assert.ok(/charsPerTick:\s*3/.test(opts),
            "the LP11 G60 instance must keep the fast charsPerTick pacing");
    }

    console.log("lp11-online.test.js: all tests passed");
}

run();
