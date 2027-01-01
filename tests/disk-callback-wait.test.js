#!/usr/bin/env node
"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { Machine } = require("../src/core/machine.js");
const { Rk11 } = require("../src/devices/rk11.js");
const { OP_READ } = require("../src/devices/disk-service.js");

const ROOT = path.join(__dirname, "..");

async function run() {
    const pending = [];
    const cpu = { runState: 2, interruptRequested: 0 };
    const writes = [];
    const host = {
        cpu,
        busWriteWord(address, value) {
            writes.push([address, value]);
            return 0;
        },
        scheduleCallback(fn, ...args) {
            pending.push({ fn, args });
        },
    };

    const machine = new Machine({}, host);
    const rk = new Rk11(machine, "rk0", {});
    machine.addDevice(rk);

    let releaseRead;
    let readStarted;
    const started = new Promise((resolve) => { readStarted = resolve; });
    machine.mountDrive("rk0.dsk", {
        readBlock() {
            readStarted();
            return new Promise((resolve) => { releaseRead = resolve; });
        },
    });

    const controlBlock = rk._controlBlockFor(0);
    // Enable the RK11 command-completion interrupt and clear READY while
    // the simulated transfer is in progress.
    rk.rkcs = 0x0040;

    // Start a real DiskService cache miss while the guest is in WAIT.
    const transfer = machine.disk.io(controlBlock, OP_READ, 0, 0, 2, null);
    await started;
    assert.strictEqual(typeof machine.disk.waitForIdle, "function",
        "DiskService exposes a barrier for outstanding provider continuations");
    assert.strictEqual(machine.disk.pendingIOCount(), 1,
        "the provider cache miss is visible as pending I/O");
    let becameIdle = false;
    const idle = machine.disk.waitForIdle().then(() => { becameIdle = true; });
    await Promise.resolve();
    assert.strictEqual(becameIdle, false,
        "waitForIdle does not resolve while the provider read is outstanding");
    assert.strictEqual(cpu.runState, 2, "guest remains in WAIT during provider I/O");
    assert.strictEqual(pending.length, 0, "no completion exists before the provider resolves");

    releaseRead(new Uint8Array([0x34, 0x12]));
    await idle;
    assert.strictEqual(machine.disk.pendingIOCount(), 0,
        "the cache-miss continuation leaves the pending set after callback enqueue");
    assert.strictEqual(pending.length, 1,
        "waitForIdle resolves only after the CPU-context continuation is queued");
    await transfer;
    // The async cache-miss continuation is now queued for CPU-context
    // execution. It must not mutate guest memory or the RK11 controller yet.
    assert.strictEqual(pending.length, 1, "cache-miss continuation is queued");
    assert.strictEqual(writes.length, 0, "guest memory is untouched before callback dispatch");
    assert.strictEqual(rk.rkcs & 0x0080, 0, "RK11 READY remains clear before dispatch");
    assert.strictEqual(cpu.runState, 2, "queued completion alone does not wake WAIT");

    // This is the same FIFO drain contract exposed by iopage adapters.
    while (pending.length) {
        const item = pending.shift();
        item.fn(...item.args);
    }

    assert.deepStrictEqual(writes, [[0, 0x1234]],
        "disk continuation copies the loaded word into guest memory");
    assert.ok(rk.rkcs & 0x0080, "RK11 completion callback sets READY");
    assert.strictEqual(cpu.interruptRequested, 1,
        "RK11 completion callback requests the CPU interrupt");
    assert.strictEqual(cpu.runState, 0,
        "RK11 interrupt request wakes the guest from WAIT");

    // Characterize the companion lifecycle edge: resetting a controller
    // while its provider read is in flight does not invalidate the queued
    // DiskService continuation. The eventual callback can still DMA into
    // guest memory after the controller has been reset.
    {
        const resetPending = [];
        const resetCpu = { runState: 2, interruptRequested: 0 };
        const resetWrites = [];
        const resetHost = {
            cpu: resetCpu,
            busWriteWord(address, value) {
                resetWrites.push([address, value]);
                return 0;
            },
            scheduleCallback(fn, ...args) {
                resetPending.push({ fn, args });
            },
        };
        const resetMachine = new Machine({}, resetHost);
        const resetRk = new Rk11(resetMachine, "rk0", {});
        resetMachine.addDevice(resetRk);

        let releaseResetRead;
        let resetReadStarted;
        const resetStarted = new Promise((resolve) => { resetReadStarted = resolve; });
        resetMachine.mountDrive("rk0.dsk", {
            readBlock() {
                resetReadStarted();
                return new Promise((resolve) => { releaseResetRead = resolve; });
            },
        });

        const resetControlBlock = resetRk._controlBlockFor(0);
        resetRk.rkcs = 0x0040;
        const resetTransfer = resetMachine.disk.io(
            resetControlBlock, OP_READ, 0, 0, 2, null);
        await resetStarted;

        resetRk.reset();
        assert.strictEqual(resetWrites.length, 0,
            "no DMA has occurred when the controller is reset during provider I/O");

        releaseResetRead(new Uint8Array([0x78, 0x56]));
        await resetTransfer;
        while (resetPending.length) {
            const item = resetPending.shift();
            item.fn(...item.args);
        }

        assert.deepStrictEqual(resetWrites, [[0, 0x5678]],
            "the uncancelled disk continuation still performs DMA after controller reset");
    }

    // Pin scheduler policy across the new ownership boundaries.
    const cpuSource = fs.readFileSync(path.join(ROOT, "src", "pdp11.js"), "utf8");
    const driverSource = fs.readFileSync(
        path.join(ROOT, "src", "core", "cpu-runtime-driver.js"), "utf8");
    const processorAt = cpuSource.indexOf("function pdp11Processor()");
    const driverCallAt = cpuSource.indexOf("pdp11CpuRuntimeDriver.runPass()", processorAt);
    const timersAt = driverSource.indexOf("options.processPendingTimers()");
    const waitGuardAt = driverSource.indexOf("if (cpu.runState === states.WAIT)");
    const waitDrainAt = driverSource.indexOf("options.processPendingCallbacks()", waitGuardAt);
    const executeAt = cpuSource.indexOf("function executePdp11Instructions()");
    const runCallbackAt = cpuSource.indexOf("iopage.processPendingCallbacks()", executeAt);
    const runTimersAt = cpuSource.indexOf("iopage.processPendingTimers()", executeAt);
    const runEndAt = cpuSource.indexOf("while (CPU.runState === STATE_RUN);", executeAt);
    assert.ok(processorAt >= 0 && driverCallAt > processorAt,
        "pdp11Processor delegates to the runtime driver");
    assert.ok(timersAt >= 0 && waitGuardAt > timersAt && waitDrainAt > waitGuardAt,
        "due device deadlines are processed before WAIT completions");
    assert.ok(executeAt >= 0 && runCallbackAt > executeAt &&
        runTimersAt > runCallbackAt && runEndAt > runTimersAt,
        "RUN/STEP retains callback then deadline servicing per instruction");

    console.log("disk-callback-wait.test.js: current WAIT callback deferral characterized");
}

run().catch((error) => {
    console.error("disk-callback-wait.test.js:", error);
    process.exitCode = 1;
});
