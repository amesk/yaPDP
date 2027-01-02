#!/usr/bin/env node
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

function plain(value) {
    return JSON.parse(JSON.stringify(value));
}

function loadCoordinator() {
    const source = fs.readFileSync(path.join(__dirname, "..", "src", "paste-coordinator.js"), "utf8");
    const sandbox = {};
    vm.createContext(sandbox);
    vm.runInContext(source, sandbox);
    return sandbox.PasteCoordinator;
}

function makeHarness(options) {
    options = options || {};
    let paused = false;
    const handlers = Object.create(null);
    const listeners = Object.create(null);
    const pending = [];
    const accepted = [];
    const enqueues = [];
    const cancellations = [];
    let activeSubscriptions = 0;

    return {
        get paused() { return paused; },
        pending,
        accepted,
        enqueues,
        cancellations,
        get activeSubscriptions() { return activeSubscriptions; },
        registerPauseHandler(name, handler) {
            handlers[name] = handler;
            if (paused) handler.pause();
            return function () { if (handlers[name] === handler) delete handlers[name]; };
        },
        isPaused() { return paused; },
        pause() {
            if (paused) return;
            paused = true;
            Object.keys(handlers).forEach(name => handlers[name].pause());
        },
        resume() {
            if (!paused) return;
            paused = false;
            Object.keys(handlers).forEach(name => {
                if (typeof handlers[name].resume === "function") handlers[name].resume();
            });
        },
        enqueue(unit, bytes, owner) {
            const batch = Array.from(bytes);
            enqueues.push({ unit, bytes: batch, owner });
            if (batch.length) {
                accepted.push({ unit, byte: batch[0], owner });
                for (let i = 1; i < batch.length; i++) pending.push({ unit, byte: batch[i], owner });
            }
            if (options.enqueueAfterPartialError) throw options.enqueueAfterPartialError;
            if (options.enqueueError) throw options.enqueueError;
            return true;
        },
        cancelInput(unit, owner) {
            cancellations.push({ unit, owner });
            if (options.cancelError) throw options.cancelError;
            let removed = 0;
            for (let i = pending.length - 1; i >= 0; i--) {
                if (pending[i].unit === unit && pending[i].owner === owner) {
                    pending.splice(i, 1);
                    removed++;
                }
            }
            return removed;
        },
        subscribeQueueDrained(callback, unit) {
            if (options.subscribeError) throw options.subscribeError;
            if (!listeners[unit]) listeners[unit] = [];
            if (options.staleDrainOnSubscribe) {
                Promise.resolve().then(() => callback(unit));
            }
            const entry = { callback, active: true };
            listeners[unit].push(entry);
            activeSubscriptions++;
            let released = false;
            return function () {
                if (released) return;
                released = true;
                entry.active = false;
                activeSubscriptions--;
                const at = listeners[unit].indexOf(entry);
                if (at !== -1) listeners[unit].splice(at, 1);
            };
        },
        signalDrain(unit) {
            for (const item of pending.slice()) {
                if (item.unit === unit) {
                    const at = pending.indexOf(item);
                    if (at !== -1) pending.splice(at, 1);
                    accepted.push(item);
                }
            }
            (listeners[unit] || []).slice().forEach(entry => {
                if (entry.active) entry.callback(unit);
            });
        }
    };
}

function create(harness, batchSize) {
    const API = loadCoordinator();
    return API.create({
        isPaused: harness.isPaused,
        registerPauseHandler: harness.registerPauseHandler,
        enqueue: harness.enqueue,
        cancelInput: harness.cancelInput,
        subscribeQueueDrained: harness.subscribeQueueDrained,
        batchSize: batchSize || 2
    });
}

async function flushMicrotasks() {
    await Promise.resolve();
    await Promise.resolve();
}

async function testBoundedOrderedBatches() {
    const h = makeHarness();
    const coordinator = create(h, 2);
    const operation = coordinator.paste({ unit: 1, bytes: [65, 66, 67, 68, 69] });
    await flushMicrotasks();

    assert.deepStrictEqual(h.enqueues.map(x => x.bytes), [[65, 66]]);
    h.signalDrain(2);
    await flushMicrotasks();
    assert.strictEqual(h.enqueues.length, 1, "a different unit cannot release the batch");
    h.signalDrain(1);
    await flushMicrotasks();
    assert.deepStrictEqual(h.enqueues.map(x => x.bytes), [[65, 66], [67, 68]]);
    h.signalDrain(1);
    await flushMicrotasks();
    assert.deepStrictEqual(h.enqueues.map(x => x.bytes), [[65, 66], [67, 68], [69]]);
    h.signalDrain(1);

    assert.deepStrictEqual(plain(await operation), { status: "completed", count: 5 });
    assert.deepStrictEqual(h.accepted.map(x => x.byte), [65, 66, 67, 68, 69]);
    assert.strictEqual(h.activeSubscriptions, 0, "drain observer is disposed on completion");
    coordinator.dispose();
}

