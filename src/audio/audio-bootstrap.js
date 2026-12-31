/*
 * audio-bootstrap.js — application composition root for browser audio.
 *
 * audio-engine.js defines the constructor without creating global state.
 * This module is loaded once by pdp11.html after all audio capabilities have
 * been installed and before any sound consumer (Hum, printer, application).
 */
"use strict";

(function (root) {
    if (!root || !root.AudioEngine) return;
    if (!root.yapdpAudio) root.yapdpAudio = new root.AudioEngine();

    // Host pause freezes guest execution independently of CPU RUN/WAIT/HALT.
    // Stop physical drive sound sources immediately, preserving their desired
    // media/motor state so resume can start one fresh spindle. Other operator
    // feedback remains available while paused.
    if (root.EmulationControl && typeof root.EmulationControl.register === "function" &&
        typeof root.yapdpAudio.pauseDriveMotors === "function" &&
        typeof root.yapdpAudio.resumeDriveMotors === "function") {
        root.EmulationControl.register("audio-drive-motors", {
            pause: function () { root.yapdpAudio.pauseDriveMotors(); },
            resume: function () { root.yapdpAudio.resumeDriveMotors(); },
            "resume-if-needed": function () { root.yapdpAudio.resumeDriveMotors(); }
        });
    }

    // Disk activity can precede this script on a fast cold start. Reconcile
    // the already-recorded desired motor states once the engine exists. If the
    // host session was restored paused, the engine keeps them pending silently.
    if (typeof root.__yapdpSyncDriveMotors === "function") {
        root.__yapdpSyncDriveMotors();
    }
})(typeof window !== "undefined" ? window : null);
