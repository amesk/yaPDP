#!/usr/bin/env node
"use strict";

const assert = require("assert");
const AudioEngine = require("../src/audio/audio-engine.js");

function param(value) {
    return {
        value: value || 0,
        cancelScheduledValues: function () {},
        setTargetAtTime: function (v) { this.value = v; }
    };
}

function node() {
    return {
        gain: param(1),
        frequency: param(0),
        threshold: param(0),
        ratio: param(0),
        attack: param(0),
        release: param(0),
        connect: function () {},
        disconnect: function () {},
        start: function () { this.started = true; },
        stop: function () { this.stopped = true; }
    };
}

function FakeAudioContext() {
    this.currentTime = 1;
    this.sampleRate = 8000;
    this.state = "suspended";
    this.destination = node();
    this.created = 0;
}
FakeAudioContext.prototype.createGain = function () { this.created++; return node(); };
FakeAudioContext.prototype.createDynamicsCompressor = function () { return node(); };
FakeAudioContext.prototype.createOscillator = function () { return node(); };
FakeAudioContext.prototype.createBufferSource = function () { return node(); };
FakeAudioContext.prototype.createBiquadFilter = function () { return node(); };
FakeAudioContext.prototype.createBuffer = function (channels, length) {
    const data = new Float32Array(length);
    return { getChannelData: function () { return data; } };
};
FakeAudioContext.prototype.resume = function () { this.state = "running"; return Promise.resolve(); };
FakeAudioContext.prototype.suspend = function () { this.state = "suspended"; return Promise.resolve(); };
FakeAudioContext.prototype.close = function () { this.state = "closed"; return Promise.resolve(); };

async function run() {
    const engine = new AudioEngine({ AudioContext: FakeAudioContext });

    // Muting before the first sound must not eagerly allocate an AudioContext.
    engine.setMuted(true);
    assert.strictEqual(engine._context, null);

    const first = engine.startLoop("fan", "ambient", function () {
        return { stop: function () { this.stopped = true; } };
    });
    assert.ok(first);
    assert.strictEqual(engine._context instanceof FakeAudioContext, true);
    assert.strictEqual(engine.startLoop("fan", "ambient", function () {
        throw new Error("duplicate loop factory must not run");
    }), first);

    engine.setMuted(false);
    assert.strictEqual(engine.isMuted(), false);
    assert.strictEqual(engine.setBusGain("ambient", 0.4), true);
    assert.strictEqual(engine.setBusGain("unknown", 0.4), false);

    const buffer1 = engine.getNoiseBuffer();
    const buffer2 = engine.getNoiseBuffer();
    assert.strictEqual(buffer1, buffer2, "noise buffer is cached");

    assert.strictEqual(engine.stopLoop("fan"), true);
    assert.strictEqual(engine.stopLoop("fan"), false);

    await engine.unlock();
    assert.strictEqual(engine._context.state, "running");
    await engine.suspend();
    assert.strictEqual(engine._context.state, "suspended");

    const context = engine._context;
    engine.dispose();
    assert.strictEqual(context.state, "closed");
    assert.strictEqual(engine._context, null);
    engine.dispose(); // idempotent
    console.log("All Audio Engine tests passed.");
}

run().catch(function (err) {
    console.error(err);
    process.exitCode = 1;
});
