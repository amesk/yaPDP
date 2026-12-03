// ============================================================================
// 15IE-00-013 (Elektronika) terminal dialect
// ----------------------------------------------------------------------------
// The Soviet 15IE-00-013 video terminal speaks the VT52 command set: the
// software written for the DVK / UK-NC class machines (and the Electronics
// games, TETRIS among them) addresses the tube with ESC Y / ESC H / ESC J /
// ESC K exactly like a DECscope. Its character generator, however, is not
// DEC's. SO (0x0E) selects the KOI-7 N2 Cyrillic register and SI (0x0F)
// returns to Latin; there is no DEC Special Graphics set behind SO, nor one
// behind the VT52 ESC F / ESC G pair — the command decoder accepts them, the
// character generator ignores them.
//
// That is why the 15IE is its own dialect rather than a flag on the VT52: an
// operator who fits a DECscope gets DEC graphics, an operator who fits a
// 15IE gets Cyrillic, and neither terminal pretends to be the other. The two
// share one class hierarchy because the hardware really did share the escape
// grammar — everything except the character translation is inherited
// unchanged (the screen physics, the keymap, the snapshot format, the
// DECANM/VT100 compatibility path).
//
// Loaded AFTER src/terminal-core.js, src/vt52.js and src/dialect/vt100.js.
// ============================================================================

