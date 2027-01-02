#!/usr/bin/env node
"use strict";

// Specify the desired KW11-P contract when driven by the machine deadline
// queue: ticks are delivered only by queue.drain(), re-arm for the next
// 20 ms period, and host pause cancels the queued event.
const assert = require("assert");
require("../src/emulation-control.js");
const { Kw11 } = require("../src/devices/kw11.js");
const { createDeadlineQueue } = require("../src/core/deadline-queue.js");

function run() {
    let now = 1000;
    const queue = createDeadlineQueue(() => now);
    const hostTimers = [];
    const io = {
        now: () => now,
        deadlines: queue,
        setInterval(fn, ms) {
            hostTimers.push({ fn, ms });
            return hostTimers.length;
        },
        clearInterval() {},
    };
    const cpu = { interruptRequested: 0, runState: 2 }; // STATE_WAIT
    const machine = { io, host: { cpu } };
    const clock = new Kw11(machine, "deadline-test", { tickMs: 20 });

    assert.strictEqual(hostTimers.length, 0,
        "queue-backed KW11 must not create a host interval");
    assert.strictEqual(queue.size, 1, "one clock deadline is armed");
    assert.strictEqual(queue.nextDue, 1020, "first tick is due after 20 ms");

    clock.csr = 0x40; // IE enabled, MON clear until tick
    now = 1019;
    assert.strictEqual(queue.drain(), 0, "tick is not delivered early");
    assert.strictEqual(clock.csr, 0x40, "CSR is unchanged before the deadline");
    assert.strictEqual(cpu.runState, 2, "WAIT remains asleep before the tick");

    now = 1020;
    assert.strictEqual(queue.drain(), 1, "one tick is delivered at the deadline");
    assert.strictEqual(clock.csr, 0xC0, "tick asserts MON and preserves IE");
    assert.strictEqual(clock.iMask, 1, "tick requests the clock interrupt");
    assert.strictEqual(cpu.interruptRequested, 1, "CPU interrupt is requested");
    assert.strictEqual(cpu.runState, 0, "WAIT is woken by the clock interrupt");
    assert.strictEqual(queue.size, 1, "periodic clock re-arms exactly one deadline");
    assert.strictEqual(queue.nextDue, 1040,
        "next tick preserves the 20 ms cadence from the delivered deadline");

    // RESET restarts the current periodic interval, matching the old
    // _startTimer() behaviour, while clearing the guest-visible interrupt.
    now = 1025;
    clock.reset();
    assert.strictEqual(clock.csr, 0x80, "reset restores MON and clears IE");
    assert.strictEqual(clock.iMask, 0, "reset clears the interrupt mask");
    assert.strictEqual(queue.size, 1, "reset leaves one clock deadline");
    assert.strictEqual(queue.nextDue, 1045, "reset restarts a 20 ms period");

    global.EmulationControl.pause();
    assert.strictEqual(queue.size, 0, "host pause cancels the queued clock event");
    now = 5000;
    global.EmulationControl.resume();
    assert.strictEqual(queue.size, 1, "host resume arms one clock event");
    assert.strictEqual(queue.nextDue, 5020,
        "host resume starts a fresh 20 ms interval, not a stale deadline");

    global.EmulationControl.pause();
    assert.strictEqual(queue.size, 0, "final pause leaves no queued clock event");
    console.log("kw11-deadline.test.js: all tests passed");
}

run();
