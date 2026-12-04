#!/usr/bin/env node
/**
 * 15IE-00-013 terminal dialect tests.
 *
 * The 15IE-00-013 is the Soviet VT52-class video terminal: the VT52 command
 * set over the KOI-7 N2 (GOST 19768-74) character generator. SO (0x0E)
 * selects the RUS (Cyrillic) register, SI (0x0F) returns to LAT (Latin), both
 * code halves
 * (0x40-0x5F and 0x60-0x7F) carry the same 32 letters and 0x7F is the filled
 * cell the Electronics games draw their pieces with. The VT52 ESC F / ESC G
 * graphics pair is decoded but changes nothing: this tube has no DEC Special
 * Graphics set, so the byte after it prints from the selected register.
 *
 * Loads the real production modules (src/terminal-core.js, src/vt52.js,
 * src/dialect/ie15.js) in an isolated VM context — the same page order as
 * pdp11.html — and inspects the screen buffer directly.
 *
 * The regression half of the suite guards the DEFAULT terminal: a DECscope
 * VT52 must keep treating SO/SI as the G0/G1 selectors (DEC Special
 * Graphics), so fitting a 15IE cannot change an existing machine.
 *
 * Run with:  node tests/ie15.test.js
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

const SO = "\x0e";  // Shift Out — RUS (Cyrillic) register on the 15IE
const SI = "\x0f";  // Shift In  — LAT (Latin) register on the 15IE
const ESC = "\x1b";

/**
 * Load the engine and both dialects into a VM sandbox, in page order.
 * `withIe15` selects a 15IE bench; false builds a DECscope-only page, which
 * is what the VT52 regression checks need.
 */
function loadTerminals(sandbox, withIe15) {
    vm.runInContext(fs.readFileSync(CORE_PATH, "utf8"), sandbox);
    vm.runInContext(fs.readFileSync(VT52_PATH, "utf8"), sandbox);
    if (withIe15) {
        vm.runInContext(fs.readFileSync(IE15_PATH, "utf8"), sandbox);
    }
}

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

/** Fresh 15IE terminal in forced screen mode with one empty row. */
function makeIe15() {
    const sandbox = { console, window: {} };
    vm.createContext(sandbox);
    loadTerminals(sandbox, true);

    const unit = 15;
    sandbox.window.ie15Initialize(unit, () => {}, makeTextArea(), null, {});
    const term = sandbox.window.ie15Get(unit);

    term.modes.screen = true;
    term.screen = [[]];
    term.cursorRow = 0;
    term.cursorCol = 0;
    term.overHang = 0;

    return {
        sandbox,
        term,
        write: (data) => sandbox.window.ie15Write(unit, data),
    };
}

/** Fresh DECscope VT52 terminal (the default machine) in screen mode. */
function makeVt52() {
    const sandbox = { console, window: {} };
    vm.createContext(sandbox);
    loadTerminals(sandbox, false);

    const unit = 52;
    sandbox.window.vt52Initialize(unit, () => {}, makeTextArea(), null, {});
    const term = sandbox.window.vt52Get(unit);

    term.modes.screen = true;
    term.screen = [[]];
    term.cursorRow = 0;
    term.cursorCol = 0;
    term.overHang = 0;

    return {
        sandbox,
        term,
        write: (data) => sandbox.window.vt52Write(unit, data),
    };
}

/**
 * The text of one screen row, built from the stored code points.
 *
 * render() pads the buffer up to and including the cursor column (the cell
 * under the caret is part of the row), so the padding is trimmed here — the
 * checks are about glyphs, not about the caret's empty cell.
 */
function rowText(term, row) {
    return (term.screen[row] || [])
        .map((cell) => String.fromCharCode(cell.c))
        .join("")
        .replace(/ +$/, "");
}

function rowCodes(term, row) {
    return (term.screen[row] || []).map((cell) => cell.c);
}

