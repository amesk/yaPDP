#!/usr/bin/env node
/**
 * CPU host-scheduler lifecycle tests.
 *
 * The module owns a single host wake-up and detaches it before dispatch so
 * the processor can schedule its next slice from inside the callback.
 */
"use strict";

const assert = require("assert");
const { createHostScheduler } = require("../src/core/host-scheduler.js");

function harness() {
    let nextId = 1;
    const timers = new Map();
    const cleared = [];
    let paused = false;
    let wakes = 0;
    let onWake = null;
    const scheduler = createHostScheduler({
        setTimeout(fn, delay) {
            const handle = { id: nextId++, fn, delay };
            timers.set(handle.id, handle);
            return handle;
        },
        clearTimeout(handle) {
            if (handle && timers.delete(handle.id)) cleared.push(handle.id);
        },
        isPaused: () => paused,
        onWake() {
            wakes++;
            if (onWake) onWake();
        }
    });
    return {
        scheduler, timers, cleared,
        setPaused(value) { paused = value; },
        onWake(fn) { onWake = fn; },
        get wakes() { return wakes; }
    };
}

(function oneOutstandingWakeupAndCancellation() {
    const h = harness();
    assert.strictEqual(h.scheduler.schedule(4), true);
    assert.strictEqual(h.scheduler.schedule(2), false);
    assert.strictEqual(h.timers.size, 1);
    assert.strictEqual([...h.timers.values()][0].delay, 4);
    assert.strictEqual(h.scheduler.hasPending, true);
    assert.strictEqual(h.scheduler.cancel(), true);
    assert.strictEqual(h.scheduler.cancel(), false);
    assert.strictEqual(h.timers.size, 0);
    assert.strictEqual(h.cleared.length, 1);
    assert.strictEqual(h.scheduler.schedule(1), true);
})();

(function pauseGuard() {
    const h = harness();
    h.setPaused(true);
    assert.strictEqual(h.scheduler.schedule(0), false);
    assert.strictEqual(h.timers.size, 0);
    h.setPaused(false);
    assert.strictEqual(h.scheduler.schedule(0), true);
})();

(function callbackCanRearm() {
    const h = harness();
    h.onWake(() => {
        assert.strictEqual(h.scheduler.hasPending, false,
            "the fired handle is detached before onWake");
        assert.strictEqual(h.scheduler.schedule(3), true);
    });
    h.scheduler.schedule(7);
    const first = [...h.timers.values()][0];
    h.timers.delete(first.id);
    first.fn();
    assert.strictEqual(h.wakes, 1);
    assert.strictEqual(h.timers.size, 1);
    assert.strictEqual([...h.timers.values()][0].delay, 3);
})();


(function callbackCanReplaceItsOwnWakeup() {
    const h = harness();
    h.onWake(() => {
        assert.strictEqual(h.scheduler.hasPending, false,
            "the fired handle is detached before reentrant scheduling");
        assert.strictEqual(h.scheduler.schedule(5), true);
        assert.strictEqual(h.scheduler.cancel(), true,
            "the callback can cancel a wake-up it just scheduled");
        assert.strictEqual(h.scheduler.schedule(2), true,
            "the callback can replace that wake-up without leaving duplicates");
    });
    assert.strictEqual(h.scheduler.schedule(8), true);
    const first = [...h.timers.values()][0];
    h.timers.delete(first.id);
    first.fn();
    assert.strictEqual(h.wakes, 1);
    assert.strictEqual(h.scheduler.hasPending, true);
    assert.strictEqual(h.timers.size, 1,
        "only the final reentrant wake-up remains pending");
    assert.strictEqual([...h.timers.values()][0].delay, 2);
})();

console.log("CPU host-scheduler tests: all passed");
