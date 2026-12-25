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
    // Initial stereo layout: printer/peripheral mechanics to the left,
    // disk drives to the right; ambience, terminals and controls stay centered.
    var DEFAULT_BUS_PANS = {
        ambient: 0,
        drives: 0.35,
        peripherals: -0.35,
        terminals: 0,
        panel: 0
    };
    var RAMP_SECONDS = 0.04;

    function AudioEngine(options) {
        options = options || {};
        this._Context = options.AudioContext || null;
        this._context = null;
        this._master = null;
        this._compressor = null;
        this._buses = Object.create(null);
        this._busPanners = Object.create(null);
        this._busLevels = Object.create(null);
        this._busPans = Object.create(null);
        BUS_NAMES.forEach(function (name) {
            this._busPans[name] = DEFAULT_BUS_PANS[name] || 0;
        }, this);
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
        this._masterVolume = 1;
        this._disposed = false;
        this._hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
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
            master.gain.value = this._muted || this._hidden ? 0 : this._masterVolume;
            compressor.connect(master);
            master.connect(ctx.destination);
            var buses = Object.create(null);
            BUS_NAMES.forEach(function (name) {
                var gain = ctx.createGain();
                gain.gain.value = this._busLevels[name] == null ? 1 : this._busLevels[name];
                var pan = this._busPans[name];
                var panner = null;
                if (pan !== 0 && typeof ctx.createStereoPanner === "function") {
                    try {
                        panner = ctx.createStereoPanner();
                    } catch (err) {
                        // Stereo positioning is an enhancement; failure to
                        // create a panner must never disable the audio graph.
                        panner = null;
                    }
                }
                if (panner) {
                    panner.pan.value = pan;
                    gain.connect(panner);
                    panner.connect(compressor);
                } else {
                    // Keep the neutral path identical to the original graph:
                    // a centered StereoPannerNode would apply its equal-power
                    // -3 dB per-channel pan law even when pan is zero.
                    gain.connect(compressor);
                }
                buses[name] = gain;
                this._busPanners[name] = panner;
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
            this._busPanners = Object.create(null);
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
        // Match the physical-machine experience: keep the AudioContext and
        // its sources alive, but silence the output while the page is hidden.
        // Restoring visibility restores the current mute/volume preference
        // without requiring another user gesture or restarting any source.
        this._applyMasterGain(0.035);
    };

    AudioEngine.prototype._applyMasterGain = function (seconds) {
        if (!this._context || !this._master) return;
        this._ramp(this._master.gain,
            this._muted || this._hidden ? 0 : this._masterVolume,
            seconds || 0.025);
    };

    AudioEngine.prototype.setMuted = function (muted) {
        this._muted = !!muted;
        this._applyMasterGain(0.025);
    };

    AudioEngine.prototype.setMasterVolume = function (volume) {
        volume = Number(volume);
        if (!isFinite(volume)) return false;
        this._masterVolume = Math.max(0, Math.min(1, volume));
        this._applyMasterGain(0.025);
        return true;
    };

    AudioEngine.prototype.getMasterVolume = function () {
        return this._masterVolume;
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

    AudioEngine.prototype.setBusPan = function (name, pan) {
        if (BUS_NAMES.indexOf(name) < 0) return false;
        pan = Number(pan);
        if (!isFinite(pan)) return false;
        pan = Math.max(-1, Math.min(1, pan));
        this._busPans[name] = pan;
        if (!this._ensureGraph()) return true;

        var gain = this._buses[name];
        var panner = this._busPanners[name];
        if (pan === 0) {
            if (panner) {
                try { gain.disconnect(); } catch (err) {}
                try { panner.disconnect(); } catch (err) {}
                gain.connect(this._compressor);
                this._busPanners[name] = null;
            }
            return true;
        }

        if (!panner && typeof this._context.createStereoPanner === "function") {
            try {
                panner = this._context.createStereoPanner();
                gain.disconnect();
                gain.connect(panner);
                panner.connect(this._compressor);
                this._busPanners[name] = panner;
            } catch (err) {
                try { gain.disconnect(); } catch (ignored) {}
                gain.connect(this._compressor);
                this._busPanners[name] = null;
                return false;
            }
        }
        if (panner) this._ramp(panner.pan, pan);
        return true;
    };

    AudioEngine.prototype.getBusPan = function (name) {
        if (BUS_NAMES.indexOf(name) < 0) return null;
        return this._busPans[name];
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

            var coastDown = false;
            var coastStartedAt = 0;
            var ended = false;
            var sources = [fundamental, harmonic];
            if (noiseSource) sources.push(noiseSource);
            var remainingSources = sources.length;
            var coastSeconds = 3.8;
            var engine = this;
            function cleanup() {
                if (ended) return;
                ended = true;
                nodes.forEach(function (node) {
                    try { node.disconnect(); } catch (err) {}
                });
                if (engine._loops[name] === handle) delete engine._loops[name];
            }
            var handle = {
                // A remount during coast-down cancels the scheduled stop and
                // returns the same physical motor to nominal speed.
                start: function () {
                    if (ended) return false;
                    var at = ctx.currentTime;
                    var elapsed = coastDown ? Math.max(0, at - coastStartedAt) : 0;
                    // Once the coast-down deadline has passed, the one-shot
                    // oscillators may already have ended even if onended has
                    // not yet removed this handle from the loop registry.
                    if (coastDown && elapsed >= coastSeconds) return false;
                    var progress = elapsed / coastSeconds;
                    var frequencyScale = Math.pow(0.62, progress);
                    var levelScale = Math.pow(0.0001 / 0.026, progress);
                    coastDown = false;
                    [fundamentalGain, harmonicGain, noiseGain].forEach(function (gain, index) {
                        if (!gain) return;
                        try {
                            var levels = [0.026, 0.006, 0.008];
                            gain.gain.cancelScheduledValues(at);
                            gain.gain.setValueAtTime(levels[index] * levelScale, at);
                            gain.gain.linearRampToValueAtTime(levels[index], at + 0.45);
                        } catch (err) {}
                    });
                    try {
                        fundamental.frequency.cancelScheduledValues(at);
                        fundamental.frequency.setValueAtTime(nominal * frequencyScale, at);
                        fundamental.frequency.exponentialRampToValueAtTime(nominal, at + 0.45);
                        harmonic.frequency.cancelScheduledValues(at);
                        harmonic.frequency.setValueAtTime(nominal * 2 * frequencyScale, at);
                        harmonic.frequency.exponentialRampToValueAtTime(nominal * 2, at + 0.45);
                        sources.forEach(function (source) { source.stop(at + coastSeconds + 0.1); });
                    } catch (err) {}
                    return true;
                },
                stop: function () {
                    if (coastDown || ended) return;
                    coastDown = true;
                    var at = ctx.currentTime;
                    coastStartedAt = at;
                    try {
                        fundamental.frequency.cancelScheduledValues(at);
                        fundamental.frequency.setValueAtTime(nominal, at);
                        fundamental.frequency.exponentialRampToValueAtTime(nominal * 0.62, at + coastSeconds);
                        harmonic.frequency.cancelScheduledValues(at);
                        harmonic.frequency.setValueAtTime(nominal * 2, at);
                        harmonic.frequency.exponentialRampToValueAtTime(nominal * 1.24, at + coastSeconds);
                    } catch (err) {}
                    [fundamentalGain, harmonicGain, noiseGain].forEach(function (gain) {
                        if (!gain) return;
                        try {
                            gain.gain.cancelScheduledValues(at);
                            gain.gain.setValueAtTime(gain.gain.value || 0.0001, at);
                            gain.gain.exponentialRampToValueAtTime(0.0001, at + coastSeconds);
                        } catch (err) {}
                    });
                    sources.forEach(function (source) {
                        try { source.stop(at + coastSeconds + 0.1); } catch (err) {}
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
        var name = "drive-spindle-" + driveId;
        var existing = this._loops[name];
        if (!enabled) {
            // A stop request changes the desired state immediately, while an
            // existing spindle handle performs its own audible coast-down.
            this._driveMotors[driveId] = false;
            if (!existing) return false;
            if (typeof existing.stop === "function") existing.stop();
            return true;
        }
        this._driveMotors[driveId] = true;
        if (!this._ensureGraph()) return false;
        if (existing && typeof existing.start === "function") {
            if (existing.start()) return true;
            // A coast-down may have reached its scheduled source.stop() while
            // the browser is still waiting to dispatch the final onended
            // event (e.g. after a background-tab suspension). Such a handle
            // is still in _loops, but its oscillators cannot be restarted.
            // Retire that stale handle and create a fresh motor instead.
            if (this._loops[name] === existing) delete this._loops[name];
        }
        return this._startDriveMotor(driveId);
    };

    // Experimental physical drive model.
    //
    // A transfer excites a small set of damped structural modes instead of
    // layering bright noise and sawtooth sweeps. The modes stand in for the
    // drive frame, actuator assembly and head/medium structure. Their
    // frequencies and decay times are deliberately conservative sound-design
    // parameters, not measured modal data for the historical mechanisms.
    AudioEngine.prototype.playDriveActivity = function (options) {
        options = options || {};
        var write = !!options.write;
        var driveId = String(options.driveId || "rk0").toLowerCase();
        var family = driveId.slice(0, 2);
        var profiles = {
            rk: {
                contactCutoff: 430, actuatorCutoff: 310, seekTime: 0.090,
                transferModes: [62, 108, 176], seekModes: [48, 82, 132],
                transferDecay: 0.135, seekDecay: 0.19
            },
            rp: {
                contactCutoff: 360, actuatorCutoff: 260, seekTime: 0.132,
                transferModes: [48, 86, 142], seekModes: [39, 68, 108],
                transferDecay: 0.17, seekDecay: 0.24
            },
            rl: {
                contactCutoff: 510, actuatorCutoff: 360, seekTime: 0.070,
                transferModes: [76, 132, 218], seekModes: [58, 102, 164],
                transferDecay: 0.11, seekDecay: 0.16
            },
            ra: {
                contactCutoff: 390, actuatorCutoff: 285, seekTime: 0.105,
                transferModes: [56, 96, 158], seekModes: [44, 76, 122],
                transferDecay: 0.15, seekDecay: 0.21
            }
        };
        var profile = profiles[family] || profiles.rk;
        var trackDelta = Number(options.trackDelta) || 0;
        var distance = Math.max(0, Math.min(3, Math.abs(trackDelta) || Number(options.distance) || 0));
        var seeking = trackDelta !== 0;
        var noise = this.getNoiseBuffer();

        return this.play("drives", function (context, bus, now) {
            var output = context.createGain();
            output.gain.setValueAtTime(0.0001, now);
            output.gain.linearRampToValueAtTime(0.72, now + 0.012);
            output.gain.setValueAtTime(0.72, now + (seeking ? 0.20 : 0.13));
            output.gain.exponentialRampToValueAtTime(0.0001, now + (seeking ? 0.46 : 0.34));
            output.connect(bus);

            var nodes = [output];
            var remaining = 0;
            var cleaned = false;
            function remember(node) {
                nodes.push(node);
                return node;
            }
            function attach(source, at, duration) {
                remaining++;
                source.onended = function () {
                    remaining--;
                    if (remaining === 0 && !cleaned) {
                        cleaned = true;
                        nodes.forEach(function (node) {
                            try { node.disconnect(); } catch (err) {}
                        });
                    }
                };
                source.start(at);
                source.stop(at + duration);
            }
            function addModalSet(frequencies, at, peak, decay, directionScale) {
                frequencies.forEach(function (frequency, index) {
                    var oscillator = remember(context.createOscillator());
                    var modalGain = remember(context.createGain());
                    oscillator.type = "sine";
                    // A tiny direction-dependent detuning avoids an identical
                    // signature for forward and reverse carriage movement.
                    oscillator.frequency.setValueAtTime(
                        frequency * (directionScale || 1) * (1 + index * 0.0015), at
                    );
                    modalGain.gain.setValueAtTime(0.0001, at);
                    modalGain.gain.linearRampToValueAtTime(
                        peak / (1 + index * 0.42), at + 0.009
                    );
                    modalGain.gain.exponentialRampToValueAtTime(
                        0.0001, at + decay * (1 + index * 0.16)
                    );
                    oscillator.connect(modalGain);
                    modalGain.connect(output);
                    attach(oscillator, at, decay * (1 + index * 0.16) + 0.02);
                });
            }

            // The transfer is a soft mechanical excitation. A low-passed
            // noise impulse excites the drive's damped modes; it is not heard
            // as a standalone broadband click.
            if (noise) {
                var contact = remember(context.createBufferSource());
                var contactFilter = remember(context.createBiquadFilter());
                var contactGain = remember(context.createGain());
                contact.buffer = noise;
                contactFilter.type = "lowpass";
                contactFilter.frequency.setValueAtTime(
                    profile.contactCutoff * (write ? 0.88 : 1), now
                );
                contactFilter.Q.value = 0.48;
                contactGain.gain.setValueAtTime(0.0001, now);
                contactGain.gain.linearRampToValueAtTime(write ? 0.018 : 0.014, now + 0.012);
                contactGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.095);
                contact.connect(contactFilter);
                contactFilter.connect(contactGain);
                contactGain.connect(output);
                attach(contact, now, 0.10);
            }
            addModalSet(
                profile.transferModes,
                now + 0.002,
                write ? 0.012 : 0.009,
                profile.transferDecay,
                1
            );

            if (seeking) {
                var stroke = profile.seekTime * (1 + Math.min(3, distance) * 0.16);
                var directionScale = trackDelta < 0 ? 0.992 : 1.008;

                // Carriage acceleration is represented by a restrained,
                // low-passed force pulse whose duration follows seek distance.
                if (noise) {
                    var carriage = remember(context.createBufferSource());
                    var carriageFilter = remember(context.createBiquadFilter());
                    var carriageGain = remember(context.createGain());
                    carriage.buffer = noise;
                    carriageFilter.type = "lowpass";
                    carriageFilter.frequency.setValueAtTime(profile.actuatorCutoff, now + 0.008);
                    carriageFilter.frequency.exponentialRampToValueAtTime(
                        profile.actuatorCutoff * 0.68, now + stroke
                    );
                    carriageFilter.Q.value = 0.42;
                    carriageGain.gain.setValueAtTime(0.0001, now + 0.008);
                    carriageGain.gain.linearRampToValueAtTime(
                        0.024 + Math.min(3, distance) * 0.002, now + 0.025
                    );
                    carriageGain.gain.exponentialRampToValueAtTime(
                        0.0001, now + stroke + 0.055
                    );
                    carriage.connect(carriageFilter);
                    carriageFilter.connect(carriageGain);
                    carriageGain.connect(output);
                    attach(carriage, now + 0.008, stroke + 0.06);
                }
                addModalSet(
                    profile.seekModes,
                    now + 0.009,
                    0.014 + Math.min(3, distance) * 0.0015,
                    profile.seekDecay,
                    directionScale
                );

                // A quiet settling impulse marks the end of the carriage
                // travel; it is intentionally dull rather than a sharp click.
                addModalSet(
                    profile.seekModes.slice(0, 2),
                    now + stroke + 0.012,
                    0.0055,
                    profile.seekDecay * 0.72,
                    directionScale
                );
            }
        });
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
        this._busPanners = Object.create(null);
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
