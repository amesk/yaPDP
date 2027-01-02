/**
 * Snapshot Service — host-independent sequencing for live-state capture and restore.
 *
 * The browser facade owns codecs, media loading, persistence, DOM and policy.
 * This module owns only the lifetime/order of the capture lease and the
 * fail-closed restore mutation boundary.
 */
(function (root, factory) {
    "use strict";
    var api = factory();
    if (typeof module !== "undefined" && module.exports) module.exports = api;
    if (root) root.SnapshotService = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
    "use strict";

    function requireFunction(ports, name) {
        if (!ports || typeof ports[name] !== "function") {
            throw new TypeError("SnapshotService requires " + name + "()");
        }
    }

    /**
     * Run a coherent capture while a caller-owned pause lease is held.
     * capture includes synchronous sampling and any asynchronous finalizer;
     * the lease is released exactly once after either outcome.
     */
    function captureLiveState(ports) {
        try {
            requireFunction(ports, "acquirePause");
            requireFunction(ports, "prepareCapture");
            requireFunction(ports, "capture");
        } catch (err) {
            return Promise.reject(err);
        }

        var release;
        try {
            release = ports.acquirePause();
        } catch (err) {
            return Promise.reject(err);
        }
        if (typeof release !== "function") {
            return Promise.reject(new TypeError(
                "SnapshotService acquirePause() must return a release function"
            ));
        }

        var released = false;
        function releaseOnce() {
            if (released) return;
            released = true;
            release();
        }

        var prepared;
        try {
            prepared = ports.prepareCapture();
        } catch (err) {
            releaseOnce();
            return Promise.reject(err);
        }

        return Promise.resolve(prepared)
            .then(function () { return ports.capture(); })
            .then(function (value) {
                releaseOnce();
                return value;
            }, function (err) {
                releaseOnce();
                throw err;
            });
    }

    /**
     * Preflight may refuse without changing the live guest. Once it returns
     * true, the service owns the HALT barrier, machine-state mutation, restored
     * run-state release, presentation restore and fail-closed error handling.
     *
     * applyMachineState restores runtime/media/persistence state but must not
     * release CPU.runState or perform presentation restoration. The historical
     * restore order releases runState before the synchronous presentation
     * callbacks; those callbacks remain inside this service's fail-closed catch.
     */
    function restoreLiveState(ports, snapshot) {
        try {
            requireFunction(ports, "preflight");
            requireFunction(ports, "getRunState");
            requireFunction(ports, "setRunState");
            requireFunction(ports, "resolveRunState");
            requireFunction(ports, "applyMachineState");
            requireFunction(ports, "restorePresentation");
            if (!ports || !Object.prototype.hasOwnProperty.call(ports, "haltState")) {
                throw new TypeError("SnapshotService requires haltState");
            }
        } catch (err) {
            return Promise.reject(err);
        }

        var mutationStarted = false;
        var preflight;
        try {
            preflight = ports.preflight(snapshot);
        } catch (err) {
            return Promise.reject(err);
        }
        return Promise.resolve(preflight)
            .then(function (proceed) {
                if (proceed !== true) return false;

                var previousRunState = ports.getRunState();
                mutationStarted = true;
                ports.setRunState(ports.haltState);

                return Promise.resolve()
                    .then(function () {
                        return ports.applyMachineState(snapshot, previousRunState);
                    })
                    .then(function () {
                        ports.setRunState(ports.resolveRunState(snapshot, previousRunState));
                        return Promise.resolve().then(function () {
                            return ports.restorePresentation(snapshot);
                        });
                    })
                    .then(function () { return true; });
            })
            .catch(function (err) {
                if (mutationStarted) ports.setRunState(ports.haltState);
                throw err;
            });
    }

    return {
        captureLiveState: captureLiveState,
        restoreLiveState: restoreLiveState
    };
});
