/*
 * audio-drive.js — physical disk-drive sound recipes.
 *
 * Installed onto AudioEngine by the browser bootstrap (or CommonJS entry).
 * Owns spindle motors, coast-down and drive-activity synthesis.
 */
"use strict";

(function (root, factory) {
    var install = factory();
    if (typeof module !== "undefined" && module.exports) module.exports = install;
    if (root && root.AudioEngine) install(root.AudioEngine);
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
    return function (AudioEngine) {
        if (!AudioEngine || AudioEngine.__driveAudioInstalled) return AudioEngine;
        AudioEngine.__driveAudioInstalled = true;

        // Render a requested physical-drive motor state. The browser mechanics
        // model decides when confirmed media has been accessed. The loop models
        // spin-up as an audible frequency/level ramp;
        // it does not gate guest I/O or claim controller-level READY timing.
        AudioEngine.prototype._startDriveMotor = function (driveId) {
            var name = "drive-spindle-" + driveId;
            if (this._disposed || this._drivePaused || this._loops[name]) return !!this._loops[name];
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
                    // A renewed motor request during coast-down cancels the
                    // scheduled stop and returns the same motor to nominal speed.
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
                    // Host pause is not a media unmount: stop the current
                    // source immediately but keep the desired motor state in
                    // the engine so resume can start one fresh spindle.
                    pause: function () {
                        if (ended) return;
                        var at = ctx.currentTime;
                        sources.forEach(function (source) {
                            try { source.stop(at); } catch (err) {}
                        });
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
            // Keep the requested state while host-paused, but do not create
            // an audible source until the host resumes virtual execution.
            if (this._drivePaused) return true;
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

        // Host pause freezes virtual machine activity. Stop spindle sources
        // immediately (not via the physical unmount coast-down) while
        // preserving desired motor state separately from media mechanics.
        AudioEngine.prototype.pauseDriveMotors = function () {
            if (this._disposed) return false;
            this._drivePaused = true;
            var engine = this;
            Object.keys(this._loops).forEach(function (name) {
                if (name.indexOf("drive-spindle-") !== 0) return;
                var handle = engine._loops[name];
                delete engine._loops[name];
                if (handle && typeof handle.pause === "function") handle.pause();
            });
            return true;
        };

        AudioEngine.prototype.resumeDriveMotors = function () {
            if (this._disposed) return false;
            this._drivePaused = false;
            var ok = true;
            var engine = this;
            Object.keys(this._driveMotors).forEach(function (driveId) {
                if (!engine._driveMotors[driveId]) return;
                if (!engine._startDriveMotor(driveId)) ok = false;
            });
            return ok;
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

            // Disk controllers can report transfers much faster than a human
            // can distinguish individual mechanical transients. Limit activity
            // per physical drive, while allowing a real seek to supersede a
            // recent same-track transfer. Seek events are themselves throttled.
            if (this._muted || this._disposed || !this._ensureGraph()) return false;
            var activityNow = this._context.currentTime;
            var activityState = this._driveActivityState ||
                (this._driveActivityState = Object.create(null));
            var previous = activityState[driveId];
            var minInterval = 0.075;
            if (previous && activityNow - previous.at < minInterval &&
                !(seeking && !previous.seeking)) {
                return false;
            }
            activityState[driveId] = { at: activityNow, seeking: seeking };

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

        return AudioEngine;
    };
});
