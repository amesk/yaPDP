#!/usr/bin/env node
/**
 * Guest RESET timing across host pause.
 *
 * The delay controller is extracted from the production CPU module and driven
 * by a fake monotonic clock. Source assertions pin its integration at the
 * scheduler safe point and the EmulationControl lifecycle.
 */
"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.join(__dirname, "..");
const cpuSource = fs.readFileSync(path.join(ROOT, "src", "pdp11.js"), "utf8");

function loadFactory() {
    const start = cpuSource.indexOf("function createResetDelayController(nowFn) {");
    const end = cpuSource.indexOf("\nvar resetDelayController =", start);
    assert.ok(start >= 0 && end > start, "RESET delay controller factory is present");
    const sandbox = {};
    vm.runInNewContext(cpuSource.slice(start, end) +
        "\nthis.createResetDelayController = createResetDelayController;", sandbox);
    return sandbox.createResetDelayController;
}

function controllerContract() {
    let now = 1000;
    const create = loadFactory();
    const delay = create(() => now);

    assert.strictEqual(delay.isDue(), false, "no RESET interval is armed initially");
    delay.start(60);
    now += 25;
    assert.strictEqual(delay.isDue(), false, "RESET remains active before 60 ms");
    assert.strictEqual(delay.getRemainingMs(), 35);

    delay.pause();
    assert.strictEqual(delay.getRemainingMs(), 35,
        "host pause captures the exact remaining RESET interval");
    now += 5000;
    assert.strictEqual(delay.isDue(), false,
        "wall-clock time during host pause does not complete guest RESET");
    assert.strictEqual(delay.getRemainingMs(), 35);

    delay.resume();
    now += 34;
    assert.strictEqual(delay.isDue(), false,
        "resume does not shorten the remaining guest RESET interval");
    now += 1;
    assert.strictEqual(delay.isDue(), true,
        "RESET becomes due after the preserved remainder elapses");
    delay.clear();
    assert.strictEqual(delay.isDue(), false, "completed RESET interval is cleared");
    assert.strictEqual(delay.getRemainingMs(), 0);

    // Repeated pause/resume cycles preserve the remaining duration.
    delay.start(60);
    now += 10;
    delay.pause();
    now += 100;
    delay.resume();
    now += 10;
    delay.pause();
    assert.strictEqual(delay.getRemainingMs(), 40);
    now += 1000;
    delay.resume();
    now += 39;
    assert.strictEqual(delay.isDue(), false);
    now += 1;
    assert.strictEqual(delay.isDue(), true);

    // Starting while paused retains the full duration until resume.
    delay.pause();
    delay.start(60);
    now += 100;
    assert.strictEqual(delay.getRemainingMs(), 60);
    delay.resume();
    now += 60;
    assert.strictEqual(delay.isDue(), true);
    delay.clear();


    // A repeated guest RESET instruction restarts the full hardware interval.
    delay.start(60);
    now += 45;
    assert.strictEqual(delay.getRemainingMs(), 15);
    delay.start(60);
    assert.strictEqual(delay.getRemainingMs(), 60,
        "a repeated RESET replaces the previous deadline with a fresh interval");
    now += 59;
    assert.strictEqual(delay.isDue(), false,
        "the replaced deadline cannot complete the newer RESET");
    now += 1;
    assert.strictEqual(delay.isDue(), true,
        "the repeated RESET completes only after its own full interval");
    delay.clear();
    delay.clear();
    assert.strictEqual(delay.getRemainingMs(), 0,
        "repeated clear remains harmless");

    console.log("PASS RESET delay controller: monotonic timing and pause accounting");
}

function cpuIntegration() {
    const driverSource = fs.readFileSync(
        path.join(ROOT, "src", "core", "cpu-runtime-driver.js"), "utf8");
    const procAt = cpuSource.indexOf("function pdp11Processor()");
    const pauseAt = cpuSource.indexOf('EmulationControl.register("pdp11"');
    const resetAt = cpuSource.indexOf("case 5: // RESET 000005");
    const resetEnd = cpuSource.indexOf("case 2: // RTI 000002", resetAt);
    assert.ok(procAt >= 0 && pauseAt >= 0 && resetAt >= 0 && resetEnd > resetAt);
    const processor = cpuSource.slice(procAt, pauseAt);
    const pauseHandlers = cpuSource.slice(pauseAt);
    const resetInstruction = cpuSource.slice(resetAt, resetEnd);
    const pauseGuard = driverSource.indexOf("if (options.isPaused()) return;");
    const dueCheck = driverSource.indexOf(
        "cpu.runState === states.RESET && resetDelayController.isDue()");
    const clearAt = driverSource.indexOf("resetDelayController.clear();", dueCheck);
    const resumeAt = driverSource.indexOf("cpu.runState = states.RUN;", clearAt);
    assert.ok(pauseGuard >= 0 && dueCheck > pauseGuard && clearAt > dueCheck && resumeAt > clearAt,
        "driver checks host pause before completing guest RESET at its safe point");
    assert.ok(processor.includes("pdp11CpuRuntimeDriver.runPass()") &&
        processor.includes("resetDelayController: resetDelayController"),
        "production processor delegates to a driver wired to the RESET controller");
    assert.ok(resetInstruction.includes("resetDelayController.start(60);"));
    assert.ok(!resetInstruction.includes("setTimeout"));
    const pauseHandler = pauseHandlers.slice(0, pauseHandlers.indexOf("resume: function"));
    const resumeHandler = pauseHandlers.slice(pauseHandlers.indexOf("resume: function"));
    assert.ok(pauseHandler.indexOf("resetDelayController.pause();") <
        pauseHandler.indexOf("cancelPdp11Processor();"),
        "host pause freezes RESET time before cancelling the scheduler");
    assert.ok(resumeHandler.indexOf("resetDelayController.resume();") <
        resumeHandler.indexOf("schedulePdp11Processor(0);"),
        "host resume restores RESET time before restarting the scheduler");
    console.log("PASS RESET CPU integration: driver safe-point completion and host lifecycle wiring");
}

