#!/usr/bin/env node
/**
 * Browser console output observer registry contract.
 *
 * Extracts the production registry factory and tests FIFO delivery, unit
 * filtering, exception isolation, disposal and queued delivery.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const SOURCE = fs.readFileSync(
    path.join(__dirname, "..", "src", "browser-machine.js"), "utf8");

function extractFunction(source, marker) {
    const start = source.indexOf(marker);
    assert.ok(start >= 0, "missing source marker: " + marker);
    const open = source.indexOf("{", start);
    let depth = 0;
    for (let i = open; i < source.length; i++) {
        if (source[i] === "{") depth++;
        else if (source[i] === "}" && --depth === 0) {
            return source.slice(start, i + 1);
        }
    }
    throw new Error("unbalanced function: " + marker);
}

function harness() {
    const scheduled = [];
    const factorySource = extractFunction(
        SOURCE, "function createOutputObserverRegistry(schedule)");
    const factory = vm.runInNewContext("(" + factorySource + ")", {
        queueMicrotask: (fn) => scheduled.push(fn),
        Promise
    });
    const registry = factory((fn) => scheduled.push(fn));
    return {
        registry,
        flush() {
            let count = 0;
            while (scheduled.length) {
                const fn = scheduled.shift();
                fn();
                assert.ok(++count < 1000, "runaway observer microtask loop");
            }
        }
    };
}

function testFifoUnitRoutingAndExceptionIsolation() {
    const h = harness();
    const seen = [];
    h.registry.subscribe((byte, unit) => seen.push("first:" + unit + ":" + byte), 0);
    h.registry.subscribe(() => { throw new Error("observer failure"); }, 0);
    h.registry.subscribe((byte, unit) => seen.push("last:" + unit + ":" + byte), 0);
    h.registry.subscribe((byte, unit) => seen.push("tty:" + unit + ":" + byte), 1);

    h.registry.publish(0, 65);
    h.registry.publish(1, 66);
    h.registry.publish(0, 67);
    assert.deepStrictEqual(seen, [], "delivery is deferred from the publish stack");
    h.flush();

    assert.deepStrictEqual(seen, [
        "first:0:65", "last:0:65", "tty:1:66",
        "first:0:67", "last:0:67"
    ], "records and observers retain FIFO/registration order; failures are isolated");
}

function testDisposeBeforeDrainAndIdempotence() {
    const h = harness();
    const seen = [];
    const dispose = h.registry.subscribe((byte) => seen.push(byte), 0);
    h.registry.publish(0, 70);
    dispose();
    dispose();
    h.flush();
    assert.deepStrictEqual(seen, [],
        "disposed observers do not receive records already queued");
}

function testRegistryDisposeDropsPendingAndFutureRecords() {
    const h = harness();
    const seen = [];
    h.registry.subscribe((byte) => seen.push(byte), 0);
    h.registry.publish(0, 71);
    h.registry.dispose();
    h.registry.publish(0, 72);
    h.flush();
    assert.deepStrictEqual(seen, [],
        "registry disposal drops pending records and rejects future publishes");
}

(function main() {
    testFifoUnitRoutingAndExceptionIsolation();
    testDisposeBeforeDrainAndIdempotence();
    testRegistryDisposeDropsPendingAndFutureRecords();
    console.log("console-output-observers: all tests passed");
})();
