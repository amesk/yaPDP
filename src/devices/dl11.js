/*
 * devices/dl11.js — console/user-terminal DL11 as a core Device (no DOM).
 *
 * Refactor stage 2, first device: the register/queue/interrupt logic of
 * the DL11 closure in iopage.js is moved onto the headless base classes
 * 1:1, with every environment touch routed through seams:
 *
 *   - output channel:  config.onOutput(ch)  — browser: g60ConsoleWrite /
 *                       vt52Write; headless: output collector.
 *   - output hook:     installOutputHook(fn) — the __consoleOutputHook
 *                       analogue (chaining + fire-and-forget per the
 *                       machine bridge contract).
 *   - drained signal:  config.onDrained() — the onConsoleInputDrained
 *                       analogue (ASR tape AUTO mode).
 *   - flush hook:      config.onFlush() — runaway-output flush on ^C /
 *                       BREAK (browser: flushG60Console; headless: no-op).
 *   - interrupts:      machine.host CPU (interruptRequested / runState),
 *                       taken via poll() like every iopage device.
 *   - timers:          machine.io.setTimer/clearTimer.
 *
 * The browser iopage.js DL11 stays in place for now; this class is the
 * headless twin, unit-tested here and wired into the browser build once
 * the disk devices have moved over (regression net: e2e-teletype*).
 *
 * UMD-ish: exports to window.yapdpCore in the browser, module.exports in
 * Node (used by tests).
 */
