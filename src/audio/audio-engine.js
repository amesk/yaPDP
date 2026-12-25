/*
 * audio-engine.js — the single browser-side Web Audio owner.
 *
 * Device/core code must never depend on this module. Browser adapters and
 * sound recipes submit events or build sources against named buses.
 */
"use strict";

(function (root, factory) {
    var AudioEngine = factory();
    if (typeof module !== "undefined" && module.exports) module.exports = AudioEngine;
    if (root) {
        root.AudioEngine = AudioEngine;
        if (typeof window !== "undefined" && !window.yapdpAudio) {
            window.yapdpAudio = new AudioEngine();
        }
    }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
    var BUS_NAMES = ["ambient", "drives", "peripherals", "terminals", "panel"];
    var RAMP_SECONDS = 0.04;

    function AudioEngine(options) {
        options = options || {};
        this._Context = options.AudioContext || null;
        this._context = null;
        this._master = null;
        this._compressor = null;
        this._buses = Object.create(null);
        this._busLevels = Object.create(null);
        this._loops = Object.create(null);
        this._noiseBuffer = null;
        this._muted = false;
        this._disposed = false;
        this._hidden = false;
        this._onPointer = this.unlock.bind(this);
        this._onKey = this.unlock.bind(this);
        this._onVisibility = this._visibilityChanged.bind(this);
        if (typeof document !== "undefined" && document.addEventListener) {
            document.addEventListener("visibilitychange", this._onVisibility);
        }
        if (typeof window !== "undefined" && window.addEventListener) {
            window.addEventListener("pointerdown", this._onPointer, true);
            window.addEventListener("keydown", this._onKey, true);
        }
    }

    AudioEngine.prototype._getConstructor = function () {
        return this._Context ||
            (typeof window !== "undefined" &&
                (window.AudioContext || window.webkitAudioContext)) || null;
    };

    AudioEngine.prototype._ensureGraph = function () {
        if (this._disposed) return false;
        if (this._context) return true;
        var Ctx = this._getConstructor();
        if (!Ctx) return false;
        try {
            var ctx = new Ctx();
            var master = ctx.createGain();
            var compressor = ctx.createDynamicsCompressor();
            compressor.threshold.value = -12;
            compressor.ratio.value = 5;
            compressor.attack.value = 0.003;
            compressor.release.value = 0.2;
            master.gain.value = this._muted ? 0 : 1;
            master.connect(compressor);
            compressor.connect(ctx.destination);
            var buses = Object.create(null);
            BUS_NAMES.forEach(function (name) {
                var gain = ctx.createGain();
                gain.gain.value = this._busLevels[name] == null ? 1 : this._busLevels[name];
                gain.connect(master);
                buses[name] = gain;
            }, this);
            this._context = ctx;
            this._master = master;
            this._compressor = compressor;
            this._buses = buses;
            return true;
        } catch (err) {
            this._context = null;
            this._master = null;
            this._compressor = null;
            this._buses = Object.create(null);
            return false;
        }
    };

    AudioEngine.prototype._ramp = function (param, value, seconds) {
        if (!this._context || !param) return;
        var now = this._context.currentTime;
        try {
            param.cancelScheduledValues(now);
            param.setTargetAtTime(value, now, seconds || RAMP_SECONDS);
        } catch (err) {
            try { param.value = value; } catch (ignored) {}
        }
    };

    AudioEngine.prototype.unlock = function () {
        if (!this._ensureGraph() || this._hidden) return Promise.resolve(false);
        if (this._context.state !== "suspended") return Promise.resolve(true);
        try {
            return Promise.resolve(this._context.resume()).then(function () {
                return true;
            }, function () { return false; });
        } catch (err) {
            return Promise.resolve(false);
        }
    };

    AudioEngine.prototype.resume = function () {
        // Resume is intentionally the same gesture-gated operation as unlock.
        return this.unlock();
    };

    AudioEngine.prototype.suspend = function () {
        if (!this._context || this._disposed) return Promise.resolve(false);
        try {
            return Promise.resolve(this._context.suspend()).then(function () {
                return true;
            }, function () { return false; });
        } catch (err) {
            return Promise.resolve(false);
        }
    };

    AudioEngine.prototype._visibilityChanged = function () {
        this._hidden = typeof document !== "undefined" &&
            document.visibilityState === "hidden";
        if (this._hidden) this.suspend();
        // Returning to a visible tab does not bypass autoplay policy. The next
        // real pointer/keyboard gesture invokes unlock().
    };

    AudioEngine.prototype.setMuted = function (muted) {
        this._muted = !!muted;
        if (!this._context || !this._master) return;
        this._ramp(this._master.gain, this._muted ? 0 : 1, 0.025);
    };

    AudioEngine.prototype.isMuted = function () {
        return this._muted;
    };

    AudioEngine.prototype.setBusGain = function (name, gain) {
        if (BUS_NAMES.indexOf(name) < 0) return false;
        gain = Math.max(0, Math.min(1, Number(gain) || 0));
        this._busLevels[name] = gain;
        if (this._ensureGraph()) this._ramp(this._buses[name].gain, gain);
        return true;
    };

    AudioEngine.prototype._bus = function (name) {
        if (BUS_NAMES.indexOf(name) < 0 || !this._ensureGraph()) return null;
        return this._buses[name];
    };

    AudioEngine.prototype.getNoiseBuffer = function () {
        if (!this._ensureGraph()) return null;
        if (this._noiseBuffer) return this._noiseBuffer;
        try {
            var ctx = this._context;
            var length = Math.max(1, Math.floor(ctx.sampleRate));
            var buffer = ctx.createBuffer(1, length, ctx.sampleRate);
            var data = buffer.getChannelData(0);
            for (var i = 0; i < length; i++) data[i] = Math.random() * 2 - 1;
            this._noiseBuffer = buffer;
            return buffer;
        } catch (err) {
            return null;
        }
    };

    AudioEngine.prototype.startLoop = function (name, busName, factory) {
        if (this._disposed || typeof factory !== "function") return null;
        var existing = this._loops[name];
        if (existing) return existing;
        var bus = this._bus(busName);
        if (!bus) return null;
        try {
            var handle = factory(this._context, bus);
            if (!handle) return null;
            this._loops[name] = handle;
            return handle;
        } catch (err) {
            return null;
        }
    };

    AudioEngine.prototype.stopLoop = function (name) {
        var handle = this._loops[name];
        if (!handle) return false;
        delete this._loops[name];
        try {
            if (typeof handle.stop === "function") handle.stop();
        } catch (err) {}
        return true;
    };

    AudioEngine.prototype.play = function (busName, factory) {
        var bus = this._bus(busName);
        if (!bus || typeof factory !== "function" || this._muted) return false;
        try {
            factory(this._context, bus, this._context.currentTime);
            return true;
        } catch (err) {
            return false;
        }
    };

    AudioEngine.prototype.dispose = function () {
        if (this._disposed) return;
        this._disposed = true;
        var self = this;
        Object.keys(this._loops).forEach(function (name) {
            self.stopLoop(name);
        });
        if (typeof document !== "undefined" && document.removeEventListener) {
            document.removeEventListener("visibilitychange", this._onVisibility);
        }
        if (typeof window !== "undefined" && window.removeEventListener) {
            window.removeEventListener("pointerdown", this._onPointer, true);
            window.removeEventListener("keydown", this._onKey, true);
        }
        if (this._context) {
            try { this._context.close(); } catch (err) {}
        }
        this._context = null;
        this._master = null;
        this._compressor = null;
        this._buses = Object.create(null);
        this._noiseBuffer = null;
    };

    AudioEngine.BUS_NAMES = BUS_NAMES.slice();
    return AudioEngine;
});
