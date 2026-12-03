#!/usr/bin/env node
/**
 * DEC terminal display fonts contract (VT52 / VT100).
 *
 * The DECscope and the VT100 each render through their own character
 * generator. The faces live in assets/fonts/DEC-VT52.woff2 and
 * assets/fonts/DEC-VT100.woff2 and reach BOTH rendering paths: the canvas CRT
 * (ctx.font, set from the dialect table) and the plain-text <textarea> (the
 * scoped stylesheet rule). The pieces used to be independent, so this test
 * pins them together:
 *
 *   1. both assets exist and are real WOFF2 containers;
 *   2. css/pdp11.css declares @font-face 'DEC VT52' over DEC-VT52.woff2 (the
 *      legacy vt52.otf was removed from the tree);
 *   3. css/pdp11.css declares @font-face 'DEC VT100' over DEC-VT100.woff2;
 *   4. the shared text-mode field keeps 'DEC VT52', and only the vt100 rig
 *      gets the DEC VT100 face through its scoped rule;
 *   5. TERMINAL_FONT_STACKS gives vt52, vt100 and ie15 their own stacks and
 *      TERMINAL_DIALECTS points each dialect at its entry;
 *   6. fontStackFamily() extracts 'DEC VT100' so loadTerminalFont() waits for
 *      the right family.
 *
 * Run with:  node tests/terminal-fonts.test.js
 *
 * Exit code 0 = all tests passed, non-zero = failure.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const ROOT = path.join(__dirname, "..");
const CSS_PATH = path.join(ROOT, "css", "pdp11.css");
const APP_PATH = path.join(ROOT, "src", "pdp11-app.js");

const VT52_ASSET = "DEC-VT52.woff2";
const VT100_ASSET = "DEC-VT100.woff2";
const VT52_FAMILY = "DEC VT52";
const VT100_FAMILY = "DEC VT100";

const TEXTAREA_SELECTOR = ".vt52-crt textarea.vt52-textarea";
const VT100_TEXTAREA_SELECTOR =
    '.vt52-rig[data-dialect="vt100"] .vt52-crt textarea.vt52-textarea';
const IE15_TEXTAREA_SELECTOR =
    '.vt52-rig[data-dialect="ie15"] .vt52-crt textarea.vt52-textarea';

function read(file) {
    return fs.readFileSync(file, "utf8");
}

// The declarations of a TOP-LEVEL rule whose selector starts its own line. A
// rule that merely CONTAINS the selector as a descendant must not be picked up.
function ruleBody(css, selector) {
    let idx = -1;
    for (let at = css.indexOf(selector + " {"); at !== -1; at = css.indexOf(selector + " {", at + 1)) {
        const lineStart = css.lastIndexOf("\n", at) + 1;
        if (css.slice(lineStart, at).trim() === "") idx = at; // selector starts the line
    }
    assert.ok(idx !== -1, "css/pdp11.css must define the " + selector + " rule");
    const open = css.indexOf("{", idx);
    let depth = 0;
    for (let i = open; i < css.length; i++) {
        if (css[i] === "{") depth++;
        else if (css[i] === "}") {
            depth--;
            if (depth === 0) return css.slice(open + 1, i);
        }
    }
    throw new Error("unbalanced braces in the " + selector + " rule");
}

function decl(body, name) {
    const m = new RegExp(name.replace(/-/g, "\\-") + "\\s*:\\s*([^;]+);").exec(body);
    return m ? m[1].trim() : null;
}

// The @font-face block that declares `family` (the file carries several).
function fontFace(css, family) {
    const at = css.indexOf("font-family: '" + family + "';");
    assert.ok(at !== -1,
        "css/pdp11.css must declare @font-face for " + family);
    const open = css.lastIndexOf("@font-face {", at);
    assert.ok(open !== -1, family + " must be declared inside an @font-face block");
    const close = css.indexOf("}", at);
    assert.ok(close !== -1, "the @font-face block of " + family + " must be closed");
    return css.slice(open, close);
}

// The source of a top-level function, found by its name and brace-balanced.
function functionSource(js, name) {
    const start = js.indexOf("function " + name + "(");
    assert.ok(start !== -1, "src/pdp11-app.js must define " + name + "()");
    const open = js.indexOf("{", start);
    let depth = 0;
    for (let i = open; i < js.length; i++) {
        if (js[i] === "{") depth++;
        else if (js[i] === "}") {
            depth--;
            if (depth === 0) return js.slice(start, i + 1);
        }
    }
    throw new Error("unbalanced braces in " + name + "()");
}

// One dialect entry of TERMINAL_DIALECTS: "<name>: {" up to the line holding
// its closing brace ("  }," for a middle entry, "  }" for the last one). The
// table must stay flat (two-space properties), which this relies on.
function dialectBlock(js, name) {
    const start = js.indexOf("\n  " + name + ": {");
    assert.ok(start !== -1,
        "TERMINAL_DIALECTS must define the " + name + " dialect");
    const close = /\r?\n  \}/.exec(js.slice(start + 1));
    assert.ok(close, "the " + name + " dialect entry must be a closed object literal");
    return js.slice(start, start + 1 + close.index);
}

// The TERMINAL_FONT_STACKS map, evaluated from the source so the test reads the
// real stacks instead of guessing them with a regex.
function fontStackMap(js) {
    const start = js.indexOf("var TERMINAL_FONT_STACKS = {");
    assert.ok(start !== -1,
        "src/pdp11-app.js must define the TERMINAL_FONT_STACKS map");
    const open = js.indexOf("{", start);
    const end = js.indexOf("};", open);
    assert.ok(end !== -1,
        "the TERMINAL_FONT_STACKS map must be a closed object literal");
    return vm.runInNewContext(js.slice(start, end + 2) + "; TERMINAL_FONT_STACKS;");
}

function assertWoff2(file) {
    assert.ok(fs.existsSync(file), "missing font asset: " + file);
    const font = fs.readFileSync(file);
    assert.ok(font.length > 1000, file + " must not be a stub");
    assert.strictEqual(font.subarray(0, 4).toString("latin1"), "wOF2",
        path.basename(file) + " must be a WOFF2 container (the @font-face format is woff2)");
}

function run() {
    // --- 1. both assets are real WOFF2 containers --------------------------
    assertWoff2(path.join(ROOT, "assets", "fonts", VT52_ASSET));
    assertWoff2(path.join(ROOT, "assets", "fonts", VT100_ASSET));

    const css = read(CSS_PATH);
    const app = read(APP_PATH);

    // --- 2. 'DEC VT52' @font-face points at DEC-VT52.woff2 -----------------
    {
        const face = fontFace(css, VT52_FAMILY);
        assert.ok(
            /src:\s*url\('\.\.\/assets\/fonts\/DEC-VT52\.woff2'\)\s*format\('woff2'\)/.test(face),
            "@font-face 'DEC VT52' must load ../assets/fonts/DEC-VT52.woff2 as woff2");
        assert.ok(!/vt52\.otf/.test(face),
            "@font-face 'DEC VT52' must not reference the removed legacy vt52.otf");
        assert.ok(/font-display:\s*swap/.test(face),
            "the VT52 face must swap in after the fallback (fonts never block the page)");
    }

    // --- 3. 'DEC VT100' @font-face points at DEC-VT100.woff2 --------------
    {
        const face = fontFace(css, VT100_FAMILY);
        assert.ok(
            /src:\s*url\('\.\.\/assets\/fonts\/DEC-VT100\.woff2'\)\s*format\('woff2'\)/.test(face),
            "@font-face 'DEC VT100' must load ../assets/fonts/DEC-VT100.woff2 as woff2");
        assert.ok(/font-display:\s*swap/.test(face),
            "the VT100 face must swap in after the fallback (fonts never block the page)");
    }

    // --- 4. text mode: shared VT52 rule + scoped vt100 override -----------
    {
        const base = ruleBody(css, TEXTAREA_SELECTOR);
        assert.strictEqual(decl(base, "font-family"), "'DEC VT52', monospace",
            "the shared text-mode field must keep the authentic DEC VT52 face");

        const vt100 = ruleBody(css, VT100_TEXTAREA_SELECTOR);
        assert.strictEqual(
            (decl(vt100, "font-family") || "").replace(/\s+/g, " "),
            "'" + VT100_FAMILY + "', monospace",
            "the vt100 text-mode field must use the DEC VT100 face");

        // The IE15 keeps its own scoped face; the VT100 override must not leak
        // into it.
        const ie15 = ruleBody(css, IE15_TEXTAREA_SELECTOR);
        assert.ok(/Elektronika 15IE-00-013/.test(decl(ie15, "font-family") || ""),
            "the ie15 text-mode field must keep the 15IE face");
    }

    // --- 5. the font map owns the faces, the dialect table reads it -------
    {
        const stacks = fontStackMap(app);
        assert.deepStrictEqual(Object.keys(stacks).sort(), ["ie15", "vt100", "vt52"],
            "TERMINAL_FONT_STACKS must carry exactly the vt52, vt100 and ie15 stacks");
        assert.strictEqual(stacks.vt52, "'" + VT52_FAMILY + "', monospace",
            "TERMINAL_FONT_STACKS.vt52 must be the VT52 face over monospace");
        assert.strictEqual(stacks.vt100, "'" + VT100_FAMILY + "', monospace",
            "TERMINAL_FONT_STACKS.vt100 must be the DEC VT100 face over monospace");

        const vt52 = dialectBlock(app, "vt52");
        assert.ok(/font:\s*TERMINAL_FONT_STACKS\.vt52/.test(vt52),
            "the vt52 dialect must carry the VT52 font stack");
        assert.ok(!/TERMINAL_FONT_STACKS\.(?:vt100|ie15)/.test(vt52),
            "the vt52 dialect must not be retargeted to another face");

        const vt100 = dialectBlock(app, "vt100");
        assert.ok(/font:\s*TERMINAL_FONT_STACKS\.vt100/.test(vt100),
            "the vt100 dialect must carry the VT100 font stack");
        assert.ok(!/TERMINAL_FONT_STACKS\.(?:vt52|ie15)/.test(vt100),
            "the vt100 dialect must not be retargeted to another face");

        const ie15 = dialectBlock(app, "ie15");
        assert.ok(/font:\s*TERMINAL_FONT_STACKS\.ie15/.test(ie15),
            "the ie15 dialect must carry the 15IE font stack");
        assert.ok(!/TERMINAL_FONT_STACKS\.(?:vt52|vt100)/.test(ie15),
            "the ie15 dialect must not be retargeted to another face");
    }

    // --- 6. the loader waits for the family the stack names ----------------
    {
        const fn = vm.runInNewContext(functionSource(app, "fontStackFamily") +
            "; fontStackFamily;");
        assert.strictEqual(fn("'" + VT100_FAMILY + "', monospace"), VT100_FAMILY,
            "fontStackFamily() must return the DEC VT100 family from the VT100 stack");
        assert.strictEqual(fn("'" + VT52_FAMILY + "', monospace"), VT52_FAMILY,
            "fontStackFamily() must keep returning 'DEC VT52' for the DECscope");

        assert.ok(/loadTerminalFont\(fontStackFamily\(fontStack\)\)/.test(app),
            "initVT52Page() must wait for the family the dialect's stack names");
        assert.ok(/fontStack = drv\.font \|\| TERMINAL_FONT_STACKS\.vt52;/.test(app),
            "the DECscope fallback must be the vt52 entry of the font map");
        assert.ok(/t\.setFont\(fontStack\);/.test(app),
            "initVT52Page() must re-measure the CRT with the dialect's stack");
    }

    console.log("terminal-fonts: all checks passed");
}

try {
    run();
} catch (err) {
    console.error("terminal-fonts: FAILED");
    console.error(err && err.message ? err.message : err);
    process.exit(1);
}
