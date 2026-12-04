#!/usr/bin/env node
/**
 * 15IE-00-013 automatic RUS/LAT layout — unit tests.
 *
 * The 15IE has a LOCAL RUS/LAT switch separate from the screen register.
 * Under the auto follow, the class of the typed character moves that switch:
 * a Cyrillic letter selects RUS and sends its KOI-7 N2 byte, a Latin letter
 * selects LAT and sends ASCII. The SO/SI report is emitted only when the
 * switch actually moves, and it travels in the same byte array as the letter.
 * Digits and punctuation never move the switch; Cyrillic outside KOI-7 N2 is
 * swallowed instead of being masked into a Latin letter.
 *
 * Loads the real production modules (src/terminal-core.js, src/vt52.js and
 * src/dialect/ie15.js) in an isolated VM context, exactly like
 * tests/ie15.test.js, with a fake rig for the lamp attribute.
 *
 * Run with:  node tests/ie15-auto-layout.test.js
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

const SO = 0x0E; // Shift Out — RUS register on the 15IE
const SI = 0x0F; // Shift In  — LAT register on the 15IE

/** A stand-in for the rig: remembers listeners and attributes, has no inputs. */
function makeRig() {
  const handlers = {};
  const attributes = {};
  return {
    handlers,
    attributes,
    addEventListener(type, fn) { handlers[type] = fn; },
    setAttribute(name, value) { attributes[name] = String(value); },
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(attributes, name)
        ? attributes[name]
        : null;
    },
    querySelector() { return null; },
    querySelectorAll() { return []; },
  };
}

/** A DOM-element stand-in good enough for the Terminal constructor. */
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

/** Copy a vm-realm array through the HOST prototype for deepStrictEqual. */
function host(arr) {
  return Array.prototype.slice.call(arr);
}

function load() {
  const sandbox = { console, window: {} };
  // Paused: the constructor then skips its blink interval, which would keep
  // this Node process alive.
  sandbox.window.EmulationControl = { isPaused: () => true };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(CORE_PATH, "utf8"), sandbox);
  vm.runInContext(fs.readFileSync(VT52_PATH, "utf8"), sandbox);
  vm.runInContext(fs.readFileSync(IE15_PATH, "utf8"), sandbox);
  return sandbox;
}

