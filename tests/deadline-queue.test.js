#!/usr/bin/env node
/**
 * Device-deadline queue tests (refactor step 1).
 *
 * The shared queue in src/core/deadline-queue.js is the seam devices will
 * move their host timers onto in the next step. This test pins the contract
 * the CPU loop relies on:
 *   - entries are delivered in due order, one drain per due batch;
 *   - drain(now) delivers each entry EXACTLY once (idempotent);
 *   - drain() with no argument reads the injected clock lazily and returns
 *     without touching it while the queue is empty (the per-instruction
 *     call in pdp11Processor must be free);
 *   - clear(id) before delivery wins, clear of unknown/delivered ids is a
 *     no-op;
 *   - a callback that re-arms itself lands in the NEXT drain, not in an
 *     infinite loop inside the current one.
 *
 * It also pins the wiring, because the queue is useless if nobody drains it:
 *   - every iopage adapter (legacy iopage.js, browser-machine.js, the
 *     headless-machine.js sandbox adapter) exposes processPendingTimers();
 *   - pdp11Processor() calls it BEFORE the state switch (so WAIT/HALT/RESET
 *     are covered) and once per instruction inside the STATE_RUN loop.
 *
 * Run with:  node tests/deadline-queue.test.js
 * Exit code 0 = all tests passed, non-zero = failure.
 */
"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.join(__dirname, "..");
const { createDeadlineQueue } = require(path.join(ROOT, "src", "core", "deadline-queue.js"));

function read(rel) {
    return fs.readFileSync(path.join(ROOT, rel), "utf8");
}

function fakeClock(start) {
    const clock = { now: start || 1000 };
    clock.nowFn = () => clock.now;
    return clock;
}

// ----------------------------------------------------------------------
// 1. Queue contract
// ----------------------------------------------------------------------
(function queueContract() {
    // -- ordered delivery -------------------------------------------------
    {
        const clock = fakeClock(1000);
        const q = createDeadlineQueue(clock.nowFn);
        const seen = [];
        q.set(() => seen.push("late"), 1300);
        q.set(() => seen.push("early"), 1100);
        q.set(() => seen.push("middle"), 1200);

        assert.strictEqual(q.drain(1099), 0, "nothing due before the first deadline");
        assert.deepStrictEqual(seen, [], "no callback runs early");

        assert.strictEqual(q.drain(1300), 3, "one drain delivers the whole due batch");
        assert.deepStrictEqual(seen, ["early", "middle", "late"], "due order, not insertion order");
        assert.strictEqual(q.size, 0, "queue is empty after delivery");
    }

    // -- idempotence ------------------------------------------------------
    {
        const q = createDeadlineQueue(() => 500);
        let calls = 0;
        q.set(() => { calls++; }, 500);
        assert.strictEqual(q.drain(500), 1, "first drain delivers");
        assert.strictEqual(q.drain(500), 0, "second drain with the same now delivers nothing");
        assert.strictEqual(q.drain(9999), 0, "later drain finds the entry gone");
        assert.strictEqual(calls, 1, "callback ran exactly once");
    }

    // -- clock is read lazily and never while empty -----------------------
    {
        let clockReads = 0;
        const q = createDeadlineQueue(() => { clockReads++; return 100; });
        assert.strictEqual(q.drain(), 0, "empty drain returns 0");
        assert.strictEqual(clockReads, 0, "empty drain does not read the clock");

        q.set(() => {}, 150);
        assert.strictEqual(q.drain(), 0, "no-argument drain uses the clock (150 > 100)");
        assert.strictEqual(clockReads, 1, "clock read once for a non-empty queue");

        q.set(() => {}, 90);
        assert.strictEqual(q.drain(), 1, "no-argument drain delivers entries due at nowFn()");
    }

    // -- clear() ----------------------------------------------------------
    {
        const q = createDeadlineQueue(() => 2000);
        let calls = 0;
        const id = q.set(() => { calls++; }, 2000);
        const other = q.set(() => {}, 2000);

        assert.strictEqual(q.clear(123456), false, "clear() of an unknown id is a no-op");
        assert.strictEqual(q.clear(id), true, "clear() of a live id reports success");
        assert.strictEqual(q.size, 1, "cleared entry is gone, the other stays");

        assert.strictEqual(q.drain(2000), 1, "only the surviving entry is delivered");
        assert.strictEqual(calls, 0, "cleared callback never ran");
        assert.strictEqual(q.clear(id), false, "clear() after delivery is a no-op");
        assert.strictEqual(q.clear(other), false, "clear() of a delivered id is a no-op");
    }

    // -- a self-re-arming callback does not loop inside one drain ---------
    {
        const q = createDeadlineQueue(() => 3000);
        let calls = 0;
        q.set(function tick() {
            calls++;
            if (calls < 3) q.set(tick, 3000);
        }, 3000);

        assert.strictEqual(q.drain(3000), 1, "first drain delivers one generation");
        assert.strictEqual(calls, 1, "re-armed entry belongs to the next drain");
        assert.strictEqual(q.size, 1, "re-armed entry is armed again");

        q.drain(3000);
        q.drain(3000);
        assert.strictEqual(calls, 3, "three generations after three drains");
        assert.strictEqual(q.drain(3000), 0, "tick stopped re-arming");
    }

    // -- invalid callback is rejected -------------------------------------
    {
        const q = createDeadlineQueue(() => 0);
        assert.throws(() => q.set(null, 0), TypeError, "set() requires a function");
    }

    console.log("PASS test 1: deadline queue contract (order, idempotence, clear, re-arm)");
})();

