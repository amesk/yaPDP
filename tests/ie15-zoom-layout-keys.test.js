#!/usr/bin/env node
/**
 * 15IE-00-013 zoom layout pair — structure and click tests.
 *
 * Zoom hides the whole cabinet (.vt52-backdrop), so the artwork's RUS/LAT
 * keys become unreachable. The dialect builds a floating pair INSIDE
 * .vt52-rig but OUTSIDE the backdrop; the stylesheet shows it only for the
 * zoomed 15IE and lights the active key from data-kbd, the same attribute the
 * cabinet lamps use.
 *
 * Loads the real src/terminal-core.js, src/vt52.js and src/dialect/ie15.js in
 * a VM with a fake document and rig, then drives the delegated click handler.
 *
 * Run with:  node tests/ie15-zoom-layout-keys.test.js
 *
 * Exit code 0 = all tests passed, non-zero = failure.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const CORE_PATH = path.join(__dirname, "..", "src", "terminal-core.js");
const VT52_PATH = path.join(__dirname, "..", "src", "vt52.js");
const IE15_PATH = path.join(__dirname, "..", "src", "dialect", "ie15.js");
const CSS_PATH = path.join(__dirname, "..", "css", "pdp11.css");

/** The declarations of a top-level rule whose selector starts its own line. */
function ruleBody(css, selector) {
  let idx = -1;
  for (let at = css.indexOf(selector + " {"); at !== -1; at = css.indexOf(selector + " {", at + 1)) {
    const lineStart = css.lastIndexOf("\n", at) + 1;
    if (css.slice(lineStart, at).trim() === "") idx = at;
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

/** A fake document: createElement returns a plain element stub. */
function makeDocument(created) {
  return {
    createElement(tag) {
      const el = {
        tagName: String(tag).toUpperCase(),
        className: "",
        attributes: {},
        innerHTML: "",
        setAttribute(name, value) { el.attributes[name] = String(value); },
        appendChild() {},
      };
      created.push(el);
      return el;
    },
  };
}

/** A rig that carries the delegated listener and accepts the zoom pair. */
function makeRig() {
  const handlers = {};
  const attributes = {};
  const rig = {
    handlers,
    attributes,
    zoom: null,
    clickInstalls: 0,
    addEventListener(type, fn) {
      if (type === "click") rig.clickInstalls++;
      handlers[type] = fn;
    },
    setAttribute(name, value) { attributes[name] = String(value); },
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(attributes, name)
        ? attributes[name]
        : null;
    },
    querySelector(selector) {
      return selector === ".vt52-zoom-keys" ? rig.zoom : null;
    },
    querySelectorAll() { return []; },
    appendChild(child) {
      if (child && child.className === "vt52-zoom-keys") rig.zoom = child;
    },
  };
  return rig;
}

function makeElement(extra) {
  return Object.assign({
    tabIndex: 0,
    addEventListener() {},
    getContext() {
      return {
        measureText() {
          return { width: 10, actualBoundingBoxAscent: 0, actualBoundingBoxDescent: 0 };
        },
        setTransform() {},
      };
    },
  }, extra || {});
}

function makeCanvas(rig) {
  return makeElement({
    closest(selector) { return selector === ".vt52-rig" ? rig : null; },
  });
}

/** Fire a click that lands on one of the floating buttons. */
function clickZoom(rig, which) {
  assert.ok(rig.handlers.click, "the rig must carry a delegated click handler");
  const button = {
    getAttribute(name) { return name === "data-ie15-shift" ? which : null; },
  };
  const flags = { prevented: false, stopped: false };
  rig.handlers.click({
    target: {
      closest(selector) { return selector === "[data-ie15-shift]" ? button : null; },
    },
    preventDefault() { flags.prevented = true; },
    stopPropagation() { flags.stopped = true; },
  });
  return flags;
}

function run() {
  // ---- the stylesheet: hidden by default, shown in zoom, lit by data-kbd --
  const css = fs.readFileSync(CSS_PATH, "utf8");

  const hidden = ruleBody(css, ".vt52-zoom-keys").replace(/\s+/g, " ");
  assert.ok(hidden.indexOf("display: none") !== -1,
    "the zoom pair must be hidden outside zoom:\n" + hidden);

  const shown = ruleBody(css, '.vt52-zoomed[data-dialect="ie15"] .vt52-zoom-keys')
    .replace(/\s+/g, " ");
  for (const decl of ["display: flex", "position: absolute"]) {
    assert.ok(shown.indexOf(decl) !== -1,
      'the zoomed 15IE rule must declare "' + decl + '":\n' + shown);
  }
  assert.ok(shown.indexOf("bottom:") !== -1,
    "the zoomed 15IE rule must place the pair on the cabinet's lower band:\n" + shown);

  // The key owns a real line box. .vt52-terminal sets line-height: 0 (the
  // cabinet is one SVG wall) and .vt52-zoom-key inherits the font, so without
  // its own line-height the button collapsed to a 6px strip whose label spilled
  // across the bezel seam — the pair was in the DOM but invisible to the eye.
  const keyRule = ruleBody(css, ".vt52-zoom-key")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\s+/g, " ");
  assert.ok(keyRule.indexOf("line-height:") !== -1,
    "the floating key must declare its own line-height:\n" + keyRule);
  assert.ok(!/line-height:\s*0(?:[^.\d]|$)/.test(keyRule),
    "the floating key must not collapse to a zero-height box:\n" + keyRule);

  // Optical vertical centring: the labels are uppercase Cyrillic, so the
  // line box's descender space under the baseline stays empty and equal top
  // and bottom padding read as top-aligned text. The key tightens its line
  // box and pays that room back as TOP padding, keeping the vertical total
  // (line-height + top + bottom) at the old 1.24em so the button does not grow.
  const keyDecls = {};
  for (const part of keyRule.split(";")) {
    const colon = part.indexOf(":");
    if (colon === -1) continue;
    keyDecls[part.slice(0, colon).trim()] = part.slice(colon + 1).trim();
  }
  const keyLineHeight = parseFloat(keyDecls["line-height"]);
  assert.ok(isFinite(keyLineHeight) && keyLineHeight > 0 && keyLineHeight < 1,
    "the floating key must tighten its line box for optical centring:\n" + keyRule);
  const keyPadParts = String(keyDecls.padding || "").split(/\s+/).filter(Boolean);
  assert.strictEqual(keyPadParts.length, 3,
    "the floating key must give top and bottom padding separately:\n" + keyRule);
  const keyPadTop = parseFloat(keyPadParts[0]);
  const keyPadBottom = parseFloat(keyPadParts[2]);
  assert.ok(isFinite(keyPadTop) && isFinite(keyPadBottom) && keyPadTop > keyPadBottom,
    "the floating key must push the label down with larger top padding:\n" + keyRule);
  const keyVerticalTotal = keyLineHeight + keyPadTop + keyPadBottom;
  assert.ok(Math.abs(keyVerticalTotal - 1.24) < 0.001,
    "optical centring must keep the button height (vertical total 1.24em), got " +
      keyVerticalTotal + ":\n" + keyRule);
  assert.ok(css.indexOf('.vt52-rig[data-kbd="rus"] .vt52-zoom-keys [data-ie15-shift="rus"]') !== -1,
    "the RUS lamp state must light the floating RUS key");
  assert.ok(css.indexOf('.vt52-rig[data-kbd="lat"] .vt52-zoom-keys [data-ie15-shift="lat"]') !== -1,
    "the LAT lamp state must light the floating LAT key");

  // ---- the terminal builds the pair once ---------------------------------
  const created = [];
  const sandbox = { console, window: {}, document: makeDocument(created) };
  // Paused: the constructor then skips its blink interval, which would keep
  // this Node process alive.
  sandbox.window.EmulationControl = { isPaused: () => true };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(CORE_PATH, "utf8"), sandbox);
  vm.runInContext(fs.readFileSync(VT52_PATH, "utf8"), sandbox);
  vm.runInContext(fs.readFileSync(IE15_PATH, "utf8"), sandbox);

  const unit = 15;
  const sent = [];
  const record = (u, bytes) => sent.push({ unit: u, bytes: Array.prototype.slice.call(bytes) });
  const rig = makeRig();
  sandbox.window.ie15Initialize(unit, record, makeElement(), makeCanvas(rig), {});

  assert.ok(rig.zoom, "the floating layout pair must be appended to the rig");
  assert.strictEqual(rig.zoom.className, "vt52-zoom-keys", "with the stylesheet's class");
  assert.strictEqual(rig.zoom.attributes.role, "group", "and an accessible group role");
  assert.ok(rig.zoom.attributes["aria-label"], "and an accessible label");
  assert.ok(/data-ie15-shift="rus"/.test(rig.zoom.innerHTML),
    "the pair must carry the RUS button");
  assert.ok(/data-ie15-shift="lat"/.test(rig.zoom.innerHTML),
    "the pair must carry the LAT button");
  // The labels stay escaped in source, so the rendered text is Cyrillic.
  assert.ok(rig.zoom.innerHTML.indexOf("\u0420\u0423\u0421") !== -1,
    "the RUS button is labelled in Cyrillic");
  assert.ok(rig.zoom.innerHTML.indexOf("\u041B\u0410\u0422") !== -1,
    "the LAT button is labelled in Cyrillic");

  // Re-initialise: no second pair, no second listener.
  const wrap = rig.zoom;
  sandbox.window.ie15Initialize(unit, record, makeElement(), makeCanvas(rig), {});
  assert.strictEqual(rig.zoom, wrap, "the pair is built once (idempotent)");
  assert.strictEqual(rig.clickInstalls, 1, "the delegated handler is installed once");
  assert.deepStrictEqual(sent, [], "initialising still sends nothing to the guest");

  // ---- the floating buttons move the switch ------------------------------
  const term = sandbox.window.ie15Get(unit);
  const toRus = clickZoom(rig, "rus");
  assert.strictEqual(term.kbdCyrillic, true, "the floating RUS button selects RUS");
  assert.strictEqual(rig.attributes["data-kbd"], "rus", "the lamps follow the floating button");
  assert.deepStrictEqual(sent, [{ unit, bytes: [0x0E] }], "and SO is reported to the guest");
  assert.ok(toRus.prevented && toRus.stopped, "the click does not fall through");

  clickZoom(rig, "rus");
  assert.deepStrictEqual(sent, [{ unit, bytes: [0x0E] }],
    "clicking the already-active RUS button sends no second SO");

  clickZoom(rig, "lat");
  assert.strictEqual(term.kbdCyrillic, false, "the floating LAT button selects LAT");
  assert.strictEqual(rig.attributes["data-kbd"], "lat", "the lamps follow back to LAT");
  assert.deepStrictEqual(sent, [
    { unit, bytes: [0x0E] },
    { unit, bytes: [0x0F] },
  ], "and SI is reported to the guest");

  console.log("ie15-zoom-layout-keys: all checks passed");
}

try {
  run();
} catch (err) {
  console.error("ie15-zoom-layout-keys: FAILED");
  console.error(err && err.message ? err.message : err);
  process.exit(1);
}
