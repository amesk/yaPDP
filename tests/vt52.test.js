#!/usr/bin/env node
/**
 * VT52 terminal modular tests.
 *
 * Exercises CRT overstrike handling and ordinary cursor semantics:
 * BS-based nroff overstrikes ("X\\bX", "_\\bX") mark emphasis, while CR on a
 * screen terminal is only cursor motion and following characters replace cells.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

// The terminal is split into an engine (src/terminal-core.js) and a dialect
// (src/vt52.js). The page loads the engine first (see pdp11.html), so the test
// harness mirrors that order: engine, then dialect.
const CORE_PATH = path.join(__dirname, "..", "src", "terminal-core.js");
const SOURCE_PATH = path.join(__dirname, "..", "src", "vt52.js");

/** Load the engine and the dialect into a VM sandbox, in page order. */
function loadTerminal(sandbox) {
    vm.runInContext(fs.readFileSync(CORE_PATH, "utf8"), sandbox);
    vm.runInContext(fs.readFileSync(SOURCE_PATH, "utf8"), sandbox);
}

// Attribute bitmask flags (must mirror src/vt52.js constants).
const ATTR_BOLD = 1;
const ATTR_UNDERSCORE = 2;

const BS = "\b";   // 0x08 backspace
const CR = "\r";   // 0x0D carriage return
const ESC = "\x1b";

/**
 * Create a fresh Terminal instance in screen mode with one empty row.
 * Returns { term, write } where write() feeds a string through vt52Write.
 */
function makeTerminal() {
    const sandbox = { console, window: {} };
    vm.createContext(sandbox);
    loadTerminal(sandbox);

    const textArea = {
        value: "",
        tabIndex: 0,
        style: {},
        setSelectionRange() {},
        addEventListener() {},
        focus() {},
        scrollTop: 0,
        scrollHeight: 0,
    };

    const unit = 1;
    sandbox.window.vt52Initialize(unit, () => {}, textArea, null, {});
    const term = sandbox.window.vt52Get(unit);

    // Force screen mode with a single empty row (no escape sequence needed).
    term.modes.screen = true;
    term.screen = [[]];
    term.cursorRow = 0;
    term.cursorCol = 0;
    term.overHang = 0;

    return {
        term,
        write: (data) => sandbox.window.vt52Write(unit, data),
    };
}

/**
 * Create a fresh Terminal instance that records every byte sent back to the
 * emulator (receiveRoutine), for testing terminal responses (CPR, ESC Z
 * identify) and keyboard translation (handleKey).
 */
function makeCapturingTerminal() {
    const sandbox = { console, window: {} };
    vm.createContext(sandbox);
    loadTerminal(sandbox);

    const textArea = {
        value: "", tabIndex: 0, style: {},
        setSelectionRange() {}, addEventListener() {}, focus() {},
        scrollTop: 0, scrollHeight: 0,
        offsetWidth: 0,
        classList: { add() {}, remove() {} },
    };

    const unit = 77;
    const sent = [];
    sandbox.window.vt52Initialize(unit, (u, bytes) => {
        sent.push(...bytes);
    }, textArea, null, {});
    const term = sandbox.window.vt52Get(unit);

    term.modes.screen = true;
    term.screen = [[]];
    term.cursorRow = 0;
    term.cursorCol = 0;
    term.overHang = 0;

    return {
        sandbox,
        term,
        sent,
        write: (data) => sandbox.window.vt52Write(unit, data),
    };
}

function cell(term, col) {
    return term.screen[0][col];
}

/**
 * Create a fresh Terminal instance and bolt a mock canvas pipeline onto it so
 * renderText() can be exercised without a real <canvas> (which would start the
 * 500ms blink interval and keep the Node process alive). Returns { term, calls }
 * where calls records every ctx.fillText / ctx.fillRect plus the ctx.font in
 * effect when each glyph was drawn.
 */
function makeCanvasTerminal() {
    const { term } = makeTerminal();
    term.allowCanvas = true;

    const calls = { fillText: [], fillRect: [] };
    const ctx = {
        fillStyle: "",
        font: "",
        fillRect: (x, y, w, h) => calls.fillRect.push({ x, y, w, h }),
        fillText: (s, x, y) => calls.fillText.push({ s, x, y, font: ctx.font }),
    };
    term.canvas = {
        ctx,
        charWidth: 8,
        blinkCycle: false,
        lastCursor: { row: -1, col: -1 },
    };
    term.glyphBaselineOffset = 0;

    return { term, calls };
}

