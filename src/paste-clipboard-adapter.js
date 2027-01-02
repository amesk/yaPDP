/*
 * DOM-free clipboard operation lifecycle for operator Text Input.
 *
 * Captures the selected terminal's mutable policy synchronously, before an
 * asynchronous clipboard read can yield. A host pause invalidates every
 * pending read permanently; resume never revives an old clipboard operation.
 * Encoding and delivery are injected so this module owns no terminal policy.
 */
"use strict";

var PasteClipboardAdapter = (function () {
    function create(options) {
        options = options || {};
        var isPaused = options.isPaused;
        var registerPauseHandler = options.registerPauseHandler;
        var captureContext = options.captureContext;
        var encodeText = options.encodeText;
        var deliver = options.deliver;

        if (typeof isPaused !== "function") throw new TypeError("isPaused is required");
        if (typeof registerPauseHandler !== "function") {
            throw new TypeError("registerPauseHandler is required");
        }
        if (typeof captureContext !== "function") {
            throw new TypeError("captureContext is required");
        }
        if (typeof encodeText !== "function") throw new TypeError("encodeText is required");
        if (typeof deliver !== "function") throw new TypeError("deliver is required");

        var operations = [];
        var disposed = false;

        function remove(op) {
            var index = operations.indexOf(op);
            if (index !== -1) operations.splice(index, 1);
            op.finished = true;
        }

        function invalidate(op) {
            if (op.invalidated) return;
            op.invalidated = true;
            if (op.resolveAbort) {
                var resolve = op.resolveAbort;
                op.resolveAbort = null;
                resolve();
            }
        }

        function invalidateAll() {
            operations.slice().forEach(invalidate);
        }

        var unregisterPause = registerPauseHandler("paste-clipboard-adapter", {
            pause: invalidateAll,
            resume: function () {}
        });

        function aborted() {
            return { status: "aborted", reason: "paused" };
        }

        function beginOperation(request) {
            if (disposed) throw new Error("Paste clipboard adapter is disposed");
            if (isPaused()) return null;

            // This call must remain synchronous and precede readText().
            var context = captureContext(request);
            if (isPaused()) return null;

            var resolveAbort;
            var abortPromise = new Promise(function (resolve) {
                resolveAbort = resolve;
            });
            var op = {
                context: context,
                invalidated: false,
                finished: false,
                abortPromise: abortPromise,
                resolveAbort: resolveAbort
            };
            operations.push(op);
            return op;
        }

        function isInvalid(op) {
            if (op.invalidated || isPaused()) {
                op.invalidated = true;
                return true;
            }
            return false;
        }

        function processText(op, text) {
            if (isInvalid(op)) return Promise.resolve(aborted());

            var bytes = encodeText(String(text), op.context);
            // Encoding is injected code. Recheck in case it synchronously
            // caused a pause or host state transition.
            if (isInvalid(op)) return Promise.resolve(aborted());

            return Promise.resolve(deliver(op.context, bytes)).then(function (result) {
                return result;
            });
        }

        function settle(op, promise) {
            return Promise.resolve(promise).then(function (result) {
                remove(op);
                return result;
            }, function (error) {
                remove(op);
                throw error;
            });
        }

        function read(readText, request) {
            if (typeof readText !== "function") throw new TypeError("readText must be a function");
            var op = beginOperation(request);
            if (!op) return Promise.resolve(aborted());

            var pending;
            try {
                pending = readText();
            } catch (error) {
                remove(op);
                return Promise.reject(error);
            }

            var readResult = Promise.resolve(pending).then(function (text) {
                return { kind: "text", text: text };
            });
            var abortedResult = op.abortPromise.then(function () {
                return { kind: "aborted" };
            });
            return settle(op, Promise.race([readResult, abortedResult]).then(function (result) {
                if (result.kind === "aborted") return aborted();
                return processText(op, result.text);
            }));
        }

        function pasteText(text, request) {
            var op = beginOperation(request);
            if (!op) return Promise.resolve(aborted());

            var result;
            try {
                result = processText(op, text);
            } catch (error) {
                remove(op);
                return Promise.reject(error);
            }
            return settle(op, result);
        }

        function dispose() {
            if (disposed) return;
            disposed = true;
            invalidateAll();
            if (typeof unregisterPause === "function") {
                try { unregisterPause(); } catch (error) { /* isolate disposer */ }
                unregisterPause = null;
            }
        }

        return {
            read: read,
            pasteText: pasteText,
            dispose: dispose
        };
    }

    return { create: create };
})();

if (typeof window !== "undefined") {
    window.PasteClipboardAdapter = PasteClipboardAdapter;
}
