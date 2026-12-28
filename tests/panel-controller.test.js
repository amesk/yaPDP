"use strict";

const assert = require("assert");
const PanelState = require("../src/panel/panel-state.js");
const PanelController = require("../src/panel/panel-controller.js");

(function rotatesBothSelectorsAndWrapsAtTheirDetents() {
    const state = PanelState.createPanelState({
        rotary0: 7, rotary1: 0, autoIncr: 3
    });
    const controller = PanelController.createPanelController({ state });

    assert.strictEqual(controller.rotate(0, 1), 0,
        "the eight-position upper selector wraps forward");
    assert.strictEqual(state.autoIncr, 0,
        "rotating a selector clears EXAM/DEP auto-increment");
    assert.strictEqual(controller.rotate(1, -1), 3,
        "the four-position lower selector wraps backward");
    assert.strictEqual(controller.rotate(0, -1), 7);
    assert.strictEqual(controller.rotate(1, 1), 0);
})();

(function togglesOnlyTheThreeOperatorToggleSettings() {
    const state = PanelState.createPanelState();
    const controller = PanelController.createPanelController({ state });

    assert.strictEqual(controller.toggle("lampTest"), 1);
    assert.strictEqual(controller.toggle("lampTest"), 0);
    assert.strictEqual(controller.toggle("halt"), 1);
    assert.strictEqual(controller.toggle("step"), 1);
    assert.deepStrictEqual(state.getPersistentState(), {
        powerSwitch: 0, rotary0: 0, rotary1: 0,
        lampTest: 0, halt: 1, step: 1
    });
    assert.throws(() => controller.toggle("powerSwitch"), RangeError);
    assert.throws(() => controller.toggle("autoIncr"), RangeError);
    assert.throws(() => controller.toggle("unknown"), RangeError);
})();

(function rejectsUnknownRotariesAndDirections() {
    const state = PanelState.createPanelState();
    const controller = PanelController.createPanelController({ state });
    assert.throws(() => controller.rotate(2, 1), RangeError);
    assert.throws(() => controller.rotate(0, 0), RangeError);
    assert.throws(() => controller.rotate(1, -2), RangeError);
    assert.throws(() => PanelController.createPanelController(), TypeError);
    assert.throws(() => PanelController.createPanelController({ state: {} }), TypeError);
})();

console.log("Panel controller tests: all passed");
