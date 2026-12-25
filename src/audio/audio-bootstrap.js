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
})(typeof window !== "undefined" ? window : null);
