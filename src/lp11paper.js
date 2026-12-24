/*
 * lp11paper.js — the LP11 "paper copy": the plain-text job model and the
 * printable document built from it (the Print / Save .txt buttons).
 *
 * Why this file exists: the same logic used to live twice — once in the
 * printer closure and once in the devices/lp11.js Device copy — and the two
 * drifted apart. The Device copy glued a LITERAL two-character "\f" onto
 * the line text, so exported jobs carried stray markers and lost their page
 * breaks entirely. This module is the single implementation both callers use.
 *
 * Model:
 *   state = { buffer, bufferRuns, line, col, lineRuns }
 *     buffer[i]      — one completed line (string); FF pages are the sentinel
 *                      FF ("\f", a real 0x0C) as a buffer entry of its own.
 *     bufferRuns[i]  — style runs of that line: [{ at, len, kind }].
 *     line/col       — the line being built and the carriage column.
 *     lineRuns       — style runs of the line being built.
 *
 *   Runs record what a struck-twice line printer leaves on real paper:
 *     BOLD       — the same glyph struck twice (nroff bold, "A\bA");
 *     UNDERLINE  — a glyph struck over "_" or "_" struck over a glyph
 *                  (nroff underline, "_\bX" / "X\b_");
 *                  any other overstrike keeps the LAST glyph struck (which is
 *                  what the mechanism leaves) and reads as BOLD: a real ink
 *                  blot cannot be reproduced on paper, "heavier" can;
 *     COMPOSE    — the two strikes BUILD one character the printer's type
 *                  train does not have (Unix V5's lp.c prints '(' + BS + '-'
 *                  for '{', see composePair). The text copy keeps the composed
 *                  glyph; the run only tells the printed sheet to show the two
 *                  strikes, exactly like the Printer page does.
 *
 * Rendering: Save .txt stays plain text (a .txt has no styling). Print builds
 * one <section> per sheet, a <pre> of <b>/<u> runs per sheet, and sizes the
 * font so that exactly `columns` characters span the printable width of the
 * sheet the print dialog hands us, turned landscape like real fanfold
 * (@page { size: landscape }):
 *   100cqw / var(--colw)  — width-fit, the requested "132 columns = paper";
 *   100vh  / (lines * lh) — height guard so one logical sheet stays one sheet.
 *
 * UMD-ish: exports to window.Lp11Paper in the browser, module.exports in Node
 * (tests and the headless harness), so both printer paths share one source.
 */
