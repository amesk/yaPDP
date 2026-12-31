#!/usr/bin/env node
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const ROOT = path.join(__dirname, "..");

function extractFunction(source, name) {
    const marker = "function " + name + "(";
    const start = source.indexOf(marker);
    assert.ok(start >= 0, "source contains " + name);
    const open = source.indexOf("{", start);
    let depth = 0;
    for (let i = open; i < source.length; i++) {
        if (source[i] === "{") depth++;
        else if (source[i] === "}" && --depth === 0) return source.slice(start, i + 1);
    }
    throw new Error("unterminated function " + name);
}

function makeSandbox() {
    const handlers = Object.create(null);
    const terminals = {
        0: { kbdCyrillic: false, n2: false },
        1: { kbdCyrillic: true, n2: true },
        2: { kbdCyrillic: false, n2: false }
    };
    const calls = {
        encodings: [], coordinator: [], bridge: [], registrations: [], localOutput: []
    };
    let coordinatorCreates = 0;
    let coordinatorDisposals = 0;
    let paused = false;
    let config = { upperCaseOnly: false };

    const window = {
        ttyMode: "line",
        yapdpCore: { terminals: { get: unit => terminals[unit] || null } },
        yapdpDialects: {
            IE15: {
                encodeText(text, layout, n2) {
                    calls.encodings.push({ text, layout, n2 });
                    return [layout === "rus" ? 0x41 : 0x42, n2 ? 0x60 : 0x40];
                }
            }
        },
        PasteUtil: {
            textToBytes(text, normalize) {
                assert.strictEqual(normalize, true);
                return Array.from(String(text).replace(/\r\n/g, "\r").replace(/\n/g, "\r"),
                    ch => ch.charCodeAt(0) & 0x7F);
            }
        },
        EmulationControl: {
            isPaused: () => paused,
            register(name, handler) {
                calls.registrations.push(name);
                handlers[name] = handler;
                return () => { if (handlers[name] === handler) delete handlers[name]; };
            }
        },
        __yapdpBridge: {
            dlReceiveQueue(unit, bytes, owner) {
                calls.bridge.push({ unit, bytes: Array.from(bytes), owner });
            },
            cancelInput(unit, owner) {
                calls.bridge.push({ cancel: true, unit, owner });
            },
            subscribeInputQueueDrained(fn, unit) {
                calls.bridge.push({ subscribe: true, unit });
                return () => {};
            }
        },
        PasteCoordinator: {
            create(options) {
                coordinatorCreates++;
                calls.coordinatorOptions = options;
                options.registerPauseHandler("paste-coordinator", {
                    pause() {},
                    resume() {}
                });
                return {
                    paste(request) {
                        calls.coordinator.push(request);
                        if (request.route === "local") {
                            request.bytes.forEach(request.localWriter);
                        }
                        return Promise.resolve({ status: "completed", count: request.bytes.length });
                    },
                    dispose() { coordinatorDisposals++; }
                };
            }
        }
    };
    const sandbox = {
        window, console, Promise, Number, Object, TypeError, RangeError,
        Config: { get: () => config },
        g60Console: { writeChar: code => calls.localOutput.push(code) }
    };
    vm.createContext(sandbox);
    const adapterSource = fs.readFileSync(path.join(ROOT, "src", "paste-clipboard-adapter.js"), "utf8");
    vm.runInContext(adapterSource, sandbox, { filename: "src/paste-clipboard-adapter.js" });

    const appSource = fs.readFileSync(path.join(ROOT, "src", "pdp11-app.js"), "utf8");
    const functions = [
        "var pasteTextInputServices = null;",
        extractFunction(appSource, "model33TextInputPolicy"),
        extractFunction(appSource, "capturePasteTextInputContext"),
        extractFunction(appSource, "encodePasteTextInput"),
        extractFunction(appSource, "getPasteTextInputServices")
    ];
    vm.runInContext(functions.join("\n"), sandbox, { filename: "paste-text-input-app-functions.js" });

    return {
        sandbox, window, terminals, calls, handlers,
        get coordinatorCreates() { return coordinatorCreates; },
        get coordinatorDisposals() { return coordinatorDisposals; },
        setUpperCaseOnly(value) { config = { upperCaseOnly: !!value }; },
        pause() { paused = true; Object.keys(handlers).forEach(name => handlers[name].pause()); },
        resume() { paused = false; Object.keys(handlers).forEach(name => handlers[name].resume && handlers[name].resume()); }
    };
}

async function testCapturesImmutableIE15Policy() {
    const h = makeSandbox();
    const context = h.sandbox.capturePasteTextInputContext({ unit: 1, dialect: "ie15" });
    assert.deepStrictEqual(JSON.parse(JSON.stringify(context)), {
        unit: 1, dialect: "ie15", layout: "rus", n2: true
    });
    h.terminals[1].kbdCyrillic = false;
    h.terminals[1].n2 = false;
    assert.strictEqual(context.layout, "rus", "layout is frozen at operation start");
    assert.strictEqual(context.n2, true, "N2 mode is frozen at operation start");
    assert.strictEqual(Object.isFrozen(context), true);
}

