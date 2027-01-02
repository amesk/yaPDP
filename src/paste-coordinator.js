/*
 * DOM-free operator text-input coordinator.
 *
 * The caller owns terminal selection and encoding snapshots. This module owns
 * only the delivery lifecycle: per-unit single-flight, bounded DL11 batches,
 * queue-drained backpressure and producer-scoped cancellation on host pause.
 */
"use strict";

var PasteCoordinator = (function () {
    function create(options) {
        options = options || {};

        var isPaused = options.isPaused;
        var registerPauseHandler = options.registerPauseHandler;
        var enqueue = options.enqueue;
        var cancelInput = options.cancelInput;
        var subscribeQueueDrained = options.subscribeQueueDrained;
        var batchSize = options.batchSize === undefined ? 32 : options.batchSize;

        if (typeof isPaused !== "function") throw new TypeError("isPaused is required");
        if (typeof registerPauseHandler !== "function") throw new TypeError("registerPauseHandler is required");
        if (typeof enqueue !== "function") throw new TypeError("enqueue is required");
        if (typeof cancelInput !== "function") throw new TypeError("cancelInput is required");
        if (typeof subscribeQueueDrained !== "function") throw new TypeError("subscribeQueueDrained is required");
        if (!Number.isInteger(batchSize) || batchSize < 1) {
            throw new RangeError("batchSize must be a positive integer");
        }

        var active = Object.create(null);
        var disposed = false;

        function finishWait(op) {
            if (!op.resolveDrain) return;
            var resolve = op.resolveDrain;
            op.resolveDrain = null;
            resolve();
        }

        function cancelOwnedInput(op) {
            if (op.route !== "dl11" || !op.enqueueAttempted || op.cancelAttempted) return;
            // Mark before calling the host: cancellation may throw after doing
            // some work, so retrying could obscure the original failure.
            op.cancelAttempted = true;
            cancelInput(op.unit, op.owner);
        }

        function abort(op, reason) {
            if (!op || op.cancelled || op.finished) return;
            op.cancelled = true;
            op.reason = reason;
            try {
                cancelOwnedInput(op);
            } catch (error) {
                op.cancelError = error;
            }
            finishWait(op);
        }

        function abortAll(reason) {
            Object.keys(active).forEach(function (unit) {
                abort(active[unit], reason);
            });
        }

        var unregisterPause = registerPauseHandler("paste-coordinator", {
            pause: function () { abortAll("paused"); },
            resume: function () {}
        });

        function cleanup(op) {
            if (op.unsubscribe) {
                try { op.unsubscribe(); } catch (error) { /* isolate disposer */ }
                op.unsubscribe = null;
            }
            op.finished = true;
            if (active[op.unit] === op) delete active[op.unit];
        }

        function abortedResult(op) {
            if (op.cancelError) throw op.cancelError;
            return { status: "aborted", reason: op.reason || "paused" };
        }

        async function deliver(op, bytes, localWriter) {
            try {
                if (op.route === "local") {
                    for (var i = 0; i < bytes.length; i++) {
                        if (op.cancelled || isPaused()) {
                            if (!op.cancelled) abort(op, "paused");
                            return abortedResult(op);
                        }
                        var result = localWriter(bytes[i]);
                        if (result && typeof result.then === "function") {
                            throw new TypeError("localWriter must be synchronous");
                        }
                    }
                    return { status: "completed", count: bytes.length };
                }

                op.unsubscribe = subscribeQueueDrained(function (unit) {
                    if (unit !== op.unit || op.cancelled) return;
                    finishWait(op);
                }, op.unit);

                // The observer lane dispatches queued events in a microtask.
                // Let records published before this operation's first enqueue
                // settle while no batch waiter exists, so they cannot release
                // a batch that has not been submitted yet.
                await Promise.resolve();
                if (op.cancelled || isPaused()) {
                    if (!op.cancelled) abort(op, "paused");
                    return abortedResult(op);
                }

                for (var offset = 0; offset < bytes.length; offset += batchSize) {
                    if (op.cancelled || isPaused()) {
                        if (!op.cancelled) abort(op, "paused");
                        return abortedResult(op);
                    }

                    var batch = bytes.slice(offset, offset + batchSize);
                    var drained = new Promise(function (resolve) {
                        op.resolveDrain = resolve;
                    });

                    op.enqueueAttempted = true;
                    var accepted = enqueue(op.unit, batch, op.owner);
                    if (accepted === false) {
                        op.resolveDrain = null;
                        throw new Error("DL11 input queue rejected the Paste batch");
                    }

                    await drained;
                    if (op.cancelled) return abortedResult(op);
                    if (op.cancelError) throw op.cancelError;
                }

                return { status: "completed", count: bytes.length };
            } catch (error) {
                // enqueue() may fail after accepting only part of a batch.
                // Roll back this operation's still-pending bytes without
                // disturbing any other producer or an RBUF-accepted byte.
                try { cancelOwnedInput(op); }
                catch (cancelError) {
                    error.cancelError = cancelError;
                }
                throw error;
            } finally {
                cleanup(op);
            }
        }

        function paste(request) {
            if (disposed) throw new Error("Paste coordinator is disposed");
            request = request || {};

            var unit = request.unit;
            if (!Number.isInteger(unit) || unit < 0 || unit > 2) {
                throw new RangeError("serial unit must be 0, 1 or 2");
            }
            if (active[unit]) {
                return Promise.reject(new Error("Paste already active for serial unit " + unit));
            }

            var route = request.route || "dl11";
            if (route !== "dl11" && route !== "local") {
                throw new RangeError("Paste route must be 'dl11' or 'local'");
            }
            if (route === "local" && unit !== 0) {
                throw new RangeError("local-paper Paste is only available on unit 0");
            }
            if (route === "local" && typeof request.localWriter !== "function") {
                throw new TypeError("localWriter is required for local-paper Paste");
            }

            var input = request.bytes;
            if (input == null || typeof input.length !== "number") {
                throw new TypeError("Paste bytes must be an array-like value");
            }
            var bytes = Array.prototype.slice.call(input);
            for (var i = 0; i < bytes.length; i++) {
                if (!Number.isInteger(bytes[i]) || bytes[i] < 0 || bytes[i] > 0x7F) {
                    throw new RangeError("Paste bytes must be 7-bit integers");
                }
            }

            if (isPaused()) {
                return Promise.resolve({ status: "aborted", reason: "paused" });
            }
            if (bytes.length === 0) {
                return Promise.resolve({ status: "completed", count: 0 });
            }

            var op = {
                unit: unit,
                route: route,
                owner: {},
                cancelled: false,
                finished: false,
                reason: null,
                resolveDrain: null,
                unsubscribe: null,
                cancelError: null,
                enqueueAttempted: false,
                cancelAttempted: false
            };
            active[unit] = op;
            return deliver(op, bytes, request.localWriter);
        }

        function dispose() {
            if (disposed) return;
            disposed = true;
            abortAll("disposed");
            if (typeof unregisterPause === "function") {
                try { unregisterPause(); } catch (error) { /* isolate disposer */ }
                unregisterPause = null;
            }
        }

        return {
            paste: paste,
            dispose: dispose
        };
    }

    return { create: create };
})();

if (typeof window !== "undefined") window.PasteCoordinator = PasteCoordinator;
