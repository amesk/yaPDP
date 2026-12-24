/*
 * g60printer.js
 * Google60-style line printer for PDP-11 console output
 * Adapted from Google60 by Norbert Landsteiner (mass:werk)
 *
 * This module provides a Printer class that renders text output
 * with animated line-printer effects: character-by-character printing,
 * moving print head, paper scrolling, and sound effects.
 */

(function() {
    'use strict';

    // ====================================================================
    // AudioManager
    // Uses keypunch2.mp3 (cloned per-play) for single character print,
    // teletype33-print.mp3 (long) for animated line printing,
    // teletype33-lf.mp3 for line feed.
    //
    // Cloning the Audio element for each play avoids overlap/restart issues:
    // each clone plays independently once and is garbage-collected.
    // ====================================================================
    // The global CONFIG "mute" flag silences every sound source. Evaluated at
    // call time (not load time) because config.js loads AFTER this module in
    // pdp11.html; the audio manager only runs once the page is live.
    function audioMuted() {
        try {
            return (typeof Config !== 'undefined') && !!Config.get().mute;
        } catch (e) { return false; }
    }

    // How long the line-printer whirr keeps playing after the last output byte
    // before it is actually paused (see the debounced stopWhirr below). Long
    // enough to bridge short gaps between bursts without the play/pause race
    // that aborted the sound (AbortError) when the buffer drained in the same
    // tick as startWhirr().
    var WHIRR_STOP_MS = 150;

    var G60Audio = {
        _sounds: {},

        load: function(name, url) {
            try {
                var audio = new Audio(url);
                audio.preload = 'auto';
                this._sounds[name] = audio;
            } catch(e) {}
        },

        /**
         * Play a sound by cloning the pre-loaded Audio element.
         * The clone plays independently, so rapid calls never collide.
         */
        playCloned: function(name) {
            if (audioMuted()) return;
            try {
                var s = this._sounds[name];
                if (s) {
                    var clone = s.cloneNode();
                    clone.volume = 0.5;
                    clone.play().catch(function() {});
                }
            } catch(e) {}
        },

        play: function(name) {
            if (audioMuted()) return;
            try {
                var s = this._sounds[name];
                if (s) { s.currentTime = 0; s.play().catch(function() {}); }
            } catch(e) {}
        },

        // Start the dedicated line-printer whirr if it is not already playing.
        // Uses a SEPARATE audio element ("whirr") so the console teletype's
        // handling of the shared "print" sound can never cut it off. Driven by
        // the element's paused state so an autoplay-blocked attempt is retried
        // on the next tick once the user gesture unlocks audio.
        startWhirr: function() {
            // Global mute: silence a running whirr right away and never
            // (re)start it. Called on every print tick, so a whirr that was
            // already playing stops within one tick of muting. The stop must
            // be immediate (stopWhirrNow), not the debounced stopWhirr():
            // while output keeps flowing, the next tick's startWhirr() would
            // re-arm the 150 ms debounce and the pause would never fire.
            if (audioMuted()) { this.stopWhirrNow(); return; }
            try {
                var s = this._sounds['whirr'];
                if (s && s.paused) { s.loop = true; s.currentTime = 0; s.play().catch(function() {}); }
                // Output is flowing again — cancel any pending debounced stop so
                // a short gap between bursts does not cut the whirr (the stop is
                // deferred for WHIRR_STOP_MS, see stopWhirr below).
                if (this._whirrStopTimer) {
                    clearTimeout(this._whirrStopTimer);
                    this._whirrStopTimer = null;
                }
            } catch(e) {}
        },

        // Pause the line-printer whirr immediately, cancelling any pending
        // debounced stop. Used when the global mute kicks in while output is
        // still flowing: the debounced stopWhirr() would be re-armed by every
        // subsequent print tick (startWhirr runs each tick and defers the stop
        // again), so a mute during continuous printing would never silence it.
        stopWhirrNow: function() {
            if (this._whirrStopTimer) {
                clearTimeout(this._whirrStopTimer);
                this._whirrStopTimer = null;
            }
            try {
                var s = this._sounds['whirr'];
                if (s && !s.paused) { s.pause(); s.currentTime = 0; s.loop = false; }
            } catch(e) {}
        },

        // Stop the line-printer whirr if it is currently playing.
        stopWhirr: function() {
            var self = this;
            // Defer the actual pause: the renderer calls startWhirr() and
            // stopWhirr() in the SAME tick when the print buffer drains within
            // one render pass (≤charsPerTick characters), so an immediate
            // pause() would abort the just-started play() (AbortError) and
            // silence the whirr entirely. Deferring the stop gives play() time
            // to take effect and leaves a short audible tail after the output
            // pauses; resumed output cancels the pending stop (startWhirr).
            if (self._whirrStopTimer) clearTimeout(self._whirrStopTimer);
            self._whirrStopTimer = setTimeout(function () {
                self._whirrStopTimer = null;
                self.stopWhirrNow();
            }, WHIRR_STOP_MS);
        },

        stopSound: function(name) {
            try {
                var s = this._sounds[name];
                if (s) { s.pause(); s.currentTime = 0; s.loop = false; }
            } catch(e) {}
        }
    };

    // Pre-load sounds
    G60Audio.load('punch', 'assets/sounds/keypunch2.mp3');      // short punch for single char
    G60Audio.load('print', 'assets/sounds/teletype33-print.mp3'); // long for line animation
    G60Audio.load('linefeed', 'assets/sounds/teletype33-lf.mp3'); // line feed
    // Dedicated element for the continuous LP11 whirr — separate from the
    // shared "print" element so the console teletype never stops it.
    G60Audio.load('whirr', 'assets/sounds/teletype33-print.mp3');

    // ====================================================================
    // Google60-style Line Printer
    // ====================================================================

    /**
     * G60Printer constructor
     * @param {string} containerId - DOM element ID to attach the printer to
     * @param {object} [options] - optional printer configuration
     *   options.maxCols        - printable columns (72/80/100/132); default 72
     *   options.idPrefix       - string prefix for the generated DOM element ids,
     *                            so multiple printer instances keep unique ids
     *                            (e.g. 'lp11' for the LP11 printer page)
     *   options.charPrintDelay - ms per character for the paced console echo
     *                            (default 30, ~33 cps). The LP11 line printer
     *                            overrides this with a small value so it prints
     *                            much faster than the Model 33 ASR console teletype.
     *   options.charSound      - play per-character punch / line-feed sounds
     *                            (default true; false disables them, used by the
     *                            fast LP11 line printer)
     *   options.charsPerTick   - how many buffered items are rendered per pacing
     *                            timer tick (default 1). The LP11 line printer
     *                            raises this to burst several characters per tick
     *                            and print close to the real ~300 LPM; the console
     *                            teletype keeps 1 (authentic per-character pacing).
     *   options.printWhirr     - play a looping continuous "print" sound while
     *                            characters are being rendered and stop when the
     *                            buffer drains (default false). Used by the fast
     *                            LP11 line printer instead of per-character clicks.
     *   options.carriageReturnMs - ms for a full-width carriage return glide
     *                            (default 0 = instant). The Model 33 ASR console
     *                            teletype passes ~100 for the authentic physical
     *                            return; the fast LP11 keeps 0 so a CR never
     *                            throttles its ~300 LPM throughput.
     *   options.lfKeepsColumn   - line-feed behaviour (default false): when
     *                            true an LF only advances the paper and the
     *                            carriage keeps its column (Model 33 ASR); when
     *                            false LF snaps the head back to column 0 (LP11
     *                            line printer, no travelling carriage).
     *   options.lineHeight     - on-screen line pitch in px (default 16). The
     *                            console teletype keeps the Google60 16px line;
     *                            the LP11 passes LP11_CELL_HEIGHT, because a
     *                            line printer sets 6 LPI against its 10-pitch
     *                            (7px) advance, i.e. 7 * 10/6 px per line.
     *   options.foldGlyph(ch)   - optional mapping applied to the PRINTED
     *                            glyph only, AFTER onChar() has recorded the
     *                            raw byte: a real Model 33 ASR print mechanism
     *                            has no lower-case type, so the paper shows
     *                            upper case while the punch copies the code
     *                            the machine actually sent (CONFIG
     *                            "Force PDP Output Uppercase"). The LP11 line
     *                            printer omits it — it prints both cases.
     */
   // The LP11's on-screen character cell. A line printer sets 10 pitch by
   // 6 LPI, so one line is 10/6 glyph advances tall. The page's glyph advance
   // is 7px (computePaperGeometry), which makes one line 7 * 10/6 = 11.6667px
   // and one 132 x 66 sheet 13.2 x 11in worth of character grid — the real
   // 1.2 print-area aspect. The Google60 16px line stretched that image 1.37x
   // vertically, which is why the sheet used to come out taller than wide.
   // MUST stay in step with --lp11-cell in css/g60printer.css; pinned by
   // tests/lp11-sheet-aspect.test.js.
   var LP11_CELL_HEIGHT = 11.6667;

   window.G60Printer = function(containerId, options) {
        var container = document.getElementById(containerId);
        if (!container) throw new Error('Container ' + containerId + ' not found');

        // Optional configuration (CONFIG page)
        var opts = options || {};
        var idPrefix = (typeof opts.idPrefix === 'string') ? opts.idPrefix : '';

        // All paced paper/head movements use these local timeout wrappers.
        // A host pause preserves each timer's remaining delay, so an in-flight
        // line feed or carriage return cannot continue moving paper off-screen.
        var emulationPaused = !!(window.EmulationControl &&
            window.EmulationControl.isPaused());
        var emulationTimers = new Map();
        var nextEmulationTimerId = 1;

        function scheduleEmulationTimer(id, entry) {
            var generation = ++entry.generation;
            entry.startedAt = Date.now();
            entry.timer = window.setTimeout(function () {
                // A cleared timer may already be queued by the host event loop.
                // Its generation must not consume a replacement timer on resume.
                if (!emulationTimers.has(id) || entry.generation !== generation) return;
                entry.timer = null;
                if (emulationPaused) {
                    entry.remaining = 0;
                    return;
                }
                emulationTimers.delete(id);
                entry.callback();
            }, entry.remaining);
        }

        function setTimeout(callback, delay) {
            var id = nextEmulationTimerId++;
            var wait = Math.max(0, Number(delay) || 0);
            var entry = {
                callback: callback,
                remaining: wait,
                startedAt: 0,
                timer: null,
                generation: 0
            };
            emulationTimers.set(id, entry);
            if (!emulationPaused) scheduleEmulationTimer(id, entry);
            return id;
        }

        function clearTimeout(id) {
            var entry = emulationTimers.get(id);
            if (!entry) return;
            if (entry.timer !== null) window.clearTimeout(entry.timer);
            emulationTimers.delete(id);
        }

        function pauseEmulationTimers() {
            if (emulationPaused) return;
            emulationPaused = true;
            emulationTimers.forEach(function (entry) {
                if (entry.timer !== null) {
                    window.clearTimeout(entry.timer);
                    entry.generation++;
                    entry.remaining = Math.max(0,
                        entry.remaining - (Date.now() - entry.startedAt));
                    entry.timer = null;
                }
            });
            if (printWhirr) G60Audio.stopWhirr();
        }

        function resumeEmulationTimers() {
            if (!emulationPaused) return;
            emulationPaused = false;
            emulationTimers.forEach(function (entry, id) {
                if (entry.timer === null) scheduleEmulationTimer(id, entry);
            });
        }

        if (window.EmulationControl && window.EmulationControl.register) {
            window.EmulationControl.register("g60-printer:" + idPrefix, {
                pause: pauseEmulationTimers,
                resume: resumeEmulationTimers,
                // register() invokes resume-if-needed for a module created
                // after the page has restored its persisted host-pause state.
                // Without this alias, restored character queues stay armed
                // only in the scheduler's map and never receive a real timer.
                "resume-if-needed": resumeEmulationTimers
            });
        }

        var PRINT_WIDTHS = [72, 80, 100, 132];

        // Printer state
        var textPos, textBuffer, timer, timer2, lines,
            element, printArea, paper, topSpacer, printHead,
            topOverlay, paperTopShadow,
            scrollState, scrollLock, initialTop, idle, headPos,
            headDir, curLine, headUp, callback, keepLocked,
            delayFeed, feedDy, topSpacerVisible, lastTime,
            lastLineFeed, afId1, afId2, afId3,
            carriageReturnTimer,
            spacerCurrentHeight;

        // Character pacing state. The per-character delay is configurable so a
        // fast line printer (LP11) can echo far faster than the Model 33 ASR console
        // teletype: the console keeps the authentic ~30 ms/char (33 cps) pacing
        // while the LP11 instance overrides it with a small value (~3 ms).
        var charPrintDelay = (typeof opts.charPrintDelay === 'number' && opts.charPrintDelay > 0)
            ? opts.charPrintDelay : 30;
        // Per-character punch / line-feed click sounds. Disabled for the fast
        // LP11 line printer: a real drum/chain printer makes continuous noise,
        // not per-character ticks.
        var charSound = (opts.charSound !== false);
        // Burst size per pacing tick. The LP11 line printer renders several
        // buffered items per tick (e.g. 3), lifting throughput above the
        // browser's ~4 ms floor for nested timers; the Model 33 ASR console keeps 1.
        var charsPerTick = (typeof opts.charsPerTick === 'number' && opts.charsPerTick >= 1)
            ? Math.floor(opts.charsPerTick) : 1;
        // Continuous line-printer whirr: while characters are being rendered the
        // fast LP11 plays a looping "print" sound (a real line printer makes
        // steady noise), stopping when the buffer drains. The Model 33 ASR console
        // keeps per-character clicks (charSound) instead.
        var printWhirr = (opts.printWhirr === true);
        // Optional per-byte callback, fired whenever a character is actually
        // rendered — both by the character-echo path (printChar/doPrintChar)
        // and by the line-based path (print()/getLine). The console teletype
        // uses it to punch a matching row on the ASR paper tape; the LP11 (no
        // punch) omits it. Control bytes (CR/LF/BS/TAB/FF) are punched from
        // their dedicated handlers so every printed byte lands on the tape.
        var onChar = (typeof opts.onChar === 'function') ? opts.onChar : null;
        // Printed-glyph mapping (see options.foldGlyph above). Called for every
        // character of both render paths, so switching the CONFIG option mid-run
        // takes effect on the very next character.
        var foldGlyph = (typeof opts.foldGlyph === 'function') ? opts.foldGlyph : null;
        // Glyph composition (options.composeGlyphs): a printer whose type train
        // lacks a character prints it as a base glyph struck over with a mark —
        // '(' + BS + '-' builds a '{' (Unix V5's lp.c, see composePair in
        // src/lp11paper.js). The LP11 instances enable it; the Model 33 ASR
        // console keeps its authentic overstrike blot, so it stays off by
        // default. The table lives in src/lp11paper.js, which every caller loads
        // before a printer is built (devices/lp11.js and the console page require it).
        var composeGlyphs = (opts.composeGlyphs === true);

        /** composePair — the glyph built by striking `mark` over `base`. */
        function composePair(base, mark) {
            if (!composeGlyphs || typeof window === 'undefined') return null;
            var lib = window.Lp11Paper;
            if (!lib || typeof lib.composePair !== 'function') return null;
            return lib.composePair(base, mark);
        }
        // Form feed (FF, 0x0C): a real line printer advances the paper to the
        // top of the next page. On the continuous G60 paper this is rendered
        // as `pageLength` empty lines (filling the rest of the sheet) followed
        // by a fold/perforation marker at the seam. 2.11BSD lpd sends FF
        // between jobs, so each job starts on a fresh page. 66 lines = an 11"
        // fanfold page at 6 LPI.
        var pageLength = (typeof opts.pageLength === 'number' && opts.pageLength > 0)
            ? Math.floor(opts.pageLength) : 66;
        // Draw the fold-marker line on form feed (a dashed perforation seam).
        // A real Model 33 ASR used a smooth paper ROLL (no fanfold folds), so the
        // console teletype disables this; the LP11 fanfold paper keeps it.
        var pageBreakMarker = (opts.pageBreakMarker !== false);
        // Form-feed page tracking: pagePos counts lines printed on the current
        // fanfold sheet (wraps at pageLength); pageHasContent tells whether any
        // line has been printed since the last fold seam. Together they let a
        // form feed fill only the REMAINDER of the sheet (nroff-formatted man
        // pages already fill the page, so the footer sits right before the
        // seam) instead of always inserting a full extra blank page.
        var pagePos = 0;
        var pageHasContent = false;
        // True while a queued form feed (its filler lines plus the seam) is
        // still travelling through the pacing buffer, so the automatic seam of
        // a full sheet does not draw a second one on the fresh sheet.
        var seamQueued = false;
        var charBuffer = [];        // pending characters to print
        var charPrintTimer = null;  // timer ID for paced printing
        var CHAR_LF = '\n';         // sentinel marker in buffer to trigger a line feed
        var CHAR_BS = '\b';         // sentinel marker in buffer to trigger a backspace
        var CHAR_CR = '\r';         // sentinel marker in buffer to trigger a carriage return
        var CHAR_FF = '\f';         // sentinel marker in buffer to trigger a form feed (page eject)
        // Sentinel queued AFTER the page filler so the fold marker is drawn
        // when the blank lines have scrolled past (seam at the sheet bottom).
        var CHAR_FF_MARK = '\u000C\u000C';

        // Printer configuration
        var delayBlank = 7;
        var delayChar = 12;
        var delayCharUp = 6;
        var delayEmptyLine = 50;
        // Duration of a full-width carriage return on the Model 33 ASR: the
        // print head physically travels back to the left margin over ~100 ms,
        // not a teleport. Configurable per printer — the fast LP11 line
        // printer (300 LPM) keeps 0 (instant) so a CR never throttles it,
        // while the console teletype passes ~100 for the authentic glide.
        // The animation maps the current column onto this window, so a
        // mid-line CR returns as fast as a full-width one.
        var carriageReturnMs = (typeof opts.carriageReturnMs === 'number' && opts.carriageReturnMs > 0)
            ? opts.carriageReturnMs : 0;
        // Line feed behaviour: on the Model 33 ASR console (true) an LF ONLY
        // advances the paper — the carriage keeps its column and the next
        // glyph prints under it on the fresh line. A fast line printer (LP11,
        // default false) has no travelling carriage: LF starts a new line at
        // the left margin, so the head jumps back to column 0.
        var lfKeepsColumn = (opts.lfKeepsColumn === true);
        var headIdlePos = -3;
        var headOffset = 30;
        // Line pitch of the machine's own cell (see options.lineHeight): the
        // console teletype keeps the Google60 16px line, the LP11 brings its
        // 10-pitch x 6-LPI cell so the sheet keeps the fanfold proportions.
        var lineHeight = (typeof opts.lineHeight === 'number' && opts.lineHeight > 0)
            ? opts.lineHeight : 16;
        var charWidth = 7;
        // Maximum printable columns per line.  Authentic Model 33 ASR stops the
        // carriage at the right margin (72 columns; some setups use 80) and
        // further characters overstrike the last column instead of wrapping
        // or widening the paper.
        var maxCols = (PRINT_WIDTHS.indexOf(Number(opts.maxCols)) !== -1)
            ? Number(opts.maxCols) : 72;

        // Printable-paper layout constants (CSS values, see g60printer.css).
        var PAPER_PADDING_X = 18;  // horizontal padding of the print-area cell
        // Width of the left/right paper margin columns. The LP11 line printer
        // keeps the authentic 33px fanfold tractor-hole margins; the Model 33
        // ASR console teletype prints on a smooth friction-fed roll with no
        // side margins, so it overrides this to 0 via options.paperMarginX.
        var PAPER_MARGIN_X = (typeof opts.paperMarginX === 'number') ? opts.paperMarginX : 33;
        var LEFT_SKIN_WIDTH = 67;  // width of the fixed left machine skin
        var RIGHT_SKIN_WIDTH = 66; // width of the fixed right machine skin

        /**
         * computePaperGeometry(cols, opts) - Pure, DOM-free geometry helper.
         * Derives the printable-paper layout for a column count so a full
         * line of `cols` monospaced characters fills the paper from margin to
         * margin, with the paper centred between the fixed side skins of the
         * machine body. Kept as a standalone function so it can be extracted
         * and unit-tested in Node (see tests/paper-geometry.test.js).
         *
         * @param {number} cols - printable columns (72/80 teletype, 72..132 LP11)
         * @param {object} opts - layout constants:
         *   bodyWidth - usable inner width of the machine (container minus skins)
         *   charWidth - fixed monospaced cell width in px (7)
         *   paddingX  - horizontal padding of the print-area cell (18)
         *   marginX   - paper margin column width (33)
         *   leftSkin  - width of the left machine skin (67)
         * @returns {object} { paperWidth, paperLeft, printAreaWidth, headOffset }
         *   All values in px; headOffset keeps the carriage aligned with column 0.
         */
        function computePaperGeometry(cols, opts) {
            var bodyWidth = opts.bodyWidth;
            var cw = opts.charWidth;
            var paddingX = opts.paddingX;
            var marginX = opts.marginX;
            var leftSkin = opts.leftSkin;

            var contentWidth = cols * cw;
            // Rendered paper width = content + cell padding + both margin columns.
            var paperWidth = contentWidth + 2 * paddingX + 2 * marginX;
            paperWidth = Math.min(paperWidth, bodyWidth);

            // Centre the paper between the fixed side skins.
            var paperLeft = leftSkin + Math.max(0, Math.round((bodyWidth - paperWidth) / 2));

            // The print-area cell width is the pure content width (content-box);
            // the browser adds the 2*paddingX cell padding on top.
            var printAreaWidth = contentWidth;

            // The carriage offset follows the PRINT ORIGIN (column 0's left
            // edge), NOT the sheet's own left edge. marginX only changes how
            // much blank sheet sits left of the text — paperLeft grows by
            // exactly what marginX shrinks, so paperLeft + marginX is
            // INVARIANT and the head must key off it. Keying off paperLeft
            // alone made the head drift right by the margin width when the
            // margins were removed. The 30px base was calibrated for the LP11's
            // 33px margin, hence the -33 (30 === 33 - 3).
            var headOffset = 30 + (paperLeft + marginX - leftSkin - 33);

            return {
                paperWidth: paperWidth,
                paperLeft: paperLeft,
                printAreaWidth: printAreaWidth,
                headOffset: headOffset
            };
        }

        /**
         * applyPaperGeometry() - Re-compute and apply the paper layout for the
         * current maxCols: paper position/width, print-area width, the paper
         * top overlay/shadow and the carriage head offset. When the machine is
         * on a hidden page (clientWidth is 0) it is skipped and reapplied by a
         * ResizeObserver once the page becomes visible.
         */
        function applyPaperGeometry() {
            if (!paper || !printArea || !topOverlay || !paperTopShadow) return;
            var bodyWidth = element.clientWidth - LEFT_SKIN_WIDTH - RIGHT_SKIN_WIDTH;
            if (bodyWidth <= 0) return; // hidden page; ResizeObserver reapplies
            var g = computePaperGeometry(maxCols, {
                bodyWidth: bodyWidth,
                charWidth: charWidth,
                paddingX: PAPER_PADDING_X,
                marginX: PAPER_MARGIN_X,
                leftSkin: LEFT_SKIN_WIDTH
            });
            paper.style.left = g.paperLeft + 'px';
            paper.style.width = g.paperWidth + 'px';
            printArea.style.width = g.printAreaWidth + 'px';
            topOverlay.style.left = g.paperLeft + 'px';
            topOverlay.style.width = g.paperWidth + 'px';
            paperTopShadow.style.left = g.paperLeft + 'px';
            paperTopShadow.style.width = g.paperWidth + 'px';
            headOffset = g.headOffset;
            // If the carriage has already been placed (e.g. the machine was
            // hidden at construction and this runs from a ResizeObserver
            // later), reposition it so the new offset applies immediately —
            // otherwise the head would sit at the previous offset until the
            // next keystroke.
            if (typeof headPos === 'number') {
                setHeadPos(headPos, headUp);
            }
        }
        var headBaseY = 8;
        var headUpY = 1;
        var headUpFuzzyness = 3;
        var bidirectional = true;
        var missedCharOpacity = true;
        var animateCharDetail = true;
        var paperHeight = 400;
        var paperTopSpacerOffset = 329;
        var spacerFullHeight = 345;
        var spacerMinHeight = 16;

        feedDy = 1;
        delayFeed = 40;

        // Current line tracking for character-by-character printing
        var currentLineEl = null;  // the current <p> element
        var currentCharPos = 0;    // character position in current line
        var overHang = 0;          // pending overstrike positions after a backspace

        // CSS property detection
        var cssPropertyTransform = '';
        var cssPropertyOpacity = '';
        var reqAnimFrame = null;
        var cancelReqAnimFrame = null;
        var performanceNow = Boolean(window.performance);

        // Detect CSS properties and requestAnimationFrame
        (function() {
            var vendors = ['moz', 'webkit', 'ms', 'o'];
            var el = document.createElement('div');
            var s = el.style;
            s.cssText = 'opacity:0.5;-webkit-opacity:0.5;-moz-opacity:0.5;-o-opacity:0.5;';
            if (s.opacity) cssPropertyOpacity = 'opacity';
            else if (s.webkitOpacity) cssPropertyOpacity = 'webkitOpacity';
            else if (s.MozOpacity) cssPropertyOpacity = 'MozOpacity';
            else if (s.OOpacity) cssPropertyOpacity = 'OOpacity';
            s.cssText = 'transform:rotate(10deg);-webkit-transform:rotate(10deg);-moz-transform:rotate(10deg);-o-transform:rotate(10deg);-ms-transform:rotate(10deg);';
            if (s.transform) cssPropertyTransform = 'transform';
            else if (s.webkitTransform) cssPropertyTransform = 'webkitTransform';
            else if (s.MozTransform) cssPropertyTransform = 'MozTransform';
            else if (s.OTransform) cssPropertyTransform = 'OTransform';
            else if (s.msTransform) cssPropertyTransform = 'msTransform';
            if (window.requestAnimationFrame) {
                reqAnimFrame = window.requestAnimationFrame;
                cancelReqAnimFrame = window.cancelAnimationFrame;
            } else {
                for (var i = 0; i < vendors.length; i++) {
                    var vend = vendors[i];
                    reqAnimFrame = window[vend + 'RequestAnimationFrame'];
                    if (reqAnimFrame) {
                        cancelReqAnimFrame = window[vend + 'CancelAnimationFrame'] ||
                            window[vend + 'CancelRequestAnimationFrame'];
                        break;
                    }
                }
            }
        })();

        // ================================================================
        // Printer DOM Setup
        // ================================================================

        /**
         * makeLeadCell() - Build the NBSP placeholder that opens a printed row.
         * It gives an otherwise empty row its full character-cell height and
         * keeps the character of column k at children[k + 1]. On a printer with
         * no travelling carriage (LP11, lfKeepsColumn false) it is NOT a column:
         * it is marked `lead` so the stylesheet keeps it zero-width (span.lead
         * in css/g60printer.css). Without that every row started one 7px cell
         * right of the print-area origin, so a 132-column line took 133 cells
         * (931px) inside the 924px cell and pushed the sheet's right tractor
         * strip out of the paper box.
         */
        function makeLeadCell() {
            var span = document.createElement('span');
            span.textContent = '\u00A0';
            if (!lfKeepsColumn) span.className = 'lead';
            return span;
        }

        function setupPrinter() {
            // All generated DOM ids are prefixed (options.idPrefix) so that
            // multiple printer instances on different pages keep unique ids
            // (empty prefix -> legacy ids, e.g. "printer", "paper").
            function pid(name) { return idPrefix + name; }
            var tbl, tb, tr, td1, td2, td3, el;
            element = document.createElement('div');
            element.id = pid('printer');
            el = document.createElement('div'); el.id = pid('printer_left'); element.appendChild(el);
            el = document.createElement('div'); el.id = pid('printer_right'); element.appendChild(el);
            topOverlay = document.createElement('div'); topOverlay.id = pid('printer_topoverlay'); element.appendChild(topOverlay);
            paper = document.createElement('div'); paper.id = pid('paper'); paper.className = 'paperNoScroll';
            topSpacer = document.createElement('div'); topSpacer.id = pid('paper_topspacer'); paper.appendChild(topSpacer);
            tbl = document.createElement('table'); tbl.id = pid('paper_area'); tb = document.createElement('tbody');
            tr = document.createElement('tr');
            td1 = document.createElement('td'); td1.id = pid('paper_top'); td1.setAttribute('colspan', 3); tr.appendChild(td1); tb.appendChild(tr);
            tr = document.createElement('tr');
            td1 = document.createElement('td'); td1.id = pid('papermargin_left');
            td2 = document.createElement('td'); td2.id = pid('paper_printarea');
            td3 = document.createElement('td'); td3.id = pid('papermargin_right');
            tr.appendChild(td1); tr.appendChild(td2); tr.appendChild(td3); tb.appendChild(tr);
            tr = document.createElement('tr'); tr.id = pid('paper_bottom');
            td1 = document.createElement('td'); td1.setAttribute('colspan', 3); tr.appendChild(td1); tb.appendChild(tr);
            tbl.appendChild(tb); paper.appendChild(tbl); element.appendChild(paper);
            paperTopShadow = document.createElement('div'); paperTopShadow.id = pid('paper_topshadow'); element.appendChild(paperTopShadow);
            el = document.createElement('div'); el.id = pid('printer_frontpannel'); element.appendChild(el);
            el = document.createElement('div'); el.id = pid('printheadarea'); element.appendChild(el);
            printHead = document.createElement('img');
            printHead.id = pid('printhead'); printHead.src = 'assets/images/printhead.png'; el.appendChild(printHead);
            printArea = td2;
            container.appendChild(element);
            applyPaperGeometry();
            // Re-apply paper geometry once the machine gets a real size (e.g.
            // when a hidden LP11 page becomes active).
            if (typeof window.ResizeObserver !== 'undefined') {
                new ResizeObserver(function() { applyPaperGeometry(); }).observe(element);
            }
            resetPrinter();
        }

        // ================================================================
        // Character-by-character printing (for real-time console echo)
        // ================================================================

        /**
         * doPrintChar(c) - Internal: render a single character immediately.
         * This is the actual rendering logic, separated from the pacing queue.
         */
        function doPrintChar(c) {
            // Punch/record the RAW byte first: an ASR punch copies the received
            // code, not the printed glyph (so a lower-case byte lands on the tape
            // as lower case even while the paper prints it in upper case).
            if (onChar) onChar(c.charCodeAt(0));
            // ...then fold the glyph the print mechanism is about to strike.
            if (foldGlyph) c = foldGlyph(c);
            if (!currentLineEl) {
                currentLineEl = document.createElement('p');
                printArea.appendChild(currentLineEl);
                // Every line carries a leading NBSP spacer at children[0]
                // (see doPrintln()/resetPrinter()), so the character of column
                // k lives at children[k+1]. A line created here — the first
                // line after a form-feed page break, when doFormFeedMarker()
                // reset currentLineEl to null — must get the same spacer, or
                // it would render one cell left of every later line and lose
                // its leading space (e.g. the od offset column).
                currentLineEl.appendChild(makeLeadCell());
                currentCharPos = 0;
            }
            // A printed character marks the current sheet as used, so the
            // following form feed will close the page (draw the seam).
            pageHasContent = true;

            // Play short punch sound (cloned Audio element per play).
            // Skipped for the fast LP11 line printer (charSound:false).
            if (charSound) G60Audio.playCloned('punch');

            var space = (c === ' ');
            var span;
            var composite = null;

            if (currentCharPos >= maxCols) {
                // Carriage has reached the right margin: the carriage-return
                // mechanism is physically blocked, so every further character
                // overstrikes the last column, building up an unreadable dark
                // blob (authentic Model 33 ASR behaviour). No automatic wrapping.
                // NB: a leading NBSP span occupies children[0], so the
                // character on column k lives at children[k + 1]; the last
                // column (maxCols - 1) is therefore children[maxCols].
                span = currentLineEl.children[maxCols];
                if (span) {
                    span.textContent = space ? '\u00A0' : c;
                    if (span.className.indexOf('overstrike') === -1) {
                        span.className += ' overstrike';
                    }
                }
            } else if (overHang > 0) {
                // Overstrike: print over the character left by a previous
                // backspace/carriage return. nroff/man renders bold as "X\bX"
                // (or "X\rX") and underline as "_\bX" (or "_\rX"); re-printing
                // the SAME glyph produces bold (heavier ink), and an underscore
                // struck over a letter produces underline. Striking a DIFFERENT
                // glyph (e.g. the 2.11BSD boot countdown "5\r4") leaves the
                // authentic dark overstrike blot a real teletype makes. The
                // leading NBSP span occupies position 0, so the target
                // character is at currentCharPos + 1.
                var index = currentCharPos + 1;
                span = currentLineEl.children[index];
                if (span) {
                    if (space) {
                        // A space overstrike is pure carriage motion on a real
                        // terminal (nroff moves the carriage with spaces between
                        // overstruck words); it must NOT erase the existing glyph.
                    } else {
                        var prevGlyph = span.textContent;
                        if (prevGlyph === '\u00A0') {
                            // Carriage moved over an empty column (only the
                            // leading-space placeholder): no ink on the paper
                            // yet, so this is a plain first print.
                            span.textContent = c;
                        } else if (c === '_') {
                            // Underscore overstrike → underline. nroff/man
                            // underlines as "NAME\r_____" (the underscores are
                            // struck over the letters), so the letter stays
                            // visible and the CSS shows the emphasis.
                            if (span.className.indexOf('underline') === -1) span.className += ' underline';
                        } else if (prevGlyph === '_') {
                            // Letter over an underscore → underline.
                            span.textContent = c;
                            if (span.className.indexOf('underline') === -1) span.className += ' underline';
                        } else if (prevGlyph === c) {
                            // Same character overstruck → bold (heavier ink on
                            // a real teletype); the glyph is unchanged.
                            if (span.className.indexOf('bold') === -1) span.className += ' bold';
                        } else if ((composite = composePair(prevGlyph, c))) {
                            // The type train has no such character: the second
                            // strike BUILDS one in the SAME column ('(' struck
                            // over by '-' is a '{'), it does not blot the cell.
                            // The cell keeps the composed glyph — that is what
                            // Save .txt and the paper snapshot hold — and CSS
                            // paints the two strikes over it (span.compose in
                            // css/g60printer.css), so the paper shows the same
                            // thing a real printout does.
                            span.textContent = composite;
                            span.setAttribute('data-base', prevGlyph);
                            span.setAttribute('data-mark', c);
                            if (span.className.indexOf('compose') === -1) span.className += ' compose';
                        } else {
                            // Different glyph overstruck (e.g. the boot
                            // countdown "5\r4"): on a real teletype the new
                            // character is struck ON TOP of the old one, leaving
                            // a dark overstrike blot on the paper. Show the
                            // newest glyph with the overstrike class so the
                            // paper reveals the trace of re-printing.
                            span.textContent = c;
                            if (span.className.indexOf('overstrike') === -1) span.className += ' overstrike';
                        }
                    }
                } else {
                    span = document.createElement('span');
                    span.textContent = space ? '\u00A0' : c;
                    currentLineEl.appendChild(span);
                }
                overHang--;
            } else {
                // Create a span for the character
                span = document.createElement('span');
                span.textContent = space ? '\u00A0' : c;
                currentLineEl.appendChild(span);
            }

            // A literal underscore is a printed RULE: its font glyph is narrower
            // than the 7px cell, so a run of them breaks up (and at a sub-pixel
            // cabinet scale it breaks up badly). The LP11 sheet draws such a
            // cell as one continuous rule (span.rule in g60printer.css); the
            // class is inert on the console teletype, which keeps its glyph.
            if (span) {
                var isRule = (span.textContent === "_");
                if (isRule !== span.classList.contains("rule")) {
                    span.classList.toggle("rule", isRule);
                }
            }

            // Animate print head: clamp to the right margin (last column)
            // so the carriage stops and cannot advance any further.
            var targetPos = (currentCharPos >= maxCols) ? (maxCols - 1) : currentCharPos;
            movePrintHeadQuick(targetPos);

            if (currentCharPos < maxCols) currentCharPos++;

            // Scroll paper if at end
            ensurePaperScroll();
        }

        /**
         * doBackspace() - Internal: move the print head back one position.
         * The next printed character overstrikes the character left there
         * (used by nroff/man for bold output, e.g. "N\bN").
         */
        function doBackspace() {
            if (onChar) onChar(8);
            if (currentCharPos > 0) {
                currentCharPos--;
                overHang++;
                movePrintHeadQuick(currentCharPos);
            }
        }

        /**
         * doCarriageReturn() - Internal: return the carriage to column 0 so
         * the characters that follow overstrike the current line. nroff/man
         * renders bold as "NAME\rNAME" and underline as "text + CR + spaces +
         * overstruck word", so CR is the overstrike operator on a real
         * terminal. overHang is set so the next characters replace the
         * existing glyphs instead of appending at the end of the line.
         */
        /**
         * animateCarriageReturn() - Internal: the physical carriage-return
         * motion. A real Model 33 ASR takes ~100 ms to return the print head
         * to the left margin — it does not teleport. The head glides back
         * over CR_RETURN_MS on a dedicated timer so it never collides with
         * the line-based head motion; any other repositioning of the head
         * (movePrintHeadQuick / movePrintHead) cancels it first.
         */
        function animateCarriageReturn() {
            if (carriageReturnTimer) { clearTimeout(carriageReturnTimer); carriageReturnTimer = null; }
            var fromPos = headPos;
            if (fromPos <= 0) return;
            // Fast printers (LP11, carriageReturnMs 0) keep the instant return:
            // a real line printer has no travelling carriage to watch.
            if (carriageReturnMs <= 0) { movePrintHeadQuick(0); return; }
            var t0 = performanceNow ? performance.now() : new Date().getTime();
            function step() {
                carriageReturnTimer = null;
                var t = performanceNow ? performance.now() : new Date().getTime();
                var k = Math.min(1, (t - t0) / carriageReturnMs);
                var p = Math.max(0, Math.round(fromPos * (1 - k)));
                setHeadPos(p, false);
                if (p > 0) {
                    carriageReturnTimer = setTimeout(step, 12);
                }
            }
            carriageReturnTimer = setTimeout(step, 0);
        }

        function doCarriageReturn() {
            if (onChar) onChar(13);
            if (currentCharPos > 0) {
                overHang += currentCharPos;
                currentCharPos = 0;
                // Physical return: the head travels back to the left margin
                // over ~100 ms instead of teleporting (authentic ASR-33).
                animateCarriageReturn();
            }
        }

        /**
         * processCharBuffer() - Called by the pacing timer to render buffered
         * items. Renders one or more characters / line feeds (see charsPerTick),
         * then schedules the next timer if more items remain in the buffer.
         * Always clears charPrintTimer first so that synchronous calls to
         * printChar/println during the same CPU slice set a NEW timer.
         */
        function processCharBuffer() {
            // Clear timer reference so the next arrival starts a fresh timer.
            charPrintTimer = null;

            if (charBuffer.length === 0) {
                // Nothing pending — stop the continuous whirr.
                if (printWhirr) G60Audio.stopWhirr();
                return;
            }

            // Keep the looping line-printer whirr running while output is
            // pending. startWhirr() is retried each tick while the audio stays
            // paused, so a blocked autoplay attempt recovers once audio unlocks.
            if (printWhirr) G60Audio.startWhirr();

            // Render up to charsPerTick items in this tick. Fast line printers
            // (LP11, charsPerTick > 1) burst several characters per tick to go
            // beyond the browser's ~4 ms nested-timer floor; the Model 33 ASR console
            // (charsPerTick = 1) keeps its authentic per-character pacing.
            var count = 0;
            while (charBuffer.length > 0 && count < charsPerTick) {
                var item = charBuffer.shift();
                count++;

                if (item === CHAR_LF) {
                    // Line feed marker: execute the println logic
                    doPrintln();
                } else if (item === CHAR_BS) {
                    // Backspace marker: move the print head back for overstrike
                    doBackspace();
                } else if (item === CHAR_CR) {
                    // Carriage return marker: return to column 0 for overstrike
                    doCarriageReturn();
                } else if (item === CHAR_FF) {
                    // Form feed: eject the paper to the top of the next page
                    doFormFeed();
                } else if (item === CHAR_FF_MARK) {
                    // Draw the fold marker now that the page filler has scrolled
                    doFormFeedMarker();
                } else {
                    // Regular character: render it
                    doPrintChar(item);
                }
            }

            // If more items queued, schedule the next one
            if (charBuffer.length > 0) {
                charPrintTimer = setTimeout(processCharBuffer, charPrintDelay);
            } else if (printWhirr) {
                // Buffer drained — stop the whirr until the next output arrives.
                G60Audio.stopWhirr();
            }
        }

        /**
         * printChar(c) - Enqueue a character for paced printing at teletype speed.
         * Characters are buffered and rendered one per charPrintDelay interval
         * by the pacing timer.  The first character to arrive starts the timer.
         */
        function printChar(c) {
            charBuffer.push(c);
            if (!charPrintTimer) {
                charPrintTimer = setTimeout(processCharBuffer, charPrintDelay);
            }
        }

        /**
         * flushCharBuffer() - Immediately discard all buffered items.
         * Used on reset/stop to clear pending output.
         */
        function flushCharBuffer() {
            if (charPrintTimer) {
                clearTimeout(charPrintTimer);
                charPrintTimer = null;
            }
            charBuffer = [];
        }

        // Character pacing, paper feed and print-head movement all use the
        // pausable timeout scheduler installed at construction time.

        /**
         * pageAdvance() - One printed line lands on the sheet at `pos`; wrap to
         * the next sheet once `length` lines have been printed. `full` says the
         * line just printed was the last one on the sheet, i.e. the perforation
         * sits directly below it. Pure, so the sheet arithmetic is unit-tested
         * without a DOM (tests/g60printer-seam.test.js).
         */
        function pageAdvance(pos, length) {
            var next = (pos + 1) % length;
            return { pos: next, full: next === 0 };
        }

        /**
         * sheetStep() - The whole decision one line feed makes against the
         * paper: where the sheet position lands, whether this line closes the
         * sheet (so the perforation must be queued) and whether a fresh line
         * may be opened on THIS sheet at all. `openLine` is false when the seam
         * is drawn: the perforation closes the sheet directly under the line
         * just printed, so the next line belongs to the following sheet.
         * Opening it here left a blank row above the fold on every automatic
         * page throw — a job without form feeds (e.g. an .art file printed
         * from RT-11) showed one extra empty line per sheet while the Print
         * preview paginated correctly. The console teletype's smooth roll
         * (pageBreakMarker false) keeps the old behaviour: no visible fold, so
         * the line is opened as before. Pure, so it is unit-tested without a
         * DOM (tests/g60printer-seam.test.js).
         */
        function sheetStep(pos, length, pageBreakMarker, seamQueued) {
            var sheet = pageAdvance(pos, length);
            var seam = sheet.full && !seamQueued;
            return {
                pos: sheet.pos,
                full: sheet.full,
                seam: seam,
                openLine: !(seam && pageBreakMarker)
            };
        }

        /**
         * doPrintln() - Internal: execute the line feed / new paragraph logic.
         * This is the same as the original println() body, extracted so it can
         * be scheduled as a buffered item in the pacing queue.
         */
        function doPrintln() {
            if (onChar) onChar(10);
            // A real Model 33 ASR line feed ONLY advances the paper — the
            // carriage keeps its column, so the next character prints under
            // the same column on the next line. Reproduce that column on the
            // fresh line with leading NBSP cells (the leading spacer counts
            // as column 0, so col+1 cells put the next glyph at column col).
            // A line printer (LP11, lfKeepsColumn false) has no travelling
            // carriage: LF starts the new line at the left margin (one NBSP
            // cell, column 0) and the head snaps back to column 0.
            var col = currentCharPos;

            // Track lines printed on the current fanfold sheet (wraps at
            // pageLength) so a form feed fills only the remainder of the page.
            // A sheet that ends HERE gets its perforation whether or not the
            // driver sends FF for it: on continuous fanfold the seam is a
            // property of the paper, not of the job, so a job that happens to
            // fill the sheet exactly must not run into the next one with no
            // separator at all (the FF that follows is then a no-op, exactly
            // like an lpd FF before the banner of a fresh job).
            // The seam is unshifted, not pushed: like the eject queued by
            // doFormFeed it belongs at the FF position in the logical stream,
            // i.e. BEFORE any content already queued after this line feed.
            var step = sheetStep(pagePos, pageLength, pageBreakMarker, seamQueued);
            pagePos = step.pos;
            pageHasContent = !step.full;
            if (step.seam) charBuffer.unshift(CHAR_FF_MARK);

            if (step.openLine) {
                var cells = lfKeepsColumn ? (col + 1) : 1;
                currentLineEl = document.createElement('p');
                printArea.appendChild(currentLineEl);
                for (var i = 0; i < cells; i++) {
                    // The LP11 opens each row with its single lead placeholder
                    // (zero-width, see makeLeadCell); the Model 33 ASR pads to
                    // the retained column with real spacer cells.
                    currentLineEl.appendChild(makeLeadCell());
                }
                currentCharPos = lfKeepsColumn ? col : 0;
                overHang = 0;
            } else {
                // The perforation closes this sheet; the first glyph of the
                // next page opens the fresh line below it (doPrintChar).
                currentLineEl = null;
                currentCharPos = 0;
                overHang = 0;
            }

            // Play linefeed sound (disabled on the fast LP11 line printer).
            // Do not cut the continuous LP11 whirr at a line boundary.
            if (charSound) G60Audio.play('linefeed');
            if (!printWhirr) G60Audio.stopSound('print');

            // Animate paper feed
            if (reqAnimFrame) {
                reqAnimFrame(function() {
                    if (topSpacerVisible) {
                        // Gradually reduce spacer height instead of collapsing all at once.
                        // This keeps the total content height (~424px) constant so scrollTop
                        // stays valid and there is no visual jump.
                        spacerCurrentHeight = Math.max(spacerMinHeight, spacerCurrentHeight - lineHeight);
                        topSpacer.style.height = spacerCurrentHeight + 'px';
                        if (spacerCurrentHeight <= spacerMinHeight) {
                            topSpacerVisible = false;
                            paper.className = 'paperScroll';
                        }
                    } else {
                        scrollState += lineHeight;
                        paper.scrollTop = scrollState;
                    }
                });
            } else {
                if (topSpacerVisible) {
                    spacerCurrentHeight = Math.max(spacerMinHeight, spacerCurrentHeight - lineHeight);
                    topSpacer.style.height = spacerCurrentHeight + 'px';
                    if (spacerCurrentHeight <= spacerMinHeight) {
                        topSpacerVisible = false;
                        paper.className = 'paperScroll';
                    }
                } else {
                    scrollState += lineHeight;
                    paper.scrollTop = scrollState;
                }
            }

            // The carriage is NOT moved by a teletype line feed: it stays on
            // the same column, exactly where the leading NBSP cells above put
            // the next glyph. headPos already reflects that column
            // (doPrintChar left it there), so there is nothing to reposition —
            // and certainly not to park left of the first column like
            // headIdlePos would. A line printer (LP11) instead snaps the head
            // back to column 0 for its fresh line.
            if (!lfKeepsColumn) setHeadPos(0, false);
        }

        /**
         * doFormFeed() - Internal: eject the paper to the top of the next page.
         * A real line printer (LP11 + fanfold paper) advances to top of form on
         * FF; 2.11BSD lpd sends FF between print jobs so each job starts on a
         * fresh page. On the continuous G60 paper this queues the REMAINDER of
         * the current sheet (pageLength - pagePos empty lines) first, then
         * CHAR_FF_MARK so the fold/perforation seam is drawn AFTER the filler
         * — exactly where the seam sits on real fanfold paper. Because the fill
         * is computed from the current line position, a nroff-formatted man
         * page (which already fills the page) closes with its footer right
         * before the seam, while short raw output leaves a blank bottom margin.
         * The Model 33 ASR console teletype also supported FF (its FORM key) but
         * used a smooth paper roll, so it advances without the fold marker.
         */
        function doFormFeed() {
            if (onChar) onChar(12);
            // The page eject must appear at the FF position in the logical
            // stream — i.e. BEFORE any content already queued after the FF
            // (such as the next job / man page body). The filler is therefore
            // unshifted to the FRONT of the remaining buffer: the blank lines
            // filling the rest of the sheet, then the fold-marker draw
            // sentinel so the seam lands after the filler. Nothing is ejected
            // when the page is already empty at a boundary (e.g. an lpd FF
            // before the banner of a fresh job). Items render at the normal
            // pacing rate (in charsPerTick bursts).
            if (pageHasContent) {
                var fill = (pageLength - pagePos) % pageLength;
                seamQueued = true;
                charBuffer.unshift(CHAR_FF_MARK);
                for (var i = 0; i < fill; i++) {
                    charBuffer.unshift(CHAR_LF);
                }

                // Brief paper-advance sound on the console teletype (the fast
                // LP11 keeps charSound disabled and plays its continuous whirr
                // instead).
                if (charSound) G60Audio.play('linefeed');
            }
        }

        /**
         * doFormFeedMarker() - Internal: draw the fold/perforation seam that
         * closes a fanfold page. Queued after the page filler by doFormFeed()
         * so the seam appears at the bottom of the sheet, as on real paper.
         * Skipped on paper types with no visible fold (smooth Model 33 ASR roll).
         * Resets the current line so the next job's first line starts on a
         * fresh line below the seam (top of the next sheet).
         */
        function doFormFeedMarker() {
            if (pageBreakMarker) {
                var marker = document.createElement('p');
                marker.className = 'pageBreak';
                marker.appendChild(makeLeadCell());
                printArea.appendChild(marker);
            }
            // Start the next page on a clean line below the seam.
            seamQueued = false;
            currentLineEl = null;
            currentCharPos = 0;
            overHang = 0;
            // The fresh sheet is empty until the next line is printed.
            pageHasContent = false;
        }

        /**
         * println() - Enqueue a line feed in the pacing queue.
         * The line feed runs after all preceding characters in the buffer
         * have been printed at teletype speed.
         */
        function println() {
            charBuffer.push(CHAR_LF);
            if (!charPrintTimer) {
                charPrintTimer = setTimeout(processCharBuffer, charPrintDelay);
            }
        }

        /**
         * Quick print head movement for character echo
         */
        function movePrintHeadQuick(pos) {
            // A new character / backspace / page switch supersedes any in-flight
            // animated carriage return: cancel its timer so the glide cannot
            // keep driving the head after the next print action has placed it.
            if (carriageReturnTimer) { clearTimeout(carriageReturnTimer); carriageReturnTimer = null; }
            // Keep the logical carriage position in sync: the character-echo
            // path (doPrintChar/doBackspace/doCarriageReturn) drives the head
            // visually, and applyPaperGeometry() repositions it from headPos
            // when the machine page is shown again. Without this the head
            // would jump back to the idle position on every page switch.
            headPos = pos;
            var l = headOffset + pos * charWidth + 'px';
            if (reqAnimFrame) {
                reqAnimFrame(function() { printHead.style.left = l; });
            } else {
                printHead.style.left = l;
            }
        }

        /**
         * Ensure paper is scrolled if content exceeds visible area
         */
        function ensurePaperScroll() {
            // Don't interfere while spacer is being gradually reduced —
            // scrollTop is managed by the spacer reduction logic.
            if (topSpacerVisible) return;
            if (printArea && printArea.scrollHeight > paper.clientHeight) {
                if (reqAnimFrame) {
                    reqAnimFrame(function() {
                        scrollState = printArea.scrollHeight;
                        paper.scrollTop = scrollState;
                    });
                } else {
                    scrollState = printArea.scrollHeight;
                    paper.scrollTop = scrollState;
                }
            }
        }

        // ================================================================
        // Original line-based printing (for boot output, program output)
        // ================================================================

        function print(t, _callback, _keepLocked) {
            if (t) {
                if (textBuffer && textBuffer.length > 0) {
                    textBuffer += '\n';
                }
                textBuffer += t;
            }
            callback = _callback;
            keepLocked = _keepLocked;
            if (lines.length === 0) {
                paper.className = 'paperNoScroll';
                scrollLock = true;
                scrollToEnd();
                initialTop = scrollState;
            }
            while (true) {
                lines.push(getLine());
                if (textPos === 0) break;
            }
            if (idle) printOut();
        }

        function getLine() {
            var el, space, r, c, empty, pe, pb, p0 = 0, pos = 0, p1 = 0,
                missPause = 8, missCnt = missPause;
            pe = document.createElement('p');
            empty = true;
            pb = [];
            // Cap line length at the right margin (maxCols). Authentic Model 33 ASR
            // never wraps: the carriage stops at the last column, so a longer
            // line must not widen the paper / create a horizontal scrollbar.
            while (pos < maxCols) {
                c = textBuffer.charAt(textPos++);
                if (c === '\n') {
                    // Line break in the line-based path: punch the LF byte.
                    if (onChar) onChar(10);
                    break;
                }
                if (c === '') break;
                // Same order as doPrintChar: the raw byte is recorded, then the
                // printed glyph is folded (see opts.foldGlyph).
                if (onChar) onChar(c.charCodeAt(0));
                if (foldGlyph) c = foldGlyph(c);
                space = (c === ' ');
                el = document.createElement('span');
                if (!space && pos > 2 && ++missCnt > missPause && Math.random() < 0.05) {
                    missCnt = 0;
                    el.className = (Math.random() < 0.3) ? 'shift' : 'drop';
                    if (c.charCodeAt(0) > 127) el.className += ' nonAscii';
                    if (missedCharOpacity) {
                        el.className += ((Math.random() < 0.1) ? ' op8' : ' op9') +
                            Math.floor(Math.random() * 5);
                    }
                    el.textContent = c;
                } else if (c.charCodeAt(0) > 127) {
                    el.className = 'nonAscii'; el.textContent = c;
                } else {
                    el.textContent = space ? '\u00A0' : c;
                }
                pe.appendChild(el);
                if (space) { if (empty) p0++; }
                else { empty = false; p1 = pos; }
                pb.push(space);
                if (textPos >= textBuffer.length) break;
                if (++pos === maxCols && textBuffer.charAt(textPos) === '\n') textPos++;
            }
            if (textPos >= textBuffer.length) { textPos = 0; textBuffer = ''; }
            if (empty) {
                pe = document.createElement('p');
                el = document.createElement('span'); el.textContent = '\u00A0'; pe.appendChild(el);
                p0 = p1 = 0; pb.length = 0;
            } else if (p0 > p1) { p1 = p0; }
            printArea.appendChild(pe);
            return { buffer: pb, first: p0, last: p1, empty: empty };
        }

        function printOut() {
            if (timer) clearTimeout(timer);
            idle = false;
            headDir = 1;
            if (headPos !== 0) { movePrintHead(0, delayBlank, false, printStart); }
            else { printStart(); }
        }

        function printStart() {
            curLine = lines.shift();
            if (curLine) { printLine(); }
        }

        function printLine() {
            if (!curLine.empty) {
                G60Audio.play('print');
                var dx1, dx2, p;
                if (bidirectional) {
                    dx1 = Math.abs(headPos - curLine.first);
                    dx2 = Math.abs(headPos - curLine.last);
                    if (dx1 <= dx2) { p = curLine.first; headDir = 1; }
                    else { p = curLine.last; headDir = -1; }
                } else { p = curLine.first; headDir = 1; }
                if (headPos !== p) { movePrintHead(p, delayBlank, false, printChars); }
                else { printChars(); }
            } else {
                G60Audio.stopSound('print'); G60Audio.play('linefeed');
                setTimeout(lineFeed, delayEmptyLine);
            }
        }

        function printChars() {
            var b = curLine.buffer;
            var isSpace = b[headPos];
            var t = (headDir < 0) ? curLine.first : curLine.last;
            if (t < headPos) headDir = -1;
            else if (t > headPos) headDir = 1;
            var p = headPos + headDir;
            while (p !== t && b[p] === isSpace) p += headDir;
            movePrintHead(p, isSpace ? delayBlank : delayChar, !isSpace,
                (p !== t) ? printChars : lineFeed);
        }

        function lineFeed() {
            lastLineFeed = performanceNow ? Math.round(performance.now()) : new Date().getTime();
            if (reqAnimFrame) { afId1 = reqAnimFrame(lineFeedStep); }
            else { lineFeedStep(); }
        }

        function lineFeedStep() {
            scrollState += feedDy;
            var t = performanceNow ? Math.round(performance.now()) : new Date().getTime();
            var d = delayFeed - (t - lastLineFeed);
            while (d < 4 && (scrollState - initialTop) % lineHeight !== 0) {
                scrollState += feedDy; d += delayFeed;
            }
            if (paper.scrollTop !== scrollState) paper.scrollTop = scrollState;
            lastLineFeed = t;
            paper.scrollTop = scrollState;
            if ((scrollState - initialTop) % lineHeight === 0) {
                curLine = lines.shift();
                if (curLine) { printLine(); }
                else { idle = true; movePrintHead(headIdlePos, delayBlank, false, endPrint); }
            } else {
                if (reqAnimFrame) { afId1 = reqAnimFrame(lineFeedStep); }
                else { timer = setTimeout(lineFeedStep, d); }
            }
        }

        function endPrint() {
            G60Audio.stopSound('print');
            if (!keepLocked && (!topSpacerVisible || scrollState >= paperHeight)) {
                if (topSpacerVisible) {
                    topSpacer.className = 'paperScroll'; topSpacerVisible = false;
                    scrollState -= paperTopSpacerOffset;
                }
                paper.className = 'paperScroll';
                paper.scrollTop = scrollState;
                scrollLock = false;
            }
            if (callback) { callback(); callback = null; }
        }

        function movePrintHead(p, delay, up, moveCallback, iterated) {
            // Line-based print motion supersedes an in-flight animated CR.
            if (carriageReturnTimer) { clearTimeout(carriageReturnTimer); carriageReturnTimer = null; }
            if (headPos !== p) {
                var dx = (p - headPos > 0) ? 1 : -1;
                if (iterated) {
                    var t = performanceNow ? performance.now() : new Date().getTime();
                    var d = delay - (t - lastTime);
                    var slipCnt = 0;
                    while (delay < 4 && headPos !== p - dx && slipCnt < 5) { headPos += dx; d += delay; slipCnt++; }
                    if (delay < 4) delay = 4;
                    lastTime = t;
                } else { lastTime = performanceNow ? performance.now() : new Date().getTime(); }
                var x = headPos + dx;
                if (animateCharDetail && up) {
                    setHeadUp(true);
                    timer2 = setTimeout(function() { setHeadPos(x, false); }, delayCharUp);
                } else { setHeadPos(x, up); }
                timer = setTimeout(function() { movePrintHead(p, delay, up, moveCallback, true); }, delay);
            } else { if (moveCallback) moveCallback(); }
        }

        function setHeadPos(p, up) {
            if (reqAnimFrame) {
                var l = headOffset + p * charWidth + 'px';
                var t = (up !== headUp) ? ((up ? headUpY + Math.floor(Math.random() * headUpFuzzyness) : headBaseY) + 'px') : 0;
                afId2 = reqAnimFrame(function() { printHead.style.left = l; if (t) printHead.style.top = t; });
                if (up !== headUp) headUp = up;
            } else {
                printHead.style.left = headOffset + p * charWidth + 'px';
                if (up !== headUp) {
                    printHead.style.top = (up ? headUpY + Math.floor(Math.random() * headUpFuzzyness) : headBaseY) + 'px';
                    headUp = up;
                }
            }
            headPos = p;
        }

        function setHeadUp(up) {
            if (Boolean(up) !== headUp) {
                var t = (up ? headUpY + Math.floor(Math.random() * headUpFuzzyness) : headBaseY) + 'px';
                if (reqAnimFrame) { afId3 = reqAnimFrame(function() { printHead.style.top = t; }); }
                else { printHead.style.top = t; }
                headUp = up;
            }
        }

        // A sheet has printed content when the print area holds anything more
        // than the single blank leading line resetPrinter() creates for a
        // fresh sheet: extra lines, a page-break seam, or characters beyond
        // the leading NBSP spacer. Queued-but-not-yet-rendered output also
        // counts — it would have reached the paper next. Used by clear() to
        // decide whether a real tear happened (so the rip sound only plays
        // when paper was actually torn off).
        function hasPrintedContent() {
            if (textBuffer && textBuffer.length > 0) return true;
            if (lines && lines.length > 0) return true;
            if (charBuffer && charBuffer.length > 0) return true;
            if (pageHasContent) return true;
            if (printArea) {
                var rows = printArea.children;
                if (rows.length > 1) return true;
                for (var i = 0; i < rows.length; i++) {
                    if (rows[i].className === 'pageBreak') return true;
                    if (rows[i].children.length > 1) return true;
                }
            }
            return false;
        }

        // Count the printable characters in a restored paper row. The
        // renderer stores each column in its own span and treats the leading
        // NBSP placeholder as column 0, so currentCharPos must equal the
        // number of characters AFTER that spacer (the printable width of the
        // line). Non-breaking spaces count as printable (they occupy a
        // column); an empty row restores to position 0.
        function countRowChars(text) {
            if (!text) return 0;
            var n = 0;
            for (var i = 0; i < text.length; i++) {
                if (text.charAt(i) !== '\u00A0') n++;
            }
            return n;
        }

        function resetPrinter(unloading) {
            var hadContent = hasPrintedContent();
            // Cancel pending character pacing
            if (charPrintTimer) {
                clearTimeout(charPrintTimer);
                charPrintTimer = null;
            }
            charBuffer = [];
            // Stop the continuous whirr.
            if (printWhirr) G60Audio.stopWhirr();

            if (topSpacer) {
                topSpacer.className = '';
                // Set initial spacer height via JS for gradual reduction
                spacerCurrentHeight = spacerFullHeight;
                topSpacer.style.height = spacerCurrentHeight + 'px';
            }
            if (printArea) printArea.innerHTML = '';
            if (timer) clearTimeout(timer);
            if (timer2) clearTimeout(timer2);
            if (carriageReturnTimer) clearTimeout(carriageReturnTimer);
            if (afId1 && cancelReqAnimFrame) cancelReqAnimFrame(afId1);
            if (afId2 && cancelReqAnimFrame) cancelReqAnimFrame(afId2);
            if (afId3 && cancelReqAnimFrame) cancelReqAnimFrame(afId3);
            timer = timer2 = carriageReturnTimer = afId1 = afId2 = afId3 = null;
            lines = []; initialTop = textPos = headPos = 0;
            textBuffer = ''; callback = curLine = null;
            idle = scrollLock = topSpacerVisible = true;
            keepLocked = false; headUp = headDir = undefined;
            // Reset current line tracking and form-feed page position.
            currentLineEl = null; currentCharPos = 0; overHang = 0;
            pagePos = 0; pageHasContent = false; seamQueued = false;
            if (!unloading) {
                setHeadPos(headIdlePos, false);
                // Re-create initial empty line
                currentLineEl = document.createElement('p');
                printArea.appendChild(currentLineEl);
                currentLineEl.appendChild(makeLeadCell());
                currentCharPos = 0;
            }
            // Calculate scrollState AFTER all content (spacer, initial empty line)
            // has been added to the DOM, so paper.scrollHeight is accurate.
            if (paper) {
                scrollState = Math.max(0, paper.scrollHeight - paper.clientHeight);
                paper.scrollTop = scrollState;
                // Keep overflow:hidden so scrollTop takes effect;
                // the first line will appear at the bottom of the paper area.
                paper.className = 'paperNoScroll';
            }
            // Tell the caller whether a real tear happened (paper was torn off).
            return hadContent;
        }

        function stopPrinter() {
            // Cancel pending character pacing
            if (charPrintTimer) {
                clearTimeout(charPrintTimer);
                charPrintTimer = null;
            }
            charBuffer = [];
            // Stop the continuous whirr.
            if (printWhirr) G60Audio.stopWhirr();

            if (timer) clearTimeout(timer);
            if (timer2) clearTimeout(timer2);
            if (carriageReturnTimer) clearTimeout(carriageReturnTimer);
            if (afId1 && cancelReqAnimFrame) cancelReqAnimFrame(afId1);
            if (afId2 && cancelReqAnimFrame) cancelReqAnimFrame(afId2);
            if (afId3 && cancelReqAnimFrame) cancelReqAnimFrame(afId3);
            timer = timer2 = carriageReturnTimer = afId1 = afId2 = afId3 = null;
            callback = null; setHeadUp(false);
        }

        function scrollToEnd() {
            if (reqAnimFrame) { var s = scrollState; reqAnimFrame(function() { paper.scrollTop = s; }); }
            else { paper.scrollTop = scrollState; }
        }

        function destroyPrinter() {
            resetPrinter(true);
            if (element && element.parentNode) element.parentNode.removeChild(element);
            element = printHead = paper = printArea = lines = topSpacer = topOverlay = paperTopShadow = null;
        }

        // Initialization
        setupPrinter();

        // ================================================================
        // Public API
        // ================================================================

        // Line-based printing (animated, for boot/program output)
        this.print = function(text, callback, keepLocked) {
            // If we have a current line with content, finalize it first
            if (currentLineEl && currentCharPos > 0) {
                println();
            }
            print(text, callback, keepLocked);
        };

        // Character-by-character printing (for real-time echo)
        this.printChar = function(c) {
            printChar(c);
        };

        // Backspace: move the print head back one position (overstrike)
        this.backspace = function() {
            charBuffer.push(CHAR_BS);
            if (!charPrintTimer) {
                charPrintTimer = setTimeout(processCharBuffer, charPrintDelay);
            }
        };

        // Newline (carriage return + line feed)
        this.println = function() {
            println();
        };

        // Form feed: eject the paper to the top of the next page. Sent by
        // 2.11BSD lpd between print jobs; rendered as a fold-marker line plus
        // pageLength empty lines so each job starts on a fresh page.
        this.formFeed = function() {
            charBuffer.push(CHAR_FF);
            if (!charPrintTimer) {
                charPrintTimer = setTimeout(processCharBuffer, charPrintDelay);
            }
        };

        // Carriage return: return the carriage to column 0 so the next
        // characters overstrike the current line. nroff/man uses CR (not
        // backspace) for bold/underline overstrike.
        this.carriageReturn = function() {
            charBuffer.push(CHAR_CR);
            if (!charPrintTimer) {
                charPrintTimer = setTimeout(processCharBuffer, charPrintDelay);
            }
        };

        // Punch-only byte: record a byte on the ASR tape without printing
        // anything. Used by the receive path for NUL (a blank leader row
        // with only the feed hole) and DEL (an all-holes RUB OUT row). The
        // console teletype's onChar does the actual punch; the LP11 (no
        // punch) omits onChar, so this is a no-op there.
        this.punchByte = function(code) {
            if (onChar) onChar(code);
        };

        this.reset = function() { resetPrinter(); };
        this.stop = function() { stopPrinter(); };
        this.destroy = function() { destroyPrinter(); };
        // clear() reports whether anything was actually torn off, so the caller
        // can play the paper-rip sound only when paper was really removed.
        this.clear = function() { return resetPrinter(); };

        // Flush only the pending (buffered) output queue — discard any
        // characters/line-feeds still waiting to be paced onto the paper,
        // without wiping the already-printed paper or resetting the printer.
        // Used on reboot / machine halt / console ^C so a runaway program's
        // backlog stops printing immediately and the operator regains control.
        this.flush = function() { flushCharBuffer(); };

        // Report whether the printer is currently rendering output (a line is
        // printing, or characters are still queued) vs idle. Used by the LP11
        // operator panel to drive the READY LED: it blinks while busy.
        this.isBusy = function() {
            return !idle || (lines && lines.length > 0) ||
                (textBuffer && textBuffer.length > 0) ||
                (charBuffer && charBuffer.length > 0) || !!charPrintTimer;
        };

        // Change the printable column count (72/80/100) and re-render the
        // paper. Invalid values are ignored.
        this.setMaxCols = function(n) {
            if (PRINT_WIDTHS.indexOf(Number(n)) !== -1) {
                maxCols = Number(n);
                applyPaperGeometry();
                resetPrinter();
            }
        };

        // Change the per-character echo delay live. processCharBuffer() reads
        // charPrintDelay on every tick, so the new pace applies immediately —
        // the pending buffered characters render at the new rate. Invalid
        // values are ignored. Used by the CONFIG teletype speed toggle (the
        // fast LP11 instance never calls this and keeps its own fixed pace).
        this.setCharPrintDelay = function(ms) {
            var n = Number(ms);
            if (isFinite(n) && n > 0) {
                charPrintDelay = n;
            }
        };

        // Advance the carriage to the next tab stop (every 8 columns) by
        // queueing spaces, matching real Model 33 ASR / LP11 tab behaviour. Used by
        // the console adapter on TAB (code 9).
        this.printTab = function() {
            var spaces = 8 - (currentCharPos % 8);
            for (var i = 0; i < spaces; i++) {
                printChar(' ');
            }
        };

        // Snapshot the printed paper: every rendered row (text + row class,
        // so page-break seams survive) plus the form-feed page position and
        // head position. Used by machine-state persistence (L2/L3). Pure
        // data — no DOM is touched.
        this.snapshot = function() {
            var rows = [];
            if (printArea) {
                for (var i = 0; i < printArea.children.length; i++) {
                    var el = printArea.children[i];
                    var cells = [];
                    for (var j = 0; j < el.children.length; j++) {
                        var cell = el.children[j];
                        cells.push({
                            text: cell.textContent || '',
                            cls: cell.className || '',
                            base: cell.getAttribute('data-base'),
                            mark: cell.getAttribute('data-mark')
                        });
                    }
                    rows.push({
                        text: el.textContent || '',
                        cls: el.className || '',
                        cells: cells
                    });
                }
            }
            return {
                rows: rows,
                pagePos: pagePos,
                pageHasContent: pageHasContent,
                headPos: headPos,
                maxCols: maxCols,
                // The ASR console receives bytes into charBuffer and prints
                // them asynchronously. Preserve the logical device queue and
                // carriage state so a restored machine does not lose output
                // that had already been accepted by the printer.
                charBuffer: charBuffer.slice(),
                currentCharPos: currentCharPos,
                overHang: overHang,
                seamQueued: seamQueued,
                // The legacy line-oriented print() path stages rows before
                // animating them. These are plain data objects, so its queue
                // can also be resumed without persisting browser timers.
                textBuffer: textBuffer || '',
                textPos: textPos || 0,
                lines: lines ? lines.slice() : [],
                curLine: curLine || null,
                linePrintActive: !idle || !!(lines && lines.length) || !!curLine,
                keepLocked: !!keepLocked
            };
        };

        /**
         * buildPaperRow(row) - Rebuild one restored paper row exactly as the
         * live renderer built it: a <p> carrying the row's class and ONE <span>
         * per character cell (see doPrintChar / doPrintln / doFormFeedMarker).
         * The cell width is the stylesheet's 7px (g60printer.css), not the lp1
         * face's own 0.5em advance: rebuilding a row as a single span collapsed
         * a 132-column line from 924px to ~660px, so a restored sheet came back
         * horizontally squeezed — the "stretched picture" a state restore showed
         * while the paper that printed it looked right. Spaces are stored as
         * NBSP cells in the snapshot; a surrogate pair stays ONE cell (no
         * Array.from: this module keeps its ES5 form).
         */
        function buildPaperRow(row) {
            var p = document.createElement('p');
            if (row && row.cls) p.className = row.cls;
            // New snapshots carry the actual cell structure, including
            // overstrike/composition metadata. Older snapshots only have row
            // text, so retain the original one-span-per-character fallback.
            if (row && Array.isArray(row.cells)) {
                for (var c = 0; c < row.cells.length; c++) {
                    var saved = row.cells[c] || {};
                    var cell = document.createElement('span');
                    cell.textContent = typeof saved.text === 'string' ? saved.text : '';
                    if (saved.cls) cell.className = saved.cls;
                    if (saved.base != null) cell.setAttribute('data-base', saved.base);
                    if (saved.mark != null) cell.setAttribute('data-mark', saved.mark);
                    p.appendChild(cell);
                }
                if (!row.cells.length) {
                    var emptyCell = document.createElement('span');
                    emptyCell.textContent = '\u00A0';
                    p.appendChild(emptyCell);
                }
            } else {
                var text = (row && typeof row.text === 'string' && row.text.length > 0)
                    ? row.text : '\u00A0';
                for (var i = 0; i < text.length; i++) {
                    var code = text.charCodeAt(i);
                    var glyph = text.charAt(i);
                    if (code >= 0xD800 && code <= 0xDBFF && i + 1 < text.length) {
                        glyph = text.substr(i, 2);
                        i++;
                    }
                    var span = document.createElement('span');
                    span.textContent = glyph;
                    p.appendChild(span);
                }
            }
            // States written before the LP11 placeholder was marked store it as
            // a bare NBSP cell: give it the class so an old sheet is not one 7px
            // cell out of true either (see makeLeadCell and span.lead in
            // css/g60printer.css). The typeof guard keeps this a no-op in the
            // isolated builder harness, which runs this function without the
            // printer's options in scope.
            if (typeof lfKeepsColumn !== 'undefined' && !lfKeepsColumn &&
                p.children.length && p.children[0].textContent === '\u00A0' &&
                !p.children[0].className) {
                p.children[0].className = 'lead';
            }
            return p;
        }

        // Restore the printed paper and the pending character-device queue.
        // Browser timers are deliberately not serialized: the saved queue is
        // resumed with a fresh pacing interval after the DOM has been rebuilt.
        this.restore = function(state) {
            if (!state) return;
            resetPrinter(true);
            if (!printArea) return;
            if (typeof state.maxCols === 'number' &&
                PRINT_WIDTHS.indexOf(state.maxCols) !== -1) {
                maxCols = state.maxCols;
                applyPaperGeometry();
            }
            var rows = Array.isArray(state.rows) ? state.rows : [];
            // One row is up to 133 cells and a restored sheet is thousands of
            // them: build into a fragment and touch the live paper once.
            var frag = document.createDocumentFragment();
            for (var i = 0; i < rows.length; i++) {
                frag.appendChild(buildPaperRow(rows[i]));
            }
            printArea.appendChild(frag);
            if (typeof state.pagePos === 'number') pagePos = state.pagePos;
            if (typeof state.pageHasContent === 'boolean') pageHasContent = state.pageHasContent;
            // A seam in flight is pacing state, not paper state: a restore
            // starts with an empty queue.
            seamQueued = false;
            // The last ordinary row is the active carriage line. A page
            // seam closes the sheet and deliberately leaves no active line.
            currentLineEl = null;
            if (rows.length && rows[rows.length - 1] &&
                rows[rows.length - 1].cls !== 'pageBreak') {
                currentLineEl = printArea.lastChild;
            }
            currentCharPos = (typeof state.currentCharPos === 'number')
                ? Math.max(0, Math.min(Math.floor(state.currentCharPos), maxCols))
                : 0;
            overHang = (typeof state.overHang === 'number')
                ? Math.max(0, Math.floor(state.overHang)) : 0;
            seamQueued = state.seamQueued === true;
            charBuffer = Array.isArray(state.charBuffer) ? state.charBuffer.slice() : [];
            textBuffer = typeof state.textBuffer === 'string' ? state.textBuffer : '';
            textPos = (typeof state.textPos === 'number')
                ? Math.max(0, Math.min(Math.floor(state.textPos), textBuffer.length)) : 0;
            lines = Array.isArray(state.lines) ? state.lines.slice() : [];
            curLine = state.curLine || null;
            if (curLine) lines.unshift(curLine);
            idle = true;
            keepLocked = state.keepLocked === true;
            callback = null; // callbacks cannot be meaningfully serialized
            if (typeof state.headPos === 'number') {
                headPos = state.headPos;
                setHeadPos(headPos, false);
            }
            if (paper) {
                scrollState = Math.max(0, paper.scrollHeight - paper.clientHeight);
                paper.scrollTop = scrollState;
                paper.className = 'paperNoScroll';
            }
            // Re-arm the queue only after all restored paper and carriage
            // state is in place. This avoids both dropping and double-printing
            // bytes that were waiting at snapshot time.
            if (state.linePrintActive === true && lines.length > 0) {
                initialTop = scrollState;
                printOut();
            }
            if (charBuffer.length > 0 && !charPrintTimer) {
                charPrintTimer = setTimeout(processCharBuffer, charPrintDelay);
            }
        };
    };

    // The LP11 cell height, so a caller that builds the printer
    // (devices/lp11.js) passes the same value the CSS uses.
    window.G60Printer.LP11_CELL_HEIGHT = LP11_CELL_HEIGHT;

    // ================================================================
    // Console Adapter
    // ================================================================

    /**
     * Creates a console adapter.
     *
     * - Printable characters are sent to printer.printChar() for
     *   immediate display (real-time echo)
     * - CR (13) / LF (10) trigger printer.println() (new line)
     * - Tab and backspace are handled
     * - Full text blocks (multi-line) are sent to printer.print()
     *   for animated printing
     *
     * @param {G60Printer} printer
     * @returns {object} with writeChar, writeString, flush methods
     */
    window.createG60Console = function(printer) {
        /**
         * Simple console adapter:
         * - Printable characters → printer.printChar() (immediate, on current line)
         * - LF (10) → printer.println() (new line)
         * - CR (13) → ignored (handled by LF)
         * - No accumulation/duplication: characters print once only
         */

        function writeChar(code) {
            if (code === 10) {
                // LF: line feed - advance to next line
                printer.println();
            } else if (code === 13) {
                // CR: carriage return - return to column 0 so the following
                // characters overstrike the current line. nroff/man renders
                // bold/underline via "text\rtext" overstrike, not backspace.
                if (typeof printer.carriageReturn === 'function') {
                    printer.carriageReturn();
                }
            } else if (code === 8) {
                // Backspace (^H): move the print head back so the next character
                // overstrikes it. nroff/man uses "^H" to render bold text
                // (e.g. "N\bN" prints as "N" instead of "NN").
                printer.backspace();
            } else if (code === 0x7F) {
                // DEL (rubout): prints nothing, but the receive punch records
                // it — all seven data tracks punched (a RUB OUT row).
                printer.punchByte(0x7F);
            } else if (code === 0) {
                // NUL: prints nothing, but the receive punch records it — a
                // blank row with only the feed hole. This is how a real ASR-33
                // punches the classic tape leader/trailer: the machine sends
                // a run of NULs and the punch cycles with no pin firing.
                printer.punchByte(0);
            } else if (code >= 32 && code < 127) {
                // Printable ASCII: display immediately
                printer.printChar(String.fromCharCode(code));
            } else if (code === 12) {
                // Form feed (^L): eject the paper to the top of the next page.
                // 2.11BSD lpd sends FF between jobs so each starts on a fresh
                // page. The Model 33 ASR teletype also supported FF (its FORM key).
                if (typeof printer.formFeed === 'function') {
                    printer.formFeed();
                }
            } else if (code === 9) {
                // Tab - advance the carriage to the next tab stop (every
                // 8 columns), matching real Model 33 ASR / LP11 behaviour.
                if (typeof printer.printTab === 'function') {
                    printer.printTab();
                } else {
                    printer.printChar(' ');
                }
            }
            // Other control codes are ignored
        }

        function writeString(text) {
            for (var i = 0; i < text.length; i++) {
                writeChar(text.charCodeAt(i));
            }
        }

        function flush() {
            // No buffering needed
        }

        return {
            writeChar: writeChar,
            writeString: writeString,
            flush: flush
        };
    };

})();