function run() {
    // ---- Bold via backspace overstrike: "N\bN" ----------------------
    {
        const { term, write } = makeTerminal();
        write("N" + BS + "N");
        assert.strictEqual(cell(term, 0).c, 78, "bold cell keeps the glyph 'N'");
        assert.strictEqual(cell(term, 0).a, ATTR_BOLD, "same-glyph overstrike -> bold");
        assert.strictEqual(term.overHang, 0, "overstrike position consumed");
    }

    // ---- Underline via backspace overstrike: "_\bX" -----------------
    {
        const { term, write } = makeTerminal();
        write("_" + BS + "X");
        assert.strictEqual(cell(term, 0).c, 88, "letter over underscore becomes the glyph");
        assert.strictEqual(cell(term, 0).a, ATTR_UNDERSCORE, "letter over underscore -> underline");
    }

    // ---- CR is cursor motion on a CRT: following output replaces cells ----
    {
        const { term, write } = makeTerminal();
        write("NAME" + CR + "NAME");
        for (let col = 0; col < 4; col++) {
            assert.strictEqual(cell(term, col).a, 0,
                "CR overwrite must not invent bold attributes");
        }
        assert.strictEqual(cell(term, 0).c, 78, "the new 'N' replaces the old glyph");
        assert.strictEqual(cell(term, 3).c, 69, "the new 'E' replaces the old glyph");
    }

    // ---- Spaces after CR erase existing CRT cells --------------------
    {
        const { term, write } = makeTerminal();
        write("AB" + CR + " C");
        assert.strictEqual(cell(term, 0).c, 32, "space after CR replaces 'A'");
        assert.strictEqual(cell(term, 0).a, 0, "replacement space has no attributes");
        assert.strictEqual(cell(term, 1).c, 67, "'C' replaces 'B'");
        assert.strictEqual(cell(term, 1).a, 0, "replacement glyph is plain");
    }

    // ---- A space after BACKSPACE erases the cell (crt-mode erase) ----
    // A guest in crt mode erases a character by sending "\b \b": the guest has
    // already dropped it from its buffer, and the space is what takes it off the
    // glass. The two senders share this path, so the terminal tells them apart by
    // WHICH key armed the overstrike: CR means nroff's positional space, BS means
    // an erase.
    {
        const { term, write } = makeTerminal();
        write("zzzzz");
        assert.strictEqual(cell(term, 4).c, 122, "five z's are on the row");
        // Five erase pairs, exactly as a crt-mode guest sends them.
        write((BS + " " + BS).repeat(5));
        for (let col = 0; col < 5; col++) {
            assert.strictEqual(cell(term, col).c, 32,
                "column " + col + " should be erased by the space");
            assert.strictEqual(cell(term, col).a, 0,
                "an erased cell carries no attributes");
        }
        assert.strictEqual(term.cursorCol, 0, "the cursor returns to column 0");
        write("h");
        assert.strictEqual(cell(term, 0).c, 104, "the next character lands in the cleared cell");
    }

    // ---- A single backspace does not erase on its own ----------------
    // BS is also the overstrike operator (nroff writes "X\bX" for bold), so one
    // backspace followed by a glyph must keep the emphasis path intact.
    {
        const { term, write } = makeTerminal();
        write("N" + BS + "N");
        assert.strictEqual(cell(term, 0).c, 78, "bold overstrike still keeps the glyph");
        assert.strictEqual(cell(term, 0).a, ATTR_BOLD, "and still marks it bold");
    }

    // ---- CR after a consumed BS run still overwrites normally --------
    {
        const { term, write } = makeTerminal();
        write("AB" + BS + "X");
        write(CR + " C");
        assert.strictEqual(cell(term, 0).c, 32,
            "CR followed by a space clears column 0 after a BS overstrike");
        assert.strictEqual(cell(term, 1).c, 67,
            "the character after CR replaces the old glyph in column 1");
    }

    // CR + underscores are ordinary replacement on a CRT, not underline.
    {
        const { term, write } = makeTerminal();
        write("NAME" + CR + "_____");
        for (let col = 0; col < 5; col++) {
            assert.strictEqual(cell(term, col).c, 95, "underscore replaces the old cell");
            assert.strictEqual(cell(term, col).a, 0, "CR does not synthesize underline");
        }
    }

    // ---- Cursor movement repaints at once, not on the blink tick -------
    // Cursor moves used to call render(false), which draws nothing in canvas
    // mode, so the drawn cursor lagged up to 500 ms behind (the blink interval)
    // while the character was already erased. The cursor must repaint itself.
    {
        const { term } = makeCanvasTerminal();
        term.modes.screen = true;
        term.screen = [[]];
        term.cursorRow = 0;
        term.cursorCol = 0;

        // drawCursor is what puts the block on the glass; count its calls.
        // renderCanvas() would need a full 2D context; what we assert is the
        // CURSOR repaint, so keep the screen stub and count drawCursor calls.
        term.renderCanvas = function () { /* not the subject */ };
        const draws = [];
        const realDrawCursor = term.drawCursor.bind(term);
        term.drawCursor = function () { draws.push(this.cursorCol); return realDrawCursor(); };

        for (let i = 0; i < 5; i++) {
            term.addChar(100);            // 'd' x5
        }
        assert.strictEqual(term.cursorCol, 5, "five characters advance the cursor");

        draws.length = 0;
        term.backSpace();
        assert.deepStrictEqual(draws, [4],
            "backspace repaints the cursor immediately, at the new column");

        draws.length = 0;
        term.carriageReturn();
        assert.deepStrictEqual(draws, [0],
            "carriage return repaints the cursor immediately, at column 0");

        draws.length = 0;
        term.tab();
        assert.deepStrictEqual(draws, [8],
            "tab repaints the cursor immediately, at the next 8-column stop");
    }

    // ---- Normal typing never marks emphasis -------------------------
    {
        const { term, write } = makeTerminal();
        write("ABC");
        for (let col = 0; col < 3; col++) {
            assert.strictEqual(cell(term, col).a, 0, "plain typing has no attributes");
        }
        assert.strictEqual(term.overHang, 0, "no overstrike pending");
    }

    // ---- SGR bold still works (no regression) -----------------------
    {
        const { term, write } = makeTerminal();
        write(ESC + "[1mN" + ESC + "[0m");
        assert.strictEqual(cell(term, 0).c, 78, "SGR bold keeps the glyph");
        assert.strictEqual(cell(term, 0).a, ATTR_BOLD, "CSI 1 m sets bold attribute");
    }

    // ---- Form feed (^L) clears the screen and homes the cursor --------
    {
        const { term, write } = makeTerminal();
        write("ABC");
        assert.strictEqual(term.screen.length, 1, "typing fills the first row");
        write("\f");
        assert.strictEqual(term.cursorRow, 0, "form feed homes the cursor row");
        assert.strictEqual(term.cursorCol, 0, "form feed homes the cursor column");
        assert.strictEqual(term.screen.length, 1, "a single blank row remains");
        assert.strictEqual(term.screen[0].length, 1, "blank row holds one cell");
        assert.strictEqual(cell(term, 0).c, 32, "cell is blank after form feed");
    }

    // ---- ESC E (VT52 clear screen) clears the screen and homes cursor -
    {
        const { term, write } = makeTerminal();
        write("ABC");
        write(ESC + "E");
        assert.strictEqual(term.cursorRow, 0, "ESC E homes the cursor row");
        assert.strictEqual(term.cursorCol, 0, "ESC E homes the cursor column");
        assert.strictEqual(term.screen.length, 1, "a single blank row remains");
        assert.strictEqual(term.screen[0].length, 1, "blank row holds one cell");
        assert.strictEqual(cell(term, 0).c, 32, "cell is blank after ESC E");
    }

    // ---- Line feed clears any pending overstrike --------------------
    {
        const { term, write } = makeTerminal();
        write("N" + BS);          // arming an overstrike
        assert.strictEqual(term.overHang, 1, "backspace arms one overstrike");
        write("\n");              // line feed must cancel it
        assert.strictEqual(term.overHang, 0, "line feed clears pending overstrike");
    }

    // ---- reset() with noHardcopyFallback keeps the canvas screen mode ------
    // A VT52 CRT terminal (allowCanvas + noHardcopyFallback) must never fall
    // back to the hardcopy <textarea> on RIS (ESC c): that would swap the
    // authentic white/grey phosphor for the browser's default monospace text.
    {
        const sandbox = { console, window: {} };
        vm.createContext(sandbox);
        loadTerminal(sandbox);

        const textArea = {
            value: "", tabIndex: 0, style: {},
            setSelectionRange() {}, addEventListener() {}, focus() {},
            scrollTop: 0, scrollHeight: 0,
        };

        const unit = 9;
        sandbox.window.vt52Initialize(unit, () => {}, textArea, null,
            { noHardcopyFallback: true });
        const term = sandbox.window.vt52Get(unit);

        // Simulate an active screen-mode VT52 CRT before RIS.
        term.modes.screen = true;
        term.screen = [[{ c: 65, a: 0 }]];

        term.reset();

        assert.strictEqual(term.modes.screen, true,
            "reset() with noHardcopyFallback keeps screen mode");
        assert.strictEqual(term.screen.length, 0,
            "reset() clears the screen buffer");
    }

    // ---- Control: without noHardcopyFallback reset() falls back to hardcopy --
    {
        const sandbox = { console, window: {} };
        vm.createContext(sandbox);
        loadTerminal(sandbox);

        const textArea = {
            value: "", tabIndex: 0, style: {},
            setSelectionRange() {}, addEventListener() {}, focus() {},
            scrollTop: 0, scrollHeight: 0,
        };

        const unit = 10;
        sandbox.window.vt52Initialize(unit, () => {}, textArea, null, {});
        const term = sandbox.window.vt52Get(unit);

        term.modes.screen = true;
        term.reset();

        assert.strictEqual(term.modes.screen, false,
            "reset() without noHardcopyFallback enters hardcopy mode");
    }

    // ---- Historical reverse-video mode (CONFIG) swaps the phosphor colours --
    {
        const { term } = makeTerminal();
        term.setReverseVideo(true);
        assert.strictEqual(term.fgColor, "#141914", "reverse video: dark grey-green text");
        assert.strictEqual(term.bgColor, "#E0E0E0", "reverse video: white/grey background");
        term.setReverseVideo(false);
        assert.strictEqual(term.fgColor, "#E0E0E0", "reverse video off restores grey text");
        assert.strictEqual(term.bgColor, "#141914", "reverse video off restores dark grey-green background");
    }

    // ---- VT52 ESC L inserts a blank line at the cursor ----------------------
    // Full-screen editors (vi termcap "al") use ESC L for the o/O (open line)
    // commands: a blank row is spliced at the cursor and content shifts down.
    {
        const { term, write } = makeTerminal();
        term.screen = [
            [{ c: 65, a: 0 }], // 'A'
            [{ c: 66, a: 0 }], // 'B'
            [{ c: 67, a: 0 }]  // 'C'
        ];
        term.cursorRow = 1;
        term.cursorCol = 0;
        write(ESC + "L");
        assert.strictEqual(term.screen.length, 4, "ESC L adds a row");
        // render() guarantees the cursor cell exists in the sparse buffer, so
        // the inserted row holds one blank space at the cursor column.
        assert.strictEqual(term.screen[1][0].c, 32, "inserted row cell is blank");
        assert.strictEqual(term.screen[2][0].c, 66, "'B' shifts down after ESC L");
        assert.strictEqual(term.screen[3][0].c, 67, "'C' shifts down after ESC L");
    }

    // ---- VT52 ESC M deletes the line at the cursor ---------------------------
    // vi termcap "dl" uses ESC M for dd: the cursor row is removed and the
    // lines below it shift up (a blank line would appear at the bottom of a
    // full 24-row screen; the sparse buffer simply drops it).
    {
        const { term, write } = makeTerminal();
        term.screen = [
            [{ c: 65, a: 0 }], // 'A'
            [{ c: 66, a: 0 }], // 'B'
            [{ c: 67, a: 0 }]  // 'C'
        ];
        term.cursorRow = 1;
        term.cursorCol = 0;
        write(ESC + "M");
        // deleteLines() removes the cursor row and appends a blank line at the
        // bottom (splice clamps to the end of the sparse array), which is how a
        // full 24-row screen would show a fresh bottom row.
        assert.strictEqual(term.screen.length, 3, "ESC M shifts content up and adds a trailing blank row");
        assert.strictEqual(term.screen[0][0].c, 65, "'A' stays in place after ESC M");
        assert.strictEqual(term.screen[1][0].c, 67, "'C' moves up after ESC M");
        assert.strictEqual(term.screen[2].length, 0, "trailing blank row after ESC M");
    }

    // ---- Regression: VT52 ESC I still performs reverse line feed -------------
    // ESC I must remain Reverse Index (cursor up / scroll down); it must not
    // be conflated with ESC M (delete line).
    {
        const { term, write } = makeTerminal();
        term.screen = [
            [{ c: 65, a: 0 }],
            [{ c: 66, a: 0 }]
        ];
        term.cursorRow = 1;
        term.cursorCol = 0;
        write(ESC + "I");
        assert.strictEqual(term.cursorRow, 0, "ESC I moves the cursor up one row");
        assert.strictEqual(term.screen.length, 2, "ESC I does not delete a line");
    }

    // ---- VT100 IRM insert mode (CSI 4 h): typed chars insert, not overwrite --
    // vi with the insert-capable vt100 termcap enters insert mode via im=\E[4h
    // and prints characters, relying on the terminal to shift the rest of the
    // line right. Before this fix CSI 4 h was ignored, so typing overwrote the
    // existing text instead of inserting.
    {
        const { term, write } = makeTerminal();
        write(ESC + "[4h");                 // IRM set (insert mode)
        write("AB");                        // type at (0,0) and (0,1)
        write(ESC + "Y" + String.fromCharCode(32) + String.fromCharCode(33)); // cursor to (0,1)
        write("X");                         // must insert, shifting 'B' right
        assert.strictEqual(term.screen[0][0].c, 65, "IRM keeps 'A'");
        assert.strictEqual(term.screen[0][1].c, 88, "IRM inserts 'X' at the cursor");
        assert.strictEqual(term.screen[0][2].c, 66, "IRM shifts 'B' right");

        // Replace mode (CSI 4 l) restores overwrite behaviour
        write(ESC + "[4l");                 // IRM reset (replace mode)
        write(ESC + "Y" + String.fromCharCode(32) + String.fromCharCode(33));
        write("Y");
        assert.strictEqual(term.screen[0][1].c, 89, "replace mode overwrites 'X' with 'Y'");
        assert.strictEqual(term.screen[0][2].c, 66, "replace mode leaves 'B' in place (no extra insert)");
    }

    // ---- ESC 7 / ESC 8 save & restore cursor (DECSC/DECRC) ---------------
    {
        const { term, write } = makeTerminal();
        term.screen = [[{ c: 65, a: 0 }], [{ c: 66, a: 0 }]];
        term.cursorRow = 1;
        term.cursorCol = 0;
        write(ESC + "7");   // save (1,0)
        write(ESC + "Y" + String.fromCharCode(32) + String.fromCharCode(33)); // move (0,1)
        assert.strictEqual(term.cursorRow, 0, "ESC 7: cursor moved to row 0");
        assert.strictEqual(term.cursorCol, 1, "ESC 7: cursor moved to col 1");
        write(ESC + "8");   // restore (1,0)
        assert.strictEqual(term.cursorRow, 1, "ESC 8 restores the row");
        assert.strictEqual(term.cursorCol, 0, "ESC 8 restores the column");
    }

    // ---- CSI ?25 h/l toggles cursor visibility (DECTCEM) -----------------
    {
        const { term, write } = makeTerminal();
        assert.strictEqual(term.modes.cursorVisible, true, "cursor visible by default");
        write(ESC + "[?25l");
        assert.strictEqual(term.modes.cursorVisible, false, "CSI ?25 l hides the cursor");
        write(ESC + "[?25h");
        assert.strictEqual(term.modes.cursorVisible, true, "CSI ?25 h shows the cursor");
    }

    // ---- CSI ?7 h/l controls auto-wrap (DECAWM) --------------------------
    {
        const { term, write } = makeTerminal();
        // With wrap on (default), a printable on the last column arms a
        // pending wrap; the next printable lands on the next line.
        write("A".repeat(80));
        assert.strictEqual(term.cursorCol, 79, "cursor rests on the last column");
        assert.strictEqual(term.wrapPending, true, "wrap is pending at the right margin");
        write("B");
        assert.strictEqual(term.cursorRow, 1, "DECAWM wraps to the next line");
        assert.strictEqual(term.screen[1][0].c, 66, "wrapped character lands at column 0");

        // With wrap off, the last column is overwritten in place.
        write(ESC + "[?7l");
        write(ESC + "Y" + String.fromCharCode(32 + 1) + String.fromCharCode(32 + 79)); // (1,79)
        write("X");
        assert.strictEqual(term.cursorCol, 79, "DECAWM off: cursor stays at the last column");
        assert.strictEqual(term.wrapPending, false, "DECAWM off: no pending wrap");
        assert.strictEqual(term.screen[1][79].c, 88, "DECAWM off: margin column overwritten");
    }

    // ---- CSI 6 n reports the cursor position (CPR) -----------------------
    {
        const { term, sent, write } = makeCapturingTerminal();
        term.screen = [[{ c: 65, a: 0 }, { c: 66, a: 0 }]];
        term.cursorRow = 0;
        term.cursorCol = 1;
        write(ESC + "[6n");
        assert.deepStrictEqual(sent, [27, 91, 49, 59, 50, 82],
            "CPR answers ESC [ 1 ; 2 R");
    }

    // ---- ESC Z identifies as a VT52 without copier (ESC / K) -------------
    {
        const { sent, write } = makeCapturingTerminal();
        write(ESC + "Z");
        assert.deepStrictEqual(sent, [27, 47, 75], "ESC Z answers ESC / K");
    }

    // ---- BEL invokes the playBell hook and flashes the textarea ----------
    // In textarea mode (no canvas) the visual bell falls back to a CSS class
    // on the textarea; with a playBell hook installed both must happen.
    {
        const { sandbox, term, write } = makeCapturingTerminal();
        let bellCount = 0;
        sandbox.window.playBell = () => bellCount++;
        const added = [];
        term.textArea.classList.add = (c) => added.push(c);
        write("\x07");
        assert.strictEqual(bellCount, 1, "BEL triggers window.playBell once");
        assert.deepStrictEqual(added, ["vt52-bell-flash"],
            "BEL flashes the textarea via the .vt52-bell-flash class");
    }

    // ---- CSI d / G position rows and columns (VPA / CHA) -----------------
    {
        const { term, write } = makeTerminal();
        term.cursorCol = 5;
        write(ESC + "[3d");
        assert.strictEqual(term.cursorRow, 2, "CSI 3 d moves to row 3");
        assert.strictEqual(term.cursorCol, 5, "CSI d keeps the column");
        write(ESC + "[5G");
        assert.strictEqual(term.cursorCol, 4, "CSI 5 G moves to column 5");
        assert.strictEqual(term.cursorRow, 2, "CSI G keeps the row");
    }

    // ---- CSI ?2 h/l selects VT52 / ANSI mode (DECANM) --------------------
    {
        const { term, write } = makeTerminal();
        term.modes.ansi = true;
        write(ESC + "[?2h");
        assert.strictEqual(term.modes.ansi, false, "CSI ?2 h selects VT52 mode");
        write(ESC + "[?2l");
        assert.strictEqual(term.modes.ansi, true, "CSI ?2 l selects ANSI mode");
    }

    // ---- CSI ?1 h/l toggles application cursor keys (DECCKM) -------------
    {
        const { term, sent, write } = makeCapturingTerminal();
        term.modes.ansi = true;
        const fire = (code) =>
            term.handleKey({ code, key: "ArrowUp", ctrlKey: false, preventDefault() {} });

        fire("ArrowUp");
        assert.deepStrictEqual([...sent], [27, 91, 65], "default arrow sends ESC [ A");
        sent.length = 0;

        write(ESC + "[?1h");   // DECCKM set
        assert.strictEqual(term.modes.appCursor, true, "CSI ?1 h enables app cursor keys");
        fire("ArrowUp");
        assert.deepStrictEqual([...sent], [27, 79, 65], "DECCKM arrow sends ESC O A");
        sent.length = 0;

        write(ESC + "[?1l");   // DECCKM reset
        assert.strictEqual(term.modes.appCursor, false, "CSI ?1 l disables app cursor keys");
        fire("ArrowUp");
        assert.deepStrictEqual([...sent], [27, 91, 65], "arrow returns to CSI after DECCKM reset");
    }

    // ---- vi VT52 tail-rewrite (TERM=vt52, no insert mode) -----------------
    // On a terminal without insert capability vi keeps the screen correct by
    // reprinting the tail after the inserted character: it positions with cm
    // (ESC Y), types the inserted char, then repositions and types each
    // shifted character of the original tail.
    {
        const { term, write } = makeTerminal();
        term.screen = [[{ c: 65, a: 0 }, { c: 66, a: 0 }, { c: 67, a: 0 }]]; // "ABC"
        term.cursorRow = 0;
        term.cursorCol = 1;
        // vi: cm to (0,1), type 'X', then cm to (0,2) type 'B', cm to (0,3) type 'C'
        write(ESC + "Y" + String.fromCharCode(32) + String.fromCharCode(33)); // (0,1)
        write("X");
        write(ESC + "Y" + String.fromCharCode(32) + String.fromCharCode(34)); // (0,2)
        write("B");
        write(ESC + "Y" + String.fromCharCode(32) + String.fromCharCode(35)); // (0,3)
        write("C");
        assert.strictEqual(term.screen[0][0].c, 65, "tail rewrite keeps 'A'");
        assert.strictEqual(term.screen[0][1].c, 88, "tail rewrite keeps the inserted 'X'");
        assert.strictEqual(term.screen[0][2].c, 66, "tail rewrite shifts 'B' right");
        assert.strictEqual(term.screen[0][3].c, 67, "tail rewrite shifts 'C' right");
    }

    // ---- VT52 mode never draws bold/underline (historical accuracy) ---------
    // A DECscope VT52 has no SGR emphasis: bold and underline are VT100-only
    // attributes (DECANM / modes.ansi). Even if a cell carries those attribute
    // bits (via SGR or an nroff/man overstrike), renderText() must mask them
    // out in VT52 mode and draw a plain glyph. In ANSI mode the emphasis is
    // still drawn (regression guard).
    {
        const { term, calls } = makeCanvasTerminal();
        const ATTR_BOTH = ATTR_BOLD | ATTR_UNDERSCORE;

        // VT52 mode (modes.ansi === false): plain single-strike glyph, no underline
        term.modes.ansi = false;
        term.renderText(0, 0, ATTR_BOTH, "X");
        assert.strictEqual(calls.fillText.length, 1,
            "VT52 draws one strike, not a bold double-strike");
        assert.ok(!calls.fillText[0].font.includes("bold"),
            "VT52 uses the normal font, never bold");
        assert.strictEqual(
            calls.fillRect.filter(r => r.h === term.underlineHeight).length, 0,
            "VT52 draws no underline bar");
        calls.fillText.length = 0;
        calls.fillRect.length = 0;

        // ANSI mode (modes.ansi === true): bold double-strike + underline bar
        term.modes.ansi = true;
        term.renderText(0, 0, ATTR_BOTH, "X");
        assert.strictEqual(calls.fillText.length, 2,
            "ANSI bold still draws a double strike");
        assert.ok(calls.fillText[0].font.includes("bold"),
            "ANSI bold still uses the bold font");
        assert.strictEqual(
            calls.fillRect.filter(r => r.h === term.underlineHeight).length, 1,
            "ANSI underline still draws the underline bar");
    }

    // ---- Non-ASCII glyphs stay on the character grid -----------------------
    // The terminal webfont carries ASCII only: Cyrillic (the 15IE's register)
    // and U+2588 come from a system fallback whose advance is narrower than the
    // measured cell. Drawing such a run in one fillText() call therefore packed
    // the letters leftwards, and the 15IE header rows drifted away from the
    // ASCII rows below them. Every glyph must be anchored to its own cell
    // column; pure-ASCII runs keep the single-call fast path.
    {
        const { term, calls } = makeCanvasTerminal();

        term.renderText(2, 3, 0, "\u041F\u041E\u041B\u041D\u042B\u0425");
        assert.strictEqual(calls.fillText.length, 6,
            "each fallback glyph is drawn on its own");
        for (let i = 0; i < calls.fillText.length; i++) {
            assert.strictEqual(calls.fillText[i].s, "\u041F\u041E\u041B\u041D\u042B\u0425"[i],
                "glyph order preserved");
            assert.strictEqual(calls.fillText[i].x, term.cellX(3 + i),
                "glyph " + i + " anchored to its own cell column");
        }

        calls.fillText.length = 0;
        term.renderText(2, 3, 0, "ABC");
        assert.strictEqual(calls.fillText.length, 1,
            "pure ASCII keeps the single fillText fast path");
        assert.strictEqual(calls.fillText[0].x, term.cellX(3),
            "ASCII run still starts at its first cell");
    }

    // ---- Authentic 4:3 tube geometry (CRT_ASPECT) --------------------------
    // A DEC VT52 drew its 80x24 grid on a 4:3 CRT. resizeCanvas() must size the
    // canvas to 4:3 (width = height * 4/3) and store a horizontal squeeze
    // scaleX < 1 so the wide monospace grid maps onto the tube without
    // stretching. gridMetrics() is the single source used by both the canvas
    // path and the text-mode <textarea> mirror (applyVT52TextGeometry).
    {
        const { term } = makeTerminal();
        term.allowCanvas = true;
        term.screenPadding = 12;
        term.cols = 80;
        term.rows = 24;
        term.fontHeight = 20;

        const transforms = [];
        const ctx = {
            fillStyle: "",
            font: "",
            textBaseline: "",
            setTransform: (a, b, c, d, e, f) => transforms.push([a, b, c, d, e, f]),
            fillRect() {},
            fillText() {},
            measureText: () => ({ width: 12 }),
        };
        term.canvas = {
            ctx,
            charWidth: 12,
            blinkCycle: false,
            lastCursor: { row: -1, col: -1 },
        };
        term.screenCanvas = { width: 0, height: 0 };

        term.resizeCanvas();

        // 12*2 + 24*20 = 504 tall; 504 * 4/3 = 672 wide → exactly 4:3.
        assert.strictEqual(term.screenCanvas.height, 504, "canvas height = grid + padding");
        assert.strictEqual(term.screenCanvas.width, 672, "canvas width = height * 4/3");
        const aspect = term.screenCanvas.width / term.screenCanvas.height;
        assert.ok(Math.abs(aspect - 4 / 3) < 1e-6,
            "canvas aspect must be 4:3, got " + aspect);
        assert.ok(term.canvas.scaleX < 1,
            "wide grid must be squeezed horizontally, got scaleX " + term.canvas.scaleX);
        // resetCanvasContext applies the squeeze via setTransform.
        const last = transforms[transforms.length - 1];
        assert.strictEqual(last[0], term.canvas.scaleX,
            "ctx.setTransform applies the stored scaleX");

        // gridMetrics() mirrors the canvas size for the text-mode <textarea>.
        const m = term.gridMetrics();
        assert.strictEqual(m.width, 672, "gridMetrics width matches the canvas");
        assert.strictEqual(m.height, 504, "gridMetrics height matches the canvas");
        assert.strictEqual(m.scaleX, term.canvas.scaleX,
            "gridMetrics scaleX matches the canvas");
    }

    // ---- 132-column DECCOLM keeps the 4:3 tube -------------------------------
    {
        const { term } = makeTerminal();
        term.allowCanvas = true;
        term.screenPadding = 12;
        term.cols = 132;
        term.rows = 24;
        term.fontHeight = 20;
        const ctx = {
            fillStyle: "", font: "", textBaseline: "",
            setTransform() {}, fillRect() {}, fillText() {},
            measureText: () => ({ width: 12 }),
        };
        term.canvas = {
            ctx, charWidth: 12, blinkCycle: false, lastCursor: { row: -1, col: -1 },
        };
        term.screenCanvas = { width: 0, height: 0 };
        term.resizeCanvas();
        const aspect = term.screenCanvas.width / term.screenCanvas.height;
        assert.ok(Math.abs(aspect - 4 / 3) < 1e-6,
            "132-column canvas must stay 4:3, got " + aspect);
        assert.ok(term.canvas.scaleX < 1,
            "132-column grid is squeezed even harder, got scaleX " + term.canvas.scaleX);
    }

    // ---- snapshot() / restore() round-trip (L3 persistence) ---------------
    {
        const { term, write } = makeTerminal();
        // Build a screen with two rows, a bold cell and a cursor position,
        // plus a scroll margin and reverse video — the state a snapshot
        // must carry and restore exactly.
        write("AB");
        term.cursorCol = 1;
        term.screen[0][0].a = ATTR_BOLD;
        term.screen.push([{ c: 88, a: ATTR_UNDERSCORE }, { c: 89, a: 0 }]);
        term.cursorRow = 1;
        term.cursorCol = 1;
        term.margin = { top: 1, bottom: 23 };
        term.reverseVideo = true;
        term.modes.insert = true;
        term.modes.ansi = false;
        term.graphics.sgr = ATTR_BOLD | ATTR_UNDERSCORE;
        term.graphics.activeSet = 1;
        term.overHang = 2;
        term.wrapPending = true;
        term.savedCursor = { row: 0, col: 5, sgr: ATTR_BOLD };

        const snap = term.snapshot();

        // Mutate everything so restore() has real work to do.
        term.screen = [[]];
        term.cursorRow = 0; term.cursorCol = 0;
        term.margin = { top: 0, bottom: 24 };
        term.reverseVideo = false;
        term.modes.insert = false;
        term.graphics.sgr = 0;
        term.graphics.activeSet = 0;
        term.overHang = 0;
        term.wrapPending = false;
        term.savedCursor = { row: 0, col: 0, sgr: 0 };

        term.restore(snap);

        assert.strictEqual(term.screen.length, 2, "two rows restored");
        assert.strictEqual(term.screen[0][0].c, 65, "cell glyph 'A' restored");
        assert.strictEqual(term.screen[0][0].a, ATTR_BOLD, "bold attribute restored");
        assert.strictEqual(term.screen[1][0].c, 88, "second row glyph restored");
        assert.strictEqual(term.screen[1][1].a, 0, "plain attribute restored");
        assert.strictEqual(term.cursorRow, 1, "cursor row restored");
        assert.strictEqual(term.cursorCol, 1, "cursor col restored");
        assert.strictEqual(term.margin.top, 1, "scroll margin top restored");
        assert.strictEqual(term.margin.bottom, 23, "scroll margin bottom restored");
        assert.strictEqual(term.reverseVideo, true, "reverse video restored");
        assert.strictEqual(term.modes.insert, true, "insert mode restored");
        assert.strictEqual(term.graphics.sgr, ATTR_BOLD | ATTR_UNDERSCORE, "SGR restored");
        assert.strictEqual(term.graphics.activeSet, 1, "active character set restored");
        assert.strictEqual(term.overHang, 2, "overhang restored");
        assert.strictEqual(term.wrapPending, true, "wrap-pending flag restored");
        assert.strictEqual(term.savedCursor.row, 0, "saved cursor row restored");
        assert.strictEqual(term.savedCursor.col, 5, "saved cursor col restored");
        assert.strictEqual(term.savedCursor.sgr, ATTR_BOLD, "saved cursor SGR restored");
    }

    // ---- vt52SnapshotAll / vt52RestoreAll round-trip (L3 persistence) ----
    {
        const sandbox = { console, window: {} };
        vm.createContext(sandbox);
        loadTerminal(sandbox);

        const textArea = { value: "", tabIndex: 0, style: {}, setSelectionRange() {}, addEventListener() {}, focus() {}, scrollTop: 0, scrollHeight: 0 };
        sandbox.window.vt52Initialize(0, () => {}, textArea, null, {});
        sandbox.window.vt52Initialize(1, () => {}, textArea, null, {});
        // Force screen mode so writes land in the screen buffer, then write.
        sandbox.window.vt52Get(0).modes.screen = true;
        sandbox.window.vt52Get(1).modes.screen = true;
        sandbox.window.vt52Write(0, "CONSOLE");
        sandbox.window.vt52Write(1, "TTY1");

        const all = sandbox.window.vt52SnapshotAll();
        assert.strictEqual(all.length, 2, "two terminals snapshotted");
        assert.strictEqual(all[0].unit, 0, "first unit is 0");
        assert.strictEqual(all[1].unit, 1, "second unit is 1");

        // Wipe unit 1, restore everything.
        sandbox.window.vt52Get(1).screen = [[]];
        sandbox.window.vt52Get(1).cursorRow = 0;
        sandbox.window.vt52RestoreAll(all);
        const t1 = sandbox.window.vt52Get(1);
        assert.strictEqual(t1.screen[0][0].c, 84, "unit 1 glyph 'T' restored");
    }

    // ---- CSI aborted by a new ESC must not corrupt the next sequence ----
    // Regression: a guest may start a CSI sequence, abandon it, and emit the
    // next one without ever sending a final byte. The parser used to fall into
    // its "unknown escape" branch and DROP the abort, which left the parameter
    // start index pointing into the stale buffer: "ESC[5;" followed by
    // "ESC[10;20H" moved the cursor to row 0, col 7 instead of row 9, col 19,
    // and logged `Unknown CSI: 27,91,53,59,27`. Losing a sequence this way is
    // invisible in a short burst but shreds a long boot-time stream such as
    // the 2.11 BSD / Unix V5 startup.
    {
        const { term, write } = makeTerminal();

        // Baseline: the intact sequence addresses row 9, col 19.
        write(ESC + "[10;20H");
        assert.strictEqual(term.cursorRow, 9, "intact CSI addresses row 9");
        assert.strictEqual(term.cursorCol, 19, "intact CSI addresses col 19");

        // Abandoned CSI followed immediately by a fresh one: the second must
        // still be decoded from its own parameters.
        term.cursorRow = 0;
        term.cursorCol = 0;
        write(ESC + "[5;" + ESC + "[10;20H");
        assert.strictEqual(term.cursorRow, 9, "CSI after an abort addresses row 9");
        assert.strictEqual(term.cursorCol, 19, "CSI after an abort addresses col 19");

        // An abort must not leave the parser mid-sequence either.
        assert.strictEqual(term.parser.state, 0, "parser is back to the initial state");
        assert.strictEqual(term.parser.buffer.length, 0, "parser buffer is empty after the abort");
    }

    // ---- empty CSI parameters still fall back to their defaults ----
    // "ESC[;5H" (empty row, column 5) is what a guest emits for a plain
    // "move to column 5"; it must not be mistaken for a malformed sequence.
    {
        const { term, write } = makeTerminal();
        write(ESC + "[;5H");
        assert.strictEqual(term.cursorCol, 4, "empty first parameter defaults to row 0");
        write(ESC + "[1;10r");
        assert.strictEqual(term.margin.bottom, 10, "multi-parameter CSI sets the margin");
    }

    // ---- the CPR reply we send must be swallowed, not logged ---------------
    // The terminal answers CSI 6 n with ESC [ row ; col R. Guests echo it back
    // on the input path, and the parser used to log one "Unknown CSI" per
    // echoed report (measured: "Unknown CSI: 27,91,49,59,49,82 'R' 2" for our
    // own ESC[1;1R). The reply carries no instruction for this screen, so it
    // must leave the cursor exactly where it was and stay out of the console.
    {
        const { term, write } = makeTerminal();
        term.cursorRow = 4;
        term.cursorCol = 9;
        write(ESC + "[1;1R");
        assert.strictEqual(term.cursorRow, 4, "a CPR reply does not move the row");
        assert.strictEqual(term.cursorCol, 9, "a CPR reply does not move the column");
        assert.strictEqual(term.parser.state, 0, "the parser returns to the initial state");
        assert.strictEqual(term.parser.buffer.length, 0, "the parser buffer is emptied");
    }

    // ---- ESC ; (a fragment) is dropped without a console line ----------------
    // A guest can drop the '[', the digits or the final byte of a sequence and
    // leave "ESC ;" on the wire; the log for it ("Unknown escape: 27,59 ';' 0")
    // filled the console during a V5 boot. Nothing on screen changes, and the
    // parser must be ready for the next real sequence.
    {
        const { term, write } = makeTerminal();
        term.cursorRow = 2;
        term.cursorCol = 3;
        write(ESC + ";");
        assert.strictEqual(term.cursorRow, 2, "the fragment leaves the cursor row alone");
        assert.strictEqual(term.cursorCol, 3, "the fragment leaves the cursor column alone");
        assert.strictEqual(term.parser.state, 0, "the parser is back to the initial state");
        assert.strictEqual(term.parser.buffer.length, 0, "the fragment is not left in the buffer");
        // A real sequence straight after the fragment still parses.
        write(ESC + "[10;20H");
        assert.strictEqual(term.cursorRow, 9, "the next sequence still addresses row 9");
        assert.strictEqual(term.cursorCol, 19, "the next sequence still addresses col 19");
    }

    // ---- CSI c is a DA request; its private reply is not a request ---------
    // A VT100/VT52 hybrid answers CSI c with CSI ? 1 ; 4 c. A guest with ECHO
    // on (Unix V5) echoes that reply back; the parser used to answer it AGAIN,
    // feeding a fresh reply into the guest on every echo - an endless loop
    // whose interleaved escape bytes corrupted the guest's screen output.
    // Only the request form (no '?' private prefix) may be answered.
    {
        const { term, sent, write } = makeCapturingTerminal();
        write(ESC + "[c");
        assert.deepStrictEqual(sent, [27, 91, 63, 49, 59, 52, 99],
            "CSI c (DA request) answers CSI ? 1 ; 4 c");

        sent.length = 0;
        term.cursorRow = 3;
        term.cursorCol = 7;
        write(ESC + "[?1;4c");
        assert.deepStrictEqual(sent, [],
            "the echoed DA reply is consumed and does not answer again");
        assert.strictEqual(term.cursorRow, 3, "the echoed DA reply leaves the row alone");
        assert.strictEqual(term.cursorCol, 7, "the echoed DA reply leaves the column alone");
        assert.strictEqual(term.parser.state, 0, "the parser returns to the initial state");
        assert.strictEqual(term.parser.buffer.length, 0, "the parser buffer is emptied");

        // The stream keeps parsing after the swallowed reply.
        write(ESC + "[10;20H");
        assert.strictEqual(term.cursorRow, 9, "the next CSI still addresses row 9");
        assert.strictEqual(term.cursorCol, 19, "the next CSI still addresses col 19");
    }

    console.log("vt52.test.js: all overstrike tests passed");
}

run();
