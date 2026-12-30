#!/usr/bin/env node
/**
 * StepEngine console-observation characterization.
 *
 * Pins the existing bridge-installed output observer and prompt-wait behavior
 * before changing the browser Console Adapter. No runtime behavior is changed.
 *
 * Run with: node tests/step-engine-console-contract.test.js
 */
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const SOURCE = fs.readFileSync(
    path.join(__dirname, "..", "src", "step-engine.js"), "utf8");

function makeClock() {
    let now = 0;
    let sequence = 0;
    const timers = [];
    return {
        now: () => now,
        setTimeout(fn, delay) {
            const timer = {
                id: ++sequence,
                at: now + Math.max(0, Number(delay) || 0),
                fn,
                cancelled: false
            };
            timers.push(timer);
            return timer.id;
        },
        clearTimeout(id) {
            const timer = timers.find((item) => item.id === id);
            if (timer) timer.cancelled = true;
        },
        advanceTo(target) {
            let count = 0;
            for (;;) {
                timers.sort((a, b) => a.at - b.at || a.id - b.id);
                const index = timers.findIndex(
                    (item) => !item.cancelled && item.at <= target);
                if (index === -1) break;
                const timer = timers.splice(index, 1)[0];
                now = timer.at;
                timer.fn();
                count++;
                assert.ok(count < 10000, "runaway timer loop");
            }
            now = target;
        }
    };
}

