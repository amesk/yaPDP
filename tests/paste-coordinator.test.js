#!/usr/bin/env node
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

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
            if (options.enqueueError) throw options.enqueueError;
            enqueues.push({ unit, bytes: bytes.slice(), owner });
            if (bytes.length) {
                accepted.push({ unit, byte: bytes[0], owner });
                for (let i = 1; i < bytes.length; i++) pending.push({ unit, byte: bytes[i], owner });
            }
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
            if (!listeners[unit]) listeners[unit] = [];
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

    assert.deepStrictEqual(await operation, { status: "completed", count: 5 });
    assert.deepStrictEqual(h.accepted.map(x => x.byte), [65, 66, 67, 68, 69]);
    assert.strictEqual(h.activeSubscriptions, 0, "drain observer is disposed on completion");
    coordinator.dispose();
}

async function testPauseCancelsOwnedPendingAndNeverReplays() {
    const h = makeHarness();
    const coordinator = create(h, 3);
    const operation = coordinator.paste({ unit: 0, bytes: [10, 11, 12, 13, 14] });

    assert.deepStrictEqual(h.accepted.map(x => x.byte), [10], "first byte models RBUF acceptance");
    assert.deepStrictEqual(h.pending.map(x => x.byte), [11, 12], "remaining batch bytes are pending");
    const owner = h.enqueues[0].owner;

    h.pause();
    assert.deepStrictEqual(h.pending, [], "pause removes only this producer's queued bytes");
    assert.deepStrictEqual(h.accepted.map(x => x.byte), [10], "RBUF-accepted byte cannot be retracted");
    assert.strictEqual(h.cancellations.length, 1);
    assert.strictEqual(h.cancellations[0].owner, owner);

    assert.deepStrictEqual(await operation, { status: "aborted", reason: "paused" });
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
    await assert.rejects(
        coordinator.paste({ unit: 2, bytes: [3] }),
        error => error && /already active/.test(error.message)
    );
    h.signalDrain(2);
    assert.deepStrictEqual(await first, { status: "completed", count: 2 });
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
    assert.deepStrictEqual(result, { status: "completed", count: 3 });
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
    assert.deepStrictEqual(result, { status: "aborted", reason: "paused" });
    assert.strictEqual(h.cancellations.length, 0, "local paper does not touch the DL11 queue");
    coordinator.dispose();
}

async function testPauseBeforeStartAndDisposeDuringWait() {
    const h = makeHarness();
    const coordinator = create(h, 2);
    h.pause();
    assert.deepStrictEqual(
        await coordinator.paste({ unit: 0, bytes: [65] }),
        { status: "aborted", reason: "paused" }
    );
    assert.strictEqual(h.enqueues.length, 0);
    h.resume();

    const operation = coordinator.paste({ unit: 0, bytes: [65, 66] });
    coordinator.dispose();
    assert.deepStrictEqual(await operation, { status: "aborted", reason: "disposed" });
    assert.strictEqual(h.cancellations.length, 1);
    assert.strictEqual(h.activeSubscriptions, 0);
    assert.throws(() => coordinator.paste({ unit: 0, bytes: [1] }), /disposed/);
}

async function testEnqueueFailureCleansUp() {
    const failure = new Error("enqueue failed");
    const h = makeHarness({ enqueueError: failure });
    const coordinator = create(h, 2);
    await assert.rejects(coordinator.paste({ unit: 0, bytes: [65] }), /enqueue failed/);
    assert.strictEqual(h.activeSubscriptions, 0);
    coordinator.dispose();
}

async function testInputDrainRegistrySnapshotsSubscribersAtPublish() {
    const source = fs.readFileSync(path.join(__dirname, "..", "src", "browser-machine.js"), "utf8");
    const marker = "function createInputQueueDrainedObserverRegistry";
    const start = source.indexOf(marker);
    assert.notStrictEqual(start, -1, "input-drain registry source exists");
    const open = source.indexOf("{", start);
    let depth = 0;
    let end = -1;
    for (let i = open; i < source.length; i++) {
        if (source[i] === "{") depth++;
        else if (source[i] === "}" && --depth === 0) { end = i + 1; break; }
    }
    assert.notStrictEqual(end, -1, "input-drain registry function is complete");

    const sandbox = {};
    vm.createContext(sandbox);
    vm.runInContext(source.slice(start, end) + "; this.factory = createInputQueueDrainedObserverRegistry;", sandbox);

    const scheduled = [];
    const registry = sandbox.factory(callback => scheduled.push(callback));
    const seen = [];
    registry.publish(1);
    registry.subscribe(unit => seen.push(unit), 1);
    scheduled.shift()();
    assert.deepStrictEqual(seen, [], "a subscriber added after publish cannot receive a stale drain");

    registry.subscribe(unit => seen.push(unit), 1);
    registry.publish(1);
    scheduled.shift()();
    assert.deepStrictEqual(seen, [1], "a subscriber present at publish receives the event");
}

async function run() {
    await testBoundedOrderedBatches();
    await testPauseCancelsOwnedPendingAndNeverReplays();
    await testSingleFlightPerUnit();
    await testLocalPaperRouteIsSynchronousAndSeparate();
    await testLocalRouteStopsIfWriterTriggersPause();
    await testPauseBeforeStartAndDisposeDuringWait();
    await testEnqueueFailureCleansUp();
    await testInputDrainRegistrySnapshotsSubscribersAtPublish();
    console.log("All Paste coordinator tests passed.");
}

run().catch(error => {
    console.error(error && error.stack || error);
    process.exit(1);
});