function run() {
    // ---- the KOI-7 N2 table itself -------------------------------------
    {
        const { sandbox } = makeIe15();
        const map = sandbox.window.yapdpDialects.IE15.KOI7_MAP;
        assert.strictEqual(map[0x40], "\u042E".charCodeAt(0), "0x40 is CYRILLIC YU (U+042E)");
        assert.strictEqual(map[0x5F], "\u042A".charCodeAt(0), "0x5F is HARD SIGN (U+042A)");
        // The lower half repeats the same letters (no lower case on the tube).
        assert.strictEqual(map[0x60], "\u042E".charCodeAt(0), "0x60 repeats YU (U+042E)");
        assert.strictEqual(map[0x7A], "\u0417".charCodeAt(0), "0x7A is ZE (U+0417)");
        assert.strictEqual(map[0x7F], 0x2588, "0x7F is the filled cell (█)");
    }

    // ---- SO/SI switch the register; the game strings come out Cyrillic --
    {
        const { term, write } = makeIe15();
        // "VASHE IMYA?" (WHAT IS YOUR NAME?) as the game writes it in KOI-7 N2.
        write(SO + "wa{e imq?");
        assert.strictEqual(rowText(term, 0), "\u0412\u0410\u0428\u0415 \u0418\u041C\u042F?",
            "SO selects the RUS register");

        // SI returns to LAT: plain ASCII from there on.
        write(SI + " OK");
        assert.strictEqual(rowText(term, 0), "\u0412\u0410\u0428\u0415 \u0418\u041C\u042F? OK",
            "SI returns to the LAT register");
        assert.strictEqual(term.cyrillic, false, "SI clears the RUS flag");
    }

    // ---- the title, exactly as the game writes it ------------------------
    {
        // TETRIS.PAS: WRITE(CHR(16B), 't e t r i s', CHR(17B)) — the letters
        // are spaced in the source and the generator resolves each one.
        const { term, write } = makeIe15();
        write(SO + "t e t r i s");
        assert.strictEqual(rowText(term, 0), "\u0422 \u0415 \u0422 \u0420 \u0418 \u0421",
            "the title string decodes as the Cyrillic word");
    }

    // ---- both halves of the table --------------------------------------
    {
        const { term, write } = makeIe15();
        write(SO + "\x60\x7a\x5f");   // lower half: YU (0x60), ZE (0x7A), HARD SIGN (0x5F)
        assert.strictEqual(rowText(term, 0), "\u042E\u0417\u042A",
            "0x60-0x7F maps like 0x40-0x5F");
    }

    // ---- 0x7F is the filled cell while RUS is selected ------------------
    {
        const { term, write } = makeIe15();
        write(SO + "\x7f\x7f");
        // The caret cell is the buffer's pad, not a glyph (see rowText()).
        assert.deepStrictEqual(rowCodes(term, 0).slice(0, 2), [0x2588, 0x2588],
            "0x7F draws the fill glyph in the RUS register");
    }

    // ---- 0x7F in LAT is still dropped -----------------------------------
    {
        const { term, write } = makeIe15();
        write(SI + "\x7fab");
        assert.strictEqual(rowText(term, 0), "ab",
            "0x7F is not a printable in the LAT register");
    }

    // ---- the inherited VT52 grammar still works --------------------------
    {
        const { term, write } = makeIe15();
        // ESC Y row col — direct cursor addressing, coordinates + 32.
        write(ESC + "Y\x20\x25X");
        assert.strictEqual(rowText(term, 0), "     X",
            "ESC Y addresses the cursor (inherited VT52)");
        // ESC F — the VT52 graphics-on command is decoded but this tube's
        // character generator has no DEC Special Graphics set, so the byte
        // after it prints in the selected register: the Latin letter here,
        // not the VT52 scan line (⎻) the DECscope would draw.
        write(ESC + "Fq");
        assert.strictEqual(rowText(term, 0), "     Xq",
            "ESC F does not enter DEC line drawing");
        assert.strictEqual(term.graphics.vt52, false,
            "ESC F never switches the VT52 graphics flag");
        // The same pair while RUS is selected: 'q' is the KOI-7 letter.
        write(SO + ESC + "Fq");
        assert.strictEqual(rowText(term, 0), "     Xq\u042F",
            "the byte after ESC F prints from the selected register");
        // ESC G is the matching no-op and does not resurrect DEC graphics.
        write(SI + ESC + "Gq");
        assert.strictEqual(rowText(term, 0), "     Xq\u042Fq",
            "ESC G is accepted and ignored");
    }

    // ---- power-on reset returns to LAT -----------------------------------
    {
        const { term, write } = makeIe15();
        write(SO);
        assert.strictEqual(term.cyrillic, true, "SO sets the register");
        term.reset();
        assert.strictEqual(term.cyrillic, false, "reset returns to LAT");
        // reset() leaves hardcopy mode behind; force screen mode again.
        term.modes.screen = true;
        term.screen = [[]];
        term.cursorRow = 0;
        term.cursorCol = 0;
        write("a");
        assert.strictEqual(rowText(term, 0), "a", "LAT after the reset");
    }

    // ---- snapshot()/restore() keep the KOI-7 register ---------------------
    {
        const { term, write } = makeIe15();
        write(SO + "wa");
        assert.strictEqual(term.cyrillic, true, "SO sets the register");

        const snap = term.snapshot();
        assert.strictEqual(snap.cyrillic, true,
            "snapshot() carries the RUS register");
        assert.strictEqual(Object.prototype.hasOwnProperty.call(snap, "kbdCyrillic"), false,
            "the local keyboard switch is not guest state and stays out of the snapshot");
        assert.strictEqual(Object.prototype.hasOwnProperty.call(snap, "autoRusLat"), false,
            "the auto RUS/LAT follow is runtime-only and stays out of the snapshot");

        // A restore rebuilds a terminal state, so the register must come back.
        term.reset();
        assert.strictEqual(term.cyrillic, false, "reset() drops the register");
        term.restore(snap);
        assert.strictEqual(term.cyrillic, true,
            "restore() brings the RUS register back");

        // The restored register is live: the next letter is Cyrillic.
        term.modes.screen = true;
        write("c");
        assert.strictEqual(rowText(term, 0), "\u0412\u0410\u0426",
            "the RUS register is live after the restore");

        // A snapshot written before the field existed restores to LAT.
        const legacy = JSON.parse(JSON.stringify(snap));
        delete legacy.cyrillic;
        term.restore(legacy);
        assert.strictEqual(term.cyrillic, false,
            "a snapshot without the field restores to LAT");
    }

    // ---- REGRESSION: the default DECscope VT52 is untouched -------------
    {
        const { term, write } = makeVt52();
        // The same bytes a 15IE would decode as Cyrillic stay ASCII on the
        // DECscope, and SO still means "select G1".
        write(SO + "wa");
        assert.strictEqual(rowText(term, 0), "wa",
            "a DECscope does not decode KOI-7");
        assert.strictEqual(term.graphics.activeSet, 1,
            "SO still selects G1 on a DECscope");
        assert.strictEqual(term.cyrillic, undefined,
            "the DECscope has no KOI-7 register at all");

        write(SI);
        assert.strictEqual(term.graphics.activeSet, 0,
            "SI still selects G0 on a DECscope");
    }

    console.log("ie15.test.js: all tests passed");
}

run();
