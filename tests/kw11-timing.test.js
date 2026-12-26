#!/usr/bin/env node
"use strict";

// Characterize KW11-P's current 50 Hz tick and interrupt semantics before
// moving its periodic host interval onto the machine deadline queue.
const assert = require("assert");
require("../src/emulation-control.js");
const { Kw11 } = require("../src/devices/kw11.js");

function run() {
    const intervals = new Map();
    let nextId = 0;
    const io = {
        setInterval(fn, delay) {
            const id = ++nextId;
            intervals.set(id, { fn, delay });
            return id;
        },
        clearInterval(id) { intervals.delete(id); },
    };
    const cpu = { interruptRequested: 0, runState: 2 }; // STATE_WAIT
    const machine = { io, host: { cpu } };
    const clock = new Kw11(machine, "timing-test", { tickMs: 20 });

    assert.strictEqual(intervals.size, 1, "one periodic clock is armed");
    const timer = intervals.values().next().value;
    assert.strictEqual(timer.delay, 20, "KW11-P ticks at 50 Hz");

    // MON is asserted on every tick, but no interrupt is requested unless IE
    // is enabled.
    clock.csr = 0;
    timer.fn();
    assert.strictEqual(clock.csr & 0x80, 0x80, "tick asserts MON");
    assert.strictEqual(clock.iMask, 0, "tick without IE does not request interrupt");
    assert.strictEqual(cpu.interruptRequested, 0, "tick without IE leaves CPU alone");
    assert.strictEqual(cpu.runState, 2, "tick without IE does not wake WAIT");

    // With IE set, a tick requests the clock interrupt and wakes a waiting CPU.
    clock.csr |= 0x40;
    cpu.interruptRequested = 0;
    cpu.runState = 2;
    timer.fn();
    assert.strictEqual(clock.csr & 0xC0, 0xC0, "tick preserves IE and asserts MON");
    assert.strictEqual(clock.iMask, 1, "tick sets the interrupt mask");
    assert.strictEqual(cpu.interruptRequested, 1, "tick requests the CPU interrupt");
    assert.strictEqual(cpu.runState, 0, "tick wakes a waiting CPU");

    // Reset clears IE and the pending request state but leaves the periodic
    // clock armed; the next tick only reasserts MON.
    clock.reset();
    assert.strictEqual(intervals.size, 1, "reset keeps one periodic clock armed");
    assert.strictEqual(clock.csr, 0x80, "reset restores MON and clears IE");
    assert.strictEqual(clock.iMask, 0, "reset clears the interrupt mask");
    cpu.interruptRequested = 0;
    cpu.runState = 2;
    timer.fn();
    assert.strictEqual(clock.csr, 0x80, "post-reset tick asserts MON only");
    assert.strictEqual(cpu.interruptRequested, 0, "post-reset tick does not interrupt");

    global.EmulationControl.pause();
    assert.strictEqual(intervals.size, 0, "host pause cancels the periodic clock");
    global.EmulationControl.resume();
    assert.strictEqual(intervals.size, 1, "host resume arms exactly one periodic clock");
    global.EmulationControl.pause();
    console.log("kw11-timing.test.js: all tests passed");
}

run();
