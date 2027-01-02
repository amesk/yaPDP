#!/usr/bin/env node
"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { Lp11ReadyPresentation } = require("../src/lp11-presentation-adapter.js");

function makeHarness(printer) {
    let nextHandle = 1;
    const intervals = new Map();
    const cancelled = [];
    const ledCalls = [];
    const led = {
        busy: false,
        classList: {
            contains(name) { return name === "busy" && led.busy; },
            toggle(name, value) {
                ledCalls.push([name, value]);
                if (name === "busy") led.busy = value;
            }
        }
    };
    const activity = [];
    const navActivity = { set(page, active) { activity.push([page, active]); } };
    const adapter = new Lp11ReadyPresentation({
        printer,
        led,
        navActivity,
        setInterval(fn, ms) {
            const handle = nextHandle++;
            intervals.set(handle, { fn, ms });
            return handle;
        },
        clearInterval(handle) {
            cancelled.push(handle);
            intervals.delete(handle);
        }
    });
    return { adapter, intervals, cancelled, led, ledCalls, activity };
}

function run() {
    // start() is idempotent and preserves the historical 120ms cadence.
    {
        let busy = false;
        const h = makeHarness({ isBusy() { return busy; } });
        assert.strictEqual(h.adapter.start(), h.adapter);
        h.adapter.start();
        assert.strictEqual(h.intervals.size, 1);
        const timer = h.intervals.get(1);
        assert.strictEqual(timer.ms, 120);
        timer.fn();
        assert.deepStrictEqual(h.activity, [["printer", false]]);
        assert.deepStrictEqual(h.ledCalls, []);
        busy = true;
        timer.fn();
        assert.deepStrictEqual(h.ledCalls, [["busy", true]]);
        assert.deepStrictEqual(h.activity, [["printer", false], ["printer", true]]);
        timer.fn();
        assert.deepStrictEqual(h.ledCalls, [["busy", true]],
            "the READY class changes only when the busy state changes");
        h.adapter.dispose();
    }

    // Missing renderer is READY/not busy; missing DOM/activity targets are safe.
    {
        let callback;
        let cancelled = 0;
        const adapter = new Lp11ReadyPresentation({
            setInterval(fn) { callback = fn; return 7; },
            clearInterval(handle) { assert.strictEqual(handle, 7); cancelled++; }
        });
        adapter.start();
        callback();
        adapter.dispose();
        adapter.dispose();
        assert.strictEqual(cancelled, 1, "dispose is idempotent");
        assert.throws(() => adapter.start(), /disposed/);
        callback();
    }

    // A renderer's busy query is sampled once per tick.
    {
        let reads = 0;
        const h = makeHarness({ isBusy() { reads++; return true; } });
        h.adapter.tick();
        assert.strictEqual(reads, 1);
        assert.deepStrictEqual(h.activity, [["printer", true]]);
        h.adapter.dispose();
    }

    // The presentation timer must not leak back into the guest LP11 device.
    {
        const device = fs.readFileSync(path.join(__dirname, "../src/devices/lp11.js"), "utf8");
        const browser = fs.readFileSync(path.join(__dirname, "../src/browser-machine.js"), "utf8");
        const html = fs.readFileSync(path.join(__dirname, "../pdp11.html"), "utf8");
        assert.ok(!/_startReadyTick|readyTick|_readyTimer/.test(device));
        assert.ok(/new core\.Lp11ReadyPresentation/.test(browser));
        assert.ok(/__yapdpDisposeLp11ReadyPresentation/.test(browser));
        assert.ok(html.indexOf("src/lp11-presentation-adapter.js") <
            html.indexOf("src/browser-machine.js"),
            "presentation adapter loads before browser-machine wiring");
    }

    console.log("lp11-presentation-adapter.test.js: all tests passed");
}

run();