function testDialectTextEncoders() {
    const h = makeSandbox();
    const context = h.sandbox.capturePasteTextInputContext({ unit: 1, dialect: "ie15" });
    assert.deepStrictEqual(
        Array.from(h.sandbox.encodePasteTextInput("letters", context)),
        [0x41, 0x60]
    );
    assert.deepStrictEqual(h.calls.encodings, [{ text: "letters", layout: "rus", n2: true }]);

    const vt = h.sandbox.capturePasteTextInputContext({ unit: 2, dialect: "vt100" });
    assert.deepStrictEqual(
        Array.from(h.sandbox.encodePasteTextInput("A\r\nB", vt)),
        [65, 13, 66]
    );
}

async function testSharedPageLifetimeServicesAndPerOperationRequests() {
    const h = makeSandbox();
    const first = h.sandbox.getPasteTextInputServices();
    const second = h.sandbox.getPasteTextInputServices();
    assert.strictEqual(first, second, "one shared service bundle is retained for the page lifetime");
    assert.strictEqual(h.coordinatorCreates, 1, "one coordinator is constructed");
    assert.deepStrictEqual(h.calls.registrations.sort(), [
        "paste-clipboard-adapter", "paste-coordinator"
    ].sort(), "each page-lifetime pause handler is registered once");

    const result1 = await first.pasteText("A", { unit: 1, dialect: "ie15" });
    const result2 = await first.pasteText("B", { unit: 2, dialect: "vt100" });
    assert.deepStrictEqual(JSON.parse(JSON.stringify(result1)), { status: "completed", count: 2 });
    assert.deepStrictEqual(JSON.parse(JSON.stringify(result2)), { status: "completed", count: 1 });
    assert.deepStrictEqual(h.calls.coordinator.map(x => ({
        unit: x.unit, bytes: Array.from(x.bytes)
    })), [
        { unit: 1, bytes: [0x41, 0x60] },
        { unit: 2, bytes: [66] }
    ], "operation-specific requests select their own terminal policy");

    const readResult = await first.readText(() => Promise.resolve("R"), {
        unit: 1, dialect: "ie15"
    });
    assert.deepStrictEqual(JSON.parse(JSON.stringify(readResult)), {
        status: "completed", count: 2
    });
    assert.deepStrictEqual(h.calls.coordinator[2] && {
        unit: h.calls.coordinator[2].unit,
        bytes: Array.from(h.calls.coordinator[2].bytes)
    }, { unit: 1, bytes: [0x41, 0x60] },
    "asynchronous canvas reads use the same captured per-operation encoder and coordinator");

    const options = h.calls.coordinatorOptions;
    assert.strictEqual(typeof options.enqueue, "function");
    assert.strictEqual(typeof options.cancelInput, "function");
    assert.strictEqual(typeof options.subscribeQueueDrained, "function");
    first.dispose();
    assert.strictEqual(h.coordinatorDisposals, 1);
}

async function testNativePasteStartedWhilePausedIsNotReplayed() {
    const h = makeSandbox();
    h.pause();
    const services = h.sandbox.getPasteTextInputServices();
    const pausedResult = await services.pasteText("A", { unit: 1, dialect: "ie15" });
    assert.deepStrictEqual(JSON.parse(JSON.stringify(pausedResult)), {
        status: "aborted", reason: "paused"
    });
    assert.strictEqual(h.calls.coordinator.length, 0,
        "paste started while paused is not delivered");

    h.resume();
    const resumedResult = await services.pasteText("B", { unit: 2, dialect: "vt100" });
    assert.deepStrictEqual(JSON.parse(JSON.stringify(resumedResult)), {
        status: "completed", count: 1
    });
    assert.strictEqual(h.calls.coordinator.length, 1,
        "resume does not replay the aborted text; only a new paste is delivered");
    assert.strictEqual(h.calls.coordinator[0].unit, 2);
    services.dispose();
}

