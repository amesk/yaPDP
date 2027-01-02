#!/usr/bin/env node
"use strict";

const assert = require("assert");
const path = require("path");
const PanelState = require(path.join(__dirname, "..", "src", "panel", "panel-state.js"));
const { StateFormat } = require(path.join(__dirname, "..", "src", "state-format.js"));

function run() {
    const defaults = PanelState.createPanelState();
    assert.deepStrictEqual(defaults.getState(), {
        powerSwitch: 0, rotary0: 0, rotary1: 0,
        lampTest: 0, halt: 0, step: 0, autoIncr: 0
    });
    assert.deepStrictEqual(defaults.getPersistentState(), {
        powerSwitch: 0, rotary0: 0, rotary1: 0,
        lampTest: 0, halt: 0, step: 0
    });

    const state = PanelState.createPanelState({
        powerSwitch: -1, rotary0: 7, rotary1: 3,
        lampTest: 1, halt: 1, step: 1, autoIncr: 2
    });
    assert.strictEqual(state.powerSwitch, -1);
    assert.strictEqual(state.rotary0, 7);
    assert.strictEqual(state.rotary1, 3);
    assert.strictEqual(state.autoIncr, 2);

    const copy = state.getState();
    copy.rotary0 = 0;
    copy.autoIncr = 0;
    assert.strictEqual(state.rotary0, 7, "getState returns a defensive copy");
    assert.strictEqual(state.autoIncr, 2, "transient state is copied too");

    state.powerSwitch = 1;
    state.rotary0 = 0;
    state.rotary1 = 0;
    state.lampTest = 0;
    state.halt = 0;
    state.step = 0;
    state.autoIncr = 3;
    assert.deepStrictEqual(state.getState(), {
        powerSwitch: 1, rotary0: 0, rotary1: 0,
        lampTest: 0, halt: 0, step: 0, autoIncr: 3
    });

    for (const [name, value] of [
        ["powerSwitch", -2], ["powerSwitch", 2],
        ["rotary0", -1], ["rotary0", 8],
        ["rotary1", -1], ["rotary1", 4],
        ["lampTest", 2], ["halt", -1], ["step", 2],
        ["autoIncr", -1], ["autoIncr", 4],
        ["rotary0", 1.5]
    ]) {
        assert.throws(() => { state[name] = value; }, RangeError,
            name + " rejects an illegal detent");
    }
    assert.throws(() => { state.rotary0 = "2"; }, TypeError);
    assert.throws(() => PanelState.createPanelState(null), TypeError);
    assert.throws(() => PanelState.createPanelState({ rotary1: 4 }), RangeError);

    const presentation = {
        LIGHTS_MODE: [0x10, 0x20, 0, 0x40],
        addressId: [],
        addressLights: 0
    };
    const facade = PanelState.createPanelFacade(state, presentation);
    assert.strictEqual(facade.LIGHTS_MODE, presentation.LIGHTS_MODE);
    assert.strictEqual(facade.addressId, presentation.addressId);
    facade.rotary0 = 5;
    assert.strictEqual(state.rotary0, 5, "legacy writes update the model");
    state.rotary1 = 2;
    assert.strictEqual(facade.rotary1, 2, "model writes remain visible through the facade");
    assert.throws(() => { facade.powerSwitch = 2; }, RangeError);
    assert.deepStrictEqual(Object.keys(facade).filter((key) =>
        PanelState.PERSISTENT_FIELDS.indexOf(key) !== -1).sort(),
        PanelState.PERSISTENT_FIELDS.slice().sort());

    const saved = StateFormat.capturePanel(facade);
    assert.deepStrictEqual(saved, {
        powerSwitch: 1, rotary0: 5, rotary1: 2,
        lampTest: 0, halt: 0, step: 0
    }, "the existing snapshot codec sees the same six legacy fields");
    facade.autoIncr = 3;
    assert.strictEqual(StateFormat.capturePanel(facade).autoIncr, undefined,
        "the transient latch is not serialized");

    StateFormat.applyPanelFields(facade, {
        powerSwitch: -1, rotary0: 6, rotary1: 1,
        lampTest: 1, halt: 1, step: 0
    });
    assert.deepStrictEqual(state.getPersistentState(), {
        powerSwitch: -1, rotary0: 6, rotary1: 1,
        lampTest: 1, halt: 1, step: 0
    }, "snapshot restore still writes through the compatibility facade");
    assert.strictEqual(facade.autoIncr, 3,
        "the codec does not own the transient latch; restore clears it explicitly");

    state.reset();
    assert.deepStrictEqual(state.getState(), {
        powerSwitch: 0, rotary0: 0, rotary1: 0,
        lampTest: 0, halt: 0, step: 0, autoIncr: 0
    });
    assert.throws(() => PanelState.createPanelFacade({}, {}), TypeError);
    assert.throws(() => PanelState.createPanelFacade(state, { rotary0: 1 }), TypeError);

    console.log("All PanelState model tests passed.");
}

run();