(() => {
    'use strict';

    const { SO, SI, DEL } = window.yapdpCore;
    const Terminal52 = window.yapdpDialects.VT52;

    class Terminal extends Terminal52 {

        // ---------------------------------------------------------------------
        // KOI-7 N2 (GOST 19768-74) character generator
        // ---------------------------------------------------------------------
        // Both halves of the code table carry the same 32 letters: 0x40-0x5F
        // is the row the terminals call register 1 and 0x60-0x7F repeats it
        // (the generator never had lower case). The order is the reference
        // decoder's — goodies/original-tetris-recomp/rt11.py, KOI7:
        //   0x40 CYRILLIC YU (U+042E) ... 0x5F HARD SIGN (U+042A).
        //
        // 0x7F is not a letter on this tube: it is the FILLED CELL (█) the
        // Electronics games draw their pieces with. (simh needs `set tto 8b`
        // for exactly this byte — see goodies/original-tetris-recomp/tools/
        // runsim.py; a 7-bit console drops it and the well looks empty.)
        static KOI7_ROW = "\u042E\u0410\u0411\u0426\u0414\u0415\u0424\u0413\u0425\u0418\u0419\u041A\u041B\u041C\u041D\u041E\u041F\u042F\u0420\u0421\u0422\u0423\u0416\u0412\u042C\u042B\u0417\u0428\u042D\u0429\u0427\u042A";

        static KOI7_MAP = (() => {
            const map = {};
            for (let i = 0; i < Terminal.KOI7_ROW.length; i++) {
                map[0x40 + i] = Terminal.KOI7_ROW.charCodeAt(i);
                map[0x60 + i] = Terminal.KOI7_ROW.charCodeAt(i);
            }
            map[0x7F] = 0x2588; // █ — the character-generator fill
            return Object.freeze(map);
        })();

        /** KOI-7 N2 register: false = LAT (Latin), true = RUS (Cyrillic). */
        cyrillic = false;

        /**
         * putChar(ch) — the two shift controls and the fill byte.
         *
         * SO/SI are the character-generator register switches on this tube,
         * not the DEC G0/G1 selectors the base dialect treats them as. 0x7F
         * never reaches addChar() through the base class (it is not printable
         * ASCII), yet the games draw their pieces with it, so it is admitted
         * here while the RUS register is selected. Everything else — the
         * control characters, printable ASCII, the whole ESC grammar — is the
         * inherited VT52 path; only the ESC F / ESC G graphics pair is
         * overridden below.
         */
        putChar(ch) {
            ch &= 0x7F; // 7-bit clean, as the base class does
            if (this.parser.buffer.length === 0) {
                if (ch === SO) { this.cyrillic = true;  return; }
                if (ch === SI) { this.cyrillic = false; return; }
                if (ch === DEL && this.cyrillic) { this.addChar(DEL); return; }
            }
            return super.putChar(ch);
        }

        /**
         * checkEscape(ch) — ESC F / ESC G are decoded and discarded.
         *
         * The 15IE inherited the VT52 escape grammar, but its character
         * generator has no DEC Special Graphics set at all (see the class
         * header). A guest that sends the VT52 graphics on/off pair therefore
         * gets the letter consumed with no register change: the next byte
         * prints from the selected register — LAT ASCII or KOI-7 Cyrillic —
         * and never a DEC line-drawing glyph.
         */
        checkEscape(ch) {
            if (this.parser.buffer.length === 1 &&
                (ch === 0x46 /* F */ || ch === 0x47 /* G */)) {
                this.parser.buffer = [];
                this.parser.state = 0;
                return;
            }
            super.checkEscape(ch);
        }

        /**
         * graphicsChar(ch) — Cyrillic while the RUS register is selected.
         *
         * LAT never falls through to the DECscope/VT100 translation: this
         * tube's generator carries Latin glyphs only, so whatever graphics
         * mode the guest may have asked for, the character stays as sent.
         */
        graphicsChar(ch) {
            if (this.cyrillic) return Terminal.KOI7_MAP[ch] || ch;
            return ch;
        }

        /**
         * Power-on condition: the tube is GREEN and only green.
         *
         * The 15IE-00-013 was built around a green-phosphor CRT, never the
         * DECscope's P4 white, so this dialect pins p1 the same way the VT52
         * pins p4. The pin matters on BOTH rendering surfaces: powerOnState()
         * drives the canvas glyph colours through setPhosphor(), and the
         * stylesheet restates the same pair for the glass plate and the
         * plain-text field (the [data-dialect="ie15"] rule in css/pdp11.css).
         * The host's applyTerminalPhosphor() skips this terminal (it has no
         * acceptsPhosphor), so the operator's VT100 tube choice cannot repaint
         * it and the 15IE never lights up white or amber.
         */
        powerOnState() {
            return { phosphor: "p1" };
        }

        /** Power-on / RIS (ESC c): the generator comes up in LAT. */
        reset() {
            super.reset();
            this.cyrillic = false;
        }

        /**
         * snapshot() — carry the KOI-7 register with the inherited state.
         *
         * The engine's snapshot() knows only the dialect-independent fields,
         * so the register is added here as one extra key. Old snapshots have
         * no `cyrillic` key; restore() then falls back to LAT, the same
         * condition reset() establishes.
         */
        snapshot() {
            const state = super.snapshot();
            state.cyrillic = this.cyrillic;
            return state;
        }

        /** restore(state) — put the KOI-7 register back with the rest. */
        restore(state) {
            super.restore(state);
            this.cyrillic = !!(state && state.cyrillic === true);
        }
    }

    // Publish the class so tooling and tests can name it, exactly like the
    // other dialects do.
    window.yapdpDialects = window.yapdpDialects || {};
    window.yapdpDialects.IE15 = Terminal;

    // The engine reaches this dialect's static tables (graphicsChar fallback)
    // through this binding.
    window.yapdpCore.registerDialect(Terminal);

    // =========================================================================
    // Public API — same shape as the VT52/VT100 dialects, so the host drives
    // every terminal through one interface.
    //
    // The unit -> terminal registry is SHARED with the other dialects (it
    // lives on window.yapdpCore.terminals): snapshots, the console writer and
    // the CONFIG appliers all walk it.
    // =========================================================================
    const VT = window.yapdpCore.terminals;

    function ie15Initialize(unit, receiveRoutine, textArea, screenCanvas, options) {
        VT.set(unit, new Terminal(Object.assign({
            unit,
            receiveRoutine,
            textArea,
            screenCanvas
        }, options || {})));
    }

    function ie15Get(unit) {
        return VT.get(unit);
    }

    function ie15Write(unit, data) {
        const term = VT.get(unit);
        if (!term) return;

        if (typeof data === "string") {
            for (let i = 0; i < data.length; i++) {
                term.putChar(data.charCodeAt(i));
            }
        } else if (typeof data === "number") {
            term.putChar(data);
        }
    }

    window.ie15Initialize = ie15Initialize;
    window.ie15Get        = ie15Get;
    window.ie15Write      = ie15Write;
})();