async function testModel33TextInputUsesCapturedCCUPolicy() {
    const h = makeSandbox();
    h.window.ttyMode = "local";
    h.setUpperCaseOnly(true);

    const context = h.sandbox.capturePasteTextInputContext({ profile: "model33" });
    assert.deepStrictEqual(JSON.parse(JSON.stringify(context)), {
        unit: 0, profile: "model33", mode: "local", upperCaseOnly: true
    });
    h.window.ttyMode = "line";
    h.setUpperCaseOnly(false);
    assert.strictEqual(context.mode, "local", "CCU mode is captured at paste start");
    assert.strictEqual(context.upperCaseOnly, true, "uppercase policy is captured at paste start");
    const encoded = h.sandbox.encodePasteTextInput("ab\r\nc", context);
    assert.deepStrictEqual(JSON.parse(JSON.stringify(encoded)), {
        accepted: true, route: "local", bytes: [65, 66, 13, 67]
    });

    const services = h.sandbox.getPasteTextInputServices();
    h.window.ttyMode = "local";
    h.setUpperCaseOnly(true);
    const local = await services.pasteText("ab\r\nc", { profile: "model33" });
    assert.deepStrictEqual(JSON.parse(JSON.stringify(local)), {
        status: "completed", count: 4
    });
    assert.deepStrictEqual(h.calls.coordinator[0] && {
        unit: h.calls.coordinator[0].unit,
        route: h.calls.coordinator[0].route,
        bytes: Array.from(h.calls.coordinator[0].bytes)
    }, { unit: 0, route: "local", bytes: [65, 66, 13, 67] });
    assert.deepStrictEqual(h.calls.localOutput, [65, 66, 13, 67],
        "LOCAL writes to the paper path synchronously");
    assert.strictEqual(typeof h.calls.coordinator[0].localWriter, "function");

    h.window.ttyMode = "line";
    h.setUpperCaseOnly(false);
    const line = await services.pasteText("ab", { profile: "model33" });
    assert.deepStrictEqual(JSON.parse(JSON.stringify(line)), {
        status: "completed", count: 2
    });
    assert.deepStrictEqual(h.calls.coordinator[1] && {
        unit: h.calls.coordinator[1].unit,
        route: h.calls.coordinator[1].route || "dl11",
        bytes: Array.from(h.calls.coordinator[1].bytes)
    }, { unit: 0, route: "dl11", bytes: [97, 98] });

    h.window.ttyMode = "off";
    const off = await services.pasteText("ignored", { profile: "model33" });
    assert.deepStrictEqual(JSON.parse(JSON.stringify(off)), {
        status: "rejected", reason: "off", count: 0
    });
    assert.strictEqual(h.calls.coordinator.length, 2,
        "OFF rejects input without queueing or local output");
    services.dispose();
}

function testVTClipboardPathsUseTextInput() {
    const source = fs.readFileSync(path.join(ROOT, "src", "pdp11-app.js"), "utf8");
    assert.ok(source.includes("getPasteTextInputServices().pasteText(text, { unit: unit, dialect: kind })"),
        "native textarea paste uses the Text Input adapter");
    assert.ok(source.includes("getPasteTextInputServices().readText(function () {"),
        "canvas Ctrl+V uses the adapter's asynchronous read entry point");
    assert.ok(source.includes("return navigator.clipboard.readText();"),
        "clipboard read is invoked inside the adapter callback, after context capture");
    assert.ok(source.includes("function installVT52Keyboard(unit, pageId, dialect)"),
        "the canvas keyboard route carries its terminal dialect");
    assert.ok(source.includes("getPasteTextInputServices().pasteText(text, { unit: unit, dialect: dialect })"),
        "the canvas paste event also uses the same Text Input adapter");
    assert.ok(!source.includes("PasteUtil.pasteIntoUnit(unit, text);"),
        "VT canvas paste no longer bypasses Text Input delivery");
    assert.ok(source.includes("getPasteTextInputServices().pasteText(text, { profile: 'model33' })"),
        "Model 33 paste uses the shared Text Input adapter");
    assert.ok(!source.includes("PasteUtil.pasteIntoUnit(0, text);"),
        "Model 33 paste no longer bypasses CCU routing and pause policy");
    assert.ok(source.includes("onPasteText: function (text) {"),
        "the mobile canvas bridge exposes a separate Text Input paste callback");
    assert.ok(source.includes("getPasteTextInputServices().pasteText(text, { unit: unit, dialect: dialect })"),
        "mobile paste uses the shared Text Input adapter with its terminal dialect");
}

function testInvalidRequestsFailClosed() {
    const h = makeSandbox();
    assert.throws(() => h.sandbox.capturePasteTextInputContext({ unit: 3, dialect: "vt100" }),
        error => error && error.name === "RangeError");
    assert.throws(() => h.sandbox.capturePasteTextInputContext({ unit: 1, dialect: "unknown" }),
        error => error && error.name === "RangeError");
    h.terminals[1] = null;
    assert.throws(() => h.sandbox.capturePasteTextInputContext({ unit: 1, dialect: "ie15" }),
        /not initialized/);
}

(async function main() {
    await testCapturesImmutableIE15Policy();
    testDialectTextEncoders();
    await testSharedPageLifetimeServicesAndPerOperationRequests();
    await testNativePasteStartedWhilePausedIsNotReplayed();
    await testModel33TextInputUsesCapturedCCUPolicy();
    testVTClipboardPathsUseTextInput();
    testInvalidRequestsFailClosed();
    console.log("paste-browser-adapter: all tests passed");
})().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
