#!/usr/bin/env node
/**
 * CPU execution-slice budget characterization.
 *
 * Execute the production slice-budget fragments with a deterministic clock.
 * This records the current 12 ms / 2,000-instruction cooperative-yield policy
 * before the clock and scheduler are moved behind runtime host capabilities.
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
    "            loopTime = Date.now() + 12;",
    "            dst = 0;"
);
const checkpoint = extractBetween(
    "                if (--loopCount <= 0) {",
    "            } while (CPU.runState === STATE_RUN);"
);

function runSlice({ startTime, checkpointTimes, maxInstructions = 10000 }) {
    let now = startTime;
    let clockCalls = 0;
    let loopTime;
    let loopCount;
    let instructions = 0;
    const checks = [];

    const sandbox = {
        Date: { now() {
            clockCalls++;
            if (clockCalls > 1) {
                const index = Math.min(clockCalls - 2, checkpointTimes.length - 1);
                now = checkpointTimes[index];
            }
            return now;
        } },
    };

    vm.runInNewContext(
        "(function () {\n" + initialization +
        "\nthis.loopTime = loopTime; this.loopCount = loopCount;\n})()",
        sandbox
    );
    loopTime = sandbox.loopTime;
    loopCount = sandbox.loopCount;

    const checkpointHarness = {
        Date: sandbox.Date,
        get loopTime() { return loopTime; },
        set loopTime(value) { loopTime = value; },
        get loopCount() { return loopCount; },
        set loopCount(value) { loopCount = value; },
        breakReached: false,
    };

    // Run the extracted production checkpoint inside a loop so its break
    // statement has the same control-flow meaning as in pdp11Processor().
    const body = "(function () {\n" + checkpoint +
        "\nreturn true;\n})()";
    const wrapped = "(function () {\n" +
        "let executed = 0;\n" +
        "while (executed < " + maxInstructions + ") {\n" +
        "  executed++;\n" +
        "  " + checkpoint +
        "\n}\nreturn executed;\n})()";
    // The production fragment refers to loopCount, loopTime and Date.
    const context = {
        Date: sandbox.Date,
        loopTime,
        loopCount,
    };
    vm.createContext(context);
    const executed = vm.runInContext(wrapped, context);
    checks.push(clockCalls - 1);
    return { executed, checks: checks[0], deadline: startTime + 12 };
}

function usesTwelveMillisecondBudgetAndTwoThousandInstructionCheckpoints() {
    const beforeDeadline = runSlice({
        startTime: 100,
        checkpointTimes: [111, 111],
        maxInstructions: 4000,
    });
    assert.strictEqual(beforeDeadline.executed, 4000,
        "a slice continues when its first two checkpoints are before the deadline");
    assert.strictEqual(beforeDeadline.checks, 2,
        "the clock is checked only at 2,000-instruction checkpoints");

    const atDeadline = runSlice({
        startTime: 100,
        checkpointTimes: [112],
        maxInstructions: 6000,
    });
    assert.strictEqual(atDeadline.executed, 2000,
        "the slice stops at the first checkpoint at or beyond 12 ms");
    assert.strictEqual(atDeadline.checks, 1,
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
console.log("\\nAll CPU slice-budget tests passed.");
