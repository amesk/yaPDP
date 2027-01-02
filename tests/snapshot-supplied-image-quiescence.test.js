#!/usr/bin/env node
"use strict";

/**
 * A supplied disk is mounted before a refused snapshot is retried. The old
 * guest must be halted before DataLoader sees the replacement bytes, and it
 * must remain halted if the retry cannot complete.
 */
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");
const MediaLifecycleLock = require("../src/media-lifecycle-lock.js");

const source = fs.readFileSync(
    path.join(__dirname, "..", "src", "snapshots.js"), "utf8");

function extractFunction(src, marker) {
    const start = src.indexOf(marker);
    assert.notStrictEqual(start, -1, "acceptSuppliedImage must exist");
    const open = src.indexOf("{", start);
    let depth = 0;
    for (let i = open; i < src.length; i++) {
        if (src[i] === "{") depth++;
        else if (src[i] === "}") {
            depth--;
            if (depth === 0) return src.slice(start, i + 1);
        }
    }
    throw new Error("unbalanced acceptSuppliedImage()");
}

function harness(restoreImpl) {
    const events = [];
    const cpu = { runState: 0 }; // STATE_RUN
    let reader;
    class FakeFileReader {
        constructor() { reader = this; }
        readAsArrayBuffer() {
            this.result = new Uint8Array([1, 2, 3]).buffer;
            this.onload();
        }
    }
    const sandbox = {
        FileReader: FakeFileReader,
        Uint8Array,
        ArrayBuffer,
        CPU: cpu,
        STATE_HALT: 3,
        __snapIncompatBad: [{ url: "rk0.dsk" }],
        __snapIncompatSnap: { id: "refused-state" },
        matchSuppliedBytes: () => ({
            match: { url: "rk0.dsk" },
            sha: "a".repeat(64),
        }),
        shortFingerprint: () => "fingerprint",
        incompatStatus: () => {},
        DataLoader: {
            mount(url, bytes) {
                events.push("mount");
                events.push("runState-at-mount:" + cpu.runState);
            },
        },
        window: { __yapdpMediaLifecycleLock: MediaLifecycleLock.create() },
        hideIncompatibleImageDialog: () => events.push("hide-dialog"),
        restoreApplyUnlocked(snap) {
            events.push("restore");
            events.push("runState-at-restore:" + cpu.runState);
            return restoreImpl(cpu, events, snap);
        },
    };
    vm.createContext(sandbox);
    vm.runInContext(
        extractFunction(source, "function acceptSuppliedImage(file)") +
        "\nthis.acceptSuppliedImage = acceptSuppliedImage;",
        sandbox);
    return {
        sandbox, cpu, events,
        run() { sandbox.acceptSuppliedImage({ name: "replacement.dsk" }); },
        get reader() { return reader; },
    };
}

async function testHaltsBeforeMountAndRestoresSnapshotMode() {
    const h = harness((cpu, events) => {
        cpu.runState = 1; // restored snapshot resumes in WAIT
        events.push("snapshot-runstate-restored");
        return Promise.resolve(true);
    });
    h.run();
    await Promise.resolve();
    await Promise.resolve();
    assert.deepStrictEqual(h.events.slice(0, 4), [
        "mount", "runState-at-mount:3", "hide-dialog", "restore",
    ], "the CPU must be halted before replacement bytes are mounted");
    assert.strictEqual(h.cpu.runState, 1,
        "a successful restore owns the final guest run state");
}

async function testFailedRetryStaysHalted() {
    const h = harness((cpu, events) => {
        events.push("restore-rejected");
        const rejected = Promise.reject(new Error("preflight failed"));
        rejected.catch(() => {}); // the production caller intentionally does not resume
        return rejected;
    });
    h.run();
    await Promise.resolve();
    await Promise.resolve();
    assert.strictEqual(h.cpu.runState, 3,
        "a failed retry must not resume the old guest on replacement media");
    assert.ok(h.events.includes("runState-at-mount:3"),
        "the old guest is halted before the replacement media becomes visible");
}

(async function main() {
    await testHaltsBeforeMountAndRestoresSnapshotMode();
    await testFailedRetryStaysHalted();
    console.log("snapshot supplied-image quiescence: all checks passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
