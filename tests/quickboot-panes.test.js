#!/usr/bin/env node
/**
 * yaPDP quick-boot panes: every renderer writes to its OWN tab pane.
 *
 * The dialog holds two panes — Scenario (saved machine states) and Boot
 * (guest OSes) — and their DOM ORDER is a presentation choice: Scenario is
 * listed first. The renderers therefore must address a pane by its data-tab,
 * never by position. A bare querySelector(".quickboot-list") resolves to
 * whichever pane happens to come first, which is exactly how the Boot tab
 * ended up empty after Scenario was moved ahead of it: the boot list was
 * rendered into the Scenario pane and then overwritten by the scenario cards.
 *
 * The DOM helpers are not exposed for a sandbox harness (they need a live
 * overlay), so this file pins the wiring at the source level, the same way
 * tests/force-upper-out.test.js pins liveProfile()/launch(). The behavioural
 * half lives in tests/e2e-quickboot-scenario.js (section "boot tab").
 *
 * Run with:  node tests/quickboot-panes.test.js
 */
"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");

const SOURCE_PATH = path.join(__dirname, "..", "src", "quickboot.js");
const src = fs.readFileSync(SOURCE_PATH, "utf8");

// Brace-balanced body of one top-level function.
function functionBody(name) {
    const start = src.indexOf("function " + name + "(");
    assert.ok(start !== -1, "function " + name + "() not found in src/quickboot.js");
    const brace = src.indexOf("{", start);
    assert.ok(brace !== -1, "function " + name + "() has no body");
    let depth = 0;
    for (let i = brace; i < src.length; i++) {
        const ch = src[i];
        if (ch === "{") depth++;
        else if (ch === "}") {
            depth--;
            if (depth === 0) return src.slice(brace, i + 1);
        }
    }
    assert.fail("unbalanced braces in " + name + "()");
}

// A pane lookup that does not name a data-tab is order-dependent: it takes
// whatever pane comes first in the dialog. That is the defect this file exists
// to keep out.
const ORDER_DEPENDENT = /querySelector\(\s*"\.quickboot-list"\s*\)/;

function testRenderersTargetTheirOwnPane() {
    const boot = functionBody("updateList");
    assert.ok(
        boot.indexOf("querySelector(\".quickboot-list[data-tab='boot']\")") !== -1,
        "updateList() must fill .quickboot-list[data-tab='boot'], not the first pane");
    assert.ok(!ORDER_DEPENDENT.test(boot),
        "updateList() must not use the order-dependent .quickboot-list selector");

    const scenario = functionBody("updateScenarioList");
    assert.ok(
        scenario.indexOf("querySelector(\".quickboot-list[data-tab='scenario']\")") !== -1,
        "updateScenarioList() must fill .quickboot-list[data-tab='scenario']");
    assert.ok(!ORDER_DEPENDENT.test(scenario),
        "updateScenarioList() must not use the order-dependent .quickboot-list selector");
}

function testDialogBuildsBothPanes() {
    // show() builds the dialog from one markup string; both panes must be in
    // it, each carrying its own data-tab, whatever their order.
    const show = functionBody("show");
    assert.ok(/<div class="quickboot-list" data-tab="scenario"><\/div>/.test(show),
        "show() must render an empty Scenario pane");
    assert.ok(/<div class="quickboot-list" data-tab="boot"><\/div>/.test(show),
        "show() must render an empty Boot pane");
    assert.ok(show.indexOf("updateList();") !== -1 &&
        show.indexOf("updateScenarioList();") !== -1,
        "show() must render both panes, not just one");
}

function testSwitchTabIsDataTabDriven() {
    const body = functionBody("switchTab");
    assert.ok(body.indexOf('getAttribute("data-tab") === tab') !== -1,
        "switchTab() must decide visibility from data-tab");
    assert.ok(/panes\[[^\]]+\]\.style\.display/.test(body),
        "switchTab() must show/hide the panes themselves");
    assert.ok(body.indexOf("querySelectorAll(\".quickboot-list\")") !== -1,
        "switchTab() must iterate every pane (it reads their data-tab)");
}

function main() {
    testRenderersTargetTheirOwnPane();
    testDialogBuildsBothPanes();
    testSwitchTabIsDataTabDriven();
    console.log("OK  quickboot-panes: each renderer fills its own tab pane");
}

main();
