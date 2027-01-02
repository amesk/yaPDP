#!/usr/bin/env node
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

function loadAdapter() {
    const source = fs.readFileSync(
        path.join(__dirname, "..", "src", "paste-clipboard-adapter.js"), "utf8"
    );
    const sandbox = {};
    vm.createContext(sandbox);
    vm.runInContext(source, sandbox);
    return sandbox.PasteClipboardAdapter;
}

function makeHarness(options) {
    options = options || {};
    let paused = false;
    const handlers = Object.create(null);
    const captured = [];
    const encoded = [];
    const delivered = [];
    let captures = 0;

    const API = loadAdapter();
    const adapter = API.create({
        isPaused: () => paused,
        registerPauseHandler(name, handler) {
            handlers[name] = handler;
            return () => { if (handlers[name] === handler) delete handlers[name]; };
        },
        captureContext(request) {
            if (options.onCapture) options.onCapture(request);
            captures++;
            const context = { unit: request && request.unit !== undefined ? request.unit : captures, layout: "rus", n2: true };
            captured.push({ type: "capture", context });
            return context;
        },
        encodeText(text, context) {
            encoded.push({ text, context });
            return Array.from(text, ch => ch.charCodeAt(0) & 0x7F);
        },
        deliver(context, bytes) {
            delivered.push({ context, bytes });
            return Promise.resolve({ status: "completed", count: bytes.length });
        }
    });

    return {
        adapter, captured, encoded, delivered,
        get captures() { return captures; },
        pause() {
            if (paused) return;
            paused = true;
            Object.keys(handlers).forEach(name => handlers[name].pause());
        },
        resume() {
            if (!paused) return;
            paused = false;
            Object.keys(handlers).forEach(name => {
                if (handlers[name].resume) handlers[name].resume();
            });
        },
        get paused() { return paused; }
    };
}

function plain(value) { return JSON.parse(JSON.stringify(value)); }

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
}

async function testCapturePrecedesClipboardRead() {
    const order = [];
    const h = makeHarness({ onCapture: () => order.push("capture") });
    const operation = h.adapter.read(() => {
        order.push("read");
        return Promise.resolve("ABC");
    });
    order.push("returned");
    assert.deepStrictEqual(order, ["capture", "read", "returned"]);
    assert.strictEqual(h.captured.length, 1);
    assert.strictEqual(h.encoded.length, 0, "encoding waits for clipboard text");
    assert.deepStrictEqual(await operation, { status: "completed", count: 3 });
    assert.deepStrictEqual(h.encoded[0].text, "ABC");
    assert.strictEqual(h.encoded[0].context, h.captured[0].context);
    h.adapter.dispose();
}

async function testPauseWhileClipboardReadPending() {
    const h = makeHarness();
    const pending = deferred();
    const operation = h.adapter.read(() => pending.promise);
    h.pause();
    assert.deepStrictEqual(plain(await operation), { status: "aborted", reason: "paused" },
        "pause settles the operation without waiting for the clipboard API");
    pending.resolve("must not be delivered");
    assert.strictEqual(h.encoded.length, 0);
    assert.strictEqual(h.delivered.length, 0);
    h.adapter.dispose();
}

async function testPauseThenResumeDoesNotReviveRead() {
    const h = makeHarness();
    const pending = deferred();
    const operation = h.adapter.read(() => pending.promise);
    h.pause();
    h.resume();
    assert.deepStrictEqual(plain(await operation), { status: "aborted", reason: "paused" });
    pending.resolve("stale clipboard text");
    assert.strictEqual(h.encoded.length, 0);
    assert.strictEqual(h.delivered.length, 0);
    h.adapter.dispose();
}

async function testAlreadyPausedStartFailsClosed() {
    const h = makeHarness();
    h.pause();
    let readCalls = 0;
    assert.deepStrictEqual(
        plain(await h.adapter.read(() => { readCalls++; return "text"; })),
        { status: "aborted", reason: "paused" }
    );
    assert.strictEqual(readCalls, 0);
    assert.strictEqual(h.captures, 0);
    h.adapter.dispose();
}