async function testPauseCancelsOwnedPendingAndNeverReplays() {
    const h = makeHarness();
    const coordinator = create(h, 3);
    const operation = coordinator.paste({ unit: 0, bytes: [10, 11, 12, 13, 14] });
    await flushMicrotasks();

    assert.deepStrictEqual(h.accepted.map(x => x.byte), [10], "first byte models RBUF acceptance");
    assert.deepStrictEqual(h.pending.map(x => x.byte), [11, 12], "remaining batch bytes are pending");
    const owner = h.enqueues[0].owner;

    h.pause();
    assert.deepStrictEqual(h.pending, [], "pause removes only this producer's queued bytes");
    assert.deepStrictEqual(h.accepted.map(x => x.byte), [10], "RBUF-accepted byte cannot be retracted");
    assert.strictEqual(h.cancellations.length, 1);
    assert.strictEqual(h.cancellations[0].owner, owner);

    assert.deepStrictEqual(plain(await operation), { status: "aborted", reason: "paused" });
    h.resume();
    await flushMicrotasks();
    assert.strictEqual(h.enqueues.length, 1, "resume never replays the unsent remainder");
    assert.strictEqual(h.activeSubscriptions, 0);
    coordinator.dispose();
}

async function testSingleFlightPerUnit() {
    const h = makeHarness();
    const coordinator = create(h, 2);
    const first = coordinator.paste({ unit: 2, bytes: [1, 2] });
    await flushMicrotasks();
    await assert.rejects(
        coordinator.paste({ unit: 2, bytes: [3] }),
        error => error && /already active/.test(error.message)
    );
    h.signalDrain(2);
    assert.deepStrictEqual(plain(await first), { status: "completed", count: 2 });
    coordinator.dispose();
}

async function testLocalPaperRouteIsSynchronousAndSeparate() {
    const h = makeHarness();
    const coordinator = create(h, 2);
    const printed = [];
    const result = await coordinator.paste({
        unit: 0,
        route: "local",
        bytes: [65, 13, 66],
        localWriter: byte => printed.push(byte)
    });
    assert.deepStrictEqual(printed, [65, 13, 66]);
    assert.deepStrictEqual(plain(result), { status: "completed", count: 3 });
    assert.strictEqual(h.enqueues.length, 0);
    assert.strictEqual(h.cancellations.length, 0);
    assert.strictEqual(h.activeSubscriptions, 0);
    coordinator.dispose();
}

async function testLocalRouteStopsIfWriterTriggersPause() {
    const h = makeHarness();
    const coordinator = create(h, 2);
    const printed = [];
    const result = await coordinator.paste({
        unit: 0,
        route: "local",
        bytes: [65, 66, 67],
        localWriter: byte => {
            printed.push(byte);
            if (byte === 65) h.pause();
        }
    });
    assert.deepStrictEqual(printed, [65]);
    assert.deepStrictEqual(plain(result), { status: "aborted", reason: "paused" });
    assert.strictEqual(h.cancellations.length, 0, "local paper does not touch the DL11 queue");
    coordinator.dispose();
}

async function testPauseBeforeStartAndDisposeDuringWait() {
    const h = makeHarness();
    const coordinator = create(h, 2);
    h.pause();
    assert.deepStrictEqual(
        plain(await coordinator.paste({ unit: 0, bytes: [65] })),
        { status: "aborted", reason: "paused" }
    );
    assert.strictEqual(h.enqueues.length, 0);
    h.resume();

    const operation = coordinator.paste({ unit: 0, bytes: [65, 66] });
    coordinator.dispose();
    assert.deepStrictEqual(plain(await operation), { status: "aborted", reason: "disposed" });
    assert.strictEqual(h.cancellations.length, 0,
        "dispose before the first enqueue has no producer-owned bytes to cancel");
    assert.strictEqual(h.activeSubscriptions, 0);
    assert.throws(() => coordinator.paste({ unit: 0, bytes: [1] }), /disposed/);
}

