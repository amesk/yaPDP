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

        /**
         * KOI-7 N2 INPUT encoder — the reverse of KOI7_ROW.
         *
         * The 15IE keyboard sits on the QWERTY positions: a key sends the
         * ASCII code of the Latin capital printed on that key, and the
         * generator prints the KOI-7 letter for that code (see graphicsChar).
         * Built from KOI7_ROW so the two directions can never drift apart.
         * Both cases fold to the one byte because the tube has no lower case.
         * This table is for the keys only; it never touches the screen
         * register, which the guest switches with SO/SI.
         */
        static KOI7_KEY_BYTES = (() => {
            const map = Object.create(null);
            for (let i = 0; i < Terminal.KOI7_ROW.length; i++) {
                map[Terminal.KOI7_ROW.charCodeAt(i)] = 0x40 + i;
                map[Terminal.KOI7_ROW[i].toLowerCase().charCodeAt(0)] = 0x40 + i;
            }
            return Object.freeze(map);
        })();

        /**
         * KOI-7 N2 ("N2") DISPLAY table — the single-register variant.
         *
         * Soviet software (RAFOS, the Electronics games) expected a terminal
         * whose generator needs no shift codes at all: 0x60-0x7E draw the
         * uppercase Cyrillic letters, 0x40-0x5F stay Latin, 0x24 is the
         * currency sign (¤) and 0x5E is the logical NOT (¬). 0x7F is DEL —
         * the filled cell (KOI7_MAP[0x7F]) belongs to the SO/SI mode only.
         *
         * Built from KOI7_ROW so both modes share one letter order.
         */
        static KOI7_N2_MAP = (() => {
            const map = Object.create(null);
            // 0x60-0x7E: the 31 letters the generator can draw (no hard sign
            // cell in N2 — 0x7F is DEL there).
            for (let i = 0; i < 31; i++) map[0x60 + i] = Terminal.KOI7_ROW.charCodeAt(i);
            map[0x24] = 0x00A4; // ¤
            map[0x5E] = 0x00AC; // ¬
            return Object.freeze(map);
        })();

        /**
         * KOI-7 N2 mode — a CONFIGURATION switch, not guest state.
         *
         * false (default): the historical 15IE behaves exactly as before —
         * the guest selects the register with SO/SI. true: one register, the
         * N2 table above, SO/SI ignored and no SO/SI ever sent to the guest.
         * The host sets it on every (re)initialise and can flip it live, so
         * it stays out of the snapshot.
         */
        n2 = false;

        /**
         * Auto RUS/LAT follow: the local layout selects itself from the class
         * of the character being typed (Cyrillic -> RUS, Latin -> LAT). It is a
         * runtime flag, never persisted, and touches kbdCyrillic only.
         */
        autoRusLat = true;

        /** Cabinet element for the lamp pair and the zoom keys (not serialized). */
        rigEl = null;

        /**
         * classifyLayout(key) — which input class a typed character belongs to.
         *
         * 'rus'               a KOI-7 N2 letter (either case): switch RUS and
         *                     send the 0x40+i byte;
         * 'lat'               A-Z / a-z: switch LAT and send ASCII;
         * 'unmapped-cyrillic' Cyrillic outside KOI-7 N2 (yo, Ukrainian): no
         *                     code exists, so the key is swallowed;
         * 'other'             digits, punctuation, space: the plain ASCII path,
         *                     the local switch stays where the operator put it;
         * null                not a single character (Enter, arrows, F-keys).
         */
        static classifyLayout(key) {
            if (typeof key !== 'string' || key.length !== 1) return null;
            const code = key.charCodeAt(0);
            if (Terminal.KOI7_KEY_BYTES[code] !== undefined) return 'rus';
            if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)) return 'lat';
            if (code >= 0x400 && code <= 0x4FF) return 'unmapped-cyrillic';
            return 'other';
        }

        /**
         * Encode clipboard text using one captured keyboard layout.
         *
         * Unlike encodeLocalKeys(), this is a pure text operation: it never
         * follows script changes, moves the physical layout switch or emits
         * SO/SI. Characters unavailable in the captured register are omitted.
         */
        static encodeText(text, layout, n2Mode) {
            if (layout !== 'rus' && layout !== 'lat') {
                throw new RangeError("15IE text layout must be 'rus' or 'lat'");
            }
            text = String(text).replace(/\r\n/g, "\r").replace(/\n/g, "\r");
            const bytes = [];
            for (const ch of text) {
                const code = ch.codePointAt(0);
                if (code <= 0x7F) {
                    const isLatinLetter =
                        (code >= 0x41 && code <= 0x5A) ||
                        (code >= 0x61 && code <= 0x7A);
                    if (layout === 'rus' && isLatinLetter) continue;
                    bytes.push(code);
                    continue;
                }
                const keyByte = Terminal.KOI7_KEY_BYTES[code];
                if (layout !== 'rus' || keyByte === undefined) continue;
                if (n2Mode) {
                    // N2 has only 31 Cyrillic cells; 0x7F is DEL, not U+042A.
                    if (keyByte >= 0x5F) continue;
                    bytes.push(keyByte + 0x20);
                } else {
                    bytes.push(keyByte);
                }
            }
            return bytes;
        }

        /**
         * setKeyboardLayout(on) — move the LOCAL RUS/LAT keyboard switch.
         *
         * Returns the register byte to report to the guest (SO for RUS, SI for
         * LAT), or null when the switch was already in that position. Moving
         * the switch, the cabinet lamps and the SO/SI report are one
         * operation: the lamps and kbdCyrillic can never disagree, and a
         * repeated click cannot send a second SO/SI. The DISPLAY register
         * (cyrillic) is deliberately untouched — only the guest switches it.
         *
         * In N2 the switch and the lamps move exactly the same way, because
         * there the switch selects the alphabet the keys encode (see
         * encodeN2Keys) — but no SO/SI may be reported: the mode has one
         * register and the guest must never receive a shift code.
         */
        setKeyboardLayout(on) {
            on = !!on;
            if (on === this.kbdCyrillic) return null;
            this.kbdCyrillic = on;
            if (this.rigEl) applyKbdState(this.rigEl, on);
            // N2 reports nothing to the guest: one register, no shift codes.
            if (this.n2) return null;
            return on ? SO : SI;
        }

        /**
         * encodeLocalKeys(key) — the byte sequence one typed character puts on
         * the wire, including the SO/SI prefix when the local switch moves.
         *
         * Returns null when the character is left to the host's ASCII path
         * (digits, punctuation, Enter...) and [] when the key must be
         * swallowed (Cyrillic outside KOI-7 N2). The prefix and the letter
         * travel as one array, so the guest's echo prints in the new register.
         */
        encodeLocalKeys(key) {
            if (this.n2) return this.encodeN2Keys(key);
            if (!this.autoRusLat) {
                const b = this.encodeKeyboardKey(key);
                return (b === null) ? null : [b];
            }
            const kind = Terminal.classifyLayout(key);
            if (kind === null || kind === 'other') return null;
            if (kind === 'unmapped-cyrillic') return [];
            const prefix = [];
            const report = this.setKeyboardLayout(kind === 'rus');
            if (report !== null) prefix.push(report);
            const byte = (kind === 'rus')
                ? Terminal.KOI7_KEY_BYTES[key.charCodeAt(0)]
                : (key.charCodeAt(0) & 0x7F);
            return prefix.concat([byte]);
        }

        /**
         * KOI-7 N2 DISPLAY register (which alphabet the generator draws):
         * false = LAT (Latin), true = RUS (Cyrillic).
         *
         * Moved ONLY by SO/SI bytes received FROM THE GUEST (see putChar).
         * The cabinet's RUS/LAT key does not touch it: that key is the local
         * keyboard layout, and it merely tells the guest which register to
         * select by sending SO/SI on the line.
         */
        cyrillic = false;

        /**
         * encodeN2Keys(key) — the wire bytes for one typed character in N2.
         *
         * N2 carries no shift codes and no lower case: a Cyrillic letter
         * travels as 0x60+i (the code the generator always draws), a Latin
         * a-z key sends the capital printed on it (0x41-0x5A), and everything
         * else takes the host's plain ASCII path (null). Cyrillic outside
         * KOI-7 has no code at all and is swallowed ([]), as in SO/SI mode.
         *
         * The LOCAL RUS/LAT switch selects the alphabet, because N2 software
         * (RAFOS, the Electronics games) never sends SO/SI and the terminal
         * alone decides which half of the table the keys address: with RUS on,
         * a letter key encodes the KOI-7 letter printed at its position on the
         * physical keyboard (0x46 goes out as 0x66, the CYRILLIC EF); with
         * LAT the printed capital goes out unchanged.
         */
        encodeN2Keys(key) {
            if (typeof key !== 'string' || key.length !== 1) return null;
            const code = key.charCodeAt(0);
            const upper = (code >= 0x61 && code <= 0x7A) ? code - 0x20 : code;
            // RUS: the Latin letter position carries its KOI-7 letter; +0x20
            // because the key table speaks the 0x40 half, N2 takes 0x60.
            if (this.kbdCyrillic && upper >= 0x41 && upper <= 0x5A) {
                return [upper + 0x20];
            }
            if (code >= 0x61 && code <= 0x7A) return [code - 0x20]; // a-z -> A-Z
            const byte = Terminal.KOI7_KEY_BYTES[code];
            // +0x20: the key table speaks the 0x40 half, N2 takes 0x60.
            if (byte !== undefined) return [byte + 0x20];
            if (code >= 0x400 && code <= 0x4FF) return [];
            return null;
        }

        /**
         * LOCAL keyboard layout selected by the cabinet's RUS/LAT keys:
         * false = LAT, true = RUS. Independent of `cyrillic` above — the
         * screen register is switched ONLY by the guest with SO/SI, while
         * this flag changes only the bytes the physical keys emit.
         */
        kbdCyrillic = false;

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
            if (this.n2) {
                // N2 has a single register: SO/SI are not shift controls and
                // must move nothing (nor reach the base class's G0/G1 switch).
                if (this.parser.buffer.length === 0 && (ch === SO || ch === SI)) return;
                // 0x7F is DEL in N2, never the RUS fill cell: the base class
                // drops it as a non-printable, which is what a DEL does.
                return super.putChar(ch);
            }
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
            // N2 draws its own fixed table whatever register the guest asked
            // for: the letters live in 0x60-0x7E and 0x40-0x5F stays Latin.
            if (this.n2) return Terminal.KOI7_N2_MAP[ch] || ch;
            if (this.cyrillic) return Terminal.KOI7_MAP[ch] || ch;
            return ch;
        }

        /**
         * encodeKeyboardKey(key) — a printable character as the byte the 15IE
         * keyboard would put on the wire, or null to let the host's plain
         * ASCII path run.
         *
         * With the auto RUS/LAT follow on, every Cyrillic letter is recoded
         * (the caller selects RUS itself), so this stays a single source of
         * truth for the KOI-7 table; Latin still returns null and takes the
         * host's ASCII path. With the follow off it is the plain local switch:
         * only RUS recodes, exactly as the physical switch behaves.
         */
        encodeKeyboardKey(key) {
            // N2 encodes one byte per character and never prefixes SO/SI.
            if (this.n2) {
                const seq = this.encodeN2Keys(key);
                return (seq && seq.length === 1) ? seq[0] : null;
            }
            if (!this.autoRusLat && !this.kbdCyrillic) return null;
            if (typeof key !== 'string' || key.length !== 1) return null;
            const byte = Terminal.KOI7_KEY_BYTES[key.charCodeAt(0)];
            return byte === undefined ? null : byte;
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

        /**
         * Power-on / RIS (ESC c): the generator comes up in LAT.
         *
         * Only the SCREEN register is reset. The RUS/LAT keyboard switch is a
         * local control the operator sets by hand, so kbdCyrillic survives a
         * reset exactly like the physical switch does.
         */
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
         *
         * The LOCAL keyboard flag (kbdCyrillic) is deliberately NOT stored:
         * it is the position of a switch on the operator's desk, not
         * guest-visible state. A restore leaves it as the operator left it;
         * a fresh terminal starts on LAT.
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

    // =========================================================================
    // Cabinet keys — RUS / LAT
    // -------------------------------------------------------------------------
    // The 15IE's front panel carries the two keyboard-layout keys. They change
    // which codes the terminal's keys emit (kbdCyrillic) and tell the computer
    // which register is selected, exactly like the real cabinet: RUS sends SO
    // (0x0E), LAT sends SI (0x0F). They do NOT move the tube's DISPLAY
    // register (cyrillic): the alphabet the generator draws is switched only
    // by SO/SI received from the guest, so a guest that ignores the request
    // keeps drawing whatever it selected itself. The artwork marks the keys
    // with the tracing rects labelled "RUS" and "LAT" (the inliner publishes
    // those labels as .vt52-layer-RUS / .vt52-layer-LAT); css/pdp11.css turns
    // them into transparent hit areas.
    //
    // The handler resolves the terminal from the shared registry on every
    // click instead of closing over the instance: the rig outlives a
    // re-initialise, so the same listener must act on the CURRENT terminal.
    // The listener is still installed once per rig (idempotent), which is
    // what keeps a re-initialise from double-toggling or duplicating it.
    // =========================================================================
    // The artwork's RUS_LAMP / LAT_LAMP indicators are plain layers inside the
    // inlined SVG, so only the stylesheet can choose which one is lit. It keys
    // off an attribute of the RIG rather than of the terminal: the rig outlives
    // a re-initialise, and the artwork layers are replaced on every inline.
    function applyKbdState(rigEl, on) {
        if (!rigEl || typeof rigEl.setAttribute !== 'function') return;
        rigEl.setAttribute('data-kbd', on ? 'rus' : 'lat');
    }

    /**
     * installZoomLayoutKeys(rigEl) — the floating RUS/LAT pair for zoom.
     *
     * Zoom hides the cabinet (.vt52-backdrop), so the artwork's own keys are
     * unreachable there. The pair lives INSIDE .vt52-rig but OUTSIDE the
     * backdrop, and only the stylesheet decides when to show it (the zoomed
     * 15IE rig). It drives the same setKeyboardLayout(), so the floating keys,
     * the cabinet lamps and kbdCyrillic never diverge.
     */
    function installZoomLayoutKeys(rigEl) {
        if (!rigEl || typeof rigEl.querySelector !== 'function') return;
        if (typeof document === 'undefined' || !document.createElement) return;
        if (rigEl.querySelector('.vt52-zoom-keys')) return; // idempotent
        var wrap = document.createElement('div');
        wrap.className = 'vt52-zoom-keys';
        wrap.setAttribute('role', 'group');
        wrap.setAttribute('aria-label', 'Keyboard layout');
        // Cyrillic labels are escaped: the sources stay ASCII-only.
        wrap.innerHTML =
            '<button type="button" data-ie15-shift="rus" class="vt52-zoom-key">\u0420\u0423\u0421</button>' +
            '<button type="button" data-ie15-shift="lat" class="vt52-zoom-key">\u041B\u0410\u0422</button>';
        rigEl.appendChild(wrap);
    }

    function installShiftKeys(rigEl, unit) {
        if (!rigEl || typeof rigEl.addEventListener !== 'function') return;
        // Re-sync the lamp pair on every initialise: a re-initialise builds a
        // fresh terminal (kbdCyrillic = false) while the rig and its delegated
        // listener survive, so the attribute is re-applied even when the
        // listener itself is not installed a second time.
        var current = VT.get(unit);
        applyKbdState(rigEl, !!(current && current.kbdCyrillic));
        installZoomLayoutKeys(rigEl);
        if (rigEl.__yapdpIe15ShiftKeys) return; // idempotent per rig
        rigEl.__yapdpIe15ShiftKeys = true;
        rigEl.addEventListener('click', function (ev) {
            var target = ev && ev.target;
            if (!target || typeof target.closest !== 'function') return;
            // The zoom pair and the artwork rects report the same thing: which
            // local layout was selected. A missing zoom element leaves the
            // artwork decision in place.
            var rus = !!target.closest('.vt52-layer-RUS');
            var lat = !rus && !!target.closest('.vt52-layer-LAT');
            var shiftEl = target.closest('[data-ie15-shift]');
            if (shiftEl && typeof shiftEl.getAttribute === 'function') {
                rus = shiftEl.getAttribute('data-ie15-shift') === 'rus';
                lat = !rus;
            }
            if (!rus && !lat) return;
            if (ev.preventDefault) ev.preventDefault();
            if (ev.stopPropagation) ev.stopPropagation();
            // Flip the local keyboard switch and report the layout to the
            // computer: RUS sends SO (0x0E), LAT sends SI (0x0F). A click on
            // the already-active key reports nothing (setKeyboardLayout is the
            // single point that moves the switch and the lamps together).
            // The tube's DISPLAY register is not touched here: the guest owns
            // it and moves it with its own SO/SI.
            var term = VT.get(unit);
            if (term) {
                var report = term.setKeyboardLayout(rus);
                if (report !== null && typeof term.receiveRoutine === 'function') {
                    term.receiveRoutine(unit, [report]);
                }
            }
            // The rect is not a focusable control: clicking it would otherwise
            // move focus to <body> and the next keystroke would not reach the
            // terminal. Put focus back on whichever input this rig shows (the
            // hidden one is skipped via offsetParent === null).
            var inputs = (typeof rigEl.querySelectorAll === 'function')
                ? rigEl.querySelectorAll('textarea.vt52-textarea, canvas')
                : [];
            for (var i = 0; i < inputs.length; i++) {
                var input = inputs[i];
                if (!input || typeof input.focus !== 'function') continue;
                if (input.offsetParent === null) continue;
                input.focus();
                break;
            }
        });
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
        // The cabinet's RUS / LAT keys are physical controls of THIS terminal,
        // so the dialect wires them here, where the unit and the rig are known.
        // screenCanvas is absent on headless benches — no cabinet, nothing to
        // wire.
        var rigEl = (screenCanvas && typeof screenCanvas.closest === 'function')
            ? screenCanvas.closest('.vt52-rig')
            : null;
        // The terminal keeps the rig so setKeyboardLayout() can move the lamps
        // from any input path (canvas, text mode, mobile bridge). The element is
        // a host object, never part of the snapshot.
        var term = VT.get(unit);
        if (term) {
            term.rigEl = rigEl;
            // KOI-7 N2 is a configuration switch, not guest state: the host
            // passes it on every (re)initialise and may flip it live.
            term.n2 = !!(options && options.n2Mode);
        }
        installShiftKeys(rigEl, unit);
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