async function testReadRejectionCleansUp() {
    const h = makeHarness();
    const failure = new Error("clipboard denied");
    await assert.rejects(h.adapter.read(() => Promise.reject(failure)), error => error === failure);
    assert.deepStrictEqual(await h.adapter.read(() => Promise.resolve("next")), {
        status: "completed", count: 4
    });
    assert.strictEqual(h.delivered.length, 1, "a later operation can start after rejection");
    h.adapter.dispose();
}

async function testSynchronousReadThrowCleansUp() {
    const h = makeHarness();
    const failure = new Error("synchronous clipboard failure");
    await assert.rejects(h.adapter.read(() => { throw failure; }), error => error === failure);
    assert.deepStrictEqual(await h.adapter.read(() => Promise.resolve("ok")), {
        status: "completed", count: 2
    });
    assert.strictEqual(h.delivered.length, 1);
    h.adapter.dispose();
}

async function testNativePasteCapturesBeforeEncodingAndDelivery() {
    const h = makeHarness();
    const result = await h.adapter.pasteText("native");
    assert.deepStrictEqual(result, { status: "completed", count: 6 });
    assert.strictEqual(h.captured.length, 1);
    assert.strictEqual(h.encoded.length, 1);
    assert.strictEqual(h.delivered.length, 1);
    assert.strictEqual(h.encoded[0].context, h.captured[0].context);
    h.adapter.dispose();
}

async function testPauseDuringEncodingPreventsDelivery() {
    const API = loadAdapter();
    let paused = false;
    let pauseHandler;
    let deliveries = 0;
    const adapter = API.create({
        isPaused: () => paused,
        registerPauseHandler(name, handler) { pauseHandler = handler; return () => {}; },
        captureContext: () => ({ unit: 0 }),
        encodeText: text => {
            paused = true;
            pauseHandler.pause();
            return [text.charCodeAt(0)];
        },
        deliver: () => { deliveries++; }
    });
    assert.deepStrictEqual(plain(await adapter.pasteText("x")), {
        status: "aborted", reason: "paused"
    });
    assert.strictEqual(deliveries, 0);
    adapter.dispose();
}

async function testSharedAdapterCapturesPerOperationRequest() {
    const h = makeHarness();
    const firstRead = deferred();
    const secondRead = deferred();
    const first = h.adapter.read(() => firstRead.promise, { unit: 1, profile: "ie15" });
    const second = h.adapter.read(() => secondRead.promise, { unit: 2, profile: "vt100" });

    assert.deepStrictEqual(h.captured.map(entry => entry.context.unit), [1, 2]);
    firstRead.resolve("one");
    secondRead.resolve("two");
    assert.deepStrictEqual(await Promise.all([first, second]), [
        { status: "completed", count: 3 },
        { status: "completed", count: 3 }
    ]);
    assert.deepStrictEqual(h.encoded.map(entry => entry.context.unit), [1, 2]);
    assert.deepStrictEqual(h.delivered.map(entry => entry.context.unit), [1, 2]);
    h.adapter.dispose();
}

async function testConcurrentReadsAreIndependentlyInvalidated() {
    const h = makeHarness();
    const a = deferred();
    const b = deferred();
    const first = h.adapter.read(() => a.promise);
    const second = h.adapter.read(() => b.promise);
    h.pause();
    a.resolve("a");
    b.resolve("b");
    assert.deepStrictEqual(plain(await Promise.all([first, second])), [
        { status: "aborted", reason: "paused" },
        { status: "aborted", reason: "paused" }
    ]);
    assert.strictEqual(h.delivered.length, 0);
    h.adapter.dispose();
}

(async function main() {
    await testCapturePrecedesClipboardRead();
    await testPauseWhileClipboardReadPending();
    await testPauseThenResumeDoesNotReviveRead();
    await testAlreadyPausedStartFailsClosed();
    await testReadRejectionCleansUp();
    await testSynchronousReadThrowCleansUp();
    await testNativePasteCapturesBeforeEncodingAndDelivery();
    await testPauseDuringEncodingPreventsDelivery();
    await testSharedAdapterCapturesPerOperationRequest();
    await testConcurrentReadsAreIndependentlyInvalidated();
    console.log("paste-clipboard-adapter: all tests passed");
})().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
