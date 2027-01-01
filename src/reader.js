/*
 * reader.js
 * Model 33 ASR paper-tape READER emulation (visual + functional).
 *
 * The reader sits below the punch in the ASR tape unit. A tape is loaded
 * through the "Load tape" operator button (a .ptap raw byte file, a
 * .ptap.zst zstd-compressed tape, or a .txt whose characters become 7-bit
 * ASCII codes). The full tape is rendered hanging from the reader slot down
 * to the bottom of the window — the same 8-track row layout as the punched
 * tape (encodePunch from punchtape.js), with the same ragged free end.
 *
 * Reading follows the real ASR-33 mechanics, governed by the four-position
 * reader switch (START / STOP / FREE / AUTO) and the CCU (LINE / OFF /
 * LOCAL):
 *   - START: the reader motor runs continuously and every byte on the tape
 *     is sent to the machine at the console speed (authentic ~10 chars/sec,
 *     or the fast development pace from CONFIG), regardless of whether the
 *     guest reads it.
 *   - AUTO: remote-controlled. One byte is sent when the mode is engaged
 *     (or when DC1 / X-ON, 0x11 resumes a paused reader); each further byte
 *     is sent only after the DL11 receiver has accepted the previous one
 *     ("input drained"), paced no faster than the reader motor. DC3 / X-OFF
 *     (0x13) pauses the reader until the next X-ON.
 *   - STOP / FREE: the reader is paused. In STOP and FREE the operator can
 *     pull the tape out with the "Remove tape" button (shown only while
 *     the reader is paused).
 *   - The CCU routes every read byte exactly like the keyboard: in LOCAL
 *     the byte only prints on the teletype paper (a tape-to-paper copy,
 *     nothing reaches the machine); in LINE it is sent to the machine and
 *     printed by the machine's echo — printing it locally as well would
 *     double every character on echoing guests. When the punch is engaged
 *     (ON or DC2) the byte is punched onto the output tape in both modes —
 *     in LOCAL via the print path, in LINE via the echo — so the reader
 *     doubles as a tape-to-tape duplicator, the classic ASR trick.
 *   - CCU OFF powers the whole unit down: the reader never feeds.
 *
 * As bytes are read the tape visibly moves up through the reader slot; once
 * the remaining tape is shorter than the window it shortens, its ragged end
 * rising towards the reader. When the last byte is read the tape has gone
 * into the machine: the reader is empty and a new tape can be loaded.
 *
 * Exposed as window.tapeReader, mirroring window.paperTape (punchtape.js).
 * The DL11 console input path calls window.onConsoleInputDrained
 * when its typeahead empties; the reader listens for that signal in AUTO.
 */
