#!/usr/bin/env node
"use strict";

const assert = require("assert");
const { ConsoleDL11 } = require("../src/devices/dl11.js");

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const XCSR = 0o4;
const XBUF = 0o6;
const RBUF = 0o2;
const DONE = 0x80;
const IE = 0x40;

function makeDevice(baudRate = 300) {
    const cpu = { interruptRequested: 0, runState: 2 };
    const machine = {
        host: { cpu },
        io: {
            setTimer: (fn, ms) => setTimeout(fn, ms),
            clearTimer: (handle) => clearTimeout(handle),
        },
    };
    return { dev: new ConsoleDL11(machine, "console", { unit: 0, vector: 0o60, baudRate }), cpu };
}

async function run() {
    // TX is busy for one 10-bit serial frame, and IE raises the IRQ only
    // when the frame has completed (not immediately on XBUF write).
    {
        const { dev, cpu } = makeDevice(300); // ~33.3 ms per character
        dev.access(XBUF, 0x41, false);
        dev.access(XCSR, IE, false);
        assert.strictEqual(dev.xcsr & DONE, 0, "TX must become busy after XBUF write");
        assert.strictEqual(cpu.interruptRequested, 0, "TX interrupt must not fire early");
        await delay(10);
        assert.strictEqual(dev.access(XCSR, -1, false) & DONE, 0, "TX remains busy before frame deadline");
        await delay(40);
        assert.ok(dev.access(XCSR, -1, false) & DONE, "TX becomes ready after one frame");
        assert.strictEqual(cpu.interruptRequested, 1, "TX completion requests an interrupt");
        assert.strictEqual(dev.poll(true), 0o64, "TX interrupt vector is vector + 4");
    }

    // RX queue uses the same configured frame time.
    {
        const { dev } = makeDevice(300);
        dev.receive([0x41, 0x42]);
        assert.strictEqual(dev.access(RBUF, -1, false), 0x41, "first RX byte is delivered immediately");
        await delay(10);
        assert.strictEqual(dev.rcsr & DONE, 0, "second RX byte is not delivered before a frame");
        await delay(35);
        assert.strictEqual(dev.rcsr & DONE, DONE, "second RX byte arrives after a frame");
        assert.strictEqual(dev.access(RBUF, -1, false), 0x42, "second RX byte is preserved");
    }

    // Callers without an explicit baud setting retain the legacy
    // poll-count TX cadence; the RX fallback remains a 3 ms timer.
    {
        const { dev } = makeDevice(0);
        dev.access(XBUF, 0x41, false);
        assert.strictEqual(dev.xcsr & DONE, 0, "legacy TX starts busy");
        assert.strictEqual(dev.access(XCSR, -1, false) & DONE, 0, "legacy TX remains busy after poll 1");
        assert.strictEqual(dev.access(XCSR, -1, false) & DONE, 0, "legacy TX remains busy after poll 2");
        assert.ok(dev.access(XCSR, -1, false) & DONE, "legacy TX completes after poll 3");
    }

    // An in-flight transmit resumes with its remaining time after restore.
    {
        const { dev } = makeDevice(300);
        dev.access(XBUF, 0x41, false);
        const snapshot = dev.snapshot();
        assert.ok(snapshot.xreadyRemainingMs > 0, "snapshot stores remaining TX time");
        dev.reset();
        dev.restore(snapshot);
        assert.strictEqual(dev.xcsr & DONE, 0, "restored transmitter remains busy");
        await delay(45);
        assert.ok(dev.access(XCSR, -1, false) & DONE, "restored TX eventually completes");
    }

    console.log("dl11 baud tests: all passed");
}

run().catch((err) => {
    console.error(err);
    process.exit(1);
});
