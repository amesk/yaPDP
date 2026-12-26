#!/usr/bin/env node
"use strict";

const assert = require("assert");
const DriveMechanics = require("../src/devices/drive-mechanics.js");

function run() {
    const drives = new DriveMechanics();
    let transition = drives.mount("rk0", "rk0.dsk");
    assert.strictEqual(transition.motorRunning, false,
        "mounting a confirmed medium does not start the spindle");
    assert.strictEqual(transition.motorChanged, false);

    transition = drives.access("rk0", "rk0.dsk");
    assert.strictEqual(transition.motorRunning, true,
        "the first access starts a confirmed drive");
    assert.strictEqual(transition.motorChanged, true);
    assert.strictEqual(transition.mediaPresent, true,
        "confirmed media remains known during guest I/O");
    transition = drives.access("rk0", "rk0.dsk");
    assert.strictEqual(transition.mediaPresent, true);
    assert.strictEqual(transition.motorChanged, false,
        "subsequent accesses do not restart or re-confirm the motor");
    transition = drives.mount("rk0", "rk0.dsk");
    assert.strictEqual(transition.motorRunning, true,
        "reconciling the same mounted medium is idempotent");

    drives.mount("rp0", "rp0.dsk");
    transition = drives.access("rp0", "rp0.dsk");
    assert.strictEqual(transition.motorRunning, true,
        "each physical drive has independent mechanics");
    transition = drives.unmount("rk0");
    assert.strictEqual(transition.motorChanged, true);
    assert.strictEqual(transition.motorRunning, false,
        "unmount stops only the selected drive");

    transition = drives.access("rl0", "custom.dsk");
    assert.strictEqual(transition.motorRunning, false,
        "an unconfirmed lazy medium cannot sound as if it is present");
    transition = drives.mount("rl0", "custom.dsk");
    assert.strictEqual(transition.motorRunning, true,
        "confirming the medium completes the pending first access");
    transition = drives.mount("rl0", "replacement.dsk");
    assert.strictEqual(transition.motorRunning, false);
    assert.strictEqual(transition.accessed, false,
        "a replacement medium starts with a clean access latch");

    drives.mount("rk0", "rk0.dsk");
    drives.access("rk0", "rk0.dsk");
    drives.access("rl0", "replacement.dsk");
    drives.access("ra0", "late.dsk");
    const beforeReset = drives.getState("rk0").generation;
    const reset = drives.resetConfiguration();
    assert.ok(reset.generation > beforeReset);
    assert.deepStrictEqual(reset.changes.map((item) => item.driveId).sort(),
        ["rk0", "rl0", "rp0"]);
    assert.strictEqual(drives.getState("rk0").motorRunning, false);
    assert.strictEqual(drives.getState("rk0").mediaPresent, true,
        "QuickBoot keeps an unchanged confirmed medium installed");
    assert.strictEqual(drives.getState("rk0").accessed, false,
        "QuickBoot clears its access latch");
    assert.strictEqual(drives.getState("ra0").mediaId, null,
        "QuickBoot discards an unconfirmed lazy-load candidate");

    transition = drives.mount("ra0", "late.dsk");
    assert.strictEqual(transition.motorRunning, false,
        "a late lazy-load completion cannot resurrect a previous-generation motor");
    assert.strictEqual(drives.getState("rp0").motorRunning, false,
        "QuickBoot also stops a previously active independent drive");
    transition = drives.access("rk0", "rk0.dsk");
    assert.strictEqual(transition.motorRunning, true,
        "the first access after QuickBoot starts the retained medium");
    assert.strictEqual(drives.access("tm0", "tm0.tap"), false,
        "non-disk transports are rejected");

    console.log("Drive mechanics tests passed.");
}

run();