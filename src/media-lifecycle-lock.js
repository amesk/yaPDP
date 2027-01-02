/**
 * Shared FIFO exclusion for operations that change a disk image's live identity.
 *
 * Snapshot restore and destructive image deletion must not interleave their
 * media preparation, provider registration/retirement and MountMap changes.
 * This is deliberately separate from EmulationControl: pausing guest time is
 * not an exclusive host-side media lifecycle lock.
 */
(function (root, factory) {
    "use strict";
    var api = factory();
    if (typeof module !== "undefined" && module.exports) module.exports = api;
    if (root) {
        root.MediaLifecycleLock = api;
        var host = root.window || root;
        if (!host.__yapdpMediaLifecycleLock) {
            host.__yapdpMediaLifecycleLock = api.create();
        }
    }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
    "use strict";

    function create() {
        var held = false;
        var waiters = [];

        function grant(resolve) {
            held = true;
            var released = false;
            resolve(function release() {
                if (released) return;
                released = true;
                var next = waiters.shift();
                if (next) {
                    // Ownership transfers directly; there is no unlocked gap.
                    next();
                } else {
                    held = false;
                }
            });
        }

        function acquire() {
            return new Promise(function (resolve) {
                if (held) {
                    waiters.push(function () { grant(resolve); });
                } else {
                    grant(resolve);
                }
            });
        }

        function runExclusive(work) {
            if (typeof work !== "function") {
                return Promise.reject(new TypeError("MediaLifecycleLock requires a work function"));
            }
            return acquire().then(function (release) {
                var result;
                try {
                    result = work();
                } catch (error) {
                    release();
                    throw error;
                }
                return Promise.resolve(result).then(function (value) {
                    release();
                    return value;
                }, function (error) {
                    release();
                    throw error;
                });
            });
        }

        return {
            acquire: acquire,
            runExclusive: runExclusive
        };
    }

    return { create: create };
});
