#!/usr/bin/env node
/**
 * VT11 vector-graphics display modular tests.
 *
 * Loads the real production module (src/vt11.js) in an isolated VM context
 * (same pattern as tests/dl11-recv.test.js) and verifies the register-level
 * behaviour and the CONFIG gating introduced for the "Display" page:
 *   - the VT11 block is registered at 17772000 ONLY when Config.vt11 is on;
 *   - DSR reads 0x8000 (stopped) after power-on and after reset();
 *   - reading DPC returns the current display program counter;
 *   - writing DPC initialises the renderer and starts the processor
 *     (the DSR stop bit is cleared) and stores the even word address;
 *   - poll() reports IPL 4 and the 0320/0324 vectors;
 *   - reset() restores the stopped state and clears DPC;
 *   - the view transform is applied to the drawing context (BG) only, not the
 *     compositing context (FG) — guards against a double transform that would
 *     desync the light pen from the mouse.
 *
 * The helper globals the device relies on (insertData, requestInterrupt) are
 * extracted verbatim from src/browser-machine.js — the core stack's provider
 * of those globals — so the test never drifts from the production code.
 * DOM/timers are stubbed — the renderer only touches them when a DPC write
 * starts the processor loop, which never actually runs here.
 *
 * Run with:  node tests/vt11.test.js
 * Exit code 0 = all tests passed, non-zero = failure.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const VT11_SOURCE = path.join(__dirname, "..", "src", "vt11.js");
const MACHINE_SOURCE = path.join(__dirname, "..", "src", "browser-machine.js");

// VT11 register block base (17772000).
const VT11_BASE = 0o17772000;
const DPC = 0o17772000; // Display Program Counter
const DSR = 0o17772002; // Display Status Register

// ------------------------------------------------------------------
// Minimal brace-balancing extractor for a single top-level function
// (same implementation as tests/dl11-recv.test.js).
// ------------------------------------------------------------------
function extractBlock(src, startMarker, tail) {
    const start = src.indexOf(startMarker);
    if (start === -1) {
        throw new Error("marker not found: " + startMarker);
    }
    const braceOpen = src.indexOf("{", start);
    if (braceOpen === -1) {
        throw new Error("no opening brace for: " + startMarker);
    }
    let depth = 0;
    for (let i = braceOpen; i < src.length; i++) {
        const c = src[i];
        if (c === "{") depth++;
        else if (c === "}") {
            depth--;
            if (depth === 0) {
                if (tail) {
                    const rest = src.slice(i + 1, i + 1 + tail.length);
                    if (rest !== tail) {
                        throw new Error("expected tail '" + tail + "' after " + startMarker);
                    }
                    return src.slice(start, i + 1 + tail.length);
                }
                return src.slice(start, i + 1);
            }
        }
    }
    throw new Error("unbalanced braces for: " + startMarker);
}

// Stub DOM element used by the VT11 renderer (canvas / stats panel / label).
// When trackContexts is given, every getContext() result is recorded so tests
// can assert which context receives the renderer's view transform.
function makeEl(trackContexts) {
    return {
        style: {},
        checked: false,
        textContent: "",
        children: [],
        addEventListener: function () {},
        appendChild: function (child) {
            this.children.push(child);
            return child;
        },
        getContext: function () {
            // Transform-tracking stub: the renderer assigns stroke/fill/font
            // props on BG and calls translate/scale when the transform is on.
            const ctx = {
                translateCalls: 0,
                scaleCalls: 0,
                translate: function (x, y) {
                    this.translateCalls++;
                    this.translateX = x;
                    this.translateY = y;
                },
                scale: function (x, y) {
                    this.scaleCalls++;
                    this.scaleX = x;
                    this.scaleY = y;
                },
            };
            if (trackContexts) trackContexts.push(ctx);
            return ctx;
        },
        width: 0,
        height: 0,
    };
}

// Fresh sandbox with a stubbed iopage that captures registrations.
// opts.vt11 controls the Config flag that gates device registration.
function makePauseControl(initiallyPaused) {
    let paused = !!initiallyPaused;
    const handlers = Object.create(null);
    function notify(method) {
        Object.keys(handlers).forEach(function (name) {
            if (typeof handlers[name][method] === "function") handlers[name][method]();
        });
    }
    return {
        isPaused: function () { return paused; },
        register: function (name, handler) {
            handlers[name] = handler;
            if (paused && typeof handler.pause === "function") handler.pause();
        },
        pause: function () {
            if (paused) return;
            paused = true;
            notify("pause");
        },
        resume: function () {
            if (!paused) return;
            paused = false;
            notify("resume");
        }
    };
}

function loadVT11(opts) {
    const src = fs.readFileSync(VT11_SOURCE, "utf8");
    const machineSrc = fs.readFileSync(MACHINE_SOURCE, "utf8");
    const insertData = extractBlock(machineSrc, "function insertData", "");
    const requestInterrupt = extractBlock(machineSrc, "window.requestInterrupt = function", "");

    const registrations = [];
    const container = makeEl(opts.trackContexts);

    const sandbox = {};
    // browser-machine.js installs the helpers on window; bind window to the
    // sandbox itself so `window.requestInterrupt = ...` creates the global
    // the device calls.
    sandbox.window = sandbox;
    sandbox.CPU = { interruptRequested: 0, runState: 0 };
    sandbox.STATE_WAIT = 3;
    sandbox.STATE_RUN = 1;
    sandbox.trap = function () { return -1; };
    sandbox.Config = { get: function () { return { vt11: !!opts.vt11 }; } };
    sandbox.EmulationControl = opts.pauseControl;
    sandbox.iopage = {
        register: function (address, count, device) {
            registrations.push({ address: address, count: count, device: device });
        },
    };
    sandbox.readWordByPhysical = function () { return -1; };
    sandbox.document = {
        body: makeEl(opts.trackContexts),
        getElementById: function (id) { return id === "vt11" ? container : null; },
        createElement: function () { return makeEl(opts.trackContexts); },
        createTextNode: function (t) { return { textContent: t }; },
    };
    // Timers must NOT actually run the VT11 processor loop; the callbacks are
    // recorded so a test can assert that the loop was (re)armed.
    const timers = [];
    const activeTimeouts = new Map();
    const activeIntervals = new Map();
    let nextTimerId = 0;
    sandbox.setTimeout = function (fn, delay) {
        const id = ++nextTimerId;
        timers.push(fn);
        activeTimeouts.set(id, { fn: fn, delay: delay });
        return id;
    };
    sandbox.clearTimeout = function (id) { activeTimeouts.delete(id); };
    sandbox.setInterval = function (fn, delay) {
        const id = ++nextTimerId;
        activeIntervals.set(id, { fn: fn, delay: delay });
        return id;
    };
    sandbox.clearInterval = function (id) { activeIntervals.delete(id); };

    vm.createContext(sandbox);
    vm.runInContext(
        insertData + "\n" + requestInterrupt + "\n" + src,
        sandbox
    );
    return {
        sandbox: sandbox,
        registrations: registrations,
        timers: timers,
        activeTimeouts: activeTimeouts,
        activeIntervals: activeIntervals
    };
}

function run() {
    // ------------------------------------------------------------------
    // Test 1: CONFIG gating — registered only when vt11 is enabled.
    // ------------------------------------------------------------------
    {
        const off = loadVT11({ vt11: false });
        assert.strictEqual(off.registrations.length, 0,
            "vt11 off -> device must NOT be registered");

        const on = loadVT11({ vt11: true });
        assert.strictEqual(on.registrations.length, 1,
            "vt11 on -> device registered exactly once");
        const reg = on.registrations[0];
        assert.strictEqual(reg.address, VT11_BASE,
            "registered at the standard VT11 base 17772000");
        assert.strictEqual(reg.count, 4, "4-byte register block");
        assert.strictEqual(typeof reg.device.access, "function", "access handler present");
        assert.strictEqual(typeof reg.device.poll, "function", "poll handler present");
        assert.strictEqual(typeof reg.device.reset, "function", "reset handler present");
    }

    // ------------------------------------------------------------------
    // Test 2: DSR reads 0x8000 (stopped) after power-on.
    // ------------------------------------------------------------------
    {
        const t = loadVT11({ vt11: true });
        const dev = t.registrations[0].device;
        assert.strictEqual(dev.access(DSR, -1, false), 0x8000,
            "DSR starts stopped (stop bit 15 set)");
    }

    // ------------------------------------------------------------------
    // Test 3: reading DPC returns the current display program counter.
    // ------------------------------------------------------------------
    {
        const t = loadVT11({ vt11: true });
        const dev = t.registrations[0].device;
        assert.strictEqual(dev.access(DPC, -1, false), 0,
            "DPC initial value is 0");
    }

    // ------------------------------------------------------------------
    // Test 4: writing DPC stores the address and starts the processor.
    // ------------------------------------------------------------------
    {
        const t = loadVT11({ vt11: true });
        const dev = t.registrations[0].device;
        dev.access(DPC, 0o1000, false);
        assert.strictEqual(dev.access(DPC, -1, false), 0o1000,
            "DPC holds the written display-list address");
        const dsr = dev.access(DSR, -1, false);
        assert.strictEqual(dsr & 0x8000, 0,
            "writing DPC clears the stop bit (processor started)");
    }

    // ------------------------------------------------------------------
    // Test 5: poll — IPL 4, nothing pending, vector 0320 when taken empty.
    // ------------------------------------------------------------------
    {
        const t = loadVT11({ vt11: true });
        const dev = t.registrations[0].device;
        assert.strictEqual(dev.poll(false), 4 << 5,
            "poll reports IPL 4 with no interrupt pending");
        assert.strictEqual(dev.poll(true), 0o320,
            "empty poll(true) returns vector 0320");
    }

    // ------------------------------------------------------------------
    // Test 6: reset restores the stopped state and clears DPC.
    // ------------------------------------------------------------------
    {
        const t = loadVT11({ vt11: true });
        const dev = t.registrations[0].device;
        dev.access(DPC, 0o1000, false); // start the processor
        dev.reset();
        assert.strictEqual(dev.access(DPC, -1, false), 0,
            "reset clears DPC");
        assert.strictEqual(dev.access(DSR, -1, false), 0x8000,
            "reset restores the stopped state");
    }

    // ------------------------------------------------------------------
    // Test 7: the view transform is applied to the drawing context only.
    // Regression guard for the "inner screen padding" change: applying the
    // transform to the compositing context (ctxFG) too scaled/padded the
    // composited image a second time and desynced the light pen from the
    // mouse, so hovering over a vector never produced a pen hit.
    // ------------------------------------------------------------------
    {
        const trackContexts = [];
        const t = loadVT11({ vt11: true, trackContexts: trackContexts });
        const dev = t.registrations[0].device;
        dev.access(DPC, 0o1000, false); // triggers renderer.initDOM()
        assert.strictEqual(trackContexts.length, 2,
            "renderer creates exactly two canvas contexts (BG + FG)");
        const ctxBG = trackContexts[0];
        const ctxFG = trackContexts[1];
        assert.ok(ctxBG.translateCalls >= 1 && ctxBG.scaleCalls >= 1,
            "drawing context (BG) receives the view transform");
        assert.strictEqual(ctxFG.translateCalls, 0,
            "compositing context (FG) must stay untransformed");
        assert.strictEqual(ctxFG.scaleCalls, 0,
            "compositing context (FG) must stay unscaled");
    }

    // ------------------------------------------------------------------
    // Test 8: restore() re-arms the processor loop for a RUNNING display.
    // Regression guard for the Lunar Lander "frozen picture" bug: the state
    // was saved with the display processor mid-pass (DSR stop bit 15 clear),
    // the picture was restored from its PNG, but the setTimeout chain that
    // drives the display was lost to the page reload — and startIfStopped()
    // refused to start it because the (correctly restored) DSR said
    // "running". The guest then waited forever for a stop interrupt the
    // never-started display never raised.
    // ------------------------------------------------------------------
    {
        const running = loadVT11({ vt11: true });
        const runDev = running.registrations[0].device;
        const before = running.timers.length;
        // 0o1400 is the DSR a real Lunar Lander snapshot carries (stop bit 0).
        runDev.restore({ regs: { DSR: 0o1400, DPC: 0o33610 }, image: null });
        assert.ok(running.timers.length > before,
            "restore() with a running DSR must re-arm the processor loop");
        assert.strictEqual(runDev.access(DSR, -1, false) & 0x8000, 0,
            "the restored running DSR keeps the stop bit clear");
    }

    // ------------------------------------------------------------------
    // Test 9: restore() must NOT start a STOPPED display; the guest's next
    // DPC write is what starts it (unchanged hardware contract).
    // ------------------------------------------------------------------
    {
        const stopped = loadVT11({ vt11: true });
        const stopDev = stopped.registrations[0].device;
        const before = stopped.timers.length;
        stopDev.restore({ regs: { DSR: 0x8000, DPC: 0 }, image: null });
        assert.strictEqual(stopped.timers.length, before,
            "restore() with a stopped DSR must not start the loop");
        stopDev.access(DPC, 0o1000, false); // guest hands over the next pass
        assert.ok(stopped.timers.length > before,
            "a guest DPC write still starts the stopped processor");
    }

    // ------------------------------------------------------------------
    // Test 10: host-level pause cancels VT11 execution and blink timers while
    // preserving the guest-visible DSR; resume re-arms one processor chain.
    // ------------------------------------------------------------------
    {
        const control = makePauseControl(false);
        const t = loadVT11({ vt11: true, pauseControl: control });
        const dev = t.registrations[0].device;
        dev.access(DPC, 0o1000, false);
        assert.strictEqual(t.activeTimeouts.size, 1,
            "a running display has one scheduled processor timeslice");
        const dsrBefore = dev.access(DSR, -1, false);
        assert.strictEqual(t.activeIntervals.size, 1,
            "the VT11 blink clock starts with the display");

        control.pause();
        assert.strictEqual(t.activeTimeouts.size, 0,
            "pause cancels the scheduled processor timeslice");
        assert.strictEqual(t.activeIntervals.size, 0,
            "pause stops the VT11 blink clock");
        assert.strictEqual(dev.access(DSR, -1, false), dsrBefore,
            "pause does not alter the guest-visible DSR");

        control.resume();
        assert.strictEqual(t.activeTimeouts.size, 1,
            "resume re-arms exactly one running display chain");
        assert.strictEqual(t.activeIntervals.size, 1,
            "resume restarts the blink clock");
        control.pause();
        control.resume();
        assert.strictEqual(t.activeTimeouts.size, 1,
            "repeated pause/resume does not create duplicate chains");
    }

    // ------------------------------------------------------------------
    // Test 11: restoring a running VT11 while the whole machine is paused
    // must not start it until resume; a STOPPED display stays stopped.
    // ------------------------------------------------------------------
    {
        const control = makePauseControl(true);
        const t = loadVT11({ vt11: true, pauseControl: control });
        const dev = t.registrations[0].device;
        dev.restore({ regs: { DSR: 0o1400, DPC: 0o33610 }, image: null });
        assert.strictEqual(t.activeTimeouts.size, 0,
            "restore cannot restart VT11 while host pause is active");
        control.resume();
        assert.strictEqual(t.activeTimeouts.size, 1,
            "resume starts the restored running display");

        control.pause();
        dev.restore({ regs: { DSR: 0x8000, DPC: 0 }, image: null });
        control.resume();
        assert.strictEqual(t.activeTimeouts.size, 0,
            "resume does not start a guest-stopped display");
    }

    // ------------------------------------------------------------------
    // Test 12: the tube never hides the mouse pointer.
    // Regression guard: the canvas cursor was set to "none" (the light pen
    // "off"), so the pointer vanished over the Display page and reappeared
    // only outside the canvas; and restore() re-initialised the renderer
    // without re-applying the crosshair a restored (pen-enabled) Lunar
    // Lander needs. The canvas must always carry a visible cursor style.
    // ------------------------------------------------------------------
    {
        const src = fs.readFileSync(VT11_SOURCE, "utf8");
        assert.ok(src.indexOf('cursor = "none"') === -1,
            'src/vt11.js must not set the canvas cursor to "none"');
        assert.ok(src.indexOf('setCursorStyle("none")') === -1,
            'src/vt11.js must not call setCursorStyle("none")');
        assert.ok(/setCursorStyle\([^;]*"crosshair"/.test(src),
            "an enabled light pen must show a crosshair");
        assert.ok(/setCursorStyle\([^;]*"default"/.test(src),
            "a disabled light pen must still show a visible pointer");
    }

    console.log("vt11 tests: all passed");
}

try {
    run();
} catch (err) {
    console.error(err.message);
    process.exit(1);
}
