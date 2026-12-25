#!/usr/bin/env node
"use strict";

// The shared Audio Engine is the only module allowed to own browser audio
// primitives. This guards against silently reintroducing a second context or
// detached HTMLAudioElement playback in a device, UI or headless module.
const assert = require("assert");
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const SRC = path.join(ROOT, "src");
const OWNER = path.join("audio", "audio-engine.js");

function collectJavaScript(dir) {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) return collectJavaScript(full);
        return entry.isFile() && entry.name.endsWith(".js") ? [full] : [];
    });
}

const forbidden = [
    ["HTMLAudioElement construction", /\bnew\s+Audio\s*\(/],
    ["AudioContext construction", /\bnew\s+(?:(?:window|globalThis)\.)?(?:AudioContext|webkitAudioContext)\s*\(/],
    ["AudioContext lookup", /\bwindow\.(?:AudioContext|webkitAudioContext)\b/],
    ["direct destination connection", /\.connect\s*\(\s*(?:ctx|audioCtx)\.destination\s*\)/],
    ["detached audio element", /document\.createElement\s*\(\s*["']audio["']\s*\)/]
];

const files = collectJavaScript(SRC);
const violations = [];

for (const file of files) {
    const relative = path.relative(SRC, file);
    if (relative === OWNER) continue;
    const source = fs.readFileSync(file, "utf8");
    for (const [label, pattern] of forbidden) {
        if (pattern.test(source)) violations.push(relative + ": " + label);
    }
}

assert.deepStrictEqual(
    violations,
    [],
    "Only src/audio/audio-engine.js may own Web Audio / HTML Audio primitives:\n" +
        violations.join("\n")
);

const engine = fs.readFileSync(path.join(SRC, OWNER), "utf8");
assert.match(engine, /AudioContext|webkitAudioContext/, "the shared engine owns browser context creation");

console.log("Audio routing ownership test passed.");
