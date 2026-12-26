#!/usr/bin/env node
/**
 * CPU idle wake-up policy characterization.
 *
 * Execute the production idle scheduling block with controlled device
 * deadline providers. This pins the existing 4 ms poll and nearest-deadline
 * behavior before scheduler policy is extracted from pdp11.js.
 */
"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.join(__dirname, "..");
const source = fs.readFileSync(path.join(ROOT, "src", "pdp11.js"), "utf8");

function extractIdleWakeupBlock() {
    const marker = "    // Wake on the next device deadline instead of the fixed 4 ms idle tick:";
    const start = source.indexOf(marker);
    const endMarker = "    updateLights();";
    const end = source.indexOf(endMarker, start);
    assert.ok(start >= 0 && end > start,
        "production idle wake-up policy block is present");
    return source.slice(start, end + endMarker.length);
}

function calculateWakeup(iopageValue, omitIopage) {
    const scheduled = [];
    const sandbox = {
        schedulePdp11Processor(delay) {
            scheduled.push(delay);
        },
        updateLights() {},
    };
    if (!omitIopage) sandbox.iopage = iopageValue;

    vm.runInNewContext(
        "(function () {\n" + extractIdleWakeupBlock() + "\n})()",
        sandbox
    );

    assert.strictEqual(scheduled.length, 1,
        "one processor wake-up is scheduled per completed pass");
    return scheduled[0];
}

function fixedIdlePollWithoutDeadlineProvider() {
    assert.strictEqual(calculateWakeup(undefined, true), 4,
        "missing iopage keeps the fixed 4 ms idle poll");
    assert.strictEqual(calculateWakeup({}, false), 4,
        "missing nextTimerDelay keeps the fixed 4 ms idle poll");
    assert.strictEqual(calculateWakeup({ nextTimerDelay: () => undefined }, false), 4,
        "undefined deadline keeps the fixed 4 ms idle poll");
    assert.strictEqual(calculateWakeup({ nextTimerDelay: () => null }, false), 4,
        "null deadline keeps the fixed 4 ms idle poll");
    assert.strictEqual(calculateWakeup({ nextTimerDelay: () => "1" }, false), 4,
        "numeric strings are not treated as deadlines");
    assert.strictEqual(calculateWakeup({ nextTimerDelay: () => NaN }, false), 4,
        "NaN is not treated as a deadline");
    assert.strictEqual(calculateWakeup({ nextTimerDelay: () => Infinity }, false), 4,
        "infinite deadline does not shorten the idle poll");
    assert.strictEqual(calculateWakeup({ nextTimerDelay: () => -1 }, false), 4,
        "negative deadline does not shorten the idle poll");
    assert.strictEqual(calculateWakeup({ nextTimerDelay: () => 4 }, false), 4,
        "deadline equal to the base poll does not change it");
    assert.strictEqual(calculateWakeup({ nextTimerDelay: () => 8 }, false), 4,
        "later deadline does not extend the fixed idle poll");
    console.log("PASS CPU idle wake-up: fixed 4 ms fallback");
}

function nearerDeviceDeadline() {
    assert.strictEqual(calculateWakeup({ nextTimerDelay: () => 0 }, false), 0,
        "already-due device deadline schedules an immediate wake-up");
    assert.strictEqual(calculateWakeup({ nextTimerDelay: () => 0.25 }, false), 0.25,
        "fractional deadline shorter than 4 ms is preserved");
    assert.strictEqual(calculateWakeup({ nextTimerDelay: () => 2 }, false), 2,
        "nearer device deadline shortens the idle poll");
    assert.strictEqual(calculateWakeup({ nextTimerDelay: () => 3.999 }, false), 3.999,
        "deadline just below 4 ms shortens the idle poll");
    console.log("PASS CPU idle wake-up: nearest nonnegative device deadline");
}

fixedIdlePollWithoutDeadlineProvider();
nearerDeviceDeadline();
console.log("\nAll CPU idle wake-up tests passed.");
