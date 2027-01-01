#!/usr/bin/env node
"use strict";

const assert = require("assert");
const SnapshotService = require("../src/snapshot-service.js");

async function testCaptureHoldsLeaseAcrossPrepareAndFinalization() {
    const events = [];
    let finishCapture;
    let markCaptureStarted;
    const captureStarted = new Promise((resolve) => { markCaptureStarted = resolve; });
    const pendingCapture = new Promise((resolve) => { finishCapture = resolve; });
    let releaseCount = 0;
    const pending = SnapshotService.captureLiveState({
        acquirePause() {
            events.push("pause.acquire");
            return () => { releaseCount++; events.push("pause.release"); };
        },
        prepareCapture() {
            events.push("prepare");
            return Promise.resolve().then(() => events.push("prepare.done"));
        },
        capture() {
            events.push("capture");
            markCaptureStarted();
            return pendingCapture;
        },
    });
    await captureStarted;
    assert.deepStrictEqual(events, [
        "pause.acquire", "prepare", "prepare.done", "capture"
    ]);
    assert.strictEqual(releaseCount, 0,
        "the pause lease remains held while asynchronous capture finalization runs");
    finishCapture({ marker: "captured" });
    assert.deepStrictEqual(await pending, { marker: "captured" });
    assert.strictEqual(releaseCount, 1);
    assert.strictEqual(events[events.length - 1], "pause.release");
}

async function testCaptureRejectsMissingPauseLease() {
    const events = [];
    await assert.rejects(SnapshotService.captureLiveState({
        acquirePause() { events.push("pause.acquire"); return null; },
        prepareCapture() { events.push("prepare"); },
        capture() { events.push("capture"); },
    }), /must return a release function/);
    assert.deepStrictEqual(events, ["pause.acquire"],
        "capture must not proceed without an owned pause lease");
}

async function testCaptureReleasesExactlyOnceOnEveryFailurePath() {
    for (const failure of ["prepare-sync", "prepare-async", "capture-sync", "capture-async"]) {
        let releases = 0;
        const ports = {
            acquirePause() { return () => { releases++; }; },
            prepareCapture() {
                if (failure === "prepare-sync") throw new Error(failure);
                if (failure === "prepare-async") return Promise.reject(new Error(failure));
                return Promise.resolve();
            },
            capture() {
                if (failure === "capture-sync") throw new Error(failure);
                if (failure === "capture-async") return Promise.reject(new Error(failure));
                return { ok: true };
            },
        };
        await assert.rejects(SnapshotService.captureLiveState(ports), new RegExp(failure));
        assert.strictEqual(releases, 1, failure + " releases the lease exactly once");
    }
}

async function testRestorePreflightRefusalDoesNotMutateOrHalt() {
    const events = [];
    const result = await SnapshotService.restoreLiveState({
        preflight() { events.push("preflight"); return false; },
        getRunState() { events.push("get-run-state"); return 0; },
        setRunState(value) { events.push("set-run-state:" + value); },
        haltState: 3,
        resolveRunState() { throw new Error("must not resolve run state on refusal"); },
        applyMachineState() { throw new Error("must not mutate on refusal"); },
        restorePresentation() { throw new Error("must not present on refusal"); },
    }, {});
    assert.strictEqual(result, false);
    assert.deepStrictEqual(events, ["preflight"]);
}

async function testRestoreOrdersBarrierMutationReleaseAndPresentation() {
    const events = [];
    const snapshot = { cpu: { runState: 0 } };
    let runState = 2;
    const result = await SnapshotService.restoreLiveState({
        preflight(snap) {
            assert.strictEqual(snap, snapshot);
            events.push("preflight");
            return true;
        },
        getRunState() { events.push("get-run-state"); return runState; },
        setRunState(value) { runState = value; events.push("run-state:" + value); },
        haltState: 3,
        resolveRunState(snap, previous) {
            events.push("resolve-run-state");
            return typeof snap.cpu.runState === "number" ? snap.cpu.runState : previous;
        },
        async applyMachineState(snap) {
            assert.strictEqual(runState, 3, "machine mutation begins only after HALT");
            assert.strictEqual(snap, snapshot);
            events.push("machine:begin");
            await Promise.resolve();
            events.push("machine:done");
        },
        restorePresentation(snap) {
            assert.strictEqual(runState, 0,
                "presentation restore retains the historical run-state release point");
            assert.strictEqual(snap, snapshot);
            events.push("presentation");
        },
    }, snapshot);
    assert.strictEqual(result, true);
    assert.strictEqual(runState, 0);
    assert.deepStrictEqual(events, [
        "preflight", "get-run-state", "run-state:3",
        "machine:begin", "machine:done", "resolve-run-state",
        "run-state:0", "presentation"
    ]);
}

async function testRestoreFailsClosedOnMachineAndLatePresentationErrors() {
    for (const failure of ["machine", "presentation"]) {
        let runState = 0;
        const events = [];
        await assert.rejects(SnapshotService.restoreLiveState({
            preflight() { return true; },
            getRunState() { return runState; },
            setRunState(value) { runState = value; events.push(value); },
            haltState: 3,
            resolveRunState() { return 0; },
            applyMachineState() {
                if (failure === "machine") return Promise.reject(new Error("machine failed"));
                return Promise.resolve();
            },
            restorePresentation() {
                if (failure === "presentation") throw new Error("presentation failed");
            },
        }, {}), new RegExp(failure + " failed"));
        assert.strictEqual(runState, 3,
            failure + " failure after mutation must leave the guest halted");
        assert.deepStrictEqual(events, failure === "machine" ? [3, 3] : [3, 0, 3],
            failure + " failure must reassert HALT even after run-state release");
    }
}

async function testPreflightFailureDoesNotEnterFailClosedMutationPath() {
    let runState = 2;
    await assert.rejects(SnapshotService.restoreLiveState({
        preflight() { throw new Error("preflight failed"); },
        getRunState() { return runState; },
        setRunState(value) { runState = value; },
        haltState: 3,
        resolveRunState() { return 0; },
        applyMachineState() {},
        restorePresentation() {},
    }, {}), /preflight failed/);
    assert.strictEqual(runState, 2,
        "a failure before first live mutation preserves the caller's run state");
}

async function run() {
    await testCaptureHoldsLeaseAcrossPrepareAndFinalization();
    await testCaptureRejectsMissingPauseLease();
    await testCaptureReleasesExactlyOnceOnEveryFailurePath();
    await testRestorePreflightRefusalDoesNotMutateOrHalt();
    await testRestoreOrdersBarrierMutationReleaseAndPresentation();
    await testRestoreFailsClosedOnMachineAndLatePresentationErrors();
    await testPreflightFailureDoesNotEnterFailClosedMutationPath();
    console.log("Snapshot-service tests: all passed");
}

run().catch((err) => {
    console.error("Snapshot-service tests: FAIL", err);
    process.exit(1);
});
