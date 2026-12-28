"use strict";

/**
 * Characterization tests for front-panel command click handlers.
 *
 * These tests pin the current DOM adapter contract before command semantics
 * are moved into the DOM-independent Panel Controller.
 */
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const source = fs.readFileSync(
    path.join(__dirname, "..", "src", "pdp11-panel.js"), "utf8");

function bindClickHandler(startMarker, endMarker, selector, context) {
    const start = source.indexOf(startMarker);
    const end = source.indexOf(endMarker, start);
    assert.ok(start >= 0 && end > start,
        "production handler block exists: " + startMarker);

    let handler = null;
    const element = {
        style: {},
        dataset: {},
        addEventListener(event, callback) {
            assert.strictEqual(event, "click");
            handler = callback;
        }
    };
    const window = Object.assign({}, context.window || {});
    const sandbox = Object.assign({
        document: {
            querySelector(query) {
                assert.strictEqual(query, selector);
                return element;
            }
        },
        window,
        setTimeout(callback, delay) {
            (context.timers || []).push({ callback, delay });
            return 1;
        }
    }, context);

    // The click-handler block calls the production momentary-switch helper.
    // Load that helper from its own source range so the test exercises its real
    // press sound, spring-return timer and release sound behaviour.
    const helperStart = source.indexOf("function toggleSwitch(id) {");
    const helperEnd = source.indexOf("\n}\n", helperStart) + 2;
    assert.ok(helperStart >= 0 && helperEnd > helperStart,
        "production toggleSwitch helper exists");
    vm.runInNewContext(source.slice(helperStart, helperEnd), sandbox);

    vm.runInNewContext(source.slice(start, end), sandbox);
    assert.strictEqual(typeof handler, "function",
        "production click handler is registered");
    return function click() {
        handler.call(element, {});
    };
}

function createContext(overrides) {
    const calls = [];
    const timers = [];
    const panel = Object.assign({
        powerSwitch: 0,
        halt: 0,
        autoIncr: 0
    }, overrides && overrides.panel);
    const CPU = Object.assign({
        switchRegister: 0x1234,
        displayAddress: 0,
        runState: 3,
        registerVal: []
    }, overrides && overrides.CPU);
    return {
        calls,
        timers,
        panel,
        CPU,
        STATE_HALT: 3,
        STATE_RUN: 1,
        STATE_STEP: 2,
        moveSwitch(element, position) {
            calls.push(["move", position]);
        },
        playPanelPress() { calls.push(["press"]); },
        playPanelRelease() { calls.push(["release"]); },
        window: {
            playPanelPress() { calls.push(["press"]); },
            playPanelRelease() { calls.push(["release-sound"]); },
            yapdpMachineControl: {
                run() { calls.push(["run"]); },
                step() { calls.push(["step"]); },
                halt() { calls.push(["halt"]); }
            },
            Hum: { update() { calls.push(["hum"]); } }
        }
    };
}

(function loadAddressDelegatesToControllerAndPreservesMomentaryFeedback() {
    const c = createContext({
        panel: { powerSwitch: 1, autoIncr: 3 },
        CPU: { switchRegister: 0xabcd, runState: 1, displayAddress: 0x1111 }
    });
    c.window.yapdpMachinePanel = {
        loadAddressFromSwitches() {
            c.calls.push(["loadAddressFromSwitches"]);
            c.CPU.displayAddress = c.CPU.switchRegister;
            c.panel.autoIncr = 0;
        }
    };
    const click = bindClickHandler(
        '  // --- LOAD ADRS (class="switch redBase"',
        '  // --- EXAM (class="switch purpleBase"',
        '[data-action="loadAdrs"]',
        c);

    click();
    assert.strictEqual(c.CPU.displayAddress, 0xabcd);
    assert.strictEqual(c.panel.autoIncr, 0);
    assert.deepStrictEqual(c.calls, [
        ["move", 1], ["press"], ["loadAddressFromSwitches"]
    ]);
    assert.deepStrictEqual(c.timers.map(timer => timer.delay), [350],
        "the momentary switch springs back after 350 ms");
})();

