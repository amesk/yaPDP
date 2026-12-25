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
        this._driveMotors = Object.create(null);
        this._noiseBuffer = null;
        this._assetBuffers = Object.create(null);
        this._assetLoads = Object.create(null);
        this._loopRequests = Object.create(null);
        this._sources = Object.create(null);
        this._sourceId = 0;
        this._fetch = options.fetch || null;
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
            var self = this;
            return Promise.resolve(this._context.resume()).then(function () {
                Object.keys(self._driveMotors).forEach(function (driveId) {
                    if (self._driveMotors[driveId]) self._startDriveMotor(driveId);
                });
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

    // Load and decode an audio asset once. Concurrent callers share the same
    // in-flight request; failed loads are not cached so a later attempt can retry.
    AudioEngine.prototype.loadBuffer = function (url) {
        if (this._disposed || typeof url !== "string" || !url) {
            return Promise.resolve(null);
        }
        if (this._assetBuffers[url]) return Promise.resolve(this._assetBuffers[url]);
        if (this._assetLoads[url]) return this._assetLoads[url];
        if (!this._ensureGraph()) return Promise.resolve(null);

        var fetcher = this._fetch ||
            (typeof fetch === "function" ? fetch : null);
        if (!fetcher || typeof this._context.decodeAudioData !== "function") {
            return Promise.resolve(null);
        }

        var self = this;
        var request = Promise.resolve().then(function () {
            return fetcher(url);
        }).then(function (response) {
            if (!response || response.ok === false ||
                typeof response.arrayBuffer !== "function") {
                throw new Error("Audio asset request failed: " + url);
            }
            return response.arrayBuffer();
        }).then(function (data) {
            return new Promise(function (resolve, reject) {
                var settled = false;
                function success(buffer) {
                    if (settled) return;
                    settled = true;
                    resolve(buffer || null);
                }
                function failure(error) {
                    if (settled) return;
                    settled = true;
                    reject(error || new Error("Audio decoding failed: " + url));
                }
                try {
                    var result = self._context.decodeAudioData(data, success, failure);
                    if (result && typeof result.then === "function") {
                        result.then(success, failure);
                    }
                } catch (err) {
                    failure(err);
                }
            });
        }).then(function (buffer) {
            if (buffer && !self._disposed) self._assetBuffers[url] = buffer;
            delete self._assetLoads[url];
            return buffer || null;
        }, function () {
            delete self._assetLoads[url];
            return null;
        });
        this._assetLoads[url] = request;
        return request;
    };

    // Every playback gets its own BufferSource, so short mechanical events can
    // overlap without restarting or truncating one another.
    AudioEngine.prototype._makeBufferSource = function (buffer, bus, options, loop) {
        if (!buffer || !this._context || !bus || this._disposed) return null;
        options = options || {};
        var ctx = this._context;
        var source = null;
        var gain = null;
        try {
            source = ctx.createBufferSource();
            gain = ctx.createGain();
            source.buffer = buffer;
            source.loop = !!loop;
            gain.gain.value = options.volume == null ? 1 :
                Math.max(0, Math.min(1, Number(options.volume) || 0));
            source.connect(gain);
            gain.connect(bus);

            var id = ++this._sourceId;
            var stopped = false;
            var cleaned = false;
            var handle = {
                source: source,
                stop: function (fadeSeconds) {
                    if (stopped || cleaned) return;
                    stopped = true;
                    var now = ctx.currentTime;
                    var fade = Math.max(0, Number(fadeSeconds) || 0);
                    try {
                        gain.gain.cancelScheduledValues(now);
                        if (fade > 0) {
                            gain.gain.setTargetAtTime(0, now, Math.max(0.001, fade / 3));
                            source.stop(now + fade);
                        } else {
                            source.stop();
                        }
                    } catch (err) {
                        try { source.stop(); } catch (ignored) {}
                    }
                }
            };
            function cleanup() {
                if (cleaned) return;
                cleaned = true;
                delete this._sources[id];
                try { source.disconnect(); } catch (err) {}
                try { gain.disconnect(); } catch (err) {}
            }
            source.onended = cleanup.bind(this);
            this._sources[id] = handle;
            source.start(ctx.currentTime, Math.max(0, Number(options.offset) || 0));
            var duration = Number(options.duration);
            if (!loop && duration > 0 && isFinite(duration)) {
                source.stop(ctx.currentTime + duration);
            }
            return handle;
        } catch (err) {
            try { if (source) source.disconnect(); } catch (ignored) {}
            try { if (gain) gain.disconnect(); } catch (ignored) {}
            return null;
        }
    };

    AudioEngine.prototype.playBuffer = function (busName, buffer, options) {
        if (this._muted) return false;
        var bus = this._bus(busName);
        return this._makeBufferSource(buffer, bus, options, false) || false;
    };

    AudioEngine.prototype.playAsset = function (busName, url, options) {
        var self = this;
        if (this._muted || this._disposed) return Promise.resolve(false);
        return this.loadBuffer(url).then(function (buffer) {
            if (!buffer || self._muted || self._disposed) return false;
            return !!self.playBuffer(busName, buffer, options);
        });
    };

    // Buffer-backed loops share the engine's normal loop registry. A pending
    // load is cancellable: stopLoop() invalidates its request before it can
    // create a source, preventing a late asset response from restarting sound.
    AudioEngine.prototype.startBufferLoop = function (name, busName, url, options) {
        if (this._disposed) return Promise.resolve(null);
        if (this._loops[name]) return Promise.resolve(this._loops[name]);
        if (this._loopRequests[name]) return this._loopRequests[name].promise;
        var self = this;
        var request = {};
        request.promise = this.loadBuffer(url).then(function (buffer) {
            var isCurrent = self._loopRequests[name] === request;
            if (isCurrent) delete self._loopRequests[name];
            if (!buffer || self._disposed || !isCurrent) return null;
            return self.startLoop(name, busName, function (ctx, bus) {
                return self._makeBufferSource(buffer, bus, options, true);
            });
        });
        this._loopRequests[name] = request;
        return request.promise;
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
        var pending = this._loopRequests[name];
        if (pending) delete this._loopRequests[name];
        var handle = this._loops[name];
        if (!handle) return !!pending;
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

    // Keep a physical drive motor running while a disk image is mounted.
    // The loop deliberately models spin-up as an audible frequency/level ramp;
    // it does not gate guest I/O or claim controller-level READY timing.
    AudioEngine.prototype._startDriveMotor = function (driveId) {
        var name = "drive-spindle-" + driveId;
        if (this._disposed || this._loops[name]) return !!this._loops[name];
        var bus = this._bus("drives");
        if (!bus) return false;
        var ctx = this._context;
        var noise = this.getNoiseBuffer();
        var family = driveId.slice(0, 2);
        // Slightly different nominal rates keep drive families from sounding
        // like identical generic appliances; these are sound-design profiles,
        // not claims about measured RPM or acoustic spectra.
        var nominal = { rk: 58, rp: 54, rl: 62, ra: 56 }[family] || 58;
        var now = ctx.currentTime;
        var nodes = [];
        try {
            var fundamental = ctx.createOscillator();
            var fundamentalGain = ctx.createGain();
            fundamental.type = "sine";
            fundamental.frequency.setValueAtTime(nominal * 0.62, now);
            fundamental.frequency.exponentialRampToValueAtTime(nominal, now + 1.6);
            fundamentalGain.gain.setValueAtTime(0.0001, now);
            fundamentalGain.gain.linearRampToValueAtTime(0.026, now + 1.6);
            fundamental.connect(fundamentalGain);
            fundamentalGain.connect(bus);
            nodes.push(fundamental, fundamentalGain);

            var harmonic = ctx.createOscillator();
            var harmonicGain = ctx.createGain();
            harmonic.type = "triangle";
            harmonic.frequency.setValueAtTime(nominal * 1.24, now);
            harmonic.frequency.exponentialRampToValueAtTime(nominal * 2, now + 1.6);
            harmonicGain.gain.setValueAtTime(0.0001, now);
            harmonicGain.gain.linearRampToValueAtTime(0.006, now + 1.6);
            harmonic.connect(harmonicGain);
            harmonicGain.connect(bus);
            nodes.push(harmonic, harmonicGain);

            var noiseSource = null;
            var noiseFilter = null;
            var noiseGain = null;
            if (noise) {
                noiseSource = ctx.createBufferSource();
                noiseFilter = ctx.createBiquadFilter();
                noiseGain = ctx.createGain();
                noiseSource.buffer = noise;
                noiseSource.loop = true;
                noiseFilter.type = "lowpass";
                noiseFilter.frequency.value = 240;
                noiseGain.gain.setValueAtTime(0.0001, now);
                noiseGain.gain.linearRampToValueAtTime(0.008, now + 1.6);
                noiseSource.connect(noiseFilter);
                noiseFilter.connect(noiseGain);
                noiseGain.connect(bus);
                nodes.push(noiseSource, noiseFilter, noiseGain);
            }

            var stopped = false;
            var sources = [fundamental, harmonic];
            if (noiseSource) sources.push(noiseSource);
            var remainingSources = sources.length;
            function cleanup() {
                nodes.forEach(function (node) {
                    try { node.disconnect(); } catch (err) {}
                });
            }
            var handle = {
                stop: function () {
                    if (stopped) return;
                    stopped = true;
                    var at = ctx.currentTime;
                    [fundamentalGain, harmonicGain, noiseGain].forEach(function (gain) {
                        if (!gain) return;
                        try {
                            gain.gain.cancelScheduledValues(at);
                            gain.gain.setTargetAtTime(0.0001, at, 0.035);
                        } catch (err) {}
                    });
                    sources.forEach(function (source) {
                        try { source.stop(at + 0.16); } catch (err) {}
                    });
                }
            };
            sources.forEach(function (source) {
                source.onended = function () {
                    remainingSources--;
                    if (remainingSources === 0) cleanup();
                };
            });
            fundamental.start(now);
            harmonic.start(now);
            if (noiseSource) noiseSource.start(now);
            this._loops[name] = handle;
            return true;
        } catch (err) {
            nodes.forEach(function (node) {
                try { node.disconnect(); } catch (ignored) {}
            });
            return false;
        }
    };

    // Idempotent desired-state API. A requested motor remains pending if the
    // browser has no AudioContext yet and is reconciled on the next unlock.
    AudioEngine.prototype.setDriveMotor = function (driveId, enabled) {
        driveId = String(driveId || "").toLowerCase();
        if (!/^(rk|rp|rl|ra)[0-7]$/.test(driveId) || this._disposed) return false;
        enabled = !!enabled;
        this._driveMotors[driveId] = enabled;
        var name = "drive-spindle-" + driveId;
        if (!enabled) return this.stopLoop(name);
        if (!this._ensureGraph()) return false;
        return this._startDriveMotor(driveId);
    };

    // Disk read/write transient. The browser machine adapter supplies only
    // semantic transfer metadata; synthesis and graph ownership stay here.
    AudioEngine.prototype.playDriveActivity = function (options) {
        options = options || {};
        var write = !!options.write;
        var distance = Math.max(0, Math.min(3, Number(options.distance) || 0));
        return this.play("drives", function (ctx, bus, now) {
            var master = ctx.createGain();
            master.gain.setValueAtTime(0.0001, now);
            master.gain.linearRampToValueAtTime(write ? 0.18 : 0.14, now + 0.012);
            master.gain.exponentialRampToValueAtTime(0.0001, now + 0.28);
            master.connect(bus);

            var motor = ctx.createOscillator();
            var motorGain = ctx.createGain();
            motor.type = "triangle";
            motor.frequency.setValueAtTime(92, now);
            motor.frequency.exponentialRampToValueAtTime(72, now + 0.24);
            motorGain.gain.setValueAtTime(0.35, now);
            motorGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.25);
            motor.connect(motorGain);
            motorGain.connect(master);
            motor.onended = function () {
                try { motor.disconnect(); motorGain.disconnect(); } catch (err) {}
            };
            motor.start(now);
            motor.stop(now + 0.26);

            var noise = this.getNoiseBuffer();
            if (!noise) return;
            var ticks = Math.max(1, distance + 1);
            for (var i = 0; i < ticks; i++) {
                var at = now + 0.018 + i * 0.035;
                let source = ctx.createBufferSource();
                let filter = ctx.createBiquadFilter();
                let clickGain = ctx.createGain();
                source.buffer = noise;
                filter.type = "bandpass";
                filter.frequency.setValueAtTime(write ? 1250 : 1750, at);
                filter.Q.value = 0.9;
                clickGain.gain.setValueAtTime(0.0001, at);
                clickGain.gain.linearRampToValueAtTime(0.45 / ticks, at + 0.003);
                clickGain.gain.exponentialRampToValueAtTime(0.0001, at + 0.035);
                source.connect(filter);
                filter.connect(clickGain);
                clickGain.connect(master);
                source.onended = function () {
                    try { source.disconnect(); filter.disconnect(); clickGain.disconnect(); } catch (err) {}
                };
                source.start(at);
                source.stop(at + 0.04);
            }
        }.bind(this));
    };

    AudioEngine.prototype.dispose = function () {
        if (this._disposed) return;
        this._disposed = true;
        var self = this;
        Object.keys(this._loops).forEach(function (name) {
            self.stopLoop(name);
        });
        Object.keys(this._loopRequests).forEach(function (name) {
            delete self._loopRequests[name];
        });
        Object.keys(this._sources).forEach(function (id) {
            try { self._sources[id].stop(0); } catch (err) {}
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
        this._loops = Object.create(null);
        this._driveMotors = Object.create(null);
        this._noiseBuffer = null;
        this._assetBuffers = Object.create(null);
        this._assetLoads = Object.create(null);
        this._sources = Object.create(null);
    };

    AudioEngine.BUS_NAMES = BUS_NAMES.slice();
    return AudioEngine;
});
