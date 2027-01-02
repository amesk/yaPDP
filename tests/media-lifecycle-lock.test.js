#!/usr/bin/env node
"use strict";

const assert = require("assert");
const MediaLifecycleLock = require("../src/media-lifecycle-lock.js");

async function testAcquireSerializesInFifoOrder() {
    const lock = MediaLifecycleLock.create();
    const events = [];
    const releaseFirst = await lock.acquire();
    const second = lock.acquire().then((release) => {
        events.push("second.enter");
        return release;
    });
    const third = lock.acquire().then((release) => {
        events.push("third.enter");
        return release;
    });

    await Promise.resolve();
    assert.deepStrictEqual(events, [],
        "queued media operations cannot enter while the current owner holds the lock");

    releaseFirst();
    releaseFirst();
    const releaseSecond = await second;
    assert.deepStrictEqual(events, ["second.enter"],
        "the first waiter receives ownership directly");
    releaseSecond();
    const releaseThird = await third;
    assert.deepStrictEqual(events, ["second.enter", "third.enter"],
        "later waiters enter in FIFO order");
    releaseThird();
}

async function testRunExclusiveReleasesAfterSuccessAndFailure() {
    const lock = MediaLifecycleLock.create();
    const events = [];
    const value = await lock.runExclusive(async () => {
        events.push("work.begin");
        await Promise.resolve();
        events.push("work.end");
        return 42;
    });
    assert.strictEqual(value, 42);

    await assert.rejects(lock.runExclusive(() => {
        events.push("failure");
        throw new Error("expected failure");
    }), /expected failure/);

    const next = await lock.runExclusive(() => {
        events.push("next");
        return "ok";
    });
    assert.strictEqual(next, "ok");
    assert.deepStrictEqual(events, [
        "work.begin", "work.end", "failure", "next"
    ], "success and failure both release the lock for the next operation");
}

async function testRunExclusiveRejectsInvalidWork() {
    const lock = MediaLifecycleLock.create();
    await assert.rejects(lock.runExclusive(null), /work function/);
    const value = await lock.runExclusive(() => "still usable");
    assert.strictEqual(value, "still usable");
}

async function run() {
    await testAcquireSerializesInFifoOrder();
    await testRunExclusiveReleasesAfterSuccessAndFailure();
    await testRunExclusiveRejectsInvalidWork();
    console.log("Media-lifecycle-lock tests: all passed");
}

run().catch((error) => {
    console.error("Media-lifecycle-lock tests: FAIL", error);
    process.exit(1);
});
