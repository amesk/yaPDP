#!/usr/bin/env node
/**
 * 15IE-00-013 RUS / LAT cabinet keys — click contract tests.
 *
 * The front panel's two keys are drawn into the artwork as the rects labelled
 * "RUS" and "LAT" (the inliner publishes those labels as .vt52-layer-RUS /
 * .vt52-layer-LAT). They switch the LOCAL keyboard layout (kbdCyrillic) and
 * tell the computer which layout is selected: RUS sends SO (0x0E), LAT sends
 * SI (0x0F). They do NOT move the tube's DISPLAY register (cyrillic): the
 * alphabet the generator draws is switched only by SO/SI received from the
 * guest, so the screen follows the guest, never the cabinet key.
 *
 * The tests also cover the input side of the switch: while RUS is selected a
 * Cyrillic character coming from the host OS layout is recoded to the KOI-7 N2
 * byte the key at the same QWERTY position would send; LAT leaves the plain
 * ASCII path alone.
 *
 * Loads the real production modules (src/terminal-core.js, src/vt52.js and
 * src/dialect/ie15.js) in an isolated VM context, exactly like
 * tests/ie15.test.js, then drives the delegated click handler parked on a
 * fake rig.
 *
 * Run with:  node tests/ie15-rus-lat-regions.test.js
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
const SVG_PATH = path.join(__dirname, "..", "assets", "15ie-00-013.svg");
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

/** A stand-in for the rig: remembers listeners and attributes, has no inputs. */
function makeRig() {
  const handlers = {};
  const state = { clickInstalls: 0 };
  const attributes = {};
  const rig = {
    handlers,
    state,
    attributes,
    zoom: null,
    addEventListener(type, fn) {
      if (type === "click") state.clickInstalls++;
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

/** A stand-in for the document: createElement returns a plain element stub. */
function makeDocument() {
  return {
    createElement(tag) {
      return {
        tagName: String(tag).toUpperCase(),
        className: "",
        attributes: {},
        innerHTML: "",
        setAttribute(name, value) { this.attributes[name] = String(value); },
        appendChild() {},
      };
    },
  };
}

/**
 * A DOM-element stand-in good enough for the Terminal constructor: it needs a
 * tabIndex, addEventListener and (for the canvas) a 2D context to measure the
 * cell. The context only has to accept property writes and measureText().
 */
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

/** A stand-in for the CRT canvas: closest('.vt52-rig') -> the fake rig. */
function makeCanvas(rig) {
  return makeElement({
    closest(selector) { return selector === ".vt52-rig" ? rig : null; },
  });
}

/** A click target that reports itself as one of the two artwork layers. */
function makeTarget(key) {
  return {
    closest(selector) {
      if (selector === ".vt52-layer-RUS") return key === "RUS" ? {} : null;
      if (selector === ".vt52-layer-LAT") return key === "LAT" ? {} : null;
      return null;
    },
  };
}

/** Fire a click that lands on one of the floating zoom buttons. */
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

/** Fire one click through the rig's delegated handler. */
function click(rig, key) {
  assert.ok(rig.handlers.click, "the rig must carry a delegated click handler");
  const flags = { prevented: false, stopped: false };
  rig.handlers.click({
    target: makeTarget(key),
    preventDefault() { flags.prevented = true; },
    stopPropagation() { flags.stopped = true; },
  });
  return flags;
}

function run() {
  // ---- the artwork keeps the two key rects -------------------------------
  const svg = fs.readFileSync(SVG_PATH, "utf8");
  for (const label of ["RUS", "LAT"]) {
    assert.ok(new RegExp('<rect[^>]*inkscape:label="' + label + '"[^>]*/>').test(svg),
      'the artwork must keep the rect labelled "' + label + '"');
  }
  // The two layout indicators are paths, not rects: the inliner publishes
  // their labels as .vt52-layer-RUS_LAMP / .vt52-layer-LAT_LAMP.
  for (const label of ["RUS_LAMP", "LAT_LAMP"]) {
    assert.ok(new RegExp('<path[^>]*inkscape:label="' + label + '"[^>]*/>').test(svg),
      'the artwork must keep the lamp labelled "' + label + '"');
  }

  // ---- the stylesheet keeps them invisible but hit-testable --------------
  // The authoring markers are INLINE on the rects, so the interaction
  // properties have to win with !important; a later edit that drops one of
  // them would silently make a key invisible, untouchable or shown as a red
  // tracing box again.
  const css = fs.readFileSync(CSS_PATH, "utf8");
  const base = ruleBody(css, '.vt52-rig[data-dialect="ie15"] .vt52-layer-LAT')
    .replace(/\s+/g, " ");
  for (const decl of [
    "display: inline !important",
    "fill: transparent !important",
    "stroke: transparent !important",
    "pointer-events: all",
    "cursor: pointer",
  ]) {
    assert.ok(base.indexOf(decl) !== -1,
      'the 15IE shift-key rule must declare "' + decl + '":\n' + base);
  }
  const hover = ruleBody(css, '.vt52-rig[data-dialect="ie15"] .vt52-layer-LAT:hover');
  assert.ok(/fill:\s*rgba\(/.test(hover),
    "the hovered key must get a visible highlight fill:\n" + hover);

  // ---- the stylesheet lights exactly one lamp per keyboard state ----------
  for (const pair of [
    { state: "rus", lit: "RUS_LAMP", dark: "LAT_LAMP" },
    { state: "lat", lit: "LAT_LAMP", dark: "RUS_LAMP" },
  ]) {
    const prefix = '.vt52-rig[data-dialect="ie15"][data-kbd="' + pair.state + '"] ';
    const lit = ruleBody(css, prefix + ".vt52-layer-" + pair.lit).replace(/\s+/g, " ");
    const dark = ruleBody(css, prefix + ".vt52-layer-" + pair.dark).replace(/\s+/g, " ");
    assert.ok(lit.indexOf("display: inline !important") !== -1,
      'data-kbd="' + pair.state + '" must show ' + pair.lit + ":\n" + lit);
    assert.ok(dark.indexOf("display: none !important") !== -1,
      'data-kbd="' + pair.state + '" must hide ' + pair.dark + ":\n" + dark);
  }

  // ---- the click contract ------------------------------------------------
  const sandbox = { console, window: {}, document: makeDocument() };
  // Paused: the constructor then skips its 500 ms blink interval, which would
  // otherwise keep this Node process alive.
  sandbox.window.EmulationControl = { isPaused: () => true };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(CORE_PATH, "utf8"), sandbox);
  vm.runInContext(fs.readFileSync(VT52_PATH, "utf8"), sandbox);
  vm.runInContext(fs.readFileSync(IE15_PATH, "utf8"), sandbox);

  const unit = 15;
  const sent = [];
  // Copy the bytes through the HOST Array prototype: the arrays are built in
  // the vm realm, and deepStrictEqual compares prototypes.
  const record = (u, bytes) => sent.push({ unit: u, bytes: Array.prototype.slice.call(bytes) });
  const rig = makeRig();
  sandbox.window.ie15Initialize(
    unit,
    record,
    makeElement(),
    makeCanvas(rig),
    {}
  );

  const term = sandbox.window.ie15Get(unit);
  assert.strictEqual(term.kbdCyrillic, false,
    "the local keyboard starts on LAT");
  assert.strictEqual(rig.attributes["data-kbd"], "lat",
    "the rig starts on the LAT lamp state (RUS_LAMP hidden, LAT_LAMP lit)");
  assert.deepStrictEqual(sent, [],
    "initialising the terminal must NOT send anything to the PDP-11");
  // The floating zoom pair is built once, together with the lamp wiring.
  assert.ok(rig.zoom, "the floating zoom layout pair must be built on the rig");
  const zoomWrap = rig.zoom;
  assert.strictEqual(term.cyrillic, false, "the tube starts in the LAT register");

  // RUS: local layout plus SO (0x0E) to the computer — nothing else.
  const rus = click(rig, "RUS");
  assert.deepStrictEqual(sent, [{ unit, bytes: [0x0E] }],
    "clicking RUS must send SO (0x0E) to the PDP-11");
  assert.strictEqual(term.kbdCyrillic, true,
    "clicking RUS selects the local Cyrillic keyboard");
  assert.strictEqual(rig.attributes["data-kbd"], "rus",
    "clicking RUS switches the lamp pair to the Russian indicator");
  assert.strictEqual(term.cyrillic, false,
    "clicking RUS must NOT move the tube's display register (the guest owns it)");
  assert.ok(rus.prevented && rus.stopped,
    "the key click must not fall through to other handlers");

  // Input side while RUS is selected: Cyrillic e.key -> KOI-7 N2 byte.
  // The byte equals the ASCII code of the Latin capital on the same QWERTY
  // position (see KOI7_ROW), so the YTsUKEN layout rides the QWERTY bytes.
  // Cyrillic keys are written as \u escapes: the guard keeps this file ASCII-only.
  assert.strictEqual(term.encodeKeyboardKey("\u044E"), 0x40, "\u044E (yu) is YU at the @ position");
  assert.strictEqual(term.encodeKeyboardKey("\u042E"), 0x40, "\u042E (Yu) folds to the same byte");
  assert.strictEqual(term.encodeKeyboardKey("\u0430"), 0x41, "\u0430 (a) is A");
  assert.strictEqual(term.encodeKeyboardKey("\u044F"), 0x51, "\u044F (ya) is Q");
  assert.strictEqual(term.encodeKeyboardKey("\u0439"), 0x4A, "\u0439 (y) is J");
  assert.strictEqual(term.encodeKeyboardKey("\u0449"), 0x5D, "\u0449 (shch) is ] (SHIFT position)");
  assert.strictEqual(term.encodeKeyboardKey("\u044A"), 0x5F, "\u044A (hard sign) is _ (SHIFT position)");
  assert.strictEqual(term.encodeKeyboardKey("a"), null,
    "a Latin character is left to the host's plain ASCII path");
  assert.strictEqual(term.encodeKeyboardKey("7"), null,
    "a digit is left to the host's plain ASCII path");

  // LAT: back to the plain keyboard and SI (0x0F) to the computer.
  const lat = click(rig, "LAT");
  assert.deepStrictEqual(sent, [{ unit, bytes: [0x0E] }, { unit, bytes: [0x0F] }],
    "clicking LAT must send SI (0x0F) to the PDP-11");
  assert.strictEqual(term.kbdCyrillic, false,
    "clicking LAT selects the local Latin keyboard");
  assert.strictEqual(rig.attributes["data-kbd"], "lat",
    "clicking LAT switches the lamp pair back to the Latin indicator");
  assert.strictEqual(term.cyrillic, false,
    "neither cabinet key moved the display register");
  // The DISPLAY register answers to the guest only: SO/SI received from the
  // guest is the one and only thing that shifts the alphabet on the tube.
  term.putChar(0x0E);
  assert.strictEqual(term.cyrillic, true, "the guest's SO selects RUS");
  assert.strictEqual(term.kbdCyrillic, false,
    "the guest's register does not move the local keyboard switch");
  term.putChar(0x0F);
  assert.strictEqual(term.cyrillic, false, "the guest's SI returns the tube to LAT");
  // Under the auto follow a Cyrillic key is still recoded (the caller selects
  // RUS itself); with the follow off the old manual contract returns null.
  assert.strictEqual(term.encodeKeyboardKey("\u044E"), 0x40,
    "auto follow on: a Cyrillic key is recoded even in LAT");
  term.autoRusLat = false;
  assert.strictEqual(term.encodeKeyboardKey("\u044E"), null,
    "auto follow off: in LAT a Cyrillic key is not recoded");
  term.autoRusLat = true;
  assert.ok(lat.prevented && lat.stopped,
    "the key click must not fall through to other handlers");

  // A click elsewhere on the cabinet is not a shift key.
  rig.handlers.click({
    target: { closest() { return null; } },
    preventDefault() {},
    stopPropagation() {},
  });
  assert.strictEqual(term.kbdCyrillic, false, "a click that misses both keys changes nothing");
  assert.deepStrictEqual(term.encodeLocalKeys("5"), null,
    "a non-letter is left to the host's path under the auto follow");
  assert.deepStrictEqual(sent, [{ unit, bytes: [0x0E] }, { unit, bytes: [0x0F] }],
    "a click that misses both keys sends nothing");

  // A repeated click on the already-active key reports nothing: the switch
  // move and the SO/SI report are one operation (setKeyboardLayout).
  click(rig, "LAT");
  assert.deepStrictEqual(sent, [{ unit, bytes: [0x0E] }, { unit, bytes: [0x0F] }],
    "clicking the active LAT key must not send a second SI");

  // The floating zoom pair drives the same switch and reports the same bytes.
  const zoomRus = clickZoom(rig, "rus");
  assert.strictEqual(term.kbdCyrillic, true,
    "the floating RUS button selects the local Cyrillic keyboard");
  assert.strictEqual(rig.attributes["data-kbd"], "rus",
    "the floating RUS button moves the lamp pair");
  assert.deepStrictEqual(sent, [
    { unit, bytes: [0x0E] },
    { unit, bytes: [0x0F] },
    { unit, bytes: [0x0E] },
  ], "the floating RUS button reports SO once");
  assert.ok(zoomRus.prevented && zoomRus.stopped,
    "the floating key click must not fall through to other handlers");
  clickZoom(rig, "rus");
  assert.strictEqual(sent.length, 3,
    "repeating the active floating key sends no second SO");
  clickZoom(rig, "lat");
  assert.strictEqual(term.kbdCyrillic, false, "the floating LAT button selects LAT");
  assert.deepStrictEqual(sent, [
    { unit, bytes: [0x0E] },
    { unit, bytes: [0x0F] },
    { unit, bytes: [0x0E] },
    { unit, bytes: [0x0F] },
  ], "the floating LAT button reports SI once");

  // Re-initialising the terminal on the same rig must not install a second
  // listener, and the one listener must act on the CURRENT instance.
  const sentBeforeReinit = sent.length;
  sandbox.window.ie15Initialize(
    unit,
    record,
    makeElement(),
    makeCanvas(rig),
    {}
  );
  const again = sandbox.window.ie15Get(unit);
  assert.notStrictEqual(again, term, "re-initialise builds a fresh terminal");
  assert.strictEqual(rig.state.clickInstalls, 1,
    "the delegated handler must be installed once per rig (idempotent)");
  assert.strictEqual(rig.zoom, zoomWrap,
    "the floating zoom pair is built once per rig (idempotent)");
  assert.strictEqual(rig.attributes["data-kbd"], "lat",
    "a re-initialise re-syncs the lamp pair to the fresh terminal's LAT");
  assert.strictEqual(sent.length, sentBeforeReinit,
    "re-initialising the terminal must NOT send anything to the PDP-11");
  click(rig, "RUS");
  assert.strictEqual(again.kbdCyrillic, true,
    "the installed handler toggles the CURRENT terminal after a re-initialise");
  assert.strictEqual(rig.attributes["data-kbd"], "rus",
    "the surviving handler also moves the lamp pair after a re-initialise");
  assert.strictEqual(again.unit, unit, "ie15Initialize must still register the terminal");
  assert.strictEqual(sent.length, sentBeforeReinit + 1,
    "only the RUS click after the re-initialise sends a byte");
  assert.deepStrictEqual(sent[sent.length - 1], { unit, bytes: [0x0E] },
    "the surviving handler reports SO for the CURRENT terminal");

  console.log("ie15-rus-lat-regions: all checks passed");
}

try {
  run();
} catch (err) {
  console.error("ie15-rus-lat-regions: FAILED");
  console.error(err && err.message ? err.message : err);
  process.exit(1);
}
