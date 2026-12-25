#!/usr/bin/env node
"use strict";

// The disk service must report one semantic activity event per guest transfer,
// even when an asynchronous cache miss resumes the same operation later.
const assert = require("assert");
const { DiskService, OP_READ } = require("../src/devices/disk-service.js");

async function run() {
    const activity = [];
    const callbacks = [];
    const host = {
        onDiskActivity: (...args) => activity.push(args),
        busWriteWord: () => 0,
        scheduleCallback: (fn, ...args) => callbacks.push({ fn, args }),
    };
    const disk = new DiskService(host);
    disk.mountDrive("rk0.dsk", {
        readBlock: async () => new Uint8Array(131072),
    });
    const controlBlock = {
        url: "rk0.dsk",
        drive: 0,
        driveId: "rk0",
        trackBytes: 6144, // RK05: 12 sectors × 512 bytes per physical track
        cache: [],
        callback: () => {},
    };

    await disk.io(controlBlock, OP_READ, 4096, 0, 512, null);
    assert.strictEqual(activity.length, 1, "initial disk read emits activity");
    assert.strictEqual(activity[0][0], controlBlock);
    assert.strictEqual(activity[0][1], OP_READ);
    assert.strictEqual(activity[0][2], 4096);
    assert.strictEqual(activity[0][3], 512);
    assert.strictEqual(activity[0][0].trackBytes, 6144,
        "controller geometry remains available to the browser audio adapter");
    assert.strictEqual(callbacks.length, 1, "cache miss schedules continuation");

    const continuation = callbacks.shift();
    await continuation.fn(...continuation.args);
    assert.strictEqual(activity.length, 1,
        "resumed cache-miss transfer must not emit a duplicate sound event");
    assert.strictEqual(callbacks.length, 1, "completed transfer schedules device callback");

    console.log("Disk audio routing tests passed.");
}

run().catch((err) => {
    console.error(err);
    process.exitCode = 1;
});
