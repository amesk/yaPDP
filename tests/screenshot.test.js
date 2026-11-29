#!/usr/bin/env node
/**
 * Screenshot button modular tests.
 *
 * Loads the real production module (src/screenshot.js) in an isolated VM
 * context and exercises:
 *   - shouldHide() — the ?screenshot-button=off kiosk switch;
 *   - init()       — the listeners are wired on a plain load and left out
 *                    entirely on a kiosk launch.
 *
 * The module must also load cleanly in a bare sandbox (no window/document),
 * mirroring how it boots in Node before the DOM is available.
 *
 * Run with:  node tests/screenshot.test.js
 *
 * Exit code 0 = all tests passed, non-zero = failure.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const SOURCE_PATH = path.join(__dirname, "..", "src", "screenshot.js");

function loadModule() {
    const code = fs.readFileSync(SOURCE_PATH, "utf8");
    // URLSearchParams backs the ?screenshot-button=off switch, exactly as in
    // the browser; a vm context does not inherit it from the Node realm.
    const sandbox = { console, URLSearchParams };
    vm.createContext(sandbox);
    vm.runInContext(code, sandbox);
    // `var Screenshot = ...` at top level becomes a property of the sandbox.
    return sandbox.Screenshot;
}

// Load the module with browser globals injected, so the auto-init path runs the
// same way it does in the browser.
function loadModuleWithGlobals(globals) {
    const code = fs.readFileSync(SOURCE_PATH, "utf8");
    const sandbox = Object.assign({ console, URLSearchParams }, globals);
    vm.createContext(sandbox);
    vm.runInContext(code, sandbox);
    return sandbox.Screenshot;
}

// Minimal <button id="screenshot-btn"> stub recording its listeners.
function makeScreenshotButton(wired) {
    return {
        addEventListener: (type) => { wired.push("btn:" + type); }
    };
}

// Minimal document stub exposing the button (or none).
function makeDocumentWithButton(btn, wired) {
    return {
        readyState: "complete",
        getElementById: (id) => (id === "screenshot-btn" ? btn : null),
        addEventListener: (type) => { wired.push("doc:" + type); }
    };
}

async function run() {
    const S = loadModule();
    assert.ok(S, "module should expose Screenshot");

    // ---- bare sandbox must load without window/document ------------------
    assert.strictEqual(typeof S.shouldHide, "function",
        "shouldHide is exported for the tests");
    assert.strictEqual(typeof S.init, "function",
        "init is exported for the tests");

    // ---- shouldHide (?screenshot-button=off) -----------------------------
    {
        assert.strictEqual(S.shouldHide("?screenshot-button=off"), true,
            "the kiosk switch suppresses the button");
        assert.strictEqual(S.shouldHide("?state=x&screenshot-button=off"), true,
            "the switch is found next to other parameters");
        assert.strictEqual(S.shouldHide("?screenshot-button=on"), false,
            "any other value keeps the button");
        assert.strictEqual(S.shouldHide("?onboarding=skip"), false,
            "an unrelated switch keeps the button");
        assert.strictEqual(S.shouldHide(""), false, "an empty query keeps it");
        assert.strictEqual(S.shouldHide(undefined), false,
            "a missing search keeps it");
    }

    // ---- init() with the kiosk switch wires nothing ----------------------
    // The button is hidden by CSS (the class comes from the inline <head>
    // script), and a kiosk cannot save the file, so no listener may survive
    // to fire a doomed download over the exhibit.
    {
        const wired = [];
        const hiddenBtn = makeScreenshotButton(wired);
        const hiddenDoc = makeDocumentWithButton(hiddenBtn, wired);
        const Hidden = loadModuleWithGlobals({
            window: {},
            document: hiddenDoc,
            location: { search: "?screenshot-button=off" }
        });
        // The module auto-starts on load (the stub reports readyState complete).
        assert.deepStrictEqual(wired, [],
            "init() must not wire the hidden button");
        assert.strictEqual(typeof Hidden.shouldHide, "function",
            "shouldHide is exported for the tests");

        // The same document without the switch DOES wire the button.
        const shown = [];
        const shownBtn = makeScreenshotButton(shown);
        const shownDoc = makeDocumentWithButton(shownBtn, shown);
        loadModuleWithGlobals({
            window: {},
            document: shownDoc,
            location: { search: "" }
        });
        assert.ok(shown.indexOf("btn:click") !== -1,
            "init() wires the click handler on a plain load");
        assert.ok(shown.indexOf("btn:contextmenu") !== -1,
            "init() wires the context-menu handler on a plain load");
    }

    // ---- static contract: the <head> switch and the CSS rule -------------
    // The button must never paint on a kiosk launch, which is only true while
    // the class is set synchronously in the page and the CSS actually hides it.
    {
        const html = fs.readFileSync(path.join(__dirname, "..", "pdp11.html"), "utf8");
        assert.ok(/screenshot-button"\)\s*===\s*"off"/.test(html),
            "pdp11.html must read ?screenshot-button=off in the inline <head> script");
        assert.ok(/yapdp-no-screenshot-button/.test(html),
            "pdp11.html must add the yapdp-no-screenshot-button class");
        const css = fs.readFileSync(path.join(__dirname, "..", "css", "pdp11.css"), "utf8");
        assert.ok(
            /\.yapdp-no-screenshot-button\s+\.screenshot-btn\s*\{[^}]*display:\s*none/.test(css),
            "css/pdp11.css must hide .screenshot-btn under the kiosk class");
    }

    console.log("\nAll Screenshot tests passed.");
}

run().catch((err) => {
    console.error("Screenshot test failure:", err && err.message ? err.message : err);
    process.exitCode = 1;
});
