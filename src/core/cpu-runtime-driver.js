/*
 * core/cpu-runtime-driver.js — CPU pass orchestration.
 *
 * The driver owns guest-state dispatch and service ordering. Instruction
 * execution remains in the PDP-11 core and is supplied as a callback.
 */
(function (global) {
    "use strict";

    function createCpuRuntimeDriver(options) {
        if (!options || !options.cpu || !options.states ||
            typeof options.isPaused !== "function" ||
            !options.resetDelayController ||
            typeof options.resetDelayController.isDue !== "function" ||
            typeof options.resetDelayController.clear !== "function" ||
            typeof options.processPendingTimers !== "function" ||
            typeof options.processPendingCallbacks !== "function" ||
            typeof options.executeInstructions !== "function" ||
            typeof options.schedule !== "function" ||
            typeof options.updateLights !== "function") {
            throw new TypeError("CPU runtime driver requires machine state and pass services");
        }

        const cpu = options.cpu;
        const states = options.states;
        const resetDelayController = options.resetDelayController;

        function runPass() {
            if (options.isPaused()) return;

            // Complete guest RESET only at the scheduler safe point.
            if (cpu.runState === states.RESET && resetDelayController.isDue()) {
                resetDelayController.clear();
                cpu.runState = states.RUN;
            }

            cpu.stepActive = cpu.runState === states.STEP ? 1 : 0;
            if (cpu.runState === states.RUN && cpu.haltReason) {
                cpu.haltReason = null;
            }

            // Deadlines precede async completions; completions may wake WAIT.
            options.processPendingTimers();
            if (cpu.runState === states.WAIT) {
                options.processPendingCallbacks();
            }

            if (cpu.runState === states.RUN || cpu.runState === states.STEP) {
                options.executeInstructions();
            }

            let nextTick = 4;
            if (typeof options.nextTimerDelay === "function") {
                const due = options.nextTimerDelay();
                if (typeof due === "number" && due >= 0 && due < nextTick) {
                    nextTick = due;
                }
            }
            options.schedule(nextTick);
            options.updateLights();
        }

        return { runPass: runPass };
    }

    const api = { createCpuRuntimeDriver: createCpuRuntimeDriver };
    if (typeof module !== "undefined" && module.exports) module.exports = api;
    if (global) {
        global.yapdpCore = global.yapdpCore || {};
        global.yapdpCore.createCpuRuntimeDriver = createCpuRuntimeDriver;
    }
})(typeof window !== "undefined" ? window : globalThis);
