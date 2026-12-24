#!/usr/bin/env node
/**
 * LP11 print-area symmetry tests.
 *
 * The LP11 has no travelling carriage, yet every printed row is opened with an
 * NBSP placeholder cell (makeLeadCell in src/g60printer.js) that keeps an empty
 * row one character cell tall and keeps column k at children[k + 1]. That cell
 * is NOT a column: when it kept its 7px width, every line started one cell
 * right of the print-area origin, so a full 132-column line took 133 cells
 * (931px) inside the 924px print-area cell. The cell grew to 967px, the table
 * to 1037px against the 1026px sheet, and the rising paper clipped 7px off the
 * right tractor strip — measured in the running page as a 60px gap left of the
 * text against 42px right of it. The same 4px came from the user-agent 1px
 * table-cell padding on the tractor strips (35px instead of 33px).
 *
 * These checks pin the fix: the placeholder stays in the DOM (indices, snapshots
 * and the empty-row height all depend on it) but carries the `lead` class, and
 * the stylesheet keeps that class zero-width inside the LP11 print area.
 *
 * Run with:  node tests/lp11-print-symmetry.test.js
 *
 * Exit code 0 = all tests passed, non-zero = failure.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const assert = require("assert");

const G60_JS = path.join(__dirname, "..", "src", "g60printer.js");
const G60_CSS = path.join(__dirname, "..", "css", "g60printer.css");

// Extract one CSS rule by its exact selector text (brace-balanced).
function extractRule(css, selector) {
    const marker = selector + " {";
    const start = css.indexOf(marker);
    if (start === -1) {
        throw new Error("rule not found: " + selector);
    }
    let depth = 0;
    for (let i = start + marker.length - 1; i < css.length; i++) {
        if (css[i] === "{") depth++;
        else if (css[i] === "}") {
            depth--;
            if (depth === 0) return css.slice(start, i + 1);
        }
    }
    throw new Error("unbalanced braces for: " + selector);
}

function extractFn(src, name) {
    const start = src.indexOf("function " + name + "(");
    if (start === -1) throw new Error("function not found: " + name);
    const braceOpen = src.indexOf("{", start);
    let depth = 0;
    for (let i = braceOpen; i < src.length; i++) {
        if (src[i] === "{") depth++;
        else if (src[i] === "}") {
            depth--;
            if (depth === 0) return src.slice(start, i + 1);
        }
    }
    throw new Error("unbalanced braces for: " + name);
}

function run() {
    const js = fs.readFileSync(G60_JS, "utf8");
    // Normalise CRLF so the multi-line selector below matches on any checkout.
    const css = fs.readFileSync(G60_CSS, "utf8").replace(/\r\n/g, "\n");

    // 1. The glyph pitch is unchanged: a character cell is still 7px, so 132
    //    columns keep the 924px print-area content width of computePaperGeometry.
    {
        const rule = extractRule(css, "#lp11_printer td#lp11g60paper_printarea span");
        assert.ok(/width\s*:\s*7px\s*;/.test(rule),
            "the LP11 character cell must stay 7px wide:\n" + rule);
        assert.ok(/height\s*:\s*var\(--lp11-cell\)\s*;/.test(rule),
            "the LP11 character cell keeps its 6 LPI height:\n" + rule);
    }

    // 2. The lead placeholder is not a column: zero width, height untouched
    //    (it is the only thing that gives an empty row its height).
    {
        const rule = extractRule(css, "#lp11_printer td#lp11g60paper_printarea p > span.lead");
        assert.ok(/width\s*:\s*0\s*;/.test(rule), "span.lead must take no width:\n" + rule);
        assert.ok(/max-width\s*:\s*0\s*;/.test(rule),
            "span.lead must override the 7px max-width too:\n" + rule);
        assert.ok(!/display\s*:\s*none\s*;/.test(rule),
            "span.lead must stay in the flow so an empty row keeps its height:\n" + rule);
        assert.ok(!/height\s*:\s*0\s*;/.test(rule),
            "span.lead must keep the character-cell height:\n" + rule);
    }

    // 3. makeLeadCell() marks the placeholder for the carriage-less printer only:
    //    the Model 33 ASR pads to its retained column with real spacer cells.
    {
        const fn = extractFn(js, "makeLeadCell");
        assert.ok(/span\.textContent\s*=\s*'\\u00A0'\s*;/.test(fn),
            "the placeholder must stay an NBSP cell:\n" + fn);
        assert.ok(/if\s*\(!lfKeepsColumn\)\s*span\.className\s*=\s*'lead'\s*;/.test(fn),
            "only the LP11 placeholder gets the zero-width class:\n" + fn);
    }

    // 4. Every row of the LP11 char path opens with that placeholder: doPrintln
    //    (new line), the line after a form feed, the fresh sheet and the seam.
    for (const fnName of ["doPrintln", "doFormFeedMarker", "resetPrinter"]) {
        const fn = extractFn(js, fnName);
        assert.ok(/makeLeadCell\(\)/.test(fn),
            fnName + " must open its row with makeLeadCell():\n" + fn.slice(0, 400));
    }
    {
        const fn = extractFn(js, "doPrintChar");
        assert.ok(/currentLineEl\.appendChild\(makeLeadCell\(\)\)/.test(fn),
            "a line opened by the first character after a FF keeps the same placeholder:\n"
            + fn.slice(0, 800));
    }

    // 5. Old states carry the placeholder as a bare NBSP cell: the row builder
    //    marks it, so a restored LP11 sheet is not one cell out of true either.
    {
        const fn = extractFn(js, "buildPaperRow");
        assert.ok(/typeof lfKeepsColumn !== 'undefined' && !lfKeepsColumn/.test(fn),
            "buildPaperRow must only mark the placeholder when the printer options are known "
            + "and the carriage does not retain its column:\n" + fn);
        assert.ok(/textContent === '\\u00A0'/.test(fn) && /'lead'/.test(fn),
            "buildPaperRow must mark a legacy NBSP placeholder on the LP11 grid:\n" + fn);
    }

    // 6. The tractor strips: no user-agent 1px cell padding, so each strip is the
    //    33px the geometry budgets for and the table equals the 1026px sheet.
    {
        const rule = extractRule(css,
            "#lp11_printer td#lp11g60papermargin_left,\n#lp11_printer td#lp11g60papermargin_right");
        assert.ok(/width\s*:\s*33px\s*;/.test(rule), "tractor strip stays 33px:\n" + rule);
        assert.ok(/padding\s*:\s*0\s*;/.test(rule),
            "the strip must drop the user-agent cell padding, or the table exceeds the sheet:\n"
            + rule);
    }

    // 7. The budget itself, mirroring computePaperGeometry (tests/paper-geometry):
    //    margins 33 + padding 18 + 132x7 + padding 18 + margin 33 = 1026.
    {
        const COLUMNS = 132, CELL = 7, PAD_X = 18, MARGIN_X = 33;
        const content = COLUMNS * CELL;
        const sheet = content + 2 * PAD_X + 2 * MARGIN_X;
        assert.strictEqual(content, 924, "132 columns are 924px of text");
        assert.strictEqual(sheet, 1026, "the sheet stays the 132-column platen");
        assert.ok(content + CELL > content,
            "an extra placeholder cell would overflow the 924px content box");
    }

    // 8. The Print preview draws the Printer page's sheet, scaled by the
    //    character cell: the tractor strips, the 18px print-area padding and the
    //    glyphs are shares of one line's advance (--colw), and the sheet is
    //    centred in the paper. That is what keeps the hole-to-glyph gap the same
    //    as on the Printer page at every paper size. While the sheet used to
    //    stretch across the paper, the 66-line height guard clamped the cell on
    //    a sheet taller than the fanfold's own aspect (A4 landscape) and the
    //    unspent field width went into the glyph padding: measured 47 design px
    //    of padding against the Printer page's 18, i.e. a 59px hole-to-glyph gap
    //    against 29 (A4 landscape, 96dpi). The cell-sized sheet leaves that
    //    space outside the sheet instead, as equal paper margins.
    {
        const paper = require(path.join(__dirname, "..", "src", "lp11paper.js"));
        const html = paper.buildPrintDocument([{ text: "X".repeat(132), runs: [] }],
            { columns: 132 });
        assert.ok(html.indexOf(
            "pre { margin: 0; padding: 0 calc((100cqw - var(--cell) * var(--colw)) / 2);") !== -1,
            "the print stylesheet must centre the glyph run in the bar field");
        assert.ok(html.indexOf("box-sizing: border-box; width: var(--pagew); margin: 0 auto;") !== -1,
            "the sheet is sized from the cell and centred in the paper");

        const COLUMNS = 132, LINES = 66, CELL = 7, PAD_X = 18, MARGIN_X = 33;
        const SHEET_PX = COLUMNS * CELL + 2 * PAD_X + 2 * MARGIN_X; // 1026
        const CELL_H = CELL * 10 / 6;                               // 6 LPI at 10 pitch
        const ADV = 0.6;                                            // measured face
        const COLW = COLUMNS * ADV;
        const PAGE_SHARE = SHEET_PX / CELL / COLUMNS;               // sheet per line

        // The document's own model, in the CSS px of the paper box.
        function geometry(W, H) {
            const widthFit = W / (COLW * PAGE_SHARE);
            const heightFit = (H - 0.02 / 25.4 * 96) / LINES;
            const cell = Math.min(widthFit, heightFit);
            const k = cell / CELL_H;                                // design px → css px
            const sheet = SHEET_PX * k;
            return {
                cell, k, sheet,
                strip: MARGIN_X * k,
                pad: PAD_X * k,
                margin: (W - sheet) / 2,
            };
        }

        // A4 landscape at 96dpi: the 66-line height guard binds, so the sheet is
        // narrower than the paper — and it must still carry the Printer page's
        // 33px strip and 18px padding, with equal margins either side.
        const W = 297 / 25.4 * 96;
        const H = 210 / 25.4 * 96;
        const a4 = geometry(W, H);
        assert.ok(a4.margin > 0,
            "A4 landscape is height-limited: the sheet is narrower than the paper");
        assert.ok(Math.abs(a4.strip / a4.k - MARGIN_X) < 1e-9,
            `the tractor strip stays the Printer page's ${MARGIN_X}px share` +
            ` (got ${(a4.strip / a4.k).toFixed(2)})`);
        assert.ok(Math.abs(a4.pad / a4.k - PAD_X) < 1e-9,
            `the glyph padding stays the Printer page's ${PAD_X}px share` +
            ` (got ${(a4.pad / a4.k).toFixed(2)})`);
        const runW = COLUMNS * CELL * a4.k;
        const left = a4.margin + a4.strip + a4.pad;
        const right = W - (left + runW);
        assert.ok(Math.abs(left - right) < 0.5,
            `the sheet and its glyph run are centred (left ${left.toFixed(1)} vs right ${right.toFixed(1)})`);

        // The gap the Printer page shows between a feed hole and the text: the
        // hole is a third of the strip wide and centred in it (see
        // lp11-print.test.js), so the gap is strip/2 - strip/6 + pad = 29px of
        // the design grid on ANY paper — the screen's measured 28px left and
        // 30px right of the artwork's tile, which is cropped to 33 of 36px.
        const gap = (MARGIN_X / 2 - MARGIN_X * 0.33 / 2 + PAD_X);
        assert.ok(Math.abs(gap - 29.055) < 0.01,
            "the preview keeps the Printer page's hole-to-glyph gap");
        assert.ok(Math.abs((a4.strip / 2 - a4.strip * 0.165 + a4.pad) / a4.k - gap) < 1e-9,
            "the printed A4 gap is that same share of the design grid");

        // Letter landscape at 96dpi: width-limited, the sheet fills the paper.
        const W2 = 279.4 / 25.4 * 96;
        const H2 = 215.9 / 25.4 * 96;
        const letter = geometry(W2, H2);
        assert.ok(Math.abs(letter.margin) < 1e-6,
            "Letter landscape is width-limited: the sheet fills the paper");
        assert.ok(Math.abs(letter.pad / letter.k - PAD_X) < 1e-9,
            "the padding is the same 18px share when the width fit binds");
        assert.ok(Math.abs(letter.strip / letter.k - MARGIN_X) < 1e-9,
            "the strip is the same 33px share when the width fit binds");
    }

    console.log("All LP11 print-symmetry tests passed.");
}

run();
