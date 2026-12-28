/*
 * core/machine-control.js — primitive guest CPU execution commands.
 *
 * Front-panel interlocks, power, boot/reboot orchestration and host pause
 * remain owned by their respective adapters and services.
 */
(function (global) {
    "use strict";

    function createMachineControl(options) {
        if (!options || !options.cpu || !options.states ||
            options.states.RUN === undefined ||
            options.states.STEP === undefined ||
            options.states.HALT === undefined) {
            throw new TypeError("Machine control requires CPU state and RUN/STEP/HALT values");
        }

        const cpu = options.cpu;
        const states = options.states;

        function run() {
            cpu.runState = states.RUN;
        }

        function step() {
            cpu.runState = states.STEP;
        }

        function halt() {
            cpu.runState = states.HALT;
        }

        return { run: run, step: step, halt: halt };
    }

    const api = { createMachineControl: createMachineControl };
    if (typeof module !== "undefined" && module.exports) module.exports = api;
    if (global) {
        global.yapdpCore = global.yapdpCore || {};
        global.yapdpCore.createMachineControl = createMachineControl;
    }
})(typeof window !== "undefined" ? window : globalThis);