(function (global) {
    "use strict";

    const { Device } = (typeof module !== "undefined" && module.exports)
        ? require("../core/device.js")
        : (global.yapdpCore || {});

    // --- DL11 Interrupts ---
    const DL_PRIORITY = 4 << 5; // Interrupt priority
    const DL_IMASK_RECEIVE = 1; // Interrupt mask for receive
    const DL_IMASK_TRANSMIT = 2; // Interrupt mask for transmit

    // --- RCSR (Receive Control/Status) bits ---
    const DL_RCSR_DONE = 0x80;  // Receive done
    const DL_RCSR_IE = 0x40;    // Receive interrupt enable
    // Emulated break-detected bit (see iopage.js — keeps DONE at bit 7 of
    // the low byte for byte-oriented guest drivers; break occupies 0x20).
    const DL_RCSR_BREAK = 0x20;

    // --- XCSR (Transmit Control/Status) bits ---
    const DL_XCSR_DONE = 0x80;  // Transmit done
    const DL_XCSR_IE = 0x40;    // Transmit interrupt enable

    // --- Line speed ---
    // The emulated DL11 runs at 9600 baud with 10 bits per character
    // (1 start + 8 data + 1 stop): one character occupies 10 / 9600 s
    // ≈ 1.04 ms of line time. Kept in step with the legacy twin in
    // src/iopage.js (same DL_BAUD / DL_CHAR_TIME_MS values).
    const DL_BAUD = 9600;
    const DL_CHAR_TIME_MS = (10 / DL_BAUD) * 1000;

    // Time between input characters (important for paste): the receiver
    // cannot accept a byte faster than the line can deliver one.
    const DL_INPUT_DELAY = DL_CHAR_TIME_MS;

    /**
     * insertData — merge a byte/word write into an existing word
     * (1:1 copy of the iopage.js helper; kept local so the device is
     * self-contained).
     */
    function insertData(currentWord, physicalAddress, data, byteFlag) {
        if (data < 0) return currentWord; // read
        if (byteFlag) {
            if (physicalAddress & 1) {
                return (currentWord & 0xFF) | ((data & 0xFF) << 8);
            }
            return (currentWord & 0xFF00) | (data & 0xFF);
        }
        return data & 0xFFFF;
    }

    class ConsoleDL11 extends Device {
        /**
         * @param {Machine} machine  owning machine (provides bus, io, host)
         * @param {string} id        device id ("console", "tty1", ...)
         * @param {object} config    { unit, vector, onOutput, onDrained,
         *                            onFlush, regions }
         */
        constructor(machine, id, config = {}) {
            super(machine, id, config);
            this.unit = config.unit || 0;
            this.vector = config.vector || 0o60;
            this.onOutput = typeof config.onOutput === "function" ? config.onOutput : null;
            this.onDrained = typeof config.onDrained === "function" ? config.onDrained : null;
            this.onFlush = typeof config.onFlush === "function" ? config.onFlush : null;
            this._outputHook = null;

            // Pacing timers: the input feed's inter-character delay and the
            // transmitter's character time. Handles are kept so reset() can
            // cancel them and pause can freeze the remaining time.
            this._timer = null;       // input feed handle
            this._timerFn = null;     // pending feed continuation
            this._timerLeft = 0;      // feed ms left when frozen
            this._timerDue = 0;       // feed deadline
            this._inputDeadlineId = null; // feed entry in the shared queue
            this._xmitTimer = null;   // transmit completion handle
            this._xmitLeft = 0;       // transmit ms left when frozen
            this._xmitDue = 0;        // transmit deadline
            this._xmitDeadlineId = null;  // transmit entry in the shared queue
            this.xmitPending = false;
            this.emulationPaused = !!(global.EmulationControl &&
                global.EmulationControl.isPaused());

            // --- DL11 state ---
            this.rcsr = 0;
            this.rbuf = 0;
            this.xcsr = DL_XCSR_DONE; // ready to transmit
            this.xbuf = 0;
            // Transmitter holding register: a write that arrives while the
            // shift register is still busy replaces the waiting character
            // instead of retriggering the line. Never serialised (see
            // snapshot/restore): a saved state carries the character that was
            // on the line, not the one that overwrote it.
            this._xbufNext = null;
            this.xdelay = 0;
            this.iMask = 0;
            this.typeAhead = [];
            this.receiverBusy = false;
            this.pasteCR = true;

            this.reset();

            // Freeze line pacing while the host has emulation paused: a
            // character must not finish travelling behind the operator's
            // back while the guest CPU is stopped (same pattern as Kw11).
            if (global.EmulationControl && global.EmulationControl.register) {
                global.EmulationControl.register("dl11:" + id, {
                    pause: () => {
                        this.emulationPaused = true;
                        this._pauseTimers();
                    },
                    resume: () => {
                        this.emulationPaused = false;
                        this._resumeTimers();
                    },
                });
            }
        }

        // ------------------------------------------------------------------
        // Timer helpers (host IO seam)
        // ------------------------------------------------------------------
        _now() {
            const io = this.machine ? this.machine.io : null;
            return (io && typeof io.now === "function") ? io.now() : Date.now();
        }

        _scheduleTimer(fn, ms) {
            const io = this.machine ? this.machine.io : null;
            if (io && typeof io.setTimer === "function") return io.setTimer(fn, ms);
            return setTimeout(fn, ms);
        }

        _cancelTimer(handle) {
            if (handle === null) return;
            const io = this.machine ? this.machine.io : null;
            if (io && typeof io.clearTimer === "function") {
                io.clearTimer(handle);
            } else {
                clearTimeout(handle);
            }
        }

        /**
         * _deadlines() — the shared device-deadline queue, when the IO seam
         * exposes one. Devices on the browser/headless machine get it through
         * machine.io.deadlines; a bare unit-test machine does not, and then
         * the host timer fallback below keeps the device testable.
         */
        _deadlines() {
            const io = this.machine ? this.machine.io : null;
            return (io && io.deadlines &&
                typeof io.deadlines.set === "function") ? io.deadlines : null;
        }

        /** _cancelInputTimer() — drop the feed's host timer and queue entry. */
        _cancelInputTimer() {
            if (this._timer !== null) {
                this._cancelTimer(this._timer);
                this._timer = null;
            }
            if (this._inputDeadlineId !== null) {
                const q = this._deadlines();
                if (q) q.clear(this._inputDeadlineId);
                this._inputDeadlineId = null;
            }
        }

        /** _cancelTransmitTimer() — drop the transmit host timer and queue entry. */
        _cancelTransmitTimer() {
            if (this._xmitTimer !== null) {
                this._cancelTimer(this._xmitTimer);
                this._xmitTimer = null;
            }
            if (this._xmitDeadlineId !== null) {
                const q = this._deadlines();
                if (q) q.clear(this._xmitDeadlineId);
                this._xmitDeadlineId = null;
            }
        }

        // ------------------------------------------------------------------
        // reset() — power-on / bus reset state
        // ------------------------------------------------------------------
        reset() {
            // Cancel a feed already in flight, and clear the flag it set.
            //
            // _pump() sets receiverBusy and schedules a timer to clear it; a
            // reset that only emptied typeAhead left the flag standing with an
            // empty queue, and every later _pump() returned on its first line —
            // the console went deaf until the page was reloaded. Reported as
            // "reboot, then boot rk0, and everything hangs": the operator types
            // the command while the previous feed's timer is still running, so
            // the reset lands exactly in that window.
            this._cancelInputTimer();
            this._timerFn = null;
            this._timerLeft = 0;
            this._timerDue = 0;
            // A character still on the line at reset is lost: its completion
            // timer (host timer or queue deadline) goes with it and the
            // transmitter is ready again.
            this._cancelTransmitTimer();
            this.xmitPending = false;
            this._xmitLeft = 0;
            this._xmitDue = 0;
            this.receiverBusy = false;
            this.rcsr = 0;
            this.rbuf = 0;
            this.xcsr = DL_XCSR_DONE;
            this.xbuf = 0;
            this._xbufNext = null;
            this.xdelay = 0;
            this.typeAhead = [];
            this.iMask = 0;
        }

        // ------------------------------------------------------------------
        // Input path (operator → guest)
        // ------------------------------------------------------------------

        /** receive(bytes) — queue console input bytes (7-bit clean). */
        receive(bytes) {
            const flush = this.onFlush;
            for (const b of bytes) {
                const ch = b & 0x7F;
                this.typeAhead.push(ch);
                // ^C (ETX) on the console is the operator's interrupt key:
                // flush any runaway output backlog so it is immediately
                // visible (see flushG60Console in pdp11-app.js).
                if (this.unit === 0 && ch === 3 && flush) {
                    try { flush(); } catch (e) { /* ignore */ }
                }
            }
            this._pump();
        }

        /** breakSignal() — operator BREAK (console only). */
        breakSignal() {
            this.rcsr |= DL_RCSR_BREAK;
            if (this.rcsr & DL_RCSR_IE) {
                this.iMask |= DL_IMASK_RECEIVE;
                this._requestInterrupt();
            }
            if (this.onFlush) {
                try { this.onFlush(); } catch (e) { /* ignore */ }
            }
            // Clear the break flag after the ~150 ms loop-open duration.
            const io = this.machine ? this.machine.io : null;
            if (io && typeof io.setTimer === "function") {
                io.setTimer(() => { this.rcsr &= ~DL_RCSR_BREAK; }, 150);
            } else {
                setTimeout(() => { this.rcsr &= ~DL_RCSR_BREAK; }, 150);
            }
        }

        /** installOutputHook(fn) — the __consoleOutputHook analogue. */
        installOutputHook(fn) {
            const prev = this._outputHook;
            this._outputHook = function (ch) {
                if (prev) { try { prev(ch); } catch (e) { /* chain */ } }
                try { fn(ch); } catch (e) { /* fire-and-forget */ }
            };
            return this._outputHook;
        }

        clearOutputHook() {
            this._outputHook = null;
        }

        // ------------------------------------------------------------------
        // Typeahead pump (one byte per DL11 timing window)
        // ------------------------------------------------------------------
        _acceptChar(ch) {
            if (this.rcsr & DL_RCSR_DONE) return false; // receiver busy
            this.rbuf = ch;
            this.rcsr |= DL_RCSR_DONE;
            if (this.rcsr & DL_RCSR_IE) {
                this.iMask |= DL_IMASK_RECEIVE;
                this._requestInterrupt();
            }
            return true;
        }

        /**
         * _holdForInterrupt() — true while the guest is still inside a device
         * interrupt handler (CPU.interruptDepth > 0: one level per live
         * hardware interrupt frame, raised by trap() and released by RTI/RTT).
         *
         * The emulated CPU needs far longer for its console ISR than the real
         * 1.04 ms character time. A character delivered in that window is read
         * by a nested handler before the outer one has committed the previous
         * one, and RT-11's shared console handler then puts the two characters
         * into its buffer swapped (observed: T.IMG -> TI.MG). The byte waits
         * until the handler returns, however long that takes.
         *
         * Before trusting the counter, let the CPU release the levels of
         * hardware frames the guest walked away from (the boot ROM starts the
         * loaded bootstrap through a PIR interrupt and never returns to it):
         * those frames can never RTI, so holding on them wedged the feed for
         * the rest of the session (Unix V5 / 2.11BSD after `boot rk0`). A live
         * handler's level is untouched.
         */
        _holdForInterrupt() {
            const machine = this.machine;
            const cpu = machine && machine.host ? machine.host.cpu : null;
            if (!cpu) return false;
            // The CPU answers per interrupt vector: a frame of ANOTHER device
            // (or of a stack the guest has walked away from) owns no hold for
            // this one. A CPU without the frame book answers by depth alone.
            if (typeof cpu.hasInterruptHold === "function") {
                return cpu.hasInterruptHold(this.vector);
            }
            if (typeof cpu.reconcileInterruptFrames === "function") {
                cpu.reconcileInterruptFrames();
            }
            return cpu.interruptDepth > 0;
        }

        _pump() {
            if (this.receiverBusy || this.typeAhead.length === 0) return;

            if (!this._holdForInterrupt() && this._acceptChar(this.typeAhead[0])) {
                this.typeAhead.shift();
                // Drained signal (ASR tape reader AUTO mode listens for it).
                if (this.unit === 0 && this.typeAhead.length === 0 &&
                    this.onDrained) {
                    try { this.onDrained(); } catch (e) { /* ignore */ }
                }
            }

            this.receiverBusy = true;
            // The handle and the continuation are kept so reset() can cancel
            // a feed in flight and pause can freeze it; a local variable was
            // lost the moment reset() cleared typeAhead.
            this._timerFn = () => this._finishPump();
            this._timerLeft = DL_INPUT_DELAY;
            if (!this.emulationPaused) this._armInput(DL_INPUT_DELAY);
            else this._timerDue = this._now() + DL_INPUT_DELAY;
        }

        /**
         * _armInput(ms) — schedule the feed continuation on the shared
         * deadline queue when the IO seam exposes one, else fall back to the
         * host timer. Delivery from the CPU loop keeps the feed independent
         * of the host event loop; the fallback keeps a device driven without
         * a CPU loop (module tests) alive.
         */
        _armInput(ms) {
            const left = Math.max(0, ms);
            this._timerDue = this._now() + left;
            const q = this._deadlines();
            if (q) {
                if (this._inputDeadlineId !== null) q.clear(this._inputDeadlineId);
                if (this._timer !== null) this._cancelTimer(this._timer);
                this._timer = null;
                this._inputDeadlineId = q.set(() => this._finishPump(), this._timerDue);
            } else {
                this._timer = this._scheduleTimer(this._timerFn, left);
            }
        }

        /** _finishPump() — the receiver's character time elapsed. */
        _finishPump() {
            this._inputDeadlineId = null; // the queue detached the entry already
            this._timer = null;
            this._timerFn = null;
            this.receiverBusy = false;
            this._pump();
        }

        // ------------------------------------------------------------------
        // Host pause/resume: freeze line pacing, then continue it
        // ------------------------------------------------------------------
        _pauseTimers() {
            // A feed or a transmission in flight keeps its remaining line
            // time; both the host timer and the queue entry are dropped so
            // no deadline can mature behind the operator's back.
            if (this._timer !== null || this._inputDeadlineId !== null) {
                this._timerLeft = Math.max(0, this._timerDue - this._now());
            }
            this._cancelInputTimer();
            if (this._xmitTimer !== null || this._xmitDeadlineId !== null) {
                this._xmitLeft = Math.max(0, this._xmitDue - this._now());
            }
            this._cancelTransmitTimer();
        }

        _resumeTimers() {
            if (this.receiverBusy && this._timer === null &&
                this._inputDeadlineId === null && this._timerFn) {
                this._armInput(Math.max(0, this._timerLeft));
            }
            this._armTransmit();
        }

        // ------------------------------------------------------------------
        // Transmitter pacing (9600 baud, 10 bit times per character)
        // ------------------------------------------------------------------
        _startTransmit() {
            this.xcsr &= ~DL_XCSR_DONE;
            this.xmitPending = true;
            this._xmitLeft = DL_CHAR_TIME_MS;
            this._cancelTransmitTimer();
            this._armTransmit();
        }

        _armTransmit() {
            if (this._xmitTimer !== null || this._xmitDeadlineId !== null) return;
            if (this.emulationPaused || !this.xmitPending) return;
            const left = Math.max(0, this._xmitLeft);
            this._xmitDue = this._now() + left;
            const q = this._deadlines();
            if (q) {
                // Primary completion path: the CPU loop drains the queue.
                this._xmitDeadlineId = q.set(
                    () => this._finishTransmit(), this._xmitDue);
            } else {
                this._xmitTimer = this._scheduleTimer(
                    () => this._finishTransmit(), left);
            }
        }

        /**
         * _syncTransmit() — reveal DONE as soon as the character time has
         * elapsed. The shared deadline queue is the primary completion path
         * (the CPU drains it every instruction), but a polling guest reads
         * XCSR between drains too: the deadline is wall-clock based, so the
         * read path sees the same moment. This is not the old read-count
         * countdown.
         */
        _syncTransmit() {
            if (this.emulationPaused || !this.xmitPending) return;
            if (this._now() >= this._xmitDue) this._finishTransmit();
        }

        _finishTransmit() {
            const deadlineId = this._xmitDeadlineId;
            this._xmitDeadlineId = null;
            if (deadlineId !== null) {
                // A CSR read (_syncTransmit) can beat the queue here; drop
                // the still-armed entry so a stale deadline cannot finish a
                // later character early. A queue delivery has already
                // detached the entry, so clear() is a harmless false.
                const q = this._deadlines();
                if (q) q.clear(deadlineId);
            }
            if (this._xmitTimer !== null) {
                this._cancelTimer(this._xmitTimer);
                this._xmitTimer = null;
            }
            // Idempotent: the queue deadline, a host fallback timer and a
            // CSR read (_syncTransmit) can all reach here. Only the first
            // call raises the transmit interrupt.
            if (!this.xmitPending && (this.xcsr & DL_XCSR_DONE)) return;
            this.xmitPending = false;
            this._xmitLeft = 0;
            // A write that arrived while this character was on the line sits
            // in the holding register: the transmitter immediately starts it
            // and DONE stays clear, so the guest (and its TX interrupt) sees
            // one continuous stream and not a line that went idle in between.
            if (this._xbufNext !== null) {
                this.xbuf = this._xbufNext;
                this._xbufNext = null;
                if (this.xbuf >= 7 && this.xbuf < 127) {
                    this._emit(this.xbuf);
                }
                this._startTransmit();
                return;
            }
            this.xcsr |= DL_XCSR_DONE;
            if (this.xcsr & DL_XCSR_IE) {
                this.iMask |= DL_IMASK_TRANSMIT;
                this._requestInterrupt();
            }
        }

        // ------------------------------------------------------------------
        // Output path (guest → operator)
        // ------------------------------------------------------------------
        _emit(ch) {
            if (this.onOutput) {
                try { this.onOutput(ch); } catch (e) { /* ignore */ }
            }
            if (this._outputHook) {
                try { this._outputHook(ch); } catch (e) { /* ignore */ }
            }
        }

        // ------------------------------------------------------------------
        // Bus interface
        // ------------------------------------------------------------------
        access(physicalAddress, data, byteFlag) {
            let result;
            switch (physicalAddress & 0o6) {
                case 0o0: { // RCSR
                    result = insertData(this.rcsr, physicalAddress, data, byteFlag);
                    if (result >= 0 && data >= 0) {
                        if ((result ^ this.rcsr) & DL_RCSR_IE) {
                            if (result & DL_RCSR_IE) {
                                this.rcsr |= DL_RCSR_IE;
                                if (this.rcsr & DL_RCSR_DONE) {
                                    this.iMask |= DL_IMASK_RECEIVE;
                                    this._requestInterrupt();
                                }
                            } else {
                                this.rcsr &= ~DL_RCSR_IE;
                                this.iMask &= ~DL_IMASK_RECEIVE;
                            }
                        }
                    }
                    break;
                }
                case 0o2: { // RBUF
                    result = insertData(this.rbuf, physicalAddress, data, byteFlag);
                    if (result >= 0) {
                        this.rcsr &= ~DL_RCSR_DONE;
                        // The receiver is free again: the guest has taken the
                        // byte. If a feed is standing by, let it through now.
                        //
                        // _pump() paces itself with a timer, and a timer can
                        // fire in the window between placing a byte and the
                        // guest reading it — _acceptChar() then refuses, the
                        // feed keeps receiverBusy set, and with no further
                        // event the queue stands still forever. Observed as
                        // "reboot, then boot rk0, and the console is deaf":
                        // four bytes queued, receiverBusy true, timer running,
                        // nothing moving until the page was reloaded. Reading
                        // RBUF is the event that frees the receiver, so it is
                        // the event that resumes the feed. The timer stays as
                        // it is, and with it the pacing, onDrained and the tape
                        // reader's AUTO mode.
                        if (this.receiverBusy) this._pump();
                    }
                    break;
                }
                case 0o4: { // XCSR
                    this._syncTransmit();
                    result = insertData(this.xcsr, physicalAddress, data, byteFlag);
                    if (result >= 0) {
                        if (data >= 0) { // write
                            if ((result ^ this.xcsr) & DL_XCSR_IE) {
                                if (result & DL_XCSR_IE) {
                                    if (this.xcsr & DL_XCSR_DONE) {
                                        this.xcsr = DL_XCSR_IE | DL_XCSR_DONE;
                                        this.iMask |= DL_IMASK_TRANSMIT;
                                        this._requestInterrupt();
                                    } else {
                                        // Interrupts enabled while a character
                                        // is still on the line: fire when the
                                        // transmitter finishes, not at once.
                                        this.xcsr = DL_XCSR_IE;
                                        this._armTransmit();
                                    }
                                } else {
                                    this.xcsr = DL_XCSR_DONE;
                                    this.iMask &= ~DL_IMASK_TRANSMIT;
                                }
                            }
                        }
                        // A read has no side effect: DONE comes from the
                        // transmitter timer, not from counting CSR reads.
                    }
                    break;
                }
                case 0o6: { // XBUF
                    result = insertData(this.xbuf, physicalAddress, data, byteFlag);
                    if (data >= 0 && result >= 0) {
                        const ch = result & 0x7f;
                        if (this.xcsr & DL_XCSR_DONE) {
                            this.xbuf = ch;
                            // Route everything from BEL (0x07) up to DEL (exclusive).
                            if (this.xbuf >= 7 && this.xbuf < 127) {
                                this._emit(this.xbuf);
                            }
                            // The transmitter is busy for one character time;
                            // DONE (and the interrupt with IE) follows the line.
                            this._startTransmit();
                        } else {
                            // The shift register is still busy: load the
                            // holding register instead. The line deadline is
                            // NOT restarted and nothing is emitted yet, so the
                            // last write before the shift register frees up
                            // wins and the guest cannot stretch a character
                            // time by writing again.
                            this._xbufNext = ch;
                        }
                    }
                    break;
                }
            }
            return result;
        }

        poll(takeInterrupt) {
            // Called from the bus on every WAIT and interrupt arbitration:
            // a completed transmission must be visible here too, not only at
            // the next host-timer yield (see _syncTransmit).
            this._syncTransmit();
            if (takeInterrupt) {
                if (this.iMask & DL_IMASK_RECEIVE) {
                    this.iMask &= ~DL_IMASK_RECEIVE;
                    return this.vector;
                } else if (this.iMask & DL_IMASK_TRANSMIT) {
                    this.iMask &= ~DL_IMASK_TRANSMIT;
                    return this.vector + 4;
                } else {
                    this.iMask = 0;
                    return this.vector + 4;
                }
            } else {
                return DL_PRIORITY | (this.iMask ? 1 : 0);
            }
        }

        // ------------------------------------------------------------------
        // L2 persistence
        // ------------------------------------------------------------------
        snapshot() {
            return {
                rcsr: this.rcsr,
                rbuf: this.rbuf,
                xcsr: this.xcsr,
                xbuf: this.xbuf,
                // xdelay is retired but still written: older states carry it.
                xdelay: this.xdelay,
                xmitPending: this.xmitPending,
                iMask: this.iMask,
                typeAhead: this.typeAhead.slice(),
                receiverBusy: this.receiverBusy,
                pasteCR: this.pasteCR,
            };
        }

        restore(state) {
            if (!state) return;
            if (typeof state.rcsr === "number") this.rcsr = state.rcsr;
            if (typeof state.rbuf === "number") this.rbuf = state.rbuf;
            if (typeof state.xcsr === "number") this.xcsr = state.xcsr;
            if (typeof state.xbuf === "number") this.xbuf = state.xbuf;
            if (typeof state.xdelay === "number") this.xdelay = state.xdelay;
            if (typeof state.xmitPending === "boolean") this.xmitPending = state.xmitPending;
            if (typeof state.iMask === "number") this.iMask = state.iMask;
            if (Array.isArray(state.typeAhead)) this.typeAhead = state.typeAhead.slice();
            if (typeof state.receiverBusy === "boolean") this.receiverBusy = state.receiverBusy;
            if (typeof state.pasteCR === "boolean") this.pasteCR = state.pasteCR;

            // A saved state can hold a character that was still on the line:
            // its host timer did not survive the snapshot. Re-arm the
            // completion from the current clock (a full character time is
            // close enough) so DONE cannot stay clear forever after a restore.
            this._cancelTransmitTimer();
            if (!(this.xcsr & DL_XCSR_DONE)) {
                this.xmitPending = true;
                this._xmitLeft = DL_CHAR_TIME_MS;
                this._armTransmit();
            } else {
                this.xmitPending = false;
            }

            // Likewise a feed that was in flight has no surviving timer:
            // re-arm it so a queued byte cannot stay stuck behind a receiver
            // that nothing resumes.
            if (this.receiverBusy && this.typeAhead.length > 0) {
                this._cancelInputTimer();
                this._timerFn = () => this._finishPump();
                this._timerLeft = DL_INPUT_DELAY;
                if (!this.emulationPaused) this._armInput(DL_INPUT_DELAY);
                else this._timerDue = this._now() + DL_INPUT_DELAY;
            } else if (this.receiverBusy) {
                this.receiverBusy = false;
                this._cancelInputTimer();
            }
        }

        // ------------------------------------------------------------------
        // Interrupt request glue (host CPU)
        // ------------------------------------------------------------------
        _requestInterrupt() {
            const cpu = this.machine && this.machine.host
                ? this.machine.host.cpu : null;
            if (cpu) {
                cpu.interruptRequested = 1;
                if (cpu.runState === 2) cpu.runState = 0; // STATE_WAIT(2) → STATE_RUN
            }
        }
    }

    const api = { ConsoleDL11 };
    if (typeof module !== "undefined" && module.exports) module.exports = api;
    if (typeof window !== "undefined") {
        window.yapdpCore = window.yapdpCore || {};
        window.yapdpCore.ConsoleDL11 = ConsoleDL11;
    }
})(typeof window !== "undefined" ? window : globalThis);
