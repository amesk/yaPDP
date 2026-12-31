#!/usr/bin/env node
"use strict";

const assert = require("assert");

function param(value) {
    return {
        value: value || 0,
        cancelScheduledValues: function () {},
        setTargetAtTime: function (v, at, timeConstant) {
            this.value = v;
            this.lastTargetAtTime = { value: v, at: at, timeConstant: timeConstant };
        },
        setValueAtTime: function (v) { this.value = v; },
        linearRampToValueAtTime: function (v) { this.value = v; },
        exponentialRampToValueAtTime: function (v, at) { this.value = v; this.lastExponentialRamp = { value: v, at: at }; }
    };
}

function node() {
    return {
        gain: param(1),
        frequency: param(0),
        pan: param(0),
        Q: param(0),
        threshold: param(0),
        ratio: param(0),
        attack: param(0),
        release: param(0),
        connections: [],
        connect: function (target) { this.connections.push(target); },
        disconnect: function () {},
        start: function () { this.started = true; },
        stop: function (at) { this.stopped = true; this.stopAt = at; }
    };
}

function FakeAudioContext() {
    this.currentTime = 1;
    this.sampleRate = 8000;
    this.state = "suspended";
    this.destination = node();
    this.created = 0;
    this.sources = [];
    this.oscillators = [];
    this.filters = [];
    this.panners = [];
}
FakeAudioContext.prototype.createGain = function () { this.created++; return node(); };
FakeAudioContext.prototype.createDynamicsCompressor = function () { return node(); };
FakeAudioContext.prototype.createOscillator = function () { const oscillator = node(); this.oscillators.push(oscillator); return oscillator; };
FakeAudioContext.prototype.createBufferSource = function () { const source = node(); this.sources.push(source); return source; };
FakeAudioContext.prototype.createBiquadFilter = function () { const filter = node(); this.filters.push(filter); return filter; };
FakeAudioContext.prototype.createStereoPanner = function () { const panner = node(); this.panners.push(panner); return panner; };
FakeAudioContext.prototype.decodeAudioData = function () { return Promise.resolve({ duration: 1 }); };
FakeAudioContext.prototype.createBuffer = function (channels, length) {
    const data = new Float32Array(length);
    return { getChannelData: function () { return data; } };
};
FakeAudioContext.prototype.resume = function () { this.state = "running"; return Promise.resolve(); };
FakeAudioContext.prototype.suspend = function () { this.state = "suspended"; return Promise.resolve(); };
FakeAudioContext.prototype.close = function () { this.state = "closed"; return Promise.resolve(); };

