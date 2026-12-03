#!/usr/bin/env node
/**
 * 15IE-00-013 display font contract.
 *
 * The 15IE-00-013 draws its own character generator: the KOI-7 N2 Cyrillic
 * register and the filled cell (U+2588) the DECscope webfont lacks. The face
 * lives in assets/fonts/Elektronika-15IE-00-013.woff2 and reaches BOTH
 * rendering paths — the canvas CRT (ctx.font, set from the dialect table) and
 * the plain-text <textarea> (the scoped stylesheet rule). The three pieces
 * used to be independent, so this test pins them together:
 *
 *   1. the asset exists and is a real WOFF2 container;
 *   2. css/pdp11.css declares @font-face for the family with that asset;
 *   3. only the ie15 rig gets the face in text mode — the DECscope and VT100
 *      fields keep their own DEC faces;
 *   4. TERMINAL_FONT_STACKS gives each terminal its own stack (ie15, vt52,
 *      vt100) and TERMINAL_DIALECTS points each dialect at its entry;
 *   5. initVT52Page() feeds the dialect's stack to the terminal (fontFamily
 *      option and setFont) and waits for the FAMILY that stack names first,
 *      so a DECscope still loads 'DEC VT52' exactly as before;
 *   6. the text-mode grid needs no IE15-only letter-spacing pad: the 15IE face
 *      is monospaced with the terminal's own advance, so every dialect goes
 *      through the same path.
 *
 * Run with:  node tests/ie15-font.test.js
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
const FONT_PATH = path.join(ROOT, "assets", "fonts", "Elektronika-15IE-00-013.woff2");

const FAMILY = "Elektronika 15IE-00-013";
const TEXTAREA_SELECTOR = ".vt52-crt textarea.vt52-textarea";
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

function run() {
    // --- 1. the asset is a real WOFF2 container ----------------------------
    {
        const font = fs.readFileSync(FONT_PATH);
        assert.ok(font.length > 1000,
            "assets/fonts/Elektronika-15IE-00-013.woff2 must not be a stub");
        assert.strictEqual(font.subarray(0, 4).toString("latin1"), "wOF2",
            "the 15IE font must be a WOFF2 container (the @font-face format is woff2)");
    }

    const css = read(CSS_PATH);
    const app = read(APP_PATH);

    // --- 2. the stylesheet declares the family over that asset ------------
    {
        const face = fontFace(css, FAMILY);
        assert.ok(/src:\s*url\('\.\.\/assets\/fonts\/Elektronika-15IE-00-013\.woff2'\)\s*format\('woff2'\)/.test(face),
            "@font-face '" + FAMILY + "' must load " +
            "../assets/fonts/Elektronika-15IE-00-013.woff2 as woff2");
        assert.ok(/font-display:\s*swap/.test(face),
            "the 15IE face must swap in after the fallback (fonts never block the page)");
    }

    // --- 3. only the ie15 rig gets the face in text mode ------------------
    {
        const base = ruleBody(css, TEXTAREA_SELECTOR);
        assert.strictEqual(decl(base, "font-family"), "'DEC VT52', monospace",
            "the shared text-mode field must keep the authentic DEC VT52 face");
        const ie15 = ruleBody(css, IE15_TEXTAREA_SELECTOR);
        assert.strictEqual(
            (decl(ie15, "font-family") || "").replace(/\s+/g, " "),
            "'" + FAMILY + "', 'DEC VT52', monospace",
            "the 15IE text-mode field must set the 15IE face first and keep " +
            "the DEC VT52 face as its fallback");
    }

    // --- 4. the font map owns the faces, the dialect table reads it -------
    {
        const stacks = fontStackMap(app);
        assert.deepStrictEqual(Object.keys(stacks).sort(), ["ie15", "vt100", "vt52"],
            "TERMINAL_FONT_STACKS must carry exactly the vt52, vt100 and ie15 stacks");
        assert.strictEqual(stacks.ie15, "'" + FAMILY + "', 'DEC VT52', monospace",
            "TERMINAL_FONT_STACKS.ie15 must be the 15IE face over the DEC VT52 fallback");
        assert.strictEqual(stacks.vt52, "'DEC VT52', monospace",
            "TERMINAL_FONT_STACKS.vt52 must keep the authentic DEC VT52 stack");
        assert.strictEqual(stacks.vt100, "'DEC VT100', monospace",
            "TERMINAL_FONT_STACKS.vt100 must keep the DEC VT100 stack");
        assert.strictEqual(
            vm.runInNewContext(functionSource(app, "fontStackFamily") + "; fontStackFamily;")(stacks.ie15),
            FAMILY,
            "the 15IE stack must name the same family as the stylesheet");

        const ie15 = dialectBlock(app, "ie15");
        assert.ok(/font:\s*TERMINAL_FONT_STACKS\.ie15/.test(ie15),
            "the ie15 dialect must carry the 15IE font stack");
        const vt52 = dialectBlock(app, "vt52");
        assert.ok(/font:\s*TERMINAL_FONT_STACKS\.vt52/.test(vt52),
            "the vt52 dialect must keep the authentic VT52 font stack");
        assert.ok(!/TERMINAL_FONT_STACKS\.(?:ie15|vt100)/.test(vt52),
            "the vt52 dialect must not be retargeted to another terminal's face");
        const vt100 = dialectBlock(app, "vt100");
        assert.ok(/font:\s*TERMINAL_FONT_STACKS\.vt100/.test(vt100),
            "the vt100 dialect must carry the VT100 font stack");
        assert.ok(!/TERMINAL_FONT_STACKS\.ie15/.test(vt100),
            "the vt100 dialect must not be retargeted to the 15IE face");
    }

    // --- 5. initVT52Page uses the dialect's stack, loader waits on it -----
    {
        assert.ok(/fontFamily:\s*fontStack,/.test(app),
            "initVT52Page() must pass the dialect's stack as fontFamily");
        assert.ok(/t\.setFont\(fontStack\);/.test(app),
            "initVT52Page() must re-measure the CRT with the dialect's stack");
        assert.ok(/loadTerminalFont\(fontStackFamily\(fontStack\)\)/.test(app),
            "the webfont wait must take the family the dialect's stack names");

        const loader = functionSource(app, "loadTerminalFont");
        assert.ok(/document\.fonts\.load\('20px "' \+ family \+ '"'\)/.test(loader),
            "loadTerminalFont() must wait for the family it is given, not a " +
            "hard-coded name");
        assert.ok(app.indexOf("loadVT52Font") === -1,
            "loadVT52Font() must be gone: one loader serves every dialect");

        // The family extraction is a pure helper: exercise the production code.
        const fn = vm.runInNewContext(functionSource(app, "fontStackFamily") +
            "; fontStackFamily;");
        assert.strictEqual(fn("'" + FAMILY + "', 'DEC VT52', monospace"), FAMILY,
            "fontStackFamily() must return the 15IE family from the 15IE stack");
        assert.strictEqual(fn("'DEC VT52', monospace"), "DEC VT52",
            "fontStackFamily() must keep returning 'DEC VT52' for the DECscope");
    }

    // --- 6. no IE15-only letter-spacing / font override in text mode ------
    {
        // The 15IE face carries a correct monospaced advance for every glyph
        // the terminal prints (Cyrillic and U+2588 included), so the old
        // IE15-specific letter-spacing pad and forced font-family are gone:
        // ie15, vt52 and vt100 all go through the same text-mode path.
        assert.strictEqual(app.indexOf("applyVT52TextFontMetrics"), -1,
            "applyVT52TextFontMetrics() must be gone — the IE15 text-mode " +
            "letter-spacing/fontFamily workaround was removed");
        assert.ok(!/style\.letterSpacing/.test(app),
            "src/pdp11-app.js must not set an inline letter-spacing pad anywhere");
    }

    console.log("ie15-font: all checks passed");
}

try {
    run();
} catch (err) {
    console.error("ie15-font: FAILED");
    console.error(err && err.message ? err.message : err);
    process.exit(1);
}