(function (global) {
    "use strict";

    // A real form feed (0x0C) kept as its own line in the text copy, so the
    // .txt export and the printable document both keep real page breaks.
    var FF = "\f";
    // Pre-0.4 states stored a literal two-character marker glued to the line;
    // normalizeEntries() still understands it, so an old snapshot prints sanely.
    var LEGACY_FF = "\\f";

    var BOLD = "bold";
    var UNDERLINE = "underline";
    var COMPOSE = "compose";

    // ------------------------------------------------------------------
    // Glyph composition: a character the type train does not have
    // ------------------------------------------------------------------
    // Unix V5's printer driver (/usr/sys/dmr/lp.c, lpcanon()) prints a code the
    // LP11 train lacks by striking a base glyph, backing the carriage up one
    // column and striking a mark over it — '(' + BS + '-' builds a '{'. The two
    // strikes share ONE column: the driver also decrements its own column
    // counter, so the extra byte never eats a pitch and a listing printed this
    // way keeps its alignment. The paper copy therefore carries the COMPOSED
    // glyph and a COMPOSE run marks the column, while the pair itself is
    // recovered from the glyph (splitGlyph) — a '{' the guest printed directly,
    // without the overstrike, is therefore never composed back into '(' + '-'.
    var COMPOSE_PAIRS = Object.freeze({
        "(-": "{",
        ")-": "}",
        "'-": "`",
        "!-": "|",
        "^-": "~",
    });
    var COMPOSE_SPLIT = (function () {
        var out = {};
        for (var key in COMPOSE_PAIRS) {
            if (!Object.prototype.hasOwnProperty.call(COMPOSE_PAIRS, key)) continue;
            out[COMPOSE_PAIRS[key]] = { base: key.charAt(0), mark: key.charAt(1) };
        }
        return Object.freeze(out);
    })();

    /** composePair — the glyph built by striking `mark` over `base`, or null. */
    function composePair(base, mark) {
        if (!base || !mark) return null;
        return COMPOSE_PAIRS[base + mark] || null;
    }

    /** splitGlyph — the pair a composed glyph was built from, or null. */
    function splitGlyph(glyph) {
        var pair = COMPOSE_SPLIT[glyph];
        return pair ? { base: pair.base, mark: pair.mark } : null;
    }

    var DEFAULT_COLUMNS = 132;        // LP11 platen, 10 pitch
    var DEFAULT_LINES_PER_PAGE = 66;  // 11in sheet at 6 LPI
    // Tractor feed: the paper carries one feed hole every half inch, and the
    // machine's own sheet is 11in tall (66 lines at 6 LPI), i.e. 22 pitches.
    // The printable pitch is therefore emitted as a SHARE of the sheet height
    // (100vh / 22 in the print document) instead of a fixed 12.7mm: whatever
    // paper the dialog offers, one sheet is then a whole number of pitches, so
    // the perforation lattice closes across the fold. See buildPrintDocument.
    var HOLES_PER_SHEET = 22;         // 11in / 0.5in
    // Real line-printer type is set solid: 10 pitch = 1/10in per glyph advance,
    // 6 LPI = 1/6in per line, so a line is 1.667 advances tall. For a monospace
    // face whose advance is 0.6em that is exactly 1.0em of line-height, and the
    // 132 x 66 block becomes 79.2 x 66 em — the 1.2 aspect ratio of the real
    // 13.2 x 11in printed area on 14 7/8 x 11in fanfold. Keep in step with the
    // print stylesheet.
    var LINE_HEIGHT = 1;
    var FONT_STACK = "'Courier New', 'Liberation Mono', 'DejaVu Sans Mono', monospace";
    // Advance width of one monospace glyph in em, used until the browser
    // measures the real face (see printDocument).
    var FALLBACK_ADVANCE = 0.6;
    // A line printer draws its glyph INSIDE the character cell: the dot matrix
    // covered roughly 75-80% of the 1/10 x 1/6in cell, which is why 6 LPI type
    // has visible air between the lines. CSS couples the glyph size to the line
    // box, so the two are decoupled here instead: the glyph is drawn at
    // AIR x cell / ink-height — where ink-height is the measured ascent+descent
    // of the resolved face — and letter-spacing widens the advance back to the
    // cell, keeping the 132-column width exact. AIR is the share of the cell the
    // ink may use; the rest is the air that keeps lines apart. Measured with
    // canvas TextMetrics in printDocument(); the fallback is used when that
    // measurement is unavailable.
    var GLYPH_FALLBACK = 0.9;
    var AIR = 0.9;

    // ------------------------------------------------------------------
    // Raw-stream recorder (debug aid, silent unless __lp11Record is on)
    // ------------------------------------------------------------------
    // The same trick pdp11.js uses for __tracePC/__trapTrace: when a driver
    // mangles a job, the text copy shows the damage but not the cause. Set
    //   __lp11Record = true
    // in the console, print the job, then read lp11RawStream() — the bytes the
    // guest actually wrote to LPDB, in order.
    var RAW_LIMIT = 16384;
    var rawRing = [];

    function recordByte(ch) {
        // globalThis, not window: the same code runs in Node (tests, headless).
        if (!global || !global.__lp11Record) return;
        rawRing.push(ch);
        if (rawRing.length > RAW_LIMIT) rawRing.splice(0, rawRing.length - RAW_LIMIT);
    }

    function rawStream() {
        return rawRing.slice();
    }

    // ------------------------------------------------------------------
    // Style runs
    // ------------------------------------------------------------------

    /**
     * markRun — record a style run over one column. Columns already carrying
     * a run keep it (first strike wins), so overlapping strikes cannot make
     * the markup ambiguous.
     */
    function markRun(runs, col, kind) {
        for (var i = 0; i < runs.length; i++) {
            var r = runs[i];
            if (col >= r.at && col < r.at + r.len) return runs;
        }
        runs.push({ at: col, len: 1, kind: kind });
        return normalizeRuns(runs);
    }

    /**
     * normalizeRuns — sort, then merge touching runs of the same kind. Also
     * drops malformed entries: runs may arrive from a snapshot written by an
     * older build, so nothing here trusts them.
     */
    function normalizeRuns(runs) {
        if (!runs || !runs.length) return [];
        var sorted = runs.filter(function (r) {
            return r && typeof r.at === "number" && typeof r.len === "number" &&
                r.len > 0 && (r.kind === BOLD || r.kind === UNDERLINE ||
                              r.kind === COMPOSE);
        }).map(function (r) {
            return { at: r.at, len: r.len, kind: r.kind };
        }).sort(function (a, b) { return a.at - b.at; });

        var out = [];
        for (var i = 0; i < sorted.length; i++) {
            var r = sorted[i];
            var last = out[out.length - 1];
            if (last && last.kind === r.kind && r.at <= last.at + last.len) {
                var end = Math.max(last.at + last.len, r.at + r.len);
                last.len = end - last.at;
            } else {
                out.push(r);
            }
        }
        return out;
    }

    /** clipRuns — cut runs to the printable width (a real platen has an edge). */
    function clipRuns(runs, columns) {
        var out = [];
        (runs || []).forEach(function (r) {
            if (r.at >= columns) return;
            out.push({ at: r.at, len: Math.min(r.len, columns - r.at), kind: r.kind });
        });
        return normalizeRuns(out);
    }

    // ------------------------------------------------------------------
    // Text state machine
    // ------------------------------------------------------------------

    function freshLine(state) {
        state.line = "";
        state.col = 0;
        state.lineRuns = [];
    }

    function pushLine(state) {
        state.buffer.push(state.line);
        state.bufferRuns.push(state.lineRuns);
        freshLine(state);
    }

    /** Lazily add the run streams, so callers may pass a bare {buffer,line,col}. */
    function ensureStreams(state) {
        if (!state.lineRuns) state.lineRuns = [];
        if (!state.bufferRuns) state.bufferRuns = [];
        return state;
    }

    /**
     * putChar — overstrike-aware insertion of one printable glyph.
     *
     * A second strike on an occupied column can only ADD ink: the mechanism
     * never lightens what is already on the paper. So a blank strike leaves the
     * glyph alone, an underscore strike underlines the glyph instead of
     * replacing it, and two real glyphs leave the last one (bold when they are
     * the same, a heavier blot when they differ). Treating the incoming byte as
     * a plain replacement is what turned "sh [ -ceik…" into "sh   -ceik…" and
     * ate whole phrases of a man page. A strike past the line end pads any gap
     * the carriage left (TAB/BS move the column without writing).
     *
     * The exception is a pair the train lacks: a base glyph struck over by a
     * mark (see COMPOSE_PAIRS) is not a blot, it BUILDS one character, so the
     * column carries the composed glyph and a COMPOSE run marks it.
     */
    function putChar(state, ch) {
        ensureStreams(state);
        if (state.col < state.line.length) {
            var was = state.line.charAt(state.col);
            var glyph = null;
            var kind = null;
            var built = null;
            if (ch === " ") {
                // A blank strike prints nothing at all.
            } else if (was === " ") {
                glyph = ch;                       // onto a blank: just prints
            } else if (was === "_" || ch === "_") {
                glyph = (was === "_") ? ch : was; // the underscore is the underline
                kind = UNDERLINE;
            } else if ((built = composePair(was, ch))) {
                glyph = built;                    // the pair builds one character
                kind = COMPOSE;
            } else {
                glyph = ch;                       // last strike wins the shape
                kind = BOLD;                      // same glyph = bold, other = blot
            }
            if (glyph !== null) {
                state.line = state.line.slice(0, state.col) + glyph +
                    state.line.slice(state.col + 1);
            }
            if (kind !== null) {
                // markRun/normalizeRuns are pure: keep the merged stream.
                state.lineRuns = markRun(state.lineRuns, state.col, kind);
            }
        } else {
            while (state.line.length < state.col) state.line += " ";
            state.line += ch;
        }
        state.col++;
        return state;
    }

    /**
     * textPut — the character stream a guest driver writes to LPDB, turned
     * into the paper copy. LF ends a line, CR returns the carriage, BS backs
     * up one column, TAB advances to the next 8-column stop with spaces.
     *
     * FF ejects the sheet AT THE CURRENT POSITION: the half-printed line is
     * completed first, then a real FF sentinel opens the next sheet. A second
     * FF with nothing printed in between is a no-op, exactly like the on-screen
     * fanfold (G60Printer only ejects a sheet that has content), so a driver
     * that pads with FF does not emit a blank sheet.
     */
    function textPut(state, ch) {
        ensureStreams(state);
        recordByte(ch);
        if (ch === 0o12) {                    // LF: complete the line
            pushLine(state);
        } else if (ch === 0o15) {             // CR: carriage to column 0
            state.col = 0;
        } else if (ch === 0o14) {             // FF: eject the sheet here
            if (state.line !== "") pushLine(state);
            var last = state.buffer.length
                ? state.buffer[state.buffer.length - 1] : null;
            if (last !== null && last !== FF) {
                state.buffer.push(FF);
                state.bufferRuns.push([]);
            }
        } else if (ch === 0o10) {             // BS: back one column
            if (state.col > 0) state.col--;
        } else if (ch === 0o11) {             // TAB: advance to the next stop
            // A tab only MOVES the carriage: it must never strike the platen.
            // Padding through putChar() would overwrite whatever was already
            // printed from the cursor to the next stop — which is how a man
            // page lost whole phrases in the job copy while the paper (G60)
            // showed them. Pad the gap only, then jump.
            var next = (state.col + 8) & ~7;
            while (state.line.length < next) state.line += " ";
            state.col = next;
        } else if (ch >= 0x20 && ch < 0x7F) { // printable ASCII
            putChar(state, String.fromCharCode(ch));
        }
        // DEL (0o7F) and other controls are ignored.
        return state;
    }

    /** joinText — the plain-text job, exactly what Save .txt writes. */
    function joinText(buffer, currentLine) {
        return (buffer || []).concat([currentLine === undefined ? "" : currentLine])
            .join("\n");
    }

    // ------------------------------------------------------------------
    // Pagination
    // ------------------------------------------------------------------

    /** clip — the platen is 132 columns wide; a longer strike is cut there. */
    function clip(text, columns) {
        text = text === null || text === undefined ? "" : String(text);
        return text.length > columns ? text.slice(0, columns) : text;
    }

    /**
     * normalizeEntries — buffer + the line in progress become printable
     * entries: { text, runs } for a line, { pageBreak: true } for an FF.
     * Understands the legacy literal "\f" marker as well, so jobs captured by
     * an older build still break pages instead of printing the marker.
     */
    function normalizeEntries(buffer, currentLine, bufferRuns) {
        var entries = [];
        var lines = (buffer || []).slice();
        if (currentLine !== undefined && currentLine !== null) lines.push(currentLine);
        var runs = (bufferRuns || []).slice();

        lines.forEach(function (raw, i) {
            var text = raw === null || raw === undefined ? "" : String(raw);
            if (text === FF) {                       // real 0x0C sentinel
                entries.push({ pageBreak: true });
                return;
            }
            var lineRuns = runs[i] || [];
            if (text === LEGACY_FF) {                // pre-0.4 glued marker
                entries.push({ pageBreak: true });
                return;
            }
            if (text.length > 2 && text.slice(-2) === LEGACY_FF) {
                text = text.slice(0, -2);
                entries.push({ text: text, runs: lineRuns });
                entries.push({ pageBreak: true });
                return;
            }
            entries.push({ text: text, runs: lineRuns });
        });
        return entries;
    }

    /**
     * asEntries — buildPrintDocument accepts either prepared entries or raw
     * buffer lines (with FF sentinels and the legacy literal marker), so a
     * caller cannot skip the normalization step by accident.
     */
    function asEntries(input) {
        var list = input || [];
        var raw = list.every(function (e) {
            return e === null || e === undefined || typeof e === "string";
        });
        return raw ? normalizeEntries(list, undefined, []) : list;
    }

    /**
     * paginate — entries become sheets. A sheet ends on an FF or after
     * `linesPerPage` lines, whichever comes first, and an FF that arrives when
     * nothing has been printed since the previous sheet does not add a blank
     * one. Trailing blank sheets are dropped for the same reason.
     */
    function paginate(entries, options) {
        var opts = options || {};
        var columns = opts.columns || DEFAULT_COLUMNS;
        var linesPerPage = opts.linesPerPage || DEFAULT_LINES_PER_PAGE;

        var pages = [];
        var page = [];
        function flush() {
            if (page.length) { pages.push(page); page = []; }
        }

        (entries || []).forEach(function (entry) {
            if (entry && entry.pageBreak) { flush(); return; }
            if (!entry) return;
            page.push({
                text: clip(entry.text, columns),
                runs: clipRuns(entry.runs, columns),
            });
            if (page.length >= linesPerPage) flush();
        });
        flush();
        return pages;
    }

    // ------------------------------------------------------------------
    // Printable document
    // ------------------------------------------------------------------

    // The replacement texts are assembled from a code point on purpose. Written
    // as literal entities they were rewritten into bare "&", "<" and ">" by an
    // editor on save, which silently turned this function into a no-op — the
    // same defect the old printer code shipped with.
    var AMP = String.fromCharCode(38);
    var ESCAPE_MAP = {
        38: AMP + "amp;",
        60: AMP + "lt;",
        62: AMP + "gt;",
    };

    function escapeHtml(text) {
        return String(text).replace(/[&<>]/g, function (ch) {
            return ESCAPE_MAP[ch.charCodeAt(0)];
        });
    }

    /** attrHtml — escapeHtml plus quotes, for a data-* attribute value. */
    var QUOT = String.fromCharCode(34);
    var APOS = String.fromCharCode(39);
    function attrHtml(value) {
        return escapeHtml(value)
            .split(QUOT).join(AMP + "quot;")
            .split(APOS).join(AMP + "#39;");
    }

    /**
     * composeHtml — one printed cell whose glyph was struck twice. The composed
     * character stays the cell's text, so the column grid is untouched, and the
     * two strikes are painted over it by the print stylesheet (see
     * buildPrintDocument): the printed sheet then looks like the Printer page.
     * An unknown glyph prints plain — a headline that only looks composed is
     * never decomposed.
     */
    function composeHtml(glyph) {
        var pair = splitGlyph(glyph);
        if (!pair) return escapeHtml(glyph);
        return '<span class="compose" data-base="' + attrHtml(pair.base) +
            '" data-mark="' + attrHtml(pair.mark) + '">' + escapeHtml(glyph) +
            "</span>";
    }

    /** lineHtml — one printed line: escaped glyphs, <b>/<u> over the runs and
     *  the two strikes of a composed column laid over each other. */
    function lineHtml(entry) {
        var text = entry && entry.text ? entry.text : "";
        var runs = normalizeRuns((entry && entry.runs) || []);
        if (!runs.length) return escapeHtml(text);

        var out = "";
        var pos = 0;
        runs.forEach(function (r) {
            var at = Math.max(0, r.at);
            var end = Math.min(text.length, r.at + r.len);
            if (end <= pos || end <= at) return;
            if (at > pos) out += escapeHtml(text.slice(pos, at));
            if (r.kind === COMPOSE) {
                // Per CHARACTER, not per run: two touching composed columns are
                // merged into one run by normalizeRuns.
                for (var i = at; i < end; i++) out += composeHtml(text.charAt(i));
            } else {
                var inner = escapeHtml(text.slice(at, end));
                out += (r.kind === UNDERLINE)
                    ? "<u>" + inner + "</u>" : "<b>" + inner + "</b>";
            }
            pos = end;
        });
        if (pos < text.length) out += escapeHtml(text.slice(pos));
        return out;
    }

    /**
     * buildPrintDocument — the HTML handed to the hidden print iframe.
     *
     * The paper is whatever the print dialog settles on, turned landscape
     * (@page size: landscape, like real fanfold); the font is sized from the
     * printable box instead of a guessed sheet, so
     * `columns` characters span its width exactly and `linesPerPage` lines fit
     * its height. --colw is the width of one full line in em, refined by
     * printDocument() once the resolved face has been measured; --lpp is the
     * line count the height guard divides by.
     */
    function buildPrintDocument(entries, options) {
        var opts = options || {};
        var columns = opts.columns || DEFAULT_COLUMNS;
        var linesPerPage = opts.linesPerPage || DEFAULT_LINES_PER_PAGE;
        var title = opts.title || "LP11 output";
        // Default: turn whatever paper the dialog offers. A caller may name the
        // sheet explicitly — real 14 7/8 x 11in fanfold needs that, because the
        // `landscape` keyword would rotate an already-landscape custom size.
        var pageSize = opts.pageSize || "landscape";
        var fontStack = opts.fontStack || FONT_STACK;
        // The paper LOOK: green-bar fanfold with perforated tractor strips.
        // "plain" leaves a bare sheet — the right choice when the job really goes
        // onto fanfold, where the perforation and the seam are already there.
        var fanfold = (opts.paper || "fanfold") !== "plain";
        // The sheet keeps the on-screen proportions (css/g60printer.css,
        // computePaperGeometry in src/g60printer.js), measured in character
        // advances: a 7px cell, an 18px print-area padding each side and a
        // 33px tractor strip each side. So the print-area cell — the field the
        // green bars cover — is `columns + 2*18/7` advances wide, the sheet is
        // that plus `2*33/7` of tractor strip, and the text fills the cell
        // minus its padding: 96.25% of it, never the whole field.
        //
        // Every length of the sheet is therefore a SHARE of one line's advance
        // (--colw): one tractor strip is stripAdv/columns lines, the whole
        // sheet sheetAdv/columns, and both are multiplied by the character cell
        // (--cell). Sizing the sheet from the cell — instead of stretching the
        // bar field to the paper — is what keeps the hole-to-glyph gap the
        // Printer page's 18px share on EVERY paper: where the 66-line height
        // guard clamps the cell (A4 landscape) an unspent field would absorb
        // the difference into the glyph padding and double the gap (measured
        // 47 design px of padding against the screen's 18, and a 59px hole
        // gap against 29). The cell-sized sheet is centred in the paper
        // (margin: 0 auto), so the paper's left and right margins stay equal.
        var padAdv = 18 / 7;
        var stripAdv = 33 / 7;
        var cellAdv = columns + 2 * padAdv;
        var sheetAdv = cellAdv + 2 * stripAdv;
        // Plain paper carries no strips, so its page IS the print-area cell.
        var stripShare = (stripAdv / columns).toFixed(6);
        var pageShare = ((fanfold ? sheetAdv : cellAdv) / columns).toFixed(6);
        var strip = fanfold ? "var(--stripw)" : "0";
        // The on-screen paper is the artwork, not a gradient: paper.png is a
        // 96x64 tile over a 960px-wide column of 16px lines, i.e. one tile per
        // four character cells. Sizing it the same way here keeps the bar period
        // and colour identical to the Printer page.
        var paperUrl = opts.paperUrl || "assets/images/paper.png";
        var pages = paginate(asEntries(entries), opts);

        // .col is the bar field: it carries the container query, so 100cqw is
        // the print-area cell — the page's content box, i.e. the sheet minus
        // the two tractor strips. The glyph run is centred in it by the
        // stylesheet's padding, which the cell-sized sheet makes exactly the
        // 18px cell share of the Printer page.
        var body = pages.map(function (page) {
            var lines = page.map(function (line) { return lineHtml(line); }).join("\n");
            return '<section class="page"><div class="col"><pre>' + lines +
                "</pre></div></section>";
        }).join("");

        return "<!DOCTYPE html><html><head><meta charset=\"utf-8\">" +
            "<title>" + escapeHtml(title) + "</title><style>" +
            ":root { --adv: " + FALLBACK_ADVANCE +
            "; --colw: " + (columns * FALLBACK_ADVANCE).toFixed(4) +
            // --stripw is one tractor strip and --pagew the whole sheet, both as
            // shares of a line's advance (--colw) scaled by the character cell
            // (--cell): the printed sheet is then a true copy of the Printer
            // page's geometry at any size (see the note above).
            "; --stripw: calc(var(--cell) * var(--colw) * " + stripShare + ")" +
            "; --pagew: calc(var(--cell) * var(--colw) * " + pageShare + ")" +
            "; --lpp: " + linesPerPage + "; --glyph: " + GLYPH_FALLBACK +
            // --sheet is the paper box the tractor strips are painted on: a hair
            // under the printable height, so a full 66-line sheet cannot spill
            // onto a blank one. --hole is the feed-hole pitch — the SHEET over
            // the holes the machine feeds per sheet, never a fixed length (see
            // the fold note on the strips below).
            "; --sheet: calc(100vh - 0.02mm)" +
            "; --hole: calc(100vh / " + HOLES_PER_SHEET + ")" +
            // --cell is the smaller of the WIDTH fit and the height guard. The
            // width fit divides the PAPER (100vw): the page box IS the paper, so
            // the sheet can be sized from the cell and centred in it, instead of
            // stretching to fill it.
            "; --cell: min(calc(100vw / (var(--colw) * " + pageShare +
            ")), calc(var(--sheet) / var(--lpp))); }" +
            // A line-printer sheet is WIDER than it is tall (14 7/8 x 11in), so
            // landscape is the faithful orientation: the tractor strips fall on
            // the long edges and 132 columns keep their share of the width,
            // exactly as on the paper. The bare `landscape` keyword keeps the
            // paper the operator picks in the dialog and only turns it; an
            // explicit size ("14.875in 11in") can be passed for real fanfold.
            //
            // margin: 0 — the sheet box must BE the paper box. The strips are
            // painted inside it and nothing can be painted in the @page margin,
            // where the printer clips it: a 10mm field swallowed the hole
            // nearest the fold (there is one hole per half inch, no slack) and
            // left a two-pitch gap at every fold.
            "@page { size: " + pageSize + "; margin: 0; }" +
            "html, body { margin: 0; padding: 0; background: #fff; color: #000; }" +
            "body { font-family: " + fontStack + "; }" +
            ".page { position: relative; break-after: page; page-break-after: always;" +
            " break-inside: avoid; padding: 0 " + strip + ";" +
            // The sheet is as wide as the character cell makes it (--pagew) and
            // centred in the paper the dialog offers, so a paper wider than the
            // fanfold's own aspect keeps equal margins instead of stretching the
            // bar field. border-box keeps --pagew the OUTER width: the two
            // strips are part of the sheet.
            " box-sizing: border-box; width: var(--pagew); margin: 0 auto;" +
            // The page box is the sheet, so it must reach the fold: without a
            // height the strips (and their holes) stopped at the last printed
            // line and left a bare band on both sides of every fold.
            " height: var(--sheet); }" +
            ".page:last-child { break-after: auto; page-break-after: auto; }" +
            ".col { position: relative; container-type: inline-size; }" +
            (fanfold
                // The strips are painted on the page box, not on <pre>, so they
                // must be the SAME paper as the text column — otherwise the white
                // rows read as grey beside a #fff margin. The tile itself cannot
                // move here (its 100cqw sizing resolves inside .col), so the page
                // gets the paper's own colour, which is exactly what the strips
                // show between the holes on screen (paper-margin.png is the same
                // stock): measured 241,239,238.
                ? ".page { background-color: #f1efee; }" +
                  // The same paper.png tile the Printer page uses, scaled so one
                  // tile is four character cells (64px / 16px on screen): the bar
                  // period and the colour are then the artwork's, not an imitation.
                  // It sits on the <pre>, the element whose container (cqw) and
                  // font are resolved.
                // Two layers: the artwork on top, and a bar gradient underneath
                // as a fallback — if the tile cannot be loaded (the print
                // document lives in an about:blank iframe, where a relative URL
                // may not resolve) the bars must not vanish. The fallback carries
                // the TILE'S OWN colours — measured from paper.png as
                // 228,232,229 on 242,240,239 — so the printed sheet looks the
                // same colour whichever layer gets painted. The old #dfe8d2 /
                // #ffffff pair was visibly greener and whiter than the artwork,
                // which is why the print dialog and the Printer page disagreed.
                  "pre { background-image: url('" + paperUrl + "')," +
                  " repeating-linear-gradient(to bottom, #e4e8e5 0 calc(var(--cell))," +
                  " #f2f0ef calc(var(--cell)) calc(var(--cell) * 2));" +
                  " background-size: 100% calc(var(--cell) * 4), 100% calc(var(--cell) * 2);" +
                  " background-repeat: repeat, repeat; background-position: 0 0, 0 0; }" +
                  // Tractor strips: one feed hole every half inch — A THIRD OF
                  // THE STRIP WIDE, the share the artwork itself uses
                  // (paper-margin.png: an 11px hole in the 33px strip), so the
                  // printed holes are not fatter than the Printer page's. They
                  // fill the .page padding and are painted inside the page box,
                  // because anything painted in the @page margin is clipped.
                  //
                  // The perforation must read as ONE lattice across the fold:
                  // no hole cut by the sheet edge, and the gap between the last
                  // hole of a sheet and the first hole of the next equal to the
                  // mid-sheet pitch. A tile is one hole tall with the hole
                  // CENTRED in it, and the tiles start at the sheet's top edge,
                  // so the first hole sits half a pitch below the fold and the
                  // last half a pitch above the next one. --hole is the sheet
                  // divided by 22 (half an inch on the machine's 11in page),
                  // which makes a sheet exactly 22 pitches: the lattice closes
                  // whatever paper the dialog hands over, where a fixed 12.7mm
                  // pitch would jump in phase at every fold on A4/Letter.
                  ".page::before, .page::after { content: \"\"; position: absolute;" +
                  " top: 0; bottom: 0; width: " + strip + ";" +
                  " background-image: radial-gradient(circle closest-side at 50% 50%," +
                  " #141414 0 33%, transparent 44%);" +
                  " background-size: 100% var(--hole); background-repeat: repeat-y;" +
                  " background-position: 50% 0; }" +
                  ".page::before { left: 0; }" +
                  ".page::after { right: 0; }"
                : "") +
            // --cell is the machine's character cell (the line pitch, one cell
            // tall); the glyph is drawn smaller inside it and letter-spacing
            // widens the advance back to the cell width, so the column count and
            // the line pitch stay the machine's while the type keeps its air.
            //
            // min-height keeps the SHEET, not the text, at full height: an FF
            // that arrives before the 66th line ends the text there, but the
            // paper is still fed through the platen, so the green bars (painted
            // on <pre>) and the tractor strips (painted on the page box, which
            // wraps this block) must run to the bottom edge of the sheet. The
            // value is the same height guard the cell is clamped by, so a
            // sheet that really is full is laid out exactly as before.
            // The glyph run is centred inside the bar field: the padding is the
            // run's shortfall from the field, which — because the sheet is sized
            // from the cell — is exactly the cell's 18px share (padAdv advances)
            // at every paper size. That is the Printer page's hole-to-glyph gap.
            "pre { margin: 0; padding: 0 calc((100cqw - var(--cell) * var(--colw)) / 2);" +
            " font-family: inherit; white-space: pre; overflow: hidden;" +
            " min-height: calc(var(--cell) * var(--lpp));" +
            " font-size: calc(var(--cell) * var(--glyph));" +
            " line-height: calc(1 / var(--glyph));" +
            " letter-spacing: calc(var(--cell) * var(--adv) * (1 - var(--glyph))); }" +
            "b { font-weight: 700; }" +
            "u { text-decoration: underline; }" +
            // A composed column: the sheet shows the two strikes that built the
            // glyph, so the PDF matches the Printer page. The composed
            // character keeps the cell's advance and the column grid, and is
            // painted transparent underneath the pair.
            "span.compose { position: relative; color: transparent;" +
            " text-shadow: none; -webkit-text-shadow: none; }" +
            "span.compose::before { content: attr(data-base); }" +
            "span.compose::after { content: attr(data-mark); }" +
            "span.compose::before, span.compose::after {" +
            " position: absolute; left: 0; right: 0; top: 0;" +
            " text-align: center; line-height: inherit; letter-spacing: 0;" +
            " color: #000; }" +
            "@supports not (container-type: inline-size) { pre { font-size: 5.5pt; } }" +
            "</style></head><body><div class=\"sheet\">" + body + "</div></body></html>";
    }

    /**
     * measureLineEm — width of `columns` glyphs at 100px, in em. Runs inside
     * the print iframe before printing, once per weight: a bold face whose
     * advance is wider than the roman one would break the column grid, so the
     * caller keeps the larger of the two.
     */
    function measureLineEm(doc, columns, fontStack, weight) {
        var probe = doc.createElement("span");
        probe.setAttribute("style", "position:absolute;left:-9999px;top:0;" +
            "visibility:hidden;white-space:pre;font-family:" + fontStack +
            ";font-size:100px;font-weight:" + weight + ";");
        probe.textContent = new Array(columns + 1).join("M");
        doc.body.appendChild(probe);
        var px = probe.getBoundingClientRect().width;
        if (probe.parentNode) probe.parentNode.removeChild(probe);
        return px > 0 ? px / 100 : columns * FALLBACK_ADVANCE;
    }

    /**
     * measureInkEm — height of the visible ink (ascenders + descenders) of the
     * resolved face, in em, measured on real glyphs rather than on the font's
     * line box: the box says nothing about how much of the cell the letters
     * actually cover, and sizing by the box is what made the type look stunted.
     */
    function measureInkEm(doc, fontStack) {
        var canvas = doc.createElement("canvas");
        var ctx = canvas.getContext ? canvas.getContext("2d") : null;
        if (!ctx) return 0;
        ctx.font = "100px " + fontStack;
        var m = ctx.measureText("Mgjpq_|");
        var up = m.actualBoundingBoxAscent || 0;
        var down = m.actualBoundingBoxDescent || 0;
        return (up + down) > 0 ? (up + down) / 100 : 0;
    }

    /** ready — Node has no document; callers skip printing there. */
    function canPrint() {
        return typeof document !== "undefined" && typeof window !== "undefined";
    }

    /**
     * printDocument — open the system print dialog with the paper copy of the
     * job. DOM-only: the pure parts above stay testable in Node.
     */
    function printDocument(buffer, currentLine, bufferRuns, options) {
        var entries = normalizeEntries(buffer, currentLine, bufferRuns);
        var opts = options || {};
        var columns = opts.columns || DEFAULT_COLUMNS;
        // The print document is written into an about:blank iframe, where a
        // relative url() may resolve against nothing: pin the artwork to an
        // absolute URL now, while the real document is still in scope.
        if (!opts.paperUrl && typeof document !== "undefined" && document.baseURI) {
            opts = Object.assign({}, opts, {
                paperUrl: new URL("assets/images/paper.png", document.baseURI).href,
            });
        }
        if (!canPrint()) return false;
        if (!entries.some(function (e) { return e.text && e.text.trim(); })) {
            return false; // nothing but blank paper
        }

        var iframe = document.createElement("iframe");
        iframe.setAttribute("style",
            "position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden;");
        document.body.appendChild(iframe);
        var doc = iframe.contentWindow.document;
        doc.open();
        doc.write(buildPrintDocument(entries, opts));
        doc.close();

        try {
            var fontStack = opts.fontStack || FONT_STACK;
            var roman = measureLineEm(doc, columns, fontStack, "normal");
            var bold = measureLineEm(doc, columns, fontStack, "700");
            doc.documentElement.style.setProperty(
                "--colw", Math.max(roman, bold).toFixed(4));
            // Draw the glyph inside the machine's cell with AIR to spare, sized
            // by the face's measured ink rather than by its line box (see AIR):
            // the ink fills AIR of the cell, the rest keeps the lines apart.
            var ink = measureInkEm(doc, fontStack);
            var glyph = ink > 0 ? Math.min(1, Math.max(0.6, AIR / ink)) : GLYPH_FALLBACK;
            doc.documentElement.style.setProperty("--glyph", glyph.toFixed(4));
        } catch (e) { /* keep the CSS fallback: printing still works */ }

        // The paper tile is a CSS background, and the system dialog can open
        // before it decodes — Chrome then paints the fallback bars instead of the
        // artwork. Warm the tile in the print document itself and print only
        // once it has loaded; onerror is the same path (a missing tile must not
        // hold the dialog hostage) and the timeout is the last resort for a URL
        // that never settles.
        var printed = false;
        function doPrint() {
            if (printed) return;
            printed = true;
            iframe.contentWindow.focus();
            iframe.contentWindow.print();
            setTimeout(function () {
                if (iframe.parentNode) iframe.parentNode.removeChild(iframe);
            }, 1000);
        }
        var wantsTile = (opts.paper || "fanfold") !== "plain" && !!opts.paperUrl;
        if (!wantsTile) {
            doPrint();
        } else {
            var warmed = doc.createElement("img");
            // Out of the layout and out of the printed page, but still fetched.
            warmed.setAttribute("style",
                "position:absolute;left:-9999px;top:0;width:0;height:0;");
            warmed.onload = doPrint;
            warmed.onerror = doPrint;
            warmed.src = opts.paperUrl;
            doc.body.appendChild(warmed);
            setTimeout(doPrint, 1500);
        }
        return true;
    }

    var api = {
        FF: FF,
        LEGACY_FF: LEGACY_FF,
        BOLD: BOLD,
        UNDERLINE: UNDERLINE,
        COMPOSE: COMPOSE,
        composePair: composePair,
        splitGlyph: splitGlyph,
        DEFAULT_COLUMNS: DEFAULT_COLUMNS,
        DEFAULT_LINES_PER_PAGE: DEFAULT_LINES_PER_PAGE,
        LINE_HEIGHT: LINE_HEIGHT,
        GLYPH_FALLBACK: GLYPH_FALLBACK,
        AIR: AIR,
        FONT_STACK: FONT_STACK,
        putChar: putChar,
        textPut: textPut,
        rawStream: rawStream,
        markRun: markRun,
        normalizeRuns: normalizeRuns,
        clipRuns: clipRuns,
        joinText: joinText,
        normalizeEntries: normalizeEntries,
        asEntries: asEntries,
        paginate: paginate,
        escapeHtml: escapeHtml,
        lineHtml: lineHtml,
        buildPrintDocument: buildPrintDocument,
        printDocument: printDocument,
        canPrint: canPrint,
    };

    if (typeof module !== "undefined" && module.exports) module.exports = api;
    if (typeof window !== "undefined") {
        window.Lp11Paper = api;
        // Console hook for driver debugging: __lp11Record = true, print the job,
        // then lp11RawStream() returns the bytes the guest wrote to LPDB.
        window.lp11RawStream = rawStream;
    }
})(typeof window !== "undefined" ? window : globalThis);