async function run() {
    // Exercise browser-side stop handling: the engine must not suppress a
    // legitimate unmount merely because a window global exists.
    global.window = {};
    const documentListeners = {};
    global.document = {
        visibilityState: "visible",
        addEventListener: function (name, callback) { documentListeners[name] = callback; },
        removeEventListener: function (name) { delete documentListeners[name]; }
    };
    const AudioEngine = require("../src/audio/audio-engine.js");
    assert.strictEqual(global.window.yapdpAudio, undefined,
        "importing the AudioEngine constructor must not create the application singleton");
    let fetchCalls = 0;
    const engine = new AudioEngine({
        AudioContext: FakeAudioContext,
        fetch: async function () {
            fetchCalls++;
            return { ok: true, arrayBuffer: async function () { return new ArrayBuffer(8); } };
        }
    });

    // Muting before the first sound must not eagerly allocate an AudioContext.
    engine.setMasterVolume(0.35);
    assert.strictEqual(engine.getMasterVolume(), 0.35);
    assert.strictEqual(engine._context, null, "setting volume does not eagerly allocate AudioContext");
    engine.setMuted(true);
    assert.strictEqual(engine._context, null);

    const first = engine.startLoop("fan", "ambient", function () {
        return { stop: function () { this.stopped = true; } };
    });
    assert.ok(first);
    assert.strictEqual(engine._context instanceof FakeAudioContext, true);
    assert.strictEqual(engine._compressor.connections[0], engine._master,
        "the dynamics stage feeds the final master volume control");
    assert.strictEqual(engine._master.connections[0], engine._context.destination,
        "master volume is the final stage before the audio destination");
    assert.strictEqual(engine.getBusPan("ambient"), 0,
        "ambient sound remains centered by default");
    assert.strictEqual(engine.getBusPan("drives"), 0.35,
        "disk drives start slightly to the right");
    assert.strictEqual(engine.getBusPan("peripherals"), -0.35,
        "printer and peripheral mechanics start slightly to the left");
    assert.strictEqual(engine.getBusPan("terminals"), 0,
        "terminal feedback remains centered by default");
    assert.strictEqual(engine._busPanners.ambient, null,
        "the centered path bypasses StereoPannerNode to preserve its original level");
    assert.strictEqual(engine._busPanners.drives.pan.value, 0.35);
    assert.strictEqual(engine._busPanners.peripherals.pan.value, -0.35);
    assert.strictEqual(engine.setBusPan("drives", 2), true);
    assert.strictEqual(engine.getBusPan("drives"), 1,
        "bus pan is clamped to the supported stereo range");
    assert.strictEqual(engine._busPanners.drives.pan.value, 1);
    assert.strictEqual(engine.setBusPan("drives", 0), true);
    assert.strictEqual(engine.getBusPan("drives"), 0);
    assert.strictEqual(engine._busPanners.drives, null,
        "returning to center bypasses the panner rather than applying its center attenuation");
    assert.strictEqual(engine.setBusPan("drives", 0.35), true);
    assert.strictEqual(engine._busPanners.drives.pan.value, 0.35);
    assert.strictEqual(engine.setBusPan("unknown", 0.5), false);
    assert.strictEqual(engine.setBusPan("ambient", NaN), false);
    assert.strictEqual(engine.startLoop("fan", "ambient", function () {
        throw new Error("duplicate loop factory must not run");
    }), first);

    assert.strictEqual(engine._master.gain.value, 0, "muted master remains silent after graph creation");
    engine.setMasterVolume(0.6);
    assert.strictEqual(engine._master.gain.value, 0, "changing volume does not unmute the engine");
    engine.setMuted(false);
    assert.strictEqual(engine.isMuted(), false);
    assert.strictEqual(engine._master.gain.value, 0.6, "unmute restores the configured master volume");
    engine.setMuted(true);
    engine.setMasterVolume(0.25);
    assert.strictEqual(engine._master.gain.value, 0, "volume changes remain inaudible while muted");
    engine.setMuted(false);
    assert.strictEqual(engine._master.gain.value, 0.25, "latest volume is restored on unmute");
    assert.strictEqual(engine.setBusGain("ambient", 0.4), true);
    assert.strictEqual(engine.setBusGain("unknown", 0.4), false);

    // Continuous loops may be prepared while muted: the master gain must
    // keep their output silent, and unmute reveals the existing loop without
    // creating a duplicate source. One-shots remain suppressed while muted.
    const mutedLoopEngine = new AudioEngine({
        AudioContext: FakeAudioContext,
        fetch: async function () {
            return { ok: true, arrayBuffer: async function () { return new ArrayBuffer(8); } };
        }
    });
    mutedLoopEngine.setMuted(true);
    const mutedBufferLoop = await mutedLoopEngine.startBufferLoop(
        "muted-whirr", "peripherals", "assets/sounds/muted-whirr.mp3"
    );
    assert.ok(mutedBufferLoop, "a continuous loop can be prepared while muted");
    assert.strictEqual(mutedBufferLoop.source.started, true);
    assert.strictEqual(mutedLoopEngine.setDriveMotor("rk1", true), true,
        "a requested spindle can be prepared while global mute is active");
    const mutedMotorLoop = mutedLoopEngine._loops["drive-spindle-rk1"];
    assert.ok(mutedMotorLoop, "the disk spindle recipe remains registered while muted");
    assert.strictEqual(mutedLoopEngine._master.gain.value, 0,
        "the master stage keeps newly created buffer and motor loops inaudible while muted");
    assert.strictEqual(mutedLoopEngine.play("peripherals", function () {}),
        false, "procedural one-shots are suppressed while muted");
    assert.strictEqual(mutedLoopEngine.playBuffer("peripherals", { duration: 1 }),
        false, "buffer one-shots are suppressed while muted");
    mutedLoopEngine.setMuted(false);
    assert.strictEqual(mutedLoopEngine._master.gain.value, 1,
        "unmute restores output for the already-running loop");
    assert.strictEqual(mutedLoopEngine._loops["muted-whirr"], mutedBufferLoop,
        "unmute does not restart or duplicate a continuous loop");
    assert.strictEqual(mutedLoopEngine._loops["drive-spindle-rk1"], mutedMotorLoop,
        "unmute reveals the existing spindle loop without recreating it");
    mutedLoopEngine.dispose();

    // Disk activity is rate-limited independently per physical drive. A seek
    // may supersede a recent transfer, but repeated seeks are still throttled.
    const activityEngine = new AudioEngine({ AudioContext: FakeAudioContext });
    assert.strictEqual(activityEngine.playDriveActivity({
        driveId: "rk0", write: false, trackDelta: 0
    }), true, "the first transfer on a drive plays immediately");
    assert.strictEqual(activityEngine.playDriveActivity({
        driveId: "rk0", write: true, trackDelta: 0
    }), false, "rapid transfers on the same drive are suppressed");
    assert.strictEqual(activityEngine.playDriveActivity({
        driveId: "rp0", write: false, trackDelta: 0
    }), true, "another physical drive has an independent rate limit");
    assert.strictEqual(activityEngine.playDriveActivity({
        driveId: "rk0", write: false, trackDelta: 4
    }), true, "a real seek can supersede a recent transfer");
    assert.strictEqual(activityEngine.playDriveActivity({
        driveId: "rk0", write: false, trackDelta: -2
    }), false, "rapid consecutive seeks on one drive are suppressed");
    activityEngine._context.currentTime += 0.076;
    assert.strictEqual(activityEngine.playDriveActivity({
        driveId: "rk0", write: true, trackDelta: 0
    }), true, "activity is admitted again after the per-drive interval");
    activityEngine.dispose();

    const buffer1 = engine.getNoiseBuffer();
    const buffer2 = engine.getNoiseBuffer();
    assert.strictEqual(buffer1, buffer2, "noise buffer is cached");

    assert.strictEqual(engine.playDriveActivity({
        driveId: "rk0", write: false, distance: 2, trackDelta: 12, byteCount: 4096
    }), true, "RK seek and read activity are synthesized through the drives bus");
    assert.strictEqual(engine.playDriveActivity({
        driveId: "rp0", write: true, distance: 0, trackDelta: 0, byteCount: 512
    }), true, "RP write activity has a separate family profile and no seek stroke");
    assert.strictEqual(engine.playDriveActivity({
        driveId: "rl0", write: false, distance: 1, trackDelta: -1, byteCount: 1024
    }), true, "RL activity supports reverse seeks");

    assert.ok(engine._context.oscillators.length > 0,
        "the physical model excites damped structural modes");
    assert.ok(engine._context.oscillators.every(function (oscillator) {
        return oscillator.type === "sine";
    }), "drive transients use smooth modal oscillations, not harsh sawtooth sweeps");
    assert.ok(engine._context.filters.some(function (filter) {
        return filter.type === "lowpass";
    }), "mechanical excitation is spectrally softened before reaching the resonators");

    const oscillatorCountBeforeSpindle = engine._context.oscillators.length;
    assert.strictEqual(engine.setDriveMotor("rk0", true), true,
        "a motor-on request starts its spindle loop");
    const spindle = engine._loops["drive-spindle-rk0"];
    const rkMotorSource = engine._context.sources.find(function (source) {
        return source.loop === true;
    });
    assert.ok(spindle, "spindle loop is registered by physical drive identity");
    assert.ok(rkMotorSource, "the RK spindle has a continuous noise source");
    assert.strictEqual(engine.setDriveMotor("rk0", true), true,
        "repeated motor-on requests are idempotent");
    assert.strictEqual(engine._loops["drive-spindle-rk0"], spindle,
        "repeated mount does not layer a second motor");
    assert.strictEqual(engine.setDriveMotor("rp0", true), true,
        "another physical drive can run independently");
    assert.ok(engine._loops["drive-spindle-rp0"]);
    assert.strictEqual(engine.setDriveMotor("rk0", false), true,
        "unmount begins the corresponding motor coast-down");
    assert.strictEqual(engine._loops["drive-spindle-rk0"], spindle,
        "the spindle remains registered while physically coasting");
    const rkOscillators = engine._context.oscillators.slice(oscillatorCountBeforeSpindle, oscillatorCountBeforeSpindle + 2);
    assert.strictEqual(rkOscillators[0].frequency.lastExponentialRamp.at, 1 + 3.8,
        "spindle pitch falls gradually over the coast-down interval");
    assert.strictEqual(rkOscillators[1].frequency.lastExponentialRamp.at, 1 + 3.8,
        "the harmonic follows the falling spindle speed");
    assert.strictEqual(rkMotorSource.stopAt, 1 + 3.8 + 0.1,
        "the RK spindle-noise source remains alive through the coast-down");
    assert.strictEqual(rkOscillators[0].stopAt, 1 + 3.8 + 0.1,
        "the RK fundamental remains alive through the coast-down");
    assert.strictEqual(rkOscillators[1].stopAt, 1 + 3.8 + 0.1,
        "the RK harmonic remains alive through the coast-down");
    assert.strictEqual(engine.setDriveMotor("rk0", true), true,
        "remount during coast-down restarts the existing motor");
    assert.strictEqual(engine._loops["drive-spindle-rk0"], spindle,
        "a renewed motor request cancels coast-down without layering a second spindle");
    assert.strictEqual(rkOscillators[0].frequency.lastExponentialRamp.at, 1 + 0.45,
        "the renewed request ramps the spindle back to nominal speed");
    assert.strictEqual(engine.setDriveMotor("rk0", false), true,
        "the restarted spindle can coast down again");
    const coastedSpindle = engine._loops["drive-spindle-rk0"];
    const oscillatorCountBeforeRestart = engine._context.oscillators.length;
    engine._context.currentTime = 1 + 4.0; // beyond the 3.8 s coast-down deadline
    assert.strictEqual(engine.setDriveMotor("rk0", true), true,
        "a motor request after completed coast-down starts a fresh spindle");
    assert.notStrictEqual(engine._loops["drive-spindle-rk0"], coastedSpindle,
        "an expired coast-down handle is not reused");
    assert.strictEqual(engine._context.oscillators.length, oscillatorCountBeforeRestart + 2,
        "a fresh pair of motor oscillators is created after the old sources have expired");
    assert.ok(engine._loops["drive-spindle-rp0"],
        "stopping one drive leaves another drive running");
    assert.strictEqual(engine.setDriveMotor("bogus0", true), false,
        "unknown drive families are rejected");
    engine.setDriveMotor("rp0", false);

    // Host pause stops active spindle sources immediately without changing
    // the desired motor state owned by media mechanics. Motors requested while
    // paused remain pending and start exactly once on resume.
    const pausedDriveEngine = new AudioEngine({ AudioContext: FakeAudioContext });
    assert.strictEqual(pausedDriveEngine.setDriveMotor("rk3", true), true);
    const prePauseMotor = pausedDriveEngine._loops["drive-spindle-rk3"];
    const prePauseSource = pausedDriveEngine._context.sources.find(function (source) {
        return source.loop === true;
    });
    pausedDriveEngine._context.currentTime = 2.5;
    assert.strictEqual(pausedDriveEngine.pauseDriveMotors(), true);
    assert.strictEqual(pausedDriveEngine._loops["drive-spindle-rk3"], undefined,
        "host pause removes the active spindle loop immediately");
    assert.strictEqual(prePauseSource.stopAt, 2.5,
        "host pause stops the motor source now instead of playing an unmount coast-down");
    assert.strictEqual(pausedDriveEngine._driveMotors.rk3, true,
        "host pause preserves the desired motor state");
    assert.strictEqual(pausedDriveEngine.setDriveMotor("rp3", true), true,
        "a new motor request is accepted while host-paused");
    assert.strictEqual(pausedDriveEngine._loops["drive-spindle-rp3"], undefined,
        "a motor requested while paused does not become audible");
    assert.strictEqual(pausedDriveEngine.resumeDriveMotors(), true);
    assert.ok(pausedDriveEngine._loops["drive-spindle-rk3"],
        "resume recreates the previously active spindle");
    assert.ok(pausedDriveEngine._loops["drive-spindle-rp3"],
        "resume reconciles motor requests received during pause");
    const resumedMotor = pausedDriveEngine._loops["drive-spindle-rk3"];
    assert.strictEqual(pausedDriveEngine.resumeDriveMotors(), true);
    assert.strictEqual(pausedDriveEngine._loops["drive-spindle-rk3"], resumedMotor,
        "repeated resume does not layer another spindle");
    assert.notStrictEqual(resumedMotor, prePauseMotor,
        "resume starts a fresh source after the paused source was stopped");
    pausedDriveEngine.pauseDriveMotors();
    pausedDriveEngine.setDriveMotor("rk3", false);
    pausedDriveEngine.resumeDriveMotors();
    assert.strictEqual(pausedDriveEngine._loops["drive-spindle-rk3"], undefined,
        "a media unmount during pause is not undone by resume");
    assert.ok(pausedDriveEngine._loops["drive-spindle-rp3"],
        "unmounting one paused drive leaves other desired motors intact");
    pausedDriveEngine.dispose();

    const [asset1, asset2] = await Promise.all([
        engine.loadBuffer("assets/sounds/punch.mp3"),
        engine.loadBuffer("assets/sounds/punch.mp3")
    ]);
    assert.ok(asset1);
    assert.strictEqual(asset1, asset2, "concurrent asset loads share one decoded buffer");
    assert.strictEqual(fetchCalls, 1, "asset is fetched once");

    const hit1 = engine.playBuffer("peripherals", asset1, { volume: 0.5 });
    const hit2 = engine.playBuffer("peripherals", asset1, { volume: 0.5 });
    assert.ok(hit1 && hit2 && hit1 !== hit2, "one-shot sources can overlap");
    hit1.stop(0);
    assert.strictEqual(hit1.source.stopped, true);

    const loopPromise = engine.startBufferLoop(
        "printer-whirr", "peripherals", "assets/sounds/whirr.mp3"
    );
    const sameLoopPromise = engine.startBufferLoop(
        "printer-whirr", "peripherals", "assets/sounds/whirr.mp3"
    );
    const [loop1, loop2] = await Promise.all([loopPromise, sameLoopPromise]);
    assert.ok(loop1);
    assert.strictEqual(loop1, loop2, "concurrent loop starts share one loop");
    assert.strictEqual(loop1.source.loop, true);
    assert.strictEqual(engine.stopLoop("printer-whirr"), true);
    assert.strictEqual(loop1.source.stopped, true);

    let resolveFetch;
    const pendingEngine = new AudioEngine({
        AudioContext: FakeAudioContext,
        fetch: function () {
            return new Promise(function (resolve) { resolveFetch = resolve; });
        }
    });
    const pendingLoop = pendingEngine.startBufferLoop(
        "cancelled-whirr", "peripherals", "assets/sounds/slow.mp3"
    );
    assert.strictEqual(pendingEngine.stopLoop("cancelled-whirr"), true,
        "a loop waiting for its asset can be cancelled");
    await Promise.resolve(); // let the deferred fetcher start
    assert.strictEqual(typeof resolveFetch, "function");
    resolveFetch({
        ok: true,
        arrayBuffer: async function () { return new ArrayBuffer(8); }
    });
    assert.strictEqual(await pendingLoop, null,
        "a cancelled pending loop must not start when decoding completes");
    assert.strictEqual(pendingEngine._loops["cancelled-whirr"], undefined);
    pendingEngine.dispose();

    let attempts = 0;
    const retryEngine = new AudioEngine({
        AudioContext: FakeAudioContext,
        fetch: async function () {
            attempts++;
            if (attempts === 1) return { ok: false };
            return { ok: true, arrayBuffer: async function () { return new ArrayBuffer(8); } };
        }
    });
    assert.strictEqual(await retryEngine.startBufferLoop(
        "retry-whirr", "peripherals", "assets/sounds/retry.mp3"
    ), null, "failed asset loads leave the engine silent");
    const recoveredLoop = await retryEngine.startBufferLoop(
        "retry-whirr", "peripherals", "assets/sounds/retry.mp3"
    );
    assert.ok(recoveredLoop, "a failed loop asset can be retried");
    assert.strictEqual(attempts, 2);
    retryEngine.dispose();

    assert.strictEqual(engine.stopLoop("fan"), true);
    assert.strictEqual(engine.stopLoop("fan"), false);

    await engine.unlock();
    assert.strictEqual(engine._context.state, "running");

    // Hiding the page silences the output without suspending the shared
    // context; returning restores the latest configured master level.
    document.visibilityState = "hidden";
    engine._visibilityChanged();
    assert.strictEqual(engine._context.state, "running",
        "visibility changes do not suspend the AudioContext");
    assert.strictEqual(engine._master.gain.value, 0,
        "hidden pages are silenced through the master gain");
    assert.strictEqual(engine._master.gain.lastTargetAtTime.timeConstant, 0.06,
        "hiding the page uses a short fade instead of a near-instant cut");
    engine.setMasterVolume(0.4);
    assert.strictEqual(engine._master.gain.value, 0,
        "volume changes while hidden do not leak audio");
    document.visibilityState = "visible";
    engine._visibilityChanged();
    assert.strictEqual(engine._context.state, "running",
        "returning to a visible page does not require context resume");
    assert.strictEqual(engine._master.gain.value, 0.4,
        "visibility restoration applies the latest master volume");
    assert.strictEqual(engine._master.gain.lastTargetAtTime.timeConstant, 0.025,
        "visible-page audio restores with a responsive ramp");

    await engine.suspend();
    assert.strictEqual(engine._context.state, "suspended");

    engine.setDriveMotor("rl0", true);
    const context = engine._context;
    engine.dispose();
    assert.strictEqual(context.state, "closed");
    assert.strictEqual(engine._context, null);
    assert.deepStrictEqual(Object.keys(engine._driveMotors), [],
        "disposing the engine clears desired spindle states");
    engine.dispose(); // idempotent

    // A drive can request its motor before the browser permits audio playback.
    // Its desired state must survive until the first gesture unlock.
    const pendingMotorEngine = new AudioEngine();
    assert.strictEqual(pendingMotorEngine.setDriveMotor("rk2", true), false,
        "without Web Audio the desired motor is retained but no source is created");
    pendingMotorEngine._Context = FakeAudioContext;
    await pendingMotorEngine.unlock();
    assert.ok(pendingMotorEngine._loops["drive-spindle-rk2"],
        "gesture unlock reconciles a pending mounted-drive motor");
    // Source onended callbacks may run with a browser-defined this; motor
    // cleanup must close over its engine rather than depend on callback binding.
    pendingMotorEngine._context.oscillators.forEach(function (source) {
        source.onended();
    });
    pendingMotorEngine._context.sources.forEach(function (source) {
        source.onended();
    });
    assert.strictEqual(pendingMotorEngine._loops["drive-spindle-rk2"], undefined,
        "the spindle registry is cleaned after every motor source has ended");
    pendingMotorEngine.dispose();

    // Stereo panning is optional: older or restricted implementations retain
    // the original centered graph instead of losing all audio.
    function NoStereoPannerContext() { FakeAudioContext.call(this); }
    NoStereoPannerContext.prototype = Object.create(FakeAudioContext.prototype);
    NoStereoPannerContext.prototype.constructor = NoStereoPannerContext;
    NoStereoPannerContext.prototype.createStereoPanner = undefined;
    const fallbackEngine = new AudioEngine({ AudioContext: NoStereoPannerContext });
    assert.ok(fallbackEngine.startLoop("fallback", "drives", function () {
        return { stop: function () {} };
    }));
    assert.strictEqual(fallbackEngine._busPanners.drives, null,
        "missing StereoPannerNode falls back to centered routing");
    assert.strictEqual(fallbackEngine._buses.drives.connections[0], fallbackEngine._compressor,
        "fallback bus remains connected to the dynamics stage");
    fallbackEngine.dispose();

    console.log("All Audio Engine tests passed.");
}

run().catch(function (err) {
    console.error(err);
    process.exitCode = 1;
});