function run() {
  const sandbox = load();
  const IE15 = sandbox.window.yapdpDialects.IE15;

  // ---- classifyLayout ----------------------------------------------------
  assert.strictEqual(IE15.classifyLayout("\u0444"), "rus", "lowercase ef is KOI-7 N2");
  assert.strictEqual(IE15.classifyLayout("\u0424"), "rus", "uppercase Ef folds to the same class");
  assert.strictEqual(IE15.classifyLayout("\u044E"), "rus", "yu is KOI-7 N2");
  assert.strictEqual(IE15.classifyLayout("a"), "lat", "lowercase Latin");
  assert.strictEqual(IE15.classifyLayout("A"), "lat", "uppercase Latin");
  for (const ch of ["5", " ", "@", "[", "_", "{", "\\", "]", "^", "~"]) {
    assert.strictEqual(IE15.classifyLayout(ch), "other",
      "punctuation/digit must stay in the plain ASCII path: " + ch);
  }
  assert.strictEqual(IE15.classifyLayout("\u0451"), "unmapped-cyrillic",
    "yo has no KOI-7 N2 code");
  assert.strictEqual(IE15.classifyLayout("\u0404"), "unmapped-cyrillic",
    "Ukrainian IE is outside KOI-7 N2");
  for (const key of ["Enter", "Backspace", "", undefined, null, "ab"]) {
    assert.strictEqual(IE15.classifyLayout(key), null,
      "non-single-character input is not a layout decision: " + key);
  }

  // ---- the live terminal -------------------------------------------------
  const unit = 15;
  const sent = [];
  const record = (u, bytes) => sent.push({ unit: u, bytes: Array.prototype.slice.call(bytes) });
  const rig = makeRig();
  sandbox.window.ie15Initialize(unit, record, makeElement(), makeCanvas(rig), {});
  const term = sandbox.window.ie15Get(unit);

  assert.strictEqual(term.autoRusLat, true, "the auto follow is on by default");
  assert.strictEqual(term.kbdCyrillic, false, "the local switch starts on LAT");
  assert.strictEqual(rig.attributes["data-kbd"], "lat", "and the lamps start on LAT");
  assert.deepStrictEqual(sent, [], "initialising sends nothing to the guest");

  // Cyrillic from LAT: SO prefix + KOI-7 byte in ONE array.
  assert.deepStrictEqual(host(term.encodeLocalKeys("\u0444")), [SO, 0x46],
    "\u0444 from LAT selects RUS (SO) and sends its KOI-7 byte");
  assert.strictEqual(term.kbdCyrillic, true, "the local switch moved to RUS");
  assert.strictEqual(rig.attributes["data-kbd"], "rus", "the lamps follow the switch");
  assert.strictEqual(term.cyrillic, false,
    "the SCREEN register is the guest's alone and must not move");
  assert.deepStrictEqual(sent, [], "encodeLocalKeys only builds bytes; the host sends them");

  // A second Cyrillic letter: no SO, the switch is already there.
  assert.deepStrictEqual(host(term.encodeLocalKeys("\u043E")), [0x4F],
    "a repeated Cyrillic letter carries no second SO");

  // Latin after Cyrillic: SI prefix + ASCII.
  assert.deepStrictEqual(host(term.encodeLocalKeys("a")), [SI, 0x61],
    "Latin after Cyrillic selects LAT (SI) and sends ASCII");
  assert.strictEqual(rig.attributes["data-kbd"], "lat", "the lamps return to LAT");

  // Non-letters never move the switch: the plain ASCII path handles them.
  assert.strictEqual(term.encodeLocalKeys("5"), null,
    "a digit is left to the host's ASCII path");
  assert.strictEqual(term.encodeLocalKeys("["), null,
    "a bracket is left to the host's ASCII path (RUS prints a letter)");
  assert.strictEqual(rig.attributes["data-kbd"], "lat", "digits/punctuation keep the switch");

  // Manual RUS + a non-letter: the switch stays for the next ambiguous code.
  assert.strictEqual(term.setKeyboardLayout(true), SO, "a manual RUS move reports SO");
  assert.strictEqual(term.encodeLocalKeys("["), null,
    "a bracket does not move the manually selected RUS switch");
  assert.strictEqual(term.kbdCyrillic, true, "RUS survives a non-letter");
  assert.strictEqual(rig.attributes["data-kbd"], "rus", "the lamp stays on RUS");

  // Cyrillic outside KOI-7 N2: swallowed, never masked into a Latin letter.
  assert.deepStrictEqual(host(term.encodeLocalKeys("\u0451")), [],
    "\u0451 has no KOI-7 N2 code and is swallowed");
  assert.strictEqual(term.kbdCyrillic, true,
    "an unmapped Cyrillic letter does not move the switch");

  // ---- manual switch contract -------------------------------------------
  assert.strictEqual(term.setKeyboardLayout(true), null,
    "a repeated RUS move reports nothing (no second SO)");
  assert.strictEqual(term.setKeyboardLayout(false), SI, "moving to LAT reports SI");
  assert.strictEqual(term.setKeyboardLayout(false), null, "repeating LAT reports nothing");
  assert.strictEqual(term.setKeyboardLayout(true), SO, "moving back to RUS reports SO");

  // ---- the auto follow can be turned off --------------------------------
  term.autoRusLat = false;
  assert.deepStrictEqual(host(term.encodeLocalKeys("\u0444")), [0x46],
    "auto off, RUS: one KOI-7 byte with no SO prefix");
  assert.strictEqual(term.setKeyboardLayout(false), SI, "switch back to LAT");
  assert.strictEqual(term.encodeLocalKeys("\u0444"), null,
    "auto off, LAT: Cyrillic is left to the caller (old manual behaviour)");
  assert.strictEqual(term.encodeKeyboardKey("\u0444"), null,
    "auto off, LAT: the single-byte encoder also declines");
  assert.strictEqual(term.setKeyboardLayout(true), SO, "RUS again");
  assert.strictEqual(term.encodeKeyboardKey("\u0444"), 0x46,
    "auto off, RUS: the single-byte encoder recodes Cyrillic");
  term.autoRusLat = true;

  // ---- headless: no rig, no throw, no lamp attribute ---------------------
  const headlessUnit = 16;
  sandbox.window.ie15Initialize(headlessUnit, record, makeElement(), null, {});
  const headless = sandbox.window.ie15Get(headlessUnit);
  assert.strictEqual(headless.rigEl, null, "a headless bench has no rig");
  assert.deepStrictEqual(host(headless.encodeLocalKeys("\u0444")), [SO, 0x46],
    "the encoder still works without a cabinet");
  assert.strictEqual(headless.setKeyboardLayout(false), SI,
    "moving the switch without a rig does not throw");
  assert.deepStrictEqual(sent, [], "nothing is sent during these checks");

  console.log("ie15-auto-layout: all checks passed");
}

try {
  run();
} catch (err) {
  console.error("ie15-auto-layout: FAILED");
  console.error(err && err.message ? err.message : err);
  process.exit(1);
}
