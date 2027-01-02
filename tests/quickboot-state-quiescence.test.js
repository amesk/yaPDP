#!/usr/bin/env node
"use strict";

/**
 * The ?state= deep link must quiesce the current guest before asynchronous
 * network/state preparation starts. A refused state (which has not touched
 * CPU/RAM) returns the previous CPU mode; a successful restore owns its
 * restored mode and must not be overwritten by the old one.
 */
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const source = fs.readFileSync(
    path.join(__dirname, "..", "src", "quickboot.js"), "utf8");

function extractFunction(src, marker) {
    const start = src.indexOf(marker);
    assert.notStrictEqual(start, -1, "applyStateLink must exist");
    const open = src.indexOf("{", start);
    let depth = 0;
    for (let i = open; i < src.length; i++) {
        if (src[i] === "{") depth++;
        else if (src[i] === "}") {
            depth--;
            if (depth === 0) return src.slice(start, i + 1);
        }
    }
    throw new Error("unbalanced applyStateLink()");
}

function harness(initialRunState) {
    let settle;
    const calls = [];
    const cpu = { runState: initialRunState };
    const sandbox = {
        CPU: cpu,
        STATE_HALT: 3,
        Promise,
        SnapshotStore: {
            loadFromUrl: function (url, options) {
                calls.push({ type: "load", url: url, options: options });
                return new Promise(function (resolve, reject) {
                    settle = { resolve: resolve, reject: reject };
                });
            }
        },
        showPreparing: function () { calls.push({ type: "showPreparing" }); },
        hidePreparing: function () { calls.push({ type: "hidePreparing" }); },
        showStateFailure: function (failure) {
            calls.push({ type: "failure", failure: failure });
        },
        history: { replaceState: function () {} },
        location: { pathname: "/pdp11.html", hash: "" },
        document: {
            querySelector: function () { return null; },
            getElementById: function () { return null; }
        },
        stateImageUrls: function () { return []; },
        _hasSteps: false
    };
    vm.createContext(sandbox);
    vm.runInContext(
        extractFunction(source, "function applyStateLink(url)") +
        "\nthis.applyStateLink = applyStateLink;",
        sandbox);
    return { sandbox: sandbox, cpu: cpu, calls: calls,
        resolve: function (value) { settle.resolve(value); },
        reject: function (error) { settle.reject(error); } };
}

async function testQuiescesBeforeFetch() {
    const h = harness(0); // STATE_RUN
    h.sandbox.applyStateLink("states/example.state.zst");
    assert.strictEqual(h.cpu.runState, 3,
        "the old guest must be HALT synchronously, before loadFromUrl resolves");
    assert.strictEqual(h.calls.filter(c => c.type === "load").length, 1,
        "the state fetch must start after the guest is halted");
}

async function testRefusalRestoresPreviousMode() {
    const h = harness(2); // STATE_WAIT
    h.sandbox.applyStateLink("states/missing.state.zst");
    assert.strictEqual(h.cpu.runState, 3,
        "the old guest must be halted while the state request is pending");
    h.resolve({ ok: false, reason: "http-404" });
    await Promise.resolve();
    await Promise.resolve();
    assert.strictEqual(h.cpu.runState, 2,
        "a refused state must restore the previous WAIT mode");
    assert.ok(h.calls.some(c => c.type === "failure"),
        "a refused state must still report the failure");
}

async function testSuccessfulRestoreOwnsRunMode() {
    const h = harness(0); // previous guest was RUN
    h.sandbox.applyStateLink("states/example.state.zst");
    assert.strictEqual(h.cpu.runState, 3);
    h.cpu.runState = 2; // SnapshotStore applied the restored guest's WAIT mode.
    h.resolve({ ok: true });
    await Promise.resolve();
    await Promise.resolve();
    assert.strictEqual(h.cpu.runState, 2,
        "success must not overwrite the restored guest's run mode");
}


async function testPostRestoreFailureDoesNotResumeOldGuest() {
    const h = harness(0); // previous guest was RUN
    h.sandbox.applyStateLink("states/example.state.zst");
    assert.strictEqual(h.cpu.runState, 3);

    // SnapshotStore has completed restore and the snapshot itself requested
    // HALT. The later QuickBoot preview/image workflow then fails.
    const options = h.calls.find(c => c.type === "load").options;
    options.onApplied();
    h.cpu.runState = 3;
    h.resolve({ ok: false, reason: "network",
        detail: "preview image failed after restore" });
    await Promise.resolve();
    await Promise.resolve();

    assert.strictEqual(h.cpu.runState, 3,
        "a post-restore preview failure must not resume the old guest over the restored state");
    assert.ok(h.calls.some(c => c.type === "failure"),
        "the post-restore workflow failure must still be reported");
}

async function testRejectedRestoreFailsClosed() {
    const h = harness(0); // previous guest was RUN
    h.sandbox.applyStateLink("states/interrupted.state.zst");
    assert.strictEqual(h.cpu.runState, 3,
        "the guest must remain halted while the state request is pending");
    h.reject(new Error("restore failed after preparation"));
    await Promise.resolve();
    await Promise.resolve();
    assert.strictEqual(h.cpu.runState, 3,
        "a rejected restore must not resume a guest that may be partially mutated");
    assert.ok(h.calls.some(c => c.type === "hidePreparing"),
        "the preparing indicator must be dismissed after rejection");
    const failure = h.calls.find(c => c.type === "failure");
    assert.ok(failure, "a rejected restore must report a visible failure");
    assert.strictEqual(failure.failure.reason, "network",
        "the rejected load must use the existing network failure presentation");
    assert.strictEqual(failure.failure.url, "states/interrupted.state.zst");
}

(async function main() {
    await testQuiescesBeforeFetch();
    await testRefusalRestoresPreviousMode();
    await testSuccessfulRestoreOwnsRunMode();
    await testRejectedRestoreFailsClosed();
    await testPostRestoreFailureDoesNotResumeOldGuest();
    console.log("quickboot state quiescence: all checks passed");
})().catch(function (error) {
    console.error(error);
    process.exitCode = 1;
});
