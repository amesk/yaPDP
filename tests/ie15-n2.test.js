#!/usr/bin/env node
/**
 * 15IE-00-013 KOI-7 N2 ("N2") mode tests.
 *
 * The historical 15IE switches its character register with the SO (0x0E) and
 * SI (0x0F) shift codes. Soviet software (RAFOS, the Electronics games) was
 * written for the terminals' N2 variant instead: ONE register, no shift codes,
 * 0x60-0x7E drawing the uppercase Cyrillic letters, 0x40-0x5F left Latin,
 * 0x24 = currency sign, 0x5E = logical NOT and 0x7F = DEL (not the filled
 * cell the SO/SI mode uses for its pieces).
 *
 * The mode is a CONFIGURATION switch (Config.ie15N2), so it is pinned here in
 * both halves: the terminal behaviour (loaded in a VM, exactly like
 * tests/ie15.test.js) and the config field (src/config.js in a VM, exactly
 * like tests/config.test.js). The default must stay the SO/SI mode.
 *
 * Run with:  node tests/ie15-n2.test.js
 *
 * Exit code 0 = all tests passed, non-zero = failure.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const CORE_PATH = path.join(__dirname, "..", "src", "terminal-core.js");
const VT52_PATH = path.join(__dirname, "..", "src", "vt52.js");
const IE15_PATH = path.join(__dirname, "..", "src", "dialect", "ie15.js");
const CONFIG_PATH = path.join(__dirname, "..", "src", "config.js");

const SO = 0x0e;  // Shift Out — RUS register in the SO/SI mode
const SI = 0x0f;  // Shift In  — LAT register in the SO/SI mode
const DEL = 0x7f; // 0x7F: the fill cell in SO/SI mode, DEL in N2

// The N2 table, written out independently of the module: 0x60-0x7E.
const N2_GOLDEN =
    "\u042E\u0410\u0411\u0426\u0414\u0415\u0424\u0413\u0425\u0418" +
    "\u0419\u041A\u041B\u041C\u041D\u041E\u041F\u042F\u0420\u0421" +
    "\u0422\u0423\u0416\u0412\u042C\u042B\u0417\u0428\u042D\u0429" +
    "\u0427";

function makeTextArea() {
    return {
        value: "",
        style: {},
        tabIndex: 0,
        setSelectionRange() {},
        addEventListener() {},
        focus() {},
        scrollTop: 0,
        scrollHeight: 0,
    };
}

/**
 * Build one 15IE terminal in screen mode. `n2` selects the option the host
 * passes through initVT52Page() (`n2Mode`).
 */
function makeIe15(n2) {
    const sandbox = { console, window: {} };
    // Paused: the constructor then skips its blink interval, which would keep
    // this Node process alive.
    sandbox.window.EmulationControl = { isPaused: () => true };
    vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(CORE_PATH, "utf8"), sandbox);
    vm.runInContext(fs.readFileSync(VT52_PATH, "utf8"), sandbox);
    vm.runInContext(fs.readFileSync(IE15_PATH, "utf8"), sandbox);

    const unit = 15;
    sandbox.window.ie15Initialize(unit, () => {}, makeTextArea(), null,
        n2 ? { n2Mode: true } : {});
    const term = sandbox.window.ie15Get(unit);

    term.modes.screen = true;
    term.screen = [[]];
    term.cursorRow = 0;
    term.cursorCol = 0;

    return {
        sandbox,
        term,
        write: (data) => sandbox.window.ie15Write(unit, data),
    };
}

/** The stored code points of one row, trimmed of the caret padding. */
function rowCodes(term, row) {
    const cells = (term.screen[row] || []).map((cell) => cell.c);
    while (cells.length && cells[cells.length - 1] === 0x20) cells.pop();
    return cells;
}

function rowText(term, row) {
    return rowCodes(term, row).map((c) => String.fromCharCode(c)).join("");
}

/** Copy a vm-realm array through the HOST prototype for deepStrictEqual. */
function host(arr) {
    return Array.prototype.slice.call(arr);
}

function loadConfig() {
    const sandbox = { console };
    vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(CONFIG_PATH, "utf8"), sandbox);
    return sandbox.Config;
}

function plain(value) {
    return JSON.parse(JSON.stringify(value));
}