(function () {
    'use strict';

    // ---- Pure helpers (unit-tested in Node) -----------------------------

    // Same speed map as pdp11-app.js (teletypeDelay): authentic 110 baud
    // (~10 chars/sec) vs the fast development pace (~33 chars/sec).
    var CHAR_DELAY_MS = { authentic: 100, fast: 30 };

    /**
     * readerDelay(speed) - Millisecond pacing between fed bytes.
     * @param {string} speed - Config.teletypeSpeed ('authentic' | 'fast').
     * @returns {number} delay in ms.
     */
    function readerDelay(speed) {
        return CHAR_DELAY_MS[speed] || 30;
    }

    /**
     * currentDelay() - The configured console speed, read live from Config.
     */
    function currentDelay() {
        var cfg = (typeof Config !== 'undefined' && typeof Config.get === 'function') ? Config.get() : null;
        return readerDelay(cfg ? cfg.teletypeSpeed : null);
    }

    /**
     * bytesFromFile(data, fileName) - Turn a loaded file into the byte array
     * that will be read from the tape.
     *   .ptap     raw 8-track bytes (the punch's Save tape format).
     *   .ptap.zst zstd-compressed raw bytes, decompressed via fzstd.
     *   .txt      plain text; each character becomes one 7-bit tape byte
     *             (CR/LF and \f page breaks are kept, matching the LP11
     *             "Save .txt" export).
     * Returns null for an empty (or undecodable) tape.
     * @param {ArrayBuffer} data - file contents.
     * @param {string} fileName - original file name (extension decides).
     * @returns {Uint8Array|null}
     */
    function bytesFromFile(data, fileName) {
        var lower = (fileName || '').toLowerCase();
        var bytes;
        if (lower.slice(-4) === '.zst') {
            if (typeof fzstd === 'undefined' || typeof fzstd.decompress !== 'function') return null;
            var raw = fzstd.decompress(new Uint8Array(data));
            bytes = (raw instanceof Uint8Array) ? raw : new Uint8Array(raw);
        } else if (lower.slice(-4) === '.txt') {
            var text = (typeof TextDecoder !== 'undefined')
                ? new TextDecoder('utf-8').decode(new Uint8Array(data))
                : String.fromCharCode.apply(null, new Uint8Array(data));
            bytes = new Uint8Array(text.length);
            for (var i = 0; i < text.length; i++) {
                bytes[i] = text.charCodeAt(i) & 0x7F;
            }
        } else {
            bytes = new Uint8Array(data);
        }
        return bytes.length ? bytes : null;
    }

    // ---- DOM state ------------------------------------------------------

    var container = null; // #readertape — the hanging tape (scroll viewport)
    var body = null;      // #readertape__body — the tape content
    var cachedTop = -1;   // cached tape top offset for updateMaxHeight()
    var tapeBytes = null; // Uint8Array of the loaded tape
    var pos = 0;          // index of the next byte to read
    var timer = null;     // START-mode feed timer
    var timerDueAt = 0;   // wall-clock deadline for the START timer
    var pausedStartRemaining = null;
    var restoredStartWaitMs = null;
    var lastFeed = 0;     // timestamp of the last fed byte (AUTO pacing)
    var pendingAuto = false; // an AUTO feed is owed (pacing delay running)
    var autoTimer = null; // AUTO pacing timer (separate from START motor timer)
    var autoDueAt = 0;    // wall-clock deadline for the pending AUTO feed
    var pausedAutoRemaining = null;
    var readerEmulationPaused = false;
    var readerPausedAt = 0;
    var restoredAutoWaiting = false; // AUTO/LINE snapshot awaiting DL11 drain

    /**
     * init() - Locate the #readertape element, create the tape body and size
     * the tape window to hang from the reader down to the window edge. Safe
     * to call repeatedly; no-op when the element is absent.
     */
    function init() {
        if (typeof document === 'undefined') return;
        container = document.getElementById('readertape');
        if (!container || body) return;
        body = document.createElement('div');
        body.id = 'readertape__body';
        body.className = 'readertape__body';
        container.appendChild(body);
        updateMaxHeight();
        if (typeof window !== 'undefined' && !container.__rtResizeBound) {
            container.__rtResizeBound = true;
            window.addEventListener('resize', function () {
                cachedTop = -1;
                updateMaxHeight();
            });
        }
    }

    /**
     * updateMaxHeight() - Size the hanging tape to reach the bottom of the
     * window, exactly like the punched tape (see punchtape.js): max-height =
     * remaining viewport below the tape's top edge, divided by the CSS rig
     * scale so the VISUAL tape reaches the window bottom.
     */
    function updateMaxHeight() {
        if (!container || typeof window === 'undefined') return;
        var top = container.getBoundingClientRect().top;
        if (Math.abs(top - cachedTop) < 1) return;
        cachedTop = top;
        var maxH = window.innerHeight - top - 12;
        if (maxH < 40) maxH = 40;
        // Same rule as ttyScaleFor() in pdp11-app.js: the element's rendered
        // width (transforms applied) over its layout width (transform-free) is
        // the visual scale of the hanging tape, so the LOCAL max-height must be
        // divided by it to keep the VISUAL tape reaching the window bottom.
        var scale = 1;
        var rectW = container.getBoundingClientRect().width;
        if (rectW > 0 && container.offsetWidth > 0) {
            scale = rectW / container.offsetWidth;
            if (!isFinite(scale) || scale <= 0) scale = 1;
        }
        container.style.maxHeight = Math.floor(maxH / scale) + 'px';
    }

    function keepHeadVisible() {
        // The reader head is at the top of the tape: the view always rests
        // there so the operator sees the next row under the slot. Once the
        // tape is longer than the window the lower part runs out of view; no
        // scrollbar is drawn, the operator scrolls down with the wheel.
        if (container) container.scrollTop = 0;
    }

    function makeSpan(className) {
        var el = document.createElement('span');
        el.className = className;
        return el;
    }

    /**
     * makeRow(code) - One 8-track tape row (same layout as punchtape.js:
     * edge + Д1..Д3 + feed holes + Д4..Д8 + edge).
     */
    function makeRow(code) {
        var tracks = (window.paperTape && typeof window.paperTape.encodePunch === 'function')
            ? window.paperTape.encodePunch(code)
            : encodePunchFallback(code);
        var row = makeSpan('pt-row');
        row.appendChild(makeSpan('pt-cell'));
        for (var i = 0; i < 3; i++) {
            row.appendChild(makeSpan('pt-hole' + (tracks[i] ? ' on' : '')));
        }
        row.appendChild(makeSpan('pt-sprocket'));
        for (var j = 3; j < 8; j++) {
            row.appendChild(makeSpan('pt-hole' + (tracks[j] ? ' on' : '')));
        }
        row.appendChild(makeSpan('pt-cell'));
        return row;
    }

    // Local fallback for encodePunch (kept in sync with punchtape.js): the
    // reader only ever runs in the browser where punchtape.js is loaded, so
    // this path is defensive.
    function encodePunchFallback(code) {
        var v = (code & 0x7F) | 0;
        var tracks = [];
        for (var b = 0; b < 7; b++) tracks.push((v >> b) & 1);
        tracks.push(0); // parity track, left unpunched
        return tracks;
    }

    /**
     * hasTape() - True while a tape is loaded and bytes remain to be read.
     */
    function hasTape() {
        return !!tapeBytes && pos < tapeBytes.length;
    }

    // ---- Feeding --------------------------------------------------------

    function canFeedNow() {
        return !!window.ttyReaderCanFeed && hasTape();
    }

    /**
     * feedByte() - Send the next tape byte to the console DL11 and advance
     * the tape: the byte just read becomes the fresh row right under the head
     * and the already-read part spills DOWNWARDS, exactly like the punched
     * tape leaving the punch (see punchtape.js). When the last byte is read the
     * whole tape has come out of the slot and hangs outside it.
     */
    function feedByte() {
        if (!hasTape()) { tapeConsumed(); return; }
        var b = tapeBytes[pos] & 0x7F;
        pos++;
        lastFeed = Date.now();
        // Audible tape-advance ratchet chatter: every byte read from the
        // tape steps the reader's ratchet wheel one position. Synthesized in
        // pdp11-app.js (installTtyMechanicalSounds); absent in Node tests.
        if (typeof window !== 'undefined' &&
            typeof window.playReaderRatchet === 'function') {
            window.playReaderRatchet();
        }
        // CCU routing, exactly like the keyboard: LOCAL prints the tape on
        // paper only (tape -> paper copy, nothing reaches the machine);
        // LINE sends the byte to the machine, where the guest's echo prints
        // it — a local print here too would double every character on an
        // echoing guest (e.g. BASIC). The punch (when engaged) duplicates
        // the byte onto the output tape via the console print path in both
        // modes — the tape-to-tape copy programmers used to duplicate
        // tapes. OFF never reaches here: the CCU powers the reader down
        // (canFeedNow).
        if (window.ttyMode === 'local') {
            if (window.g60Console && typeof window.g60Console.writeChar === 'function') {
                window.g60Console.writeChar(b);
            }
        } else if (window.ttyMode === 'line') {
            // In-page feature: internal bridge first; legacy window surface
            // (?bridge=1-gated) as fallback for older callers.
            var bridge = window.__yapdpBridge;
            var q = bridge ? bridge.dlReceiveQueue : window.dlReceiveQueue;
            if (typeof q === 'function') q(0, [b]);
        }
        // The tape comes OUT of the reader slot as it is read (the same
        // mechanic as the punch tape): prepend the fresh row right under the
        // head, so the already-read part spills downwards and the tape grows
        // downwards instead of being pulled up into the slot.
        if (body) {
            var row = makeRow(b);
            if (body.firstChild) body.insertBefore(row, body.firstChild);
            else body.appendChild(row);
            updateMaxHeight();
            keepHeadVisible();
            // Same damped one-step swing as the punch tape (the reader drags
            // the paper out of the slot with its own ratchet). The motion model
            // lives in punchtape.js so both hanging tapes behave alike; it is a
            // no-op without the tape UI (Node) and under prefers-reduced-motion.
            if (window.paperTape && typeof window.paperTape.tapeKick === 'function') {
                window.paperTape.tapeKick(body, 1);
            }
        }
        if (!hasTape()) tapeConsumed();
    }

    /**
     * tapeConsumed() - The whole tape has been read: stop the motor and free
     * the reader for a new load. The tape has left the slot completely, so its
     * rows STAY on screen (hanging outside, the tail at the bottom); pulling
     * the tape out by hand (removeTape) or loading a fresh one clears them.
     */
    function tapeConsumed() {
        stopTimer();
        if (autoTimer) clearTimeout(autoTimer);
        autoTimer = null;
        autoDueAt = 0;
        pendingAuto = false;
        restoredAutoWaiting = false;
        tapeBytes = null;
        pos = 0;
    }

    function startTimer(firstDelay) {
        stopTimer();
        if (!hasTape() || readerEmulationPaused) return;
        // A self-re-scheduling timer so currentDelay() is re-read on every tick.
        // The first delay may be the remaining interval saved by host pause.
        (function tick(delay) {
            var wait = typeof delay === 'number' ? Math.max(0, delay) : currentDelay();
            timerDueAt = Date.now() + wait;
            timer = setTimeout(function () {
                timer = null;
                timerDueAt = 0;
                var mode = window.ttyReaderMode;
                var autoLocal = (mode === 'auto' && window.ttyMode === 'local');
                if ((mode === 'start' || autoLocal) && canFeedNow()) {
                    feedByte();
                } else if (!hasTape()) {
                    stopTimer();
                    return;
                }
                tick();
            }, wait);
        })(firstDelay);
    }

    function stopTimer() {
        if (timer !== null) clearTimeout(timer);
        timer = null;
        timerDueAt = 0;
    }

    function pauseReaderEmulation() {
        if (readerEmulationPaused) return;
        readerEmulationPaused = true;
        readerPausedAt = Date.now();
        if (timer !== null) {
            pausedStartRemaining = Math.max(0, timerDueAt - Date.now());
            stopTimer();
        }
        if (autoTimer !== null) {
            pausedAutoRemaining = Math.max(0, autoDueAt - Date.now());
            clearTimeout(autoTimer);
            autoTimer = null;
            autoDueAt = 0;
        } else if (pendingAuto && pausedAutoRemaining === null) {
            pausedAutoRemaining = 0;
        }
    }

    function resumeReaderEmulation() {
        if (!readerEmulationPaused) return;
        var pausedFor = Math.max(0, Date.now() - readerPausedAt);
        readerEmulationPaused = false;
        readerPausedAt = 0;
        if (lastFeed) lastFeed += pausedFor;
        var mode = window.ttyReaderMode;
        if ((mode === 'start' || (mode === 'auto' && window.ttyMode === 'local')) &&
            hasTape()) {
            var startDelay = pausedStartRemaining;
            pausedStartRemaining = null;
            pausedAutoRemaining = null;
            startTimer(startDelay);
            return;
        }
        if (mode === 'auto' && window.ttyMode !== 'local' &&
            pendingAuto && !restoredAutoWaiting) {
            var remaining = pausedAutoRemaining === null ? 0 : pausedAutoRemaining;
            pausedAutoRemaining = null;
            if (remaining <= 0) {
                // A due/immediate AUTO byte is released as soon as virtual
                // time resumes; do not turn a zero remainder into a full delay.
                pendingAuto = false;
                if (canFeedNow()) feedByte();
            } else {
                // Shift lastFeed so time spent host-paused does not consume the
                // remaining reader-motor pacing interval.
                lastFeed = Date.now() - Math.max(0, currentDelay() - remaining);
                autoFeed();
            }
        }
        pausedStartRemaining = null;
        pausedAutoRemaining = null;
    }

    /**
     * autoFeed() - AUTO-mode step: send one byte now unless the reader motor
     * needs to catch up (pacing), in which case the feed is scheduled. The
     * DL11 "input drained" signal drives the next byte (see onDrained).
     */
    function autoFeed() {
        pendingAuto = false;
        if (window.ttyReaderMode !== 'auto') return;
        if (readerEmulationPaused) {
            pendingAuto = true;
            if (pausedAutoRemaining === null) pausedAutoRemaining = 0;
            autoDueAt = Date.now();
            return;
        }
        if (!canFeedNow()) return;
        var wait = currentDelay() - (Date.now() - lastFeed);
        if (wait > 0) {
            pendingAuto = true;
            autoDueAt = Date.now() + wait;
            if (autoTimer) clearTimeout(autoTimer);
            autoTimer = setTimeout(function () {
                autoTimer = null;
                autoDueAt = 0;
                pendingAuto = false;
                autoFeed();
            }, wait);
        } else {
            feedByte();
        }
    }

    /**
     * onDrained() - Called by the DL11 whenever the console typeahead
     * empties (the receiver accepted the previous byte). In AUTO this is the
     * signal that the machine is ready for the next tape byte.
     */
    function onDrained() {
        if (window.ttyReaderMode !== 'auto') return;
        if (window.ttyMode === 'local') return; // LOCAL: timer-paced (no DL11)
        if (pendingAuto) return; // a paced feed is already scheduled
        autoFeed();
    }

    /**
     * setMode(mode) - React to the reader switch: START runs the motor,
     * AUTO sends one byte and then follows the drained signal, STOP/FREE
     * pause the reader.
     */
    function setMode(mode) {
        if (mode === 'start') {
            if (autoTimer) clearTimeout(autoTimer);
            autoTimer = null;
            autoDueAt = 0;
            pendingAuto = false;
            var firstStartDelay = restoredStartWaitMs;
            restoredStartWaitMs = null;
            pausedStartRemaining = readerEmulationPaused ? firstStartDelay : null;
            pausedAutoRemaining = null;
            restoredAutoWaiting = false;
            startTimer(firstStartDelay);
        } else if (mode === 'auto') {
            stopTimer();
            if (readerEmulationPaused) {
                if (window.ttyMode === 'local') {
                    restoredAutoWaiting = false;
                    pausedAutoRemaining = null;
                } else if (restoredAutoWaiting) {
                    restoredAutoWaiting = false;
                } else if (!pendingAuto) {
                    pendingAuto = true;
                    pausedAutoRemaining = 0;
                } else if (autoDueAt) {
                    pausedAutoRemaining = Math.max(0, autoDueAt - Date.now());
                }
                return;
            }
            if (window.ttyMode === 'local') {
                restoredAutoWaiting = false;
                var firstLocalDelay = restoredStartWaitMs;
                restoredStartWaitMs = null;
                pausedStartRemaining = readerEmulationPaused ? firstLocalDelay : null;
                startTimer(firstLocalDelay); // LOCAL: no DL11 handshake — printer-paced
            } else if (restoredAutoWaiting) {
                // The saved DL11 may still contain the previously fed byte.
                // Wait for its drain notification instead of feeding a duplicate.
                restoredAutoWaiting = false;
            } else if (pendingAuto && autoDueAt > Date.now()) {
                var remaining = autoDueAt - Date.now();
                if (autoTimer) clearTimeout(autoTimer);
                autoTimer = setTimeout(function () {
                    autoTimer = null;
                    autoDueAt = 0;
                    pendingAuto = false;
                    autoFeed();
                }, remaining);
            } else {
                autoFeed(); // one byte now, then one per drained signal
            }
        } else {
            stopTimer();
            if (autoTimer) clearTimeout(autoTimer);
            autoTimer = null;
            autoDueAt = 0;
            pendingAuto = false;
            pausedStartRemaining = null;
            pausedAutoRemaining = null;
            restoredAutoWaiting = false;
        }
    }

    /**
     * onTtyMode() - The operator flipped the CCU (LINE/OFF/LOCAL) while a
     * tape was loaded. AUTO re-paces itself: in LOCAL it runs on the motor
     * timer (the printer is the "consumer"), in LINE it waits for the DL11
     * drained signal again. START/STOP/FREE need no change — feedByte()
     * routes every byte by the live CCU state.
     */
    function onTtyMode() {
        if (window.ttyReaderMode !== 'auto') return;
        stopTimer();
        if (autoTimer) clearTimeout(autoTimer);
        autoTimer = null;
        autoDueAt = 0;
        pendingAuto = false;
        if (window.ttyMode === 'local') {
            restoredAutoWaiting = false;
            startTimer();
        } else {
            restoredAutoWaiting = false;
            autoFeed();
        }
    }

    // ---- Loading / removal ----------------------------------------------

    /**
     * loadBytes(bytes) - Insert a tape into the reader: the whole tape sits
     * INSIDE the machine (nothing hangs out of the slot yet) and, as bytes are
     * read, it comes out of the slot and spills downwards — the same way the
     * punched tape leaves the punch (see punchtape.js). Replaces any tape.
     * @param {Uint8Array} bytes
     */
    function loadBytes(bytes) {
        if (!bytes || !bytes.length) return;
        stopTimer();
        if (autoTimer) clearTimeout(autoTimer);
        autoTimer = null;
        autoDueAt = 0;
        pendingAuto = false;
        restoredAutoWaiting = false;
        tapeBytes = bytes;
        pos = 0;
        if (!body) init();
        if (!body) return;
        // Nothing has come out of the slot yet: the tape is inside the reader.
        body.innerHTML = '';
        updateMaxHeight();
        keepHeadVisible();
    }

    /**
     * removeTape() - STOP/FREE operator action: pull the tape out of the
     * reader. Returns true if a tape was actually loaded.
     */
    function removeTape() {
        stopTimer();
        if (autoTimer) clearTimeout(autoTimer);
        autoTimer = null;
        autoDueAt = 0;
        pendingAuto = false;
        restoredAutoWaiting = false;
        var had = !!tapeBytes;
        tapeBytes = null;
        pos = 0;
        if (body) body.innerHTML = '';
        return had;
    }

    // ---- Machine-state snapshot (L2, like the punched tape) -------------

    function snapshot() {
        if (!tapeBytes) return null;
        return {
            bytes: Array.prototype.slice.call(tapeBytes),
            pos: pos,
            mode: window.ttyReaderMode || 'stop',
            startWaitMs: (window.ttyReaderMode === 'start' ||
                (window.ttyReaderMode === 'auto' && window.ttyMode === 'local'))
                ? (readerEmulationPaused && pausedStartRemaining !== null
                    ? pausedStartRemaining
                    : (timer !== null ? Math.max(0, timerDueAt - Date.now()) : 0))
                : 0,
            xoffPaused: typeof window.getTtyReaderXoffPaused === 'function'
                ? window.getTtyReaderXoffPaused() : false,
            pendingAuto: pendingAuto,
            autoWaitMs: pendingAuto
                ? (readerEmulationPaused && pausedAutoRemaining !== null
                    ? pausedAutoRemaining : Math.max(0, autoDueAt - Date.now()))
                : 0,
            elapsedSinceLastFeed: lastFeed
                ? Math.max(0, (readerEmulationPaused ? readerPausedAt : Date.now()) - lastFeed)
                : null
        };
    }

    function restore(snap) {
        if (!snap || !snap.bytes || !snap.bytes.length) {
            removeTape();
            if (typeof window.setReaderMode === 'function') window.setReaderMode('stop');
            return;
        }
        loadBytes(new Uint8Array(snap.bytes));
        var read = Math.max(0, Math.min(snap.pos || 0, tapeBytes.length));
        pos = read;
        // Restore logical motor/handshake state, not browser timer handles.
        var mode = (snap.mode === 'start' || snap.mode === 'auto' ||
            snap.mode === 'free' || snap.mode === 'stop') ? snap.mode : 'stop';
        // Restore the CCU's DC3/X-OFF latch before setReaderMode() recomputes
        // ttyReaderCanFeed. Legacy snapshots have no latch and default clear.
        if (typeof window.setTtyReaderXoffPaused === 'function') {
            window.setTtyReaderXoffPaused(snap.xoffPaused === true);
        }
        lastFeed = typeof snap.elapsedSinceLastFeed === 'number'
            ? Date.now() - Math.max(0, snap.elapsedSinceLastFeed) : 0;
        pendingAuto = snap.pendingAuto === true;
        restoredStartWaitMs = typeof snap.startWaitMs === 'number'
            ? Math.max(0, snap.startWaitMs) : null;
        autoDueAt = pendingAuto
            ? Date.now() + Math.max(0, Number(snap.autoWaitMs) || 0) : 0;
        restoredAutoWaiting = mode === 'auto' && window.ttyMode !== 'local' &&
            !pendingAuto;
        if (body) {
            // Re-play the rows that had already come out of the slot, in the
            // order they were read: each fresh row is prepended, so the byte
            // read first ends up furthest down (the tail).
            for (var i = 0; i < read; i++) {
                var row = makeRow(tapeBytes[i] & 0x7F);
                if (body.firstChild) body.insertBefore(row, body.firstChild);
                else body.appendChild(row);
            }
            keepHeadVisible();
        }
        // setReaderMode updates the switch UI and calls setMode(), which
        // re-arms START/AUTO with fresh timers. Legacy snapshots default STOP.
        if (typeof window.setReaderMode === 'function') {
            window.setReaderMode(mode);
        } else {
            window.ttyReaderMode = mode;
            setMode(mode);
        }
    }

    // refreshHeight() - Re-measure the tape window after the teletype rig is
    // CSS-scaled (installTeletypeScaling in pdp11-app.js calls it).
    function refreshHeight() {
        cachedTop = -1;
        updateMaxHeight();
    }

    if (window.EmulationControl && typeof window.EmulationControl.register === 'function') {
        window.EmulationControl.register("tape-reader", {
            pause: pauseReaderEmulation,
            resume: resumeReaderEmulation,
            "resume-if-needed": resumeReaderEmulation
        });
    }

    window.tapeReader = {
        bytesFromFile: bytesFromFile,
        init: init,
        loadBytes: loadBytes,
        setMode: setMode,
        onTtyMode: onTtyMode,
        kick: autoFeed,
        removeTape: removeTape,
        hasTape: hasTape,
        snapshot: snapshot,
        restore: restore,
        refreshHeight: refreshHeight
    };
    // The DL11 console input path calls this when its typeahead drains.
    window.onConsoleInputDrained = onDrained;
})();