function pauseResumeSchedulerIntegration() {
    const { createHostScheduler } = require("../src/core/host-scheduler.js");
    const { createCpuRuntimeDriver } = require("../src/core/cpu-runtime-driver.js");
    const createDelay = loadFactory();
    const emulationSource = fs.readFileSync(
        path.join(ROOT, "src", "emulation-control.js"), "utf8");

    let now = 2000;
    let nextTimerId = 1;
    const timers = new Map();
    const cleared = [];
    const store = new Map();
    const root = {
        sessionStorage: {
            getItem: key => store.has(key) ? store.get(key) : null,
            setItem: (key, value) => store.set(key, String(value)),
            removeItem: key => store.delete(key)
        },
        document: { documentElement: { classList: { toggle() {} } } },
        CustomEvent: function (type, options) {
            this.type = type;
            this.detail = options && options.detail;
        }
    };
    vm.runInNewContext(emulationSource, { window: root });
    const control = root.EmulationControl;
    const resetDelay = createDelay(() => now);
    const cpu = { runState: 1, stepActive: 0, haltReason: null };
    const states = { RUN: 0, RESET: 1, WAIT: 2, HALT: 3, STEP: 4 };
    const scheduler = createHostScheduler({
        setTimeout(fn, delay) {
            const handle = { id: nextTimerId++, fn, delay };
            timers.set(handle.id, handle);
            return handle;
        },
        clearTimeout(handle) {
            if (timers.delete(handle.id)) cleared.push(handle.id);
        },
        isPaused: control.isPaused,
        onWake: () => driver.runPass()
    });
    const driver = createCpuRuntimeDriver({
        cpu, states,
        isPaused: control.isPaused,
        resetDelayController: resetDelay,
        processPendingTimers() {},
        processPendingCallbacks() {},
        executeInstructions() {},
        schedule: delay => scheduler.schedule(delay),
        updateLights() {}
    });

    control.register("pdp11", {
        pause() {
            resetDelay.pause();
            scheduler.cancel();
        },
        resume() {
            resetDelay.resume();
            scheduler.schedule(0);
        }
    });

    resetDelay.start(60);
    assert.strictEqual(scheduler.schedule(4), true);
    now += 25;
    assert.strictEqual(control.pause(), true);
    assert.strictEqual(control.pause(), false, "repeated host pause is idempotent");
    assert.strictEqual(cpu.runState, states.RESET);
    assert.strictEqual(resetDelay.getRemainingMs(), 35);
    assert.strictEqual(scheduler.hasPending, false);
    assert.strictEqual(timers.size, 0);

    now += 5000;
    assert.strictEqual(resetDelay.isDue(), false,
        "host wall time cannot complete guest RESET while paused");
    assert.strictEqual(scheduler.schedule(0), false,
        "a stray scheduler request cannot wake a paused machine");

    assert.strictEqual(control.resume(), true);
    assert.strictEqual(control.resume(), false, "repeated host resume is idempotent");
    assert.strictEqual(scheduler.hasPending, true);
    assert.strictEqual([...timers.values()][0].delay, 0);

    function fireNext() {
        const handle = [...timers.values()][0];
        assert.ok(handle, "a scheduler wake is pending");
        timers.delete(handle.id);
        handle.fn();
    }

    fireNext();
    assert.strictEqual(cpu.runState, states.RESET,
        "resume does not complete RESET before the preserved remainder");
    assert.strictEqual(scheduler.hasPending, true);
    now += 34;
    fireNext();
    assert.strictEqual(cpu.runState, states.RESET,
        "RESET remains active one millisecond before its deadline");
    now += 1;
    fireNext();
    assert.strictEqual(cpu.runState, states.RUN,
        "the first safe point at the resumed deadline completes RESET");
    assert.strictEqual(resetDelay.isDue(), false);
    assert.strictEqual(scheduler.hasPending, true,
        "the CPU pass rearms exactly one next host wake-up");

    control.pause();
    assert.strictEqual(scheduler.hasPending, false);
    assert.ok(cleared.length >= 1, "pause cancels the outstanding host wake-up");
    console.log("PASS RESET/pause integration: one scheduler wake and preserved guest interval");
}

controllerContract();
cpuIntegration();
pauseResumeSchedulerIntegration();
console.log("\nAll RESET pause tests passed.");