function makeStorage(init) {
    const map = new Map(Object.entries(init || {}));
    return {
        getItem: (k) => (map.has(k) ? map.get(k) : null),
        setItem: (k, v) => map.set(k, String(v)),
        removeItem: (k) => map.delete(k),
    };
}

function run() {
    // ---- the option itself ------------------------------------------------
    {
        assert.strictEqual(makeIe15(false).term.n2, false,
            "the SO/SI mode is the default");
        assert.strictEqual(makeIe15(true).term.n2, true,
            "n2Mode: true turns the N2 character set on");
    }

    // ---- golden table: 0x60-0x7E -> uppercase Cyrillic, no SO/SI --------
    {
        const { term, write } = makeIe15(true);
        let bytes = "";
        for (let code = 0x60; code <= 0x7E; code++) bytes += String.fromCharCode(code);
        write(bytes);

        const expected = [];
        for (let i = 0; i < N2_GOLDEN.length; i++) expected.push(N2_GOLDEN.charCodeAt(i));
        assert.deepStrictEqual(rowCodes(term, 0), expected,
            "0x60-0x7E draw the N2 uppercase Cyrillic row");
        assert.strictEqual(term.cyrillic, false,
            "the N2 register is not a shift state at all");
    }

    // ---- 0x40-0x5F stays Latin (0x5E is the logical NOT) -----------------
    {
        const { term, write } = makeIe15(true);
        write("@AZ_");
        assert.strictEqual(rowText(term, 0), "@AZ_",
            "0x40-0x5F keep the Latin glyphs in N2");
        write(String.fromCharCode(0x5E));
        assert.deepStrictEqual(rowCodes(term, 0), [0x40, 0x41, 0x5A, 0x5F, 0x00AC],
            "0x5E draws the logical NOT in N2");
    }

    // ---- 0x24 is the currency sign ---------------------------------------
    {
        const { term, write } = makeIe15(true);
        write("$");
        assert.deepStrictEqual(rowCodes(term, 0), [0x00A4],
            "0x24 draws the currency sign in N2");
    }

    // ---- 0x7F is DEL, never the filled cell ------------------------------
    {
        const { term, write } = makeIe15(true);
        write(String.fromCharCode(DEL) + "AB");
        assert.deepStrictEqual(rowCodes(term, 0), [0x41, 0x42],
            "0x7F is DEL in N2 and draws no fill glyph");
    }

    // ---- SO/SI change nothing in N2 --------------------------------------
    {
        const { term, write } = makeIe15(true);
        write(String.fromCharCode(SO) + "q");
        assert.strictEqual(rowText(term, 0), "\u042F",
            "SO is not a shift control in N2: 0x71 is the N2 letter");
        assert.strictEqual(term.cyrillic, false, "SO does not move the register");
        assert.strictEqual(term.graphics.activeSet, 0,
            "SO does not reach the base class's G0/G1 switch either");

        // SI after SO: still nothing moves, and the next byte is the letter.
        write(String.fromCharCode(SI) + "@");
        assert.strictEqual(rowText(term, 0), "\u042F@",
            "SI is ignored in N2 and printing continues");
    }

    // ---- RUS/LAT keys: the switch and the lamps move, nothing is sent -----
    {
        const { term } = makeIe15(true);
        const rig = { attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } };
        term.rigEl = rig;

        assert.strictEqual(term.setKeyboardLayout(true), null,
            "N2 never reports a shift: RUS returns null (no SO)");
        assert.strictEqual(term.kbdCyrillic, true,
            "RUS still moves the local keyboard layout in N2");
        assert.strictEqual(rig.attrs["data-kbd"], "rus",
            "RUS still lights the RUS lamp in N2");
        assert.strictEqual(term.setKeyboardLayout(true), null,
            "a repeated RUS click reports nothing");

        assert.strictEqual(term.setKeyboardLayout(false), null,
            "N2 never reports a shift: LAT returns null (no SI)");
        assert.strictEqual(term.kbdCyrillic, false,
            "LAT still moves the local keyboard layout in N2");
        assert.strictEqual(rig.attrs["data-kbd"], "lat",
            "LAT still lights the LAT lamp in N2");
    }

    // ---- typed keys: one byte, no SO/SI prefix ----------------------------
    {
        const { term } = makeIe15(true);
        // Cyrillic ef: the N2 byte is 0x66 (the 0x40 half + 0x20).
        assert.deepStrictEqual(host(term.encodeLocalKeys("\u0444")), [0x66],
            "Cyrillic travels as its N2 byte, with no SO prefix");
        assert.deepStrictEqual(host(term.encodeLocalKeys("\u0424")), [0x66],
            "the uppercase form encodes the same way");
        assert.deepStrictEqual(host(term.encodeLocalKeys("q")), [0x51],
            "Latin a-z is sent as the capital on the key, no SI prefix");
        assert.deepStrictEqual(host(term.encodeLocalKeys("a")), [0x41],
            "a -> A");
        assert.strictEqual(term.encodeLocalKeys("5"), null,
            "a digit keeps the host's ASCII path");
        assert.strictEqual(term.encodeLocalKeys("["), null,
            "punctuation keeps the host's ASCII path");
        assert.deepStrictEqual(host(term.encodeLocalKeys("\u0451")), [],
            "Cyrillic outside KOI-7 is swallowed, as in SO/SI mode");
        assert.strictEqual(term.kbdCyrillic, false,
            "the local switch is not moved in N2");
    }

    // ---- encodeKeyboardKey in N2 ------------------------------------------
    {
        const { term } = makeIe15(true);
        assert.strictEqual(term.encodeKeyboardKey("\u0444"), 0x66,
            "Cyrillic -> its N2 byte");
        assert.strictEqual(term.encodeKeyboardKey("a"), 0x41,
            "a -> the capital byte");
        assert.strictEqual(term.encodeKeyboardKey("5"), null,
            "a digit is left to the ASCII path");

        // The same answers with the automatic RUS/LAT follow off: N2 reads
        // the local RUS/LAT switch, never the auto follow.
        term.autoRusLat = false;
        assert.strictEqual(term.encodeKeyboardKey("\u0444"), 0x66,
            "N2 encoding does not depend on the auto follow");
        assert.deepStrictEqual(host(term.encodeLocalKeys("b")), [0x42],
            "encodeLocalKeys keeps one byte per key with the follow off (LAT)");
    }

    // ---- the local RUS/LAT switch selects the alphabet, never a shift ----
    {
        const { term } = makeIe15(true);
        term.setKeyboardLayout(true); // RUS

        // The Latin key position carries its KOI-7 letter: F (0x46) -> 0x66.
        assert.deepStrictEqual(host(term.encodeLocalKeys("f")), [0x66],
            "RUS: the F key sends its KOI-7 letter (0x66), with no SO prefix");
        assert.deepStrictEqual(host(term.encodeLocalKeys("F")), [0x66],
            "RUS: the capital F encodes the same way");
        assert.deepStrictEqual(host(term.encodeLocalKeys("q")), [0x71],
            "RUS: the Q key sends its KOI-7 letter (0x71)");
        assert.strictEqual(term.encodeKeyboardKey("f"), 0x66,
            "encodeKeyboardKey follows the local RUS switch");

        term.setKeyboardLayout(false); // LAT
        assert.deepStrictEqual(host(term.encodeLocalKeys("f")), [0x46],
            "LAT: F goes out as the printed capital, with no SI prefix");
        assert.deepStrictEqual(host(term.encodeLocalKeys("q")), [0x51],
            "LAT: Q goes out as 0x51");
        assert.strictEqual(term.encodeKeyboardKey("f"), 0x46,
            "encodeKeyboardKey follows the local LAT switch");

        // A Cyrillic key carries its own code whatever the switch says.
        term.setKeyboardLayout(true);
        assert.deepStrictEqual(host(term.encodeLocalKeys("\u0444")), [0x66],
            "a Cyrillic key keeps its N2 byte with RUS on");
        term.setKeyboardLayout(false);
        assert.deepStrictEqual(host(term.encodeLocalKeys("\u0444")), [0x66],
            "a Cyrillic key keeps its N2 byte with LAT on");

        // Neither position may ever emit a shift code: every answer is one
        // byte in 0x41-0x7E, never 0x0E / 0x0F.
        for (const key of ["f", "q", "\u0444", "z"]) {
            for (const on of [true, false]) {
                term.setKeyboardLayout(on);
                const seq = host(term.encodeLocalKeys(key));
                assert.ok(seq.indexOf(SO) === -1 && seq.indexOf(SI) === -1,
                    "no SO/SI prefix in N2 for " + JSON.stringify(key));
            }
        }
    }

    // ---- REGRESSION: the default (SO/SI) terminal is unchanged -----------
    {
        const { term, write } = makeIe15(false);
        const rig = { attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } };
        term.rigEl = rig;
        write(String.fromCharCode(SO) + "wa");
        assert.strictEqual(rowText(term, 0), "\u0412\u0410",
            "without the option SO still selects the Cyrillic register");
        assert.strictEqual(term.setKeyboardLayout(true), SO,
            "without the option RUS still reports SO");
        assert.strictEqual(term.kbdCyrillic, true,
            "RUS still moves the local keyboard layout");
        assert.strictEqual(rig.attrs["data-kbd"], "rus",
            "RUS still lights the RUS lamp");
        assert.strictEqual(term.setKeyboardLayout(false), SI,
            "and LAT still reports SI");
        assert.strictEqual(rig.attrs["data-kbd"], "lat",
            "LAT still lights the LAT lamp");
        write(String.fromCharCode(SO, DEL));
        assert.deepStrictEqual(rowCodes(term, 0).slice(2), [0x2588],
            "without the option 0x7F is still the filled cell");

        // The N2 table is a separate static map, not a rewrite of the old one.
        const IE15 = term.constructor;
        assert.strictEqual(IE15.KOI7_MAP[0x7F], 0x2588,
            "the SO/SI map keeps the fill cell");
        assert.strictEqual(IE15.KOI7_N2_MAP[0x7F], undefined,
            "the N2 map has no fill cell");
        assert.strictEqual(IE15.KOI7_N2_MAP[0x24], 0x00A4,
            "the N2 map carries the currency sign");
        assert.strictEqual(IE15.KOI7_N2_MAP[0x5E], 0x00AC,
            "the N2 map carries the logical NOT");
    }

    // ---- config: default, coercion, persistence --------------------------
    {
        const C = loadConfig();
        assert.deepStrictEqual(plain(C.DEFAULTS.ie15N2), [false, false, false],
            "ie15N2 defaults to the SO/SI mode in every slot");
        assert.deepStrictEqual(plain(C.validate(null)).ie15N2, [false, false, false],
            "null -> the SO/SI mode in every slot");
        assert.deepStrictEqual(plain(C.validate({})).ie15N2, [false, false, false],
            "{} -> the SO/SI mode in every slot");
        // A legacy scalar broadcasts to all three terminal slots.
        assert.deepStrictEqual(plain(C.validate({ ie15N2: 1 }).ie15N2), [true, true, true],
            "1 -> true in every slot");
        assert.deepStrictEqual(plain(C.validate({ ie15N2: 0 }).ie15N2), [false, false, false],
            "0 -> false in every slot");
        assert.deepStrictEqual(plain(C.validate({ ie15N2: "yes" }).ie15N2),
            [true, true, true], "a garbage scalar is normalized to a boolean");
        assert.deepStrictEqual(plain(C.validate({ ie15N2: [true, false, true] }).ie15N2),
            [true, false, true], "per-slot N2 flags survive validation");

        const storage = makeStorage();
        C.save(C.validate({ consoleType: "ie15", ie15N2: [true, false, true] }), storage);
        const back = C.load(storage);
        assert.strictEqual(back.consoleType, "ie15", "the console type survives");
        assert.deepStrictEqual(plain(back.ie15N2), [true, false, true],
            "ie15N2 survives save/load per slot");
        // An older saved config with the scalar form migrates to all slots.
        const legacy = makeStorage({
            "yapdp.config.v1": JSON.stringify({ consoleType: "ie15", ie15N2: true })
        });
        assert.deepStrictEqual(plain(C.load(legacy).ie15N2), [true, true, true],
            "legacy scalar ie15N2 broadcasts to all slots");

        const reset = C.reset(storage);
        assert.deepStrictEqual(plain(reset.ie15N2), [false, false, false],
            "reset returns the SO/SI mode in every slot");
        assert.deepStrictEqual(plain(C.load(storage).ie15N2), [false, false, false],
            "after reset the stored config is gone");

        // The live snapshot follows set() like every other flag.
        assert.deepStrictEqual(plain(C.get().ie15N2), [false, false, false],
            "the snapshot starts off in every slot");
        C.set({ ie15N2: true });
        assert.deepStrictEqual(plain(C.get().ie15N2), [true, true, true],
            "set() broadcasts a legacy scalar to every slot");
        C.set({ ie15N2: false });
    }

    console.log("ie15-n2.test.js: all tests passed");
}

run();