async function testDifferentUnitsCanRunConcurrently() {
    const h = makeHarness();
    const coordinator = create(h, 2);
    const first = coordinator.paste({ unit: 1, bytes: [11, 12] });
    const second = coordinator.paste({ unit: 2, bytes: [21, 22] });
    await flushMicrotasks();

    assert.deepStrictEqual(h.enqueues.map(x => x.unit), [1, 2]);
    h.signalDrain(1);
    assert.deepStrictEqual(plain(await first), { status: "completed", count: 2 });
    assert.strictEqual(h.activeSubscriptions, 1,
        "draining one unit must not dispose the other unit's observer");
    h.signalDrain(2);
    assert.deepStrictEqual(plain(await second), { status: "completed", count: 2 });
    assert.strictEqual(h.activeSubscriptions, 0);
    coordinator.dispose();
}

async function testSubscribeFailureDoesNotCancelUnsubmittedInput() {
    const failure = new Error("observer registration failed");
    const h = makeHarness({ subscribeError: failure });
    const coordinator = create(h, 2);
    await assert.rejects(
        coordinator.paste({ unit: 0, bytes: [65] }),
        error => error === failure
    );
    assert.strictEqual(h.enqueues.length, 0);
    assert.strictEqual(h.cancellations.length, 0,
        "there are no owned bytes before enqueue has been attempted");
    assert.strictEqual(h.activeSubscriptions, 0);
    coordinator.dispose();
}

async function testCancellationFailureIsNotRetried() {
    const failure = new Error("cancel failed");
    const h = makeHarness({ cancelError: failure });
    const coordinator = create(h, 2);
    const operation = coordinator.paste({ unit: 0, bytes: [65, 66] });
    await flushMicrotasks();
    h.pause();
    await assert.rejects(operation, error => error === failure);
    assert.strictEqual(h.cancellations.length, 1,
        "a throwing cancellation is not retried during error cleanup");
    assert.strictEqual(h.activeSubscriptions, 0);
    coordinator.dispose();
}

async function testEnqueueFailureCleansUp() {
    const failure = new Error("enqueue failed");
    const h = makeHarness({ enqueueError: failure });
    const coordinator = create(h, 2);
    await assert.rejects(coordinator.paste({ unit: 0, bytes: [65] }), /enqueue failed/);
    assert.strictEqual(h.activeSubscriptions, 0);
    coordinator.dispose();
}

async function testPartialEnqueueFailureCancelsOwnedRemainder() {
    const failure = new Error("enqueue failed after partial acceptance");
    const h = makeHarness({ enqueueAfterPartialError: failure });
    const coordinator = create(h, 4);

    await assert.rejects(
        coordinator.paste({ unit: 0, bytes: [20, 21, 22, 23] }),
        error => error === failure
    );
    assert.deepStrictEqual(h.accepted.map(x => x.byte), [20],
        "a byte already accepted into RBUF is not rolled back");
    assert.deepStrictEqual(h.pending, [],
        "partially enqueued but not RBUF-accepted bytes are cancelled");
    assert.strictEqual(h.cancellations.length, 1);
    assert.strictEqual(h.cancellations[0].owner, h.enqueues[0].owner);
    assert.strictEqual(h.activeSubscriptions, 0);
    coordinator.dispose();
}

async function testPreexistingDrainCannotReleaseUnsentBatch() {
    const h = makeHarness({ staleDrainOnSubscribe: true });
    const coordinator = create(h, 1);
    const operation = coordinator.paste({ unit: 0, bytes: [7, 8] });

    await flushMicrotasks();
    assert.deepStrictEqual(h.enqueues.map(x => x.bytes), [[7]],
        "a drain published before enqueue cannot skip the first batch");
    h.signalDrain(0);
    await flushMicrotasks();
    assert.deepStrictEqual(h.enqueues.map(x => x.bytes), [[7], [8]]);
    h.signalDrain(0);
    assert.deepStrictEqual(plain(await operation), { status: "completed", count: 2 });
    coordinator.dispose();
}

async function run() {
    await testBoundedOrderedBatches();
    await testPauseCancelsOwnedPendingAndNeverReplays();
    await testSingleFlightPerUnit();
    await testLocalPaperRouteIsSynchronousAndSeparate();
    await testLocalRouteStopsIfWriterTriggersPause();
    await testPauseBeforeStartAndDisposeDuringWait();
    await testDifferentUnitsCanRunConcurrently();
    await testSubscribeFailureDoesNotCancelUnsubmittedInput();
    await testCancellationFailureIsNotRetried();
    await testEnqueueFailureCleansUp();
    await testPartialEnqueueFailureCancelsOwnedRemainder();
    await testPreexistingDrainCannotReleaseUnsentBatch();
    console.log("All Paste coordinator tests passed.");
}

run().catch(error => {
    console.error(error && error.stack || error);
    process.exit(1);
});
