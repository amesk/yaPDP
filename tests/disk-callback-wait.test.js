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

    // Replacing a provider while its old read is pending must not let the
    // old provider's bytes populate the replacement drive. The first
    // continuation is allowed to finish, but its retry must resolve against
    // the currently mounted provider for this URL.
    {
        const replacePending = [];
        const replaceWrites = [];
        const replaceHost = {
            busWriteWord(address, value) {
                replaceWrites.push([address, value]);
                return 0;
            },
            scheduleCallback(fn, ...args) {
                replacePending.push({ fn, args });
            },
        };
        const replaceMachine = new Machine({}, replaceHost);
        const replaceRk = new Rk11(replaceMachine, "rk0", {});
        replaceMachine.addDevice(replaceRk);

        let releaseOldRead;
        let oldReadStarted;
        const oldStarted = new Promise((resolve) => { oldReadStarted = resolve; });
        let newReadCalls = 0;
        replaceMachine.mountDrive("rk0.dsk", {
            readBlock() {
                oldReadStarted();
                return new Promise((resolve) => { releaseOldRead = resolve; });
            },
        });

        const replaceControlBlock = replaceRk._controlBlockFor(0);
        const replaceTransfer = replaceMachine.disk.io(
            replaceControlBlock, OP_READ, 0, 0, 2, null);
        await oldStarted;

        replaceMachine.mountDrive("rk0.dsk", {
            readBlock() {
                newReadCalls++;
                return Promise.resolve(new Uint8Array([0xBC, 0x9A]));
            },
        });

        releaseOldRead(new Uint8Array([0x78, 0x56]));
        await replaceTransfer;
        assert.strictEqual(replacePending.length, 1,
            "the old provider continuation only queues a retry");

        const retry = replacePending.shift();
        await retry.fn(...retry.args);
        assert.strictEqual(newReadCalls, 1,
            "the retry reads from the replacement provider");

        while (replacePending.length) {
            const item = replacePending.shift();
            await item.fn(...item.args);
        }

        assert.deepStrictEqual(replaceWrites, [[0, 0x9ABC]],
            "only replacement-provider bytes reach guest memory");
    }

    // A snapshot must wait for periodic provider write-back already in flight.
    {
        const flushCalls = [];
        const flushCpu = { runState: 2, interruptRequested: 0 };
        const flushHost = { cpu: flushCpu, scheduleCallback() {} };
        const flushMachine = new Machine({}, flushHost);
        const flushRk = new Rk11(flushMachine, "rk0", {});
        flushMachine.addDevice(flushRk);
        let releaseWrite;
        flushMachine.mountDrive("rk0.dsk", {
            writeBlock(block, bytes) {
                flushCalls.push({ block, bytes: new Uint8Array(bytes) });
                return new Promise((resolve) => { releaseWrite = resolve; });
            },
        });
        const flushControlBlock = flushRk._controlBlockFor(0);
        const flushDrive = flushMachine.disk.drives["rk0.dsk"];
        flushDrive.cache[0] = new Uint16Array(131072 >>> 1);
        flushDrive.cache[0][0] = 0x1234;
        flushMachine.disk.markDirty(flushControlBlock, 0);

        const firstFlush = flushMachine.disk.flushDrive("rk0.dsk");
        const idle = flushMachine.disk.waitForIdle();
        assert.strictEqual(flushMachine.disk.pendingFlushCount(), 1,
            "provider write-back is included in the disk idle barrier");
        assert.strictEqual(flushDrive.dirty.has(0), true,
            "dirty state remains until provider persistence succeeds");
        const overlappingFlush = flushMachine.disk.flushDrive("rk0.dsk");
        await Promise.resolve();
        assert.strictEqual(flushCalls.length, 1,
            "overlapping periodic and snapshot flushes share one provider write");

        // A second guest write while the first write-back is pending must not
        // be erased when the older bytes finish persisting.
        flushDrive.cache[0][0] = 0x5678;
        flushMachine.disk.markDirty(flushControlBlock, 0);
        releaseWrite();
        await Promise.all([firstFlush, overlappingFlush, idle]);
        assert.strictEqual(flushMachine.disk.pendingFlushCount(), 0,
            "the idle barrier includes completion of provider write-back");
        assert.strictEqual(flushDrive.dirty.has(0), true,
            "a newer write to the same block remains dirty after the older flush");

        let releaseSecondWrite;
        let secondWriteBytes;
        flushDrive.provider.writeBlock = (block, bytes) => {
            secondWriteBytes = new Uint8Array(bytes);
            return new Promise((resolve) => { releaseSecondWrite = resolve; });
        };
        const secondFlush = flushMachine.disk.flushDrive("rk0.dsk");
        await Promise.resolve();
        assert.strictEqual(secondWriteBytes[0], 0x78,
            "the retry persists the newer cache contents");
        releaseSecondWrite();
        await secondFlush;
        assert.strictEqual(flushDrive.dirty.has(0), false,
            "the latest successful write-back clears its own dirty generation");
    }

    // Unmounting a drive does not cancel an already pending provider read.
    // The old record receives the fetched bytes, but the queued retry resolves
    // the URL again and implicitly mounts an empty provider. This currently
    // completes the guest transfer with zero rather than cancelling it.
    {
        const unmountPending = [];
        const unmountWrites = [];
        const unmountHost = {
            busWriteWord(address, value) {
                unmountWrites.push([address, value]);
                return 0;
            },
            scheduleCallback(fn, ...args) {
                unmountPending.push({ fn, args });
            },
        };
        const unmountMachine = new Machine({}, unmountHost);
        const unmountRk = new Rk11(unmountMachine, "rk0", {});
        unmountMachine.addDevice(unmountRk);

        let releaseUnmountRead;
        let unmountReadStarted;
        const unmountStarted = new Promise((resolve) => { unmountReadStarted = resolve; });
        unmountMachine.mountDrive("rk0.dsk", {
            readBlock() {
                unmountReadStarted();
                return new Promise((resolve) => { releaseUnmountRead = resolve; });
            },
        });
        const oldDrive = unmountMachine.disk.drives["rk0.dsk"];
        const unmountTransfer = unmountMachine.disk.io(
            unmountRk._controlBlockFor(0), OP_READ, 0, 0, 2, null);
        await unmountStarted;

        unmountMachine.disk.unmountDrive("rk0.dsk");
        assert.strictEqual(unmountMachine.disk.hasDrive("rk0.dsk"), false,
            "unmount removes the active drive record immediately");

        releaseUnmountRead(new Uint8Array([0x34, 0x12]));
        await unmountTransfer;
        assert.strictEqual(oldDrive.cache[0][0], 0x1234,
            "the pending read still fills the detached drive record");

        while (unmountPending.length) {
            const item = unmountPending.shift();
            await item.fn(...item.args);
        }

        assert.notStrictEqual(unmountMachine.disk.drives["rk0.dsk"], oldDrive,
            "the queued retry implicitly mounts a new drive record");
        assert.deepStrictEqual(unmountWrites, [[0, 0]],
            "the transfer currently completes from the implicit empty provider");
    }

    // A failed provider flush followed by unmount leaves dirty data on the
    // detached record. The service no longer exposes that record by URL, so
    // a later mount starts with a fresh cache and cannot discover those marks.
    {
        const failedFlushMachine = new Machine({}, {});
        const failedFlushRk = new Rk11(failedFlushMachine, "rk0", {});
        failedFlushMachine.addDevice(failedFlushRk);
        let rejectProviderWrite;
        failedFlushMachine.mountDrive("rk0.dsk", {
            writeBlock() {
                return new Promise((resolve, reject) => { rejectProviderWrite = reject; });
            },
        });
        const failedDrive = failedFlushMachine.disk.drives["rk0.dsk"];
        failedDrive.cache[0] = new Uint16Array(131072 >>> 1);
        failedDrive.cache[0][0] = 0xBEEF;
        failedFlushMachine.disk.markDirty(failedFlushRk._controlBlockFor(0), 0);

        const failedFlush = failedFlushMachine.disk.flushDrive("rk0.dsk");
        await Promise.resolve();
        failedFlushMachine.disk.unmountDrive("rk0.dsk");
        rejectProviderWrite(new Error("simulated provider write failure"));
        await assert.rejects(failedFlush, /simulated provider write failure/);
        await failedFlushMachine.disk.waitForIdle();

        assert.strictEqual(failedDrive.dirty.has(0), true,
            "failed persistence keeps the dirty mark on the old drive record");
        assert.strictEqual(failedFlushMachine.disk.hasDrive("rk0.dsk"), false,
            "unmount makes the dirty record unreachable through DiskService");
        failedFlushMachine.mountDrive("rk0.dsk", {
            writeBlock() { return Promise.resolve(); },
        });
        assert.strictEqual(failedFlushMachine.disk.dirtyBlockCount("rk0.dsk"), 0,
            "remount does not recover dirty blocks from the detached record");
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