// ----------------------------------------------------------------------
// 2. Browser exposure — the page and browser-machine.js reach the factory
// ----------------------------------------------------------------------
(function browserExposure() {
    const sb = { console };
    sb.window = {};
    sb.globalThis = sb;
    vm.createContext(sb);
    vm.runInContext(read("src/core/deadline-queue.js"), sb,
        { filename: "src/core/deadline-queue.js" });

    assert.strictEqual(typeof sb.window.yapdpCore.createDeadlineQueue, "function",
        "src/core/deadline-queue.js must export createDeadlineQueue on window.yapdpCore");

    const html = read("pdp11.html");
    const tagAt = html.indexOf("src/core/deadline-queue.js");
    assert.ok(tagAt !== -1, "pdp11.html must load src/core/deadline-queue.js");
    const legacyAt = html.indexOf("src/iopage.js");
    assert.ok(legacyAt === -1 || tagAt < legacyAt,
        "deadline-queue.js must load before the legacy iopage.js");
    const browserAt = html.indexOf("src/browser-machine.js");
    assert.ok(browserAt === -1 || tagAt < browserAt,
        "deadline-queue.js must load before browser-machine.js");

    const boot = read("tools/headless-boot.js");
    const bootQueueAt = boot.indexOf("src/core/deadline-queue.js");
    const bootIoPageAt = boot.indexOf('"src/iopage.js"');
    assert.ok(bootQueueAt !== -1, "headless-boot.js must load the deadline queue");
    assert.ok(bootIoPageAt === -1 || bootQueueAt < bootIoPageAt,
        "headless-boot.js must load the queue before iopage.js");

    console.log("PASS test 2: deadline queue factory exposed and loaded before its users");
})();

// ----------------------------------------------------------------------
// 3. Adapters expose processPendingTimers()
// ----------------------------------------------------------------------
(function adaptersExposeDrain() {
    const adapters = [
        "src/iopage.js",          // legacy stack (?core=0 rollback path)
        "src/browser-machine.js", // core stack in the browser (default)
        "tools/headless-machine.js", // core stack in Node
    ];
    for (const rel of adapters) {
        const src = read(rel);
        assert.ok(/processPendingTimers\s*:/.test(src) ||
            /function processPendingTimers\s*\(/.test(src),
            rel + " must expose processPendingTimers()");
    }
    console.log("PASS test 3: every iopage adapter exposes processPendingTimers()");
})();

// ----------------------------------------------------------------------
// 4. pdp11Processor drains the queue — before the switch and per instruction
// ----------------------------------------------------------------------
(function cpuLoopCallsDrain() {
    const src = read("src/pdp11.js");

    const procAt = src.indexOf("function pdp11Processor()");
    assert.ok(procAt !== -1, "pdp11Processor() found in src/pdp11.js");

    const switchAt = src.indexOf("switch (CPU.runState)", procAt);
    assert.ok(switchAt !== -1, "state switch found inside pdp11Processor()");

    const runCaseAt = src.indexOf("case STATE_RUN:", switchAt);
    assert.ok(runCaseAt !== -1, "STATE_RUN case found after the switch");

    const runEndAt = src.indexOf("while (CPU.runState === STATE_RUN);", runCaseAt);
    assert.ok(runEndAt !== -1, "run loop terminator found");

    const calls = [];
    let at = src.indexOf("iopage.processPendingTimers", procAt);
    while (at !== -1) {
        calls.push(at);
        at = src.indexOf("iopage.processPendingTimers", at + 1);
    }
    assert.ok(calls.length >= 2,
        "pdp11Processor() must call iopage.processPendingTimers() in both places");

    assert.ok(calls.some((i) => i > procAt && i < switchAt),
        "a drain call must precede the state switch (covers WAIT/HALT/RESET)");
    assert.ok(calls.some((i) => i > runCaseAt && i < runEndAt),
        "a drain call must sit inside the STATE_RUN instruction loop");

    // The call must be guarded for adapters/test builds without the method.
    const preSwitch = src.slice(procAt, switchAt);
    assert.ok(/typeof iopage\.processPendingTimers === 'function'|typeof iopage\.processPendingTimers === "function"/.test(preSwitch),
        "the pre-switch drain call must be feature-guarded");
    const runBody = src.slice(runCaseAt, runEndAt);
    assert.ok(/typeof iopage\.processPendingTimers === 'function'|typeof iopage\.processPendingTimers === "function"/.test(runBody),
        "the in-loop drain call must be feature-guarded");

    console.log("PASS test 4: pdp11Processor() drains the queue before the switch and per instruction");
})();

console.log("\nAll deadline-queue tests passed.");
