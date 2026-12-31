"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const source = fs.readFileSync(
    path.join(__dirname, "../src/audio/audio-bootstrap.js"), "utf8"
);
const calls = [];
const audio = {
    pauseDriveMotors: function () { calls.push("pause"); },
    resumeDriveMotors: function () { calls.push("resume"); }
};
let registeredName = null;
let registeredHandler = null;
const window = {
    AudioEngine: function () { return audio; },
    EmulationControl: {
        register: function (name, handler) {
            registeredName = name;
            registeredHandler = handler;
            // EmulationControl invokes this for a page restored unpaused.
            handler["resume-if-needed"]();
        }
    },
    __yapdpSyncDriveMotors: function () { calls.push("sync"); }
};

vm.runInNewContext(source, { window });

assert.strictEqual(window.yapdpAudio, audio,
    "the composition root creates the shared Audio Engine");
assert.strictEqual(registeredName, "audio-drive-motors",
    "drive audio is registered with the host pause coordinator");
assert.deepStrictEqual(calls, ["resume", "sync"],
    "the initial host state is applied before pending drive mechanics are reconciled");

registeredHandler.pause();
registeredHandler.resume();
assert.deepStrictEqual(calls, ["resume", "sync", "pause", "resume"],
    "host pause and resume are forwarded to the drive sound lifecycle");

console.log("Audio bootstrap pause lifecycle test passed.");