(function examineAndDepositRequirePowerAndGuestHalt() {
    for (const command of [
        { name: "EXAM", marker: '  // --- EXAM (class="switch purpleBase"', end: '  // --- DEP', selector: '[data-action="examine"]', expected: -1 },
        { name: "DEP", marker: '  // --- DEP (class="switch redBase"', end: '  // --- CONT', selector: '[data-action="deposit"]', expected: 0x1234 }
    ]) {
        const c = createContext();
        c.calls.length = 0;
        c.examineDeposit = value => c.calls.push(["examineDeposit", value]);
        const click = bindClickHandler(
            command.marker, command.end, command.selector, c);
        click();
        assert.deepStrictEqual(c.calls.filter(call => call[0] === "examineDeposit"),
            [["examineDeposit", command.expected]],
            command.name + " dispatches its operation when powered and HALTed");

        for (const powerSwitch of [-1, 1]) {
            const blocked = createContext({ panel: { powerSwitch } });
            blocked.examineDeposit = value => blocked.calls.push(["examineDeposit", value]);
            bindClickHandler(command.marker, command.end, command.selector, blocked)();
            assert.strictEqual(blocked.calls.some(call => call[0] === "examineDeposit"), false,
                command.name + " is blocked in OFF and LOCK");
        }

        const running = createContext({ CPU: { runState: 1 } });
        running.examineDeposit = value => running.calls.push(["examineDeposit", value]);
        bindClickHandler(command.marker, command.end, command.selector, running)();
        assert.strictEqual(running.calls.some(call => call[0] === "examineDeposit"), false,
            command.name + " is blocked unless the guest CPU is HALTed");
    }
})();

(function continueHonoursPowerGuestHaltAndPhysicalHaltInterlock() {
    for (const testCase of [
        { halt: 0, expected: "run" },
        { halt: 1, expected: "step" }
    ]) {
        const c = createContext({ panel: { halt: testCase.halt } });
        bindClickHandler(
            '  // --- CONT (class="switch purpleBase"',
            '  // --- ENABLE/HALT',
            '[data-action="cont"]',
            c)();
        assert.deepStrictEqual(c.calls.filter(call =>
            call[0] === "run" || call[0] === "step"), [[testCase.expected]]);
    }

    for (const powerSwitch of [-1, 1]) {
        const c = createContext({ panel: { powerSwitch } });
        bindClickHandler(
            '  // --- CONT (class="switch purpleBase"',
            '  // --- ENABLE/HALT',
            '[data-action="cont"]',
            c)();
        assert.strictEqual(c.calls.some(call =>
            call[0] === "run" || call[0] === "step"), false);
    }

    const running = createContext({ CPU: { runState: 1 } });
    bindClickHandler(
        '  // --- CONT (class="switch purpleBase"',
        '  // --- ENABLE/HALT',
        '[data-action="cont"]',
        running)();
    assert.strictEqual(running.calls.some(call =>
        call[0] === "run" || call[0] === "step"), false,
        "CONT does not change an already running guest");
})();

(function startResetsDevicesLoadsPcAndHonoursHaltInterlock() {
    for (const halt of [0, 1]) {
        const c = createContext({
            panel: { halt },
            CPU: { displayAddress: 0x123456, registerVal: [] }
        });
        c.iopage = { reset() { c.calls.push(["reset"]); } };
        bindClickHandler(
            '  // --- START (class="switch redBase"',
            '  // --- REBOOT button',
            '[data-action="start"]',
            c)();

        assert.deepStrictEqual(c.calls.filter(call =>
            call[0] === "reset" || call[0] === "run"),
            halt ? [["reset"]] : [["reset"], ["run"]]);
        assert.strictEqual(c.CPU.registerVal[7], 0x3456,
            "START loads the low 16 bits of displayAddress into PC");
        assert.deepStrictEqual(c.calls.filter(call => call[0] === "hum"), [["hum"]],
            "START refreshes ambient hum even when the physical HALT interlock remains set");
    }

    for (const powerSwitch of [-1, 1]) {
        const c = createContext({
            panel: { powerSwitch },
            CPU: { displayAddress: 0x2345, registerVal: [] }
        });
        c.iopage = { reset() { c.calls.push(["reset"]); } };
        bindClickHandler(
            '  // --- START (class="switch redBase"',
            '  // --- REBOOT button',
            '[data-action="start"]',
            c)();
        assert.strictEqual(c.calls.some(call => call[0] === "reset"), false);
        assert.strictEqual(c.CPU.registerVal[7], undefined);
        assert.deepStrictEqual(c.calls.filter(call => call[0] === "hum"), [["hum"]]);
    }

    const running = createContext({
        CPU: { runState: 1, displayAddress: 0x2345, registerVal: [] }
    });
    running.iopage = { reset() { running.calls.push(["reset"]); } };
    bindClickHandler(
        '  // --- START (class="switch redBase"',
        '  // --- REBOOT button',
        '[data-action="start"]',
        running)();
    assert.strictEqual(running.calls.some(call => call[0] === "reset"), false,
        "START is ignored unless the guest CPU is HALTed");
    assert.strictEqual(running.CPU.registerVal[7], undefined);
})();

console.log("Panel command handler characterization tests: all passed");
