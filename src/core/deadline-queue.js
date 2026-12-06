/*
 * core/deadline-queue.js — shared device-deadline queue (refactor step 1).
 *
 * Every core device currently owns its own host timer (setTimeout /
 * setInterval). This module is the single seam those timers can move onto in
 * the next step: entries are ordered by an absolute due time on the same
 * clock as io.now(), and the CPU loop drains them once per pass.
 *
 * Current stage: infrastructure only — nothing schedules device deadlines
 * here yet. iopage.processPendingTimers() drains the queue and returns
 * immediately while it is empty, so the CPU loop pays one length check per
 * instruction and device timing is untouched.
 *
 * Contract:
 *   const q = createDeadlineQueue(nowFn);
 *   q.set(fn, dueMs) -> id    schedule fn at absolute dueMs
 *   q.clear(id)               cancel; no-op (returns false) for unknown or
 *                             already-delivered ids
 *   q.drain(nowMs) -> count   deliver every entry with due <= nowMs exactly
 *                             once and remove it. nowMs omitted -> nowFn()
 *                             is read lazily (also skipped while empty, so
 *                             the per-instruction call stays free).
 *
 * Idempotence: entries are detached from the queue BEFORE their fn runs, so
 * a second drain with the same nowMs delivers nothing, and a callback that
 * re-arms itself lands in the NEXT drain instead of looping forever inside
 * this one.
 *
 * UMD-ish: exports to window.yapdpCore in the browser, module.exports in
 * Node (used by tests/deadline-queue.test.js).
 */
(function (global) {
    "use strict";

    /**
     * monotonicNow() — the default clock. Must stay the same source as
     * io.now(): performance.now() when available, Date.now() otherwise.
     */
    function monotonicNow() {
        return (typeof performance !== "undefined" && performance &&
            typeof performance.now === "function")
            ? performance.now() : Date.now();
    }

    /**
     * createDeadlineQueue(nowFn) — an ordered queue of { fn, due } entries.
     * Backed by a sorted array: devices keep one entry each, so a binary
     * insertion keeps set() cheap while drain() can stop at the head.
     */
    function createDeadlineQueue(nowFn) {
        const clock = (typeof nowFn === "function") ? nowFn : monotonicNow;

        let entries = [];          // sorted ascending by due
        let nextId = 1;
        const byId = new Map();    // live entries only (delivered ones are gone)

        function insert(entry) {
            let lo = 0;
            let hi = entries.length;
            while (lo < hi) {
                const mid = (lo + hi) >>> 1;
                if (entries[mid].due <= entry.due) lo = mid + 1;
                else hi = mid;
            }
            entries.splice(lo, 0, entry);
        }

        function set(fn, dueMs) {
            if (typeof fn !== "function") {
                throw new TypeError("deadline queue: fn must be a function");
            }
            const due = Number(dueMs);
            const entry = {
                id: nextId++,
                due: Number.isFinite(due) ? due : clock(),
                fn: fn,
            };
            byId.set(entry.id, entry);
            insert(entry);
            return entry.id;
        }

        function clear(id) {
            const entry = byId.get(id);
            if (!entry) return false;   // unknown id or already delivered
            byId.delete(id);
            const idx = entries.indexOf(entry);
            if (idx !== -1) entries.splice(idx, 1);
            return true;
        }

        function drain(nowMs) {
            if (!entries.length) return 0;      // cheap path for the CPU loop
            const now = (nowMs === undefined) ? clock() : nowMs;
            if (entries[0].due > now) return 0; // head not due yet

            // Detach the due batch first: callbacks may set() new entries and
            // those belong to the next drain, not this one.
            const batch = [];
            while (entries.length && entries[0].due <= now) {
                const entry = entries.shift();
                byId.delete(entry.id);
                batch.push(entry);
            }
            for (let i = 0; i < batch.length; i++) batch[i].fn();
            return batch.length;
        }

        return {
            set: set,
            clear: clear,
            drain: drain,
            /**
             * nextDue — absolute due time of the head entry, Infinity when the
             * queue is empty. The CPU loop uses it to wake at the next device
             * deadline instead of its fixed idle tick.
             */
            get nextDue() { return entries.length ? entries[0].due : Infinity; },
            /** size — number of entries still armed (diagnostics/tests). */
            get size() { return entries.length; },
        };
    }

    const api = { createDeadlineQueue };

    if (typeof module !== "undefined" && module.exports) module.exports = api;
    if (typeof window !== "undefined") {
        window.yapdpCore = window.yapdpCore || {};
        window.yapdpCore.createDeadlineQueue = createDeadlineQueue;
    }
})(typeof window !== "undefined" ? window : globalThis);
