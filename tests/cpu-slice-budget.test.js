#!/usr/bin/env node
/**
 * CPU execution-slice budget characterization.
 *
 * Execute the production slice-budget fragments with a deterministic monotonic
 * clock. This pins the 12 ms / 2,000-instruction cooperative-yield policy.
 */
"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.join(__dirname, "..");
const source = fs.readFileSync(path.join(ROOT, "src", "pdp11.js"), "utf8");

function extractBetween(startMarker, endMarker) {
    const start = source.indexOf(startMarker);
    const end = source.indexOf(endMarker, start);
    assert.ok(start >= 0 && end > start,
        "production CPU slice-budget fragment is present");
    return source.slice(start, end);
}

const initialization = extractBetween(
    "            loopTime = pdp11MonotonicNow() + 12;",
    "            dst = 0;"
);
const checkpoint = extractBetween(
    "                if (--loopCount <= 0) {",
    "            } while (CPU.runState === STATE_RUN);"
);

function runSlice({ startTime, checkpointTimes, maxInstructions = 10000 }) {
    let now = startTime;
    const context = {
        clockCalls: 0,
        pdp11MonotonicNow() {
            const index = context.clockCalls++;
            if (index > 0) {
                now = checkpointTimes[Math.min(index - 1, checkpointTimes.length - 1)];
            }
            return now;
        },
    };
    vm.createContext(context);
    const wrapped = "(function () {\n" +
        "let loopTime, loopCount, dst;\n" +
        initialization + "\n" +
        "let executed = 0;\n" +
        "while (executed < " + maxInstructions + ") {\n" +
        "  executed++;\n" +
        checkpoint + "\n" +
        "}\nreturn { executed, clockCalls };\n" +
        "})()";
    return vm.runInContext(wrapped, context);
}

function usesTwelveMillisecondBudgetAndTwoThousandInstructionCheckpoints() {
    const beforeDeadline = runSlice({
        startTime: 100,
        checkpointTimes: [111, 111],
        maxInstructions: 4000,
    });
    assert.strictEqual(beforeDeadline.executed, 4000,
        "a slice continues when its first two checkpoints are before the deadline");
    assert.strictEqual(beforeDeadline.clockCalls, 3,
        "the clock is read once at start and once per 2,000-instruction checkpoint");

    const atDeadline = runSlice({
        startTime: 100,
        checkpointTimes: [112],
        maxInstructions: 6000,
    });
    assert.strictEqual(atDeadline.executed, 2000,
        "the slice stops at the first checkpoint at or beyond 12 ms");
    assert.strictEqual(atDeadline.clockCalls, 2,
        "an expired budget is observed at the first checkpoint");

    const alreadyExpired = runSlice({
        startTime: 100,
        checkpointTimes: [125],
        maxInstructions: 6000,
    });
    assert.strictEqual(alreadyExpired.executed, 2000,
        "a long instruction batch is still bounded by the first checkpoint");
    console.log("PASS CPU slice budget: 12 ms target and 2,000-instruction checkpoints");
}

usesTwelveMillisecondBudgetAndTwoThousandInstructionCheckpoints();
console.log("\nAll CPU slice-budget tests passed.");
