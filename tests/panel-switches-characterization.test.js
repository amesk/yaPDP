"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const source = fs.readFileSync(
    path.join(__dirname, "..", "src", "pdp11-panel.js"), "utf8");

function panelStateToggle(panel, name) {
    panel[name] = 1 - panel[name];
}

function bindClickHandler(startMarker, endMarker, selector, context) {
    const start = source.indexOf(startMarker);
    const end = source.indexOf(endMarker, start);
    assert.ok(start >= 0 && end > start,
        "production handler block exists: " + startMarker);

    let handler = null;
    const element = {
        style: {},
        addEventListener: function (event, callback) {
            assert.strictEqual(event, "click");
            handler = callback;
        }
    };
    const window = Object.assign({
        yapdpMachinePanel: {
            toggle: function (name) {
                panelStateToggle(context.panel, name);
                return context.panel[name];
            }
        }
    }, context.window || {});
    const sandbox = Object.assign({}, context, {
        document: {
            querySelector: function (query) {
                assert.strictEqual(query, selector);
                return element;
            }
        },
        window: window
    });

    vm.runInNewContext(source.slice(start, end), sandbox);
    assert.strictEqual(typeof handler, "function",
        "production click handler is registered");
    return function click() {
        handler.call(element, {});
    };
}

function createPanel(overrides) {
    return Object.assign({
        lampTest: 0,
        halt: 0,
        step: 0,
        powerSwitch: 0,
        lamp: 0
    }, overrides);
}

(function lampTestPreservesPowerPositionAndLampFeedbackSemantics() {
    const panel = createPanel({ lamp: 0 });
    const moved = [];
    let sounds = 0;
    const click = bindClickHandler(
        '  // --- Lamp Test (class="switch white") ---',
        "  // --- LOAD ADRS",
        ".switch.white",
        {
            panel,
            moveSwitch: function (element, position) {
                moved.push(position);
            },
            window: {
                playPanelToggle: function () { sounds++; }
            }
        });

    click();
    assert.strictEqual(panel.lampTest, 1);
    assert.deepStrictEqual(moved, [1]);
    assert.strictEqual(sounds, 1);
    assert.strictEqual(panel.lamp, 0,
        "lamp feedback is not forced when the cached lamp value is zero");

    panel.lamp = 7;
    click();
    assert.strictEqual(panel.lampTest, 0);
    assert.deepStrictEqual(moved, [1, 0]);
    assert.strictEqual(panel.lamp, 1,
        "the existing truthy lamp cache is forced on while POWER is selected");
    assert.strictEqual(sounds, 2);

    for (const powerSwitch of [-1, 1]) {
        const isolated = createPanel({ powerSwitch, lamp: 7 });
        const isolatedClick = bindClickHandler(
            '  // --- Lamp Test (class="switch white") ---',
            "  // --- LOAD ADRS",
            ".switch.white",
            {
                panel: isolated,
                moveSwitch: function () {},
                window: { playPanelToggle: function () {} }
            });
        isolatedClick();
        assert.strictEqual(isolated.lamp, 7,
            "lamp cache side effect is restricted to POWER position 0");
    }
})();

(function enableHaltOnlyHaltsOnPoweredTransitionIntoHalt() {
    const panel = createPanel();
    const calls = [];
    const click = bindClickHandler(
        '  // --- ENABLE/HALT (class="switch redBase"',
        "  // --- S INST/S BUS",
        '[data-action="enableHalt"]',
        {
            panel,
            moveSwitch: function (element, position) {
                calls.push(["move", position]);
            },
            flushG60Console: function () { calls.push(["flush"]); },
            window: {
                playPanelToggle: function () { calls.push(["sound"]); },
                yapdpMachineControl: {
                    halt: function () { calls.push(["halt"]); }
                },
                Hum: { update: function () { calls.push(["hum"]); } }
            }
        });

    click();
    assert.strictEqual(panel.halt, 1);
    assert.deepStrictEqual(calls, [
        ["move", 1], ["sound"], ["halt"], ["flush"], ["hum"]
    ]);

    calls.length = 0;
    click();
    assert.strictEqual(panel.halt, 0);
    assert.deepStrictEqual(calls, [
        ["move", 0], ["sound"], ["hum"]
    ], "returning to ENABLE does not resume the CPU");

    for (const powerSwitch of [-1, 1]) {
        const isolated = createPanel({ powerSwitch });
        const isolatedCalls = [];
        const isolatedClick = bindClickHandler(
            '  // --- ENABLE/HALT (class="switch redBase"',
            "  // --- S INST/S BUS",
            '[data-action="enableHalt"]',
            {
                panel: isolated,
                moveSwitch: function () {},
                flushG60Console: function () {
                    isolatedCalls.push("flush");
                },
                window: {
                    playPanelToggle: function () {},
                    yapdpMachineControl: {
                        halt: function () { isolatedCalls.push("halt"); }
                    },
                    Hum: { update: function () {} }
                }
            });
        isolatedClick();
        assert.deepStrictEqual(isolatedCalls, [],
            "OFF and LOCK do not issue a guest HALT or flush console output");
    }
})();

(function enableHaltUsesLegacyCpuFallbackWhenNoMachineControlExists() {
    const panel = createPanel();
    const calls = [];
    const CPU = { runState: 0 };
    const click = bindClickHandler(
        '  // --- ENABLE/HALT (class="switch redBase"',
        "  // --- S INST/S BUS",
        '[data-action="enableHalt"]',
        {
            panel,
            CPU,
            STATE_HALT: 3,
            moveSwitch: function () {},
            flushG60Console: function () { calls.push("flush"); },
            window: {
                playPanelToggle: function () {},
                Hum: { update: function () {} }
            }
        });

    click();
    assert.strictEqual(CPU.runState, 3);
    assert.deepStrictEqual(calls, ["flush"]);
})();

(function stepSelectorChangesOnlyItsOperatorSetting() {
    const panel = createPanel();
    const calls = [];
    const click = bindClickHandler(
        '  // --- S INST/S BUS (class="switch purpleBase"',
        "  // --- START",
        '[data-action="step"]',
        {
            panel,
            moveSwitch: function (element, position) {
                calls.push(["move", position]);
            },
            window: {
                playPanelToggle: function () { calls.push(["sound"]); },
                yapdpMachineControl: {
                    run: function () { calls.push(["run"]); },
                    step: function () { calls.push(["step"]); },
                    halt: function () { calls.push(["halt"]); }
                },
                Hum: { update: function () { calls.push(["hum"]); } }
            }
        });

    click();
    assert.strictEqual(panel.step, 1);
    click();
    assert.strictEqual(panel.step, 0);
    assert.deepStrictEqual(calls, [
        ["move", 1], ["sound"], ["move", 0], ["sound"]
    ], "S INST/S BUS does not itself issue CPU commands or update the hum");
})();

console.log("Panel switch characterization tests: all passed");