function loadEngine(clock, initialOutputHook, supportsObservers = true) {
    let outputHook = initialOutputHook || null;
    const hookRegistrations = [];
    const observers = [];
    const pending = [];
    const bridge = {
        setOutputHook(fn) {
            const previous = outputHook;
            outputHook = fn;
            hookRegistrations.push({ installed: fn, previous });
            return previous;
        },
        dlReceiveQueue() {}
    };
    if (supportsObservers) {
        bridge.subscribeOutput = function (fn, unit) {
            const entry = { fn, unit: unit === undefined ? 0 : unit, active: true };
            observers.push(entry);
            return () => { entry.active = false; };
        };
    }
    const sandbox = {
        console,
        Date: { now: () => clock.now() },
        setTimeout: clock.setTimeout,
        clearTimeout: clock.clearTimeout,
        EmulationControl: {
            isPaused: () => false,
            register() {}
        },
        OSBoot: {
            stringToBytes(value) {
                return Array.from(value, (ch) => ch.charCodeAt(0));
            }
        },
        __yapdpBridge: bridge
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(SOURCE, sandbox, { filename: "src/step-engine.js" });
    return {
        engine: sandbox.StepEngine,
        emitOutput(bytes) {
            for (const byte of bytes) {
                if (typeof outputHook === "function") outputHook(byte);
                pending.push({ unit: 0, byte });
            }
        },
        flushObservers() {
            const batch = pending.splice(0);
            for (const record of batch) {
                for (const entry of observers.slice()) {
                    if (entry.active && entry.unit === record.unit) {
                        entry.fn(record.byte, record.unit);
                    }
                }
            }
        },
        hookRegistrations,
        observers
    };
}

async function testBridgeObserverFeedsPromptWait() {
    const clock = makeClock();
    let previousObserverCalls = 0;
    const previousObserver = () => { previousObserverCalls++; };
    const loaded = loadEngine(clock, previousObserver);
    const sent = [];
    let completed = 0;

    assert.strictEqual(loaded.hookRegistrations.length, 0,
        "StepEngine does not claim the legacy single-slot hook");
    assert.strictEqual(loaded.observers.length, 1,
        "StepEngine registers an adapter-owned output observer");
    assert.strictEqual(loaded.observers[0].unit, 0,
        "StepEngine observes only the console unit");
    assert.strictEqual(loaded.engine.outputContains("login:"), false);

    const sequence = loaded.engine.runSteps([
        { send: "root", waitFor: "login:" }
    ], {
        sendBytes: (bytes) => sent.push(bytes),
        outputContains: () => false,
        stepDelayMs: 5,
        waitTimeoutMs: 1000,
        waitPollMs: 10,
        onDone: () => { completed++; }
    });

    // The prompt arrives through the adapter observer installed by StepEngine,
    // not through a renderer or a test-only outputContains callback.
    loaded.emitOutput(Array.from("login:", (ch) => ch.charCodeAt(0)));
    assert.strictEqual(loaded.engine.outputContains("login:"), false,
        "queued observer delivery does not run on the publish stack");
    assert.strictEqual(previousObserverCalls, 6,
        "the legacy single-slot observer remains installed and receives every byte");
    loaded.flushObservers();
    assert.strictEqual(loaded.engine.outputContains("login:"), true,
        "the queued observer feeds the StepEngine prompt buffer");
    loaded.engine.disposeOutputObserver();
    loaded.engine.disposeOutputObserver();
    assert.strictEqual(loaded.observers[0].active, false,
        "StepEngine exposes idempotent observer teardown");
    loaded.emitOutput(Array.from("ignored", (ch) => ch.charCodeAt(0)));
    loaded.flushObservers();
    assert.strictEqual(loaded.engine.outputContains("ignored"), false,
        "disposed StepEngine no longer receives queued output");
    clock.advanceTo(10);
    assert.deepStrictEqual(sent, [[114, 111, 111, 116, 13]],
        "the prompt observer releases the waiting input step");
    assert.strictEqual(completed, 0,
        "completion still follows the configured post-send step delay");

    clock.advanceTo(15);
    await sequence;
    assert.strictEqual(completed, 1,
        "the sequence completes after its post-send delay");
}

function testBrowserBridgeSetterIsAReplaceableSlot() {
    const source = fs.readFileSync(
        path.join(__dirname, "..", "src", "browser-machine.js"), "utf8");
    const marker = "setOutputHook: function (fn) {";
    const start = source.indexOf(marker);
    assert.ok(start >= 0, "the production bridge exposes setOutputHook");

    const fnStart = source.indexOf("function (fn)", start);
    const open = source.indexOf("{", fnStart);
    let depth = 0;
    let end = open;
    for (; end < source.length; end++) {
        if (source[end] === "{") depth++;
        else if (source[end] === "}" && --depth === 0) break;
    }
    const expression = source.slice(fnStart, end + 1);
    const previous = () => "previous";
    const replacement = () => "replacement";
    const sandbox = { outputHook: previous };
    const setter = vm.runInNewContext("(" + expression + ")", sandbox);

    assert.strictEqual(setter(replacement), previous,
        "setOutputHook returns the previous callback to the caller");
    assert.strictEqual(sandbox.outputHook, replacement,
        "setOutputHook replaces the single callback slot");
    assert.strictEqual(previous(), "previous",
        "the old callback remains callable only if the caller retained it");
}

function testBridgeEnabledLegacyPropertyAliasesOutputHook() {
    const source = fs.readFileSync(
        path.join(__dirname, "..", "src", "browser-machine.js"), "utf8");
    const aliasMarker = 'Object.defineProperty(window, "__consoleOutputHook", {';
    const aliasStart = source.indexOf(aliasMarker);
    assert.ok(aliasStart >= 0, "the ?bridge=1 compatibility property is installed");
    const aliasEnd = source.indexOf("});", aliasStart);
    assert.ok(aliasEnd > aliasStart, "the compatibility property descriptor is complete");

    const sandbox = { outputHook: () => "initial", window: {} };
    vm.createContext(sandbox);
    vm.runInContext(source.slice(aliasStart, aliasEnd + 3), sandbox);
    const descriptor = Object.getOwnPropertyDescriptor(
        sandbox.window, "__consoleOutputHook");
    const aliasCallback = () => "alias";
    const bridgeCallback = () => "bridge";

    assert.strictEqual(descriptor.get(), sandbox.outputHook,
        "the legacy property getter reads the bridge's single callback slot");
    descriptor.set(aliasCallback);
    assert.strictEqual(sandbox.outputHook, aliasCallback,
        "the legacy property setter replaces that same slot");

    const bridgeMarker = "setOutputHook: function (fn) {";
    const bridgeStart = source.indexOf(bridgeMarker);
    const fnStart = source.indexOf("function (fn)", bridgeStart);
    const open = source.indexOf("{", fnStart);
    let depth = 0;
    let end = open;
    for (; end < source.length; end++) {
        if (source[end] === "{") depth++;
        else if (source[end] === "}" && --depth === 0) break;
    }
    const setter = vm.runInContext(
        "(" + source.slice(fnStart, end + 1) + ")", sandbox);

    assert.strictEqual(setter(bridgeCallback), aliasCallback,
        "setOutputHook returns the callback most recently installed through the alias");
    assert.strictEqual(descriptor.get(), bridgeCallback,
        "the alias getter sees callbacks installed through setOutputHook");
}

function testStepEngineLegacyBridgeFallback() {
    const clock = makeClock();
    let displacedCalls = 0;
    const displaced = () => { displacedCalls++; };
    const loaded = loadEngine(clock, displaced, false);

    assert.strictEqual(loaded.hookRegistrations.length, 1,
        "older hosts without subscribeOutput retain the legacy setter fallback");
    assert.strictEqual(loaded.hookRegistrations[0].previous, displaced,
        "the fallback setter reports the callback it replaces");
    loaded.emitOutput(Array.from("login:", (ch) => ch.charCodeAt(0)));
    assert.strictEqual(loaded.engine.outputContains("login:"), true,
        "the legacy fallback still feeds StepEngine prompt matching");
    assert.strictEqual(displacedCalls, 0,
        "the fallback preserves the historical single-slot replacement behavior");
}

function testOutputMarksAndClearBuffer() {
    const clock = makeClock();
    const loaded = loadEngine(clock);
    const engine = loaded.engine;

    const firstMark = engine.outputMark();
    loaded.emitOutput(Array.from("BOOT> login:", (ch) => ch.charCodeAt(0)));
    loaded.flushObservers();
    assert.strictEqual(engine.outputContainsSince("login:", firstMark), true,
        "output after a mark is visible to prompt matching");
    assert.strictEqual(
        engine.outputContainsAfterSince("login:", "BOOT>", firstMark), true,
        "phase-aware matching finds the prompt after the latest phase marker");

    const positionBeforeClear = engine.outputMark();
    engine.clearOutput();
    assert.strictEqual(engine.outputContains("login:"), false,
        "clearOutput clears retained text");
    assert.strictEqual(engine.outputMark(), positionBeforeClear,
        "clearOutput does not rewind the absolute output position");

    loaded.emitOutput(Array.from("ready:", (ch) => ch.charCodeAt(0)));
    loaded.flushObservers();
    assert.strictEqual(engine.outputContainsSince("ready:", positionBeforeClear), true,
        "new output remains correctly addressable after a buffer clear");
    assert.strictEqual(engine.outputContainsSince("login:", positionBeforeClear), false,
        "cleared output cannot satisfy a later prompt wait");
}

(async function main() {
    await testBridgeObserverFeedsPromptWait();
    testBrowserBridgeSetterIsAReplaceableSlot();
    testBridgeEnabledLegacyPropertyAliasesOutputHook();
    testStepEngineLegacyBridgeFallback();
    testOutputMarksAndClearBuffer();
    console.log("step-engine-console-contract: all tests passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
