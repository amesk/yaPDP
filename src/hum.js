/*
 * hum.js — PDP-11/70 PSU and blower sound recipe.
 *
 * The Audio Engine owns the AudioContext and routing graph. This module only
 * maps machine state to one ambient loop; it is safe to load in Node/headless.
 */
"use strict";

var Hum = (function () {
    var STATE_RUN = 0;
    // Keep the machine-room bed present but unobtrusive: approximately -6 dB
    // from the original levels, leaving mechanical events clearly audible.
    var GAIN_RUN = 0.06;
    var GAIN_IDLE = 0.04;
    var timer = null;
    var started = false;

    function humLevel(powerOn, runState, enabled) {
        if (!enabled || !powerOn) return 0;
        return runState === STATE_RUN ? GAIN_RUN : GAIN_IDLE;
    }

    function readState() {
        var cfg = null;
        var powerOn = false;
        var runState = STATE_RUN;
        try {
            if (typeof Config !== "undefined") cfg = Config.get();
        } catch (err) {}
        try {
            if (typeof panel !== "undefined") powerOn = panel.powerSwitch >= 0;
        } catch (err) {}
        try {
            if (typeof CPU !== "undefined") runState = CPU.runState;
        } catch (err) {}
        return {
            enabled: !!(cfg && cfg.hum),
            muted: !!(cfg && cfg.mute),
            powerOn: powerOn,
            runState: runState
        };
    }

    function createAmbientLoop(ctx, bus) {
        var level = ctx.createGain();
        level.gain.value = 0;
        level.connect(bus);

        var osc50 = ctx.createOscillator();
        osc50.type = "sine";
        osc50.frequency.value = 50;
        var g50 = ctx.createGain();
        g50.gain.value = 0.5;
        osc50.connect(g50);
        g50.connect(level);

        var osc100 = ctx.createOscillator();
        osc100.type = "sine";
        osc100.frequency.value = 100;
        var g100 = ctx.createGain();
        g100.gain.value = 0.25;
        osc100.connect(g100);
        g100.connect(level);

        var noise = ctx.createBufferSource();
        noise.buffer = window.yapdpAudio.getNoiseBuffer();
        noise.loop = true;
        var lowpass = ctx.createBiquadFilter();
        lowpass.type = "lowpass";
        lowpass.frequency.value = 500;
        var noiseGain = ctx.createGain();
        noiseGain.gain.value = 0.18;
        noise.connect(lowpass);
        lowpass.connect(noiseGain);
        noiseGain.connect(level);

        var stopped = false;
        osc50.start();
        osc100.start();
        noise.start();

        return {
            setLevel: function (value) {
                if (stopped) return;
                var now = ctx.currentTime;
                level.gain.cancelScheduledValues(now);
                level.gain.setTargetAtTime(value, now, 0.05);
            },
            stop: function () {
                if (stopped) return;
                stopped = true;
                var now = ctx.currentTime;
                try {
                    level.gain.cancelScheduledValues(now);
                    level.gain.setTargetAtTime(0, now, 0.035);
                    osc50.stop(now + 0.2);
                    osc100.stop(now + 0.2);
                    noise.stop(now + 0.2);
                    noise.onended = function () {
                        [osc50, osc100, noise, lowpass, g50, g100, noiseGain, level]
                            .forEach(function (node) {
                                try { node.disconnect(); } catch (err) {}
                            });
                    };
                } catch (err) {}
            }
        };
    }

    function update() {
        if (typeof window === "undefined") return;
        var state = readState();
        var audio = window.yapdpAudio;
        if (!audio) return;
        audio.setMuted(state.muted);
        var level = humLevel(state.powerOn, state.runState, state.enabled);
        if (level > 0) {
            var loop = audio.startLoop("machine-ambient", "ambient", createAmbientLoop);
            if (loop && typeof loop.setLevel === "function") loop.setLevel(level);
        } else {
            audio.stopLoop("machine-ambient");
        }
    }

    function start() {
        if (started || typeof window === "undefined") return;
        started = true;
        update();
        timer = setInterval(update, 500);
    }

    function stop() {
        if (timer !== null) {
            clearInterval(timer);
            timer = null;
        }
        started = false;
        if (typeof window !== "undefined" && window.yapdpAudio) {
            window.yapdpAudio.stopLoop("machine-ambient");
        }
    }

    return {
        GAIN_RUN: GAIN_RUN,
        GAIN_IDLE: GAIN_IDLE,
        humLevel: humLevel,
        start: start,
        stop: stop,
        update: update
    };
})();

if (typeof window !== "undefined") {
    window.Hum = Hum;
    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", Hum.start);
    } else {
        Hum.start();
    }
}

if (typeof module !== "undefined" && module.exports) module.exports = Hum;
