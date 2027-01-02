/*
 * core/host-scheduler.js — host timer lifecycle for the CPU execution loop.
 *
 * This module owns only one pending host wake-up. It does not own guest time,
 * device deadlines, instruction execution, or CPU run state.
 */
(function (global) {
    "use strict";

    function createHostScheduler(options) {
        if (!options || typeof options.setTimeout !== "function" ||
            typeof options.clearTimeout !== "function" ||
            typeof options.onWake !== "function") {
            throw new TypeError("host scheduler requires setTimeout, clearTimeout and onWake");
        }

        const setTimer = options.setTimeout;
        const clearTimer = options.clearTimeout;
        const isPaused = typeof options.isPaused === "function"
            ? options.isPaused : function () { return false; };
        const onWake = options.onWake;
        let timer = null;

        function schedule(delay) {
            if (isPaused() || timer !== null) return false;
            timer = setTimer(function () {
                // Detach before dispatch: onWake may schedule the next slice.
                timer = null;
                onWake();
            }, delay);
            return true;
        }

        function cancel() {
            if (timer === null) return false;
            clearTimer(timer);
            timer = null;
            return true;
        }

        return {
            schedule: schedule,
            cancel: cancel,
            get hasPending() { return timer !== null; }
        };
    }

    const api = { createHostScheduler: createHostScheduler };
    if (typeof module !== "undefined" && module.exports) module.exports = api;
    if (global) {
        global.yapdpCore = global.yapdpCore || {};
        global.yapdpCore.createHostScheduler = createHostScheduler;
    }
})(typeof window !== "undefined" ? window : globalThis);
