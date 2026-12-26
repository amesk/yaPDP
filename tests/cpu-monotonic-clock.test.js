#!/usr/bin/env node
/**
 * CPU monotonic-clock selection tests.
 *
 * The CPU must use the host-provided machine clock when available, falling
 * back to performance.now() and only then Date.now() for legacy harnesses.
 */
"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const source = fs.readFileSync(
    path.join(__dirname, "..", "src", "pdp11.js"), "utf8"
);
const startMarker = "function pdp11MonotonicNow() {";
const endMarker = "\n}\n\n// Tracks the guest-visible RESET interval";
const start = source.indexOf(startMarker);
const end = source.indexOf(endMarker, start);
assert.ok(start >= 0 && end > start, "production monotonic clock helper exists");
const helper = source.slice(start, end + 2);

function evaluate(globals) {
    const context = Object.assign({ module: { exports: {} } }, globals);
    vm.createContext(context);
    vm.runInContext(helper + "\nmodule.exports = pdp11MonotonicNow;", context);
    return context.module.exports();
}

(function usesHostMachineClock() {
    let calls = 0;
    const value = evaluate({
        iopage: { now() { calls++; return 42.5; } },
        performance: { now() { throw new Error("fallback must not run"); } },
        Date: { now() { throw new Error("Date fallback must not run"); } },
    });
    assert.strictEqual(value, 42.5);
    assert.strictEqual(calls, 1);
    console.log("PASS CPU clock: injected machine clock takes precedence");
})();

(function fallsBackToPerformanceClock() {
    const value = evaluate({
        iopage: {},
        performance: { now() { return 73.25; } },
        Date: { now() { throw new Error("Date fallback must not run"); } },
    });
    assert.strictEqual(value, 73.25);
    console.log("PASS CPU clock: performance.now fallback");
})();

(function fallsBackToDateOnlyWithoutMonotonicSources() {
    const value = evaluate({
        Date: { now() { return 123456; } },
    });
    assert.strictEqual(value, 123456);
    console.log("PASS CPU clock: Date.now legacy fallback");
})();

console.log("\nAll CPU monotonic-clock tests passed.");
