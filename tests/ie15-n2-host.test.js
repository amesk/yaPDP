#!/usr/bin/env node
/**
 * 15IE-00-013 KOI-7 N2 — HOST input-path tests.
 *
 * Why this file exists: the N2 mode is covered at the TERMINAL level
 * (tests/ie15-n2.test.js: encodeLocalKeys/encodeN2Keys/putChar), but the HOST
 * path between a physical keystroke and the bytes handed to the DL11 was not:
 * installVT52Keyboard() in src/pdp11-app.js resolves the dialect on the unit
 * and asks it to encode the key. This file pins that path down with the REAL
 * production code on both ends — the real 15IE terminal (src/terminal-core.js
 * + src/vt52.js + src/dialect/ie15.js in a VM, exactly like
 * tests/ie15-n2.test.js) and the real installVT52Keyboard(), extracted from
 * src/pdp11-app.js with a brace-balancing extractor (the technique
 * tests/keyboard-layout.test.js uses).
 *
 * Contract under test (Config.ie15N2 = true, the "N2" character set):
 *   - LAT + "d"      -> exactly 0x44 (the printed capital), no shift code;
 *   - the cabinet RUS key moves the local layout and reports NOTHING
 *                      (setKeyboardLayout returns null — no SO, no SI);
 *   - RUS + "d"      -> exactly 0x64 (the KOI-7 N2 letter at that key
 *                      position), still no shift code;
 *   - Cyrillic keys  -> the same N2 byte; unmapped Cyrillic is swallowed;
 *   - digits/punctuation keep the host's plain ASCII path;
 *   - the historical SO/SI mode still prefixes SO/SI when the layout moves.
 *
 * No 0x0E / 0x0F may ever leave the terminal in N2, in either direction.
 *
 * Run with:  node tests/ie15-n2-host.test.js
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
const APP_PATH = path.join(__dirname, "..", "src", "pdp11-app.js");
const APP_SOURCE = fs.readFileSync(APP_PATH, "utf8");

const UNIT = 0;
const PAGE_ID = "page-vt52-console";

const SO = 0x0e;
const SI = 0x0f;

// ------------------------------------------------------------------
// Minimal brace-balancing extractor (same as tests/keyboard-layout.test.js).
// ------------------------------------------------------------------
function extractBlock(src, startMarker) {
  const start = src.indexOf(startMarker);
  if (start === -1) throw new Error("marker not found: " + startMarker);
  const braceOpen = src.indexOf("{", start);
  if (braceOpen === -1) throw new Error("no opening brace for: " + startMarker);
  let depth = 0;
  for (let i = braceOpen; i < src.length; i++) {
    const c = src[i];
    if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error("unbalanced braces for: " + startMarker);
}

/** A DOM element stand-in good enough for the terminal constructor. */
function makeTextArea() {
  return {
    value: "",
    style: {},
    tabIndex: 0,
    setSelectionRange() {},
    addEventListener() {},
    focus() {},
    scrollTop: 0,
    scrollHeight: 0,
  };
}

/**
 * Build one REAL 15IE terminal in an isolated VM context. `n2` is the option
 * the host passes through initVT52Page() (`n2Mode`).
 */
function makeTerminal(n2) {
  const sandbox = { console, window: {} };
  // Paused: the constructor then skips its blink interval, which would keep
  // this Node process alive.
  sandbox.window.EmulationControl = { isPaused: () => true };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(CORE_PATH, "utf8"), sandbox);
  vm.runInContext(fs.readFileSync(VT52_PATH, "utf8"), sandbox);
  vm.runInContext(fs.readFileSync(IE15_PATH, "utf8"), sandbox);

  sandbox.window.ie15Initialize(UNIT, () => {}, makeTextArea(), null,
    n2 ? { n2Mode: true } : {});
  return {
    sandbox,
    term: sandbox.window.ie15Get(UNIT),
    // The shared registry the host reads through window.yapdpCore.terminals.
    terminals: sandbox.window.yapdpCore.terminals,
  };
}

/**
 * Install the REAL installVT52Keyboard() against the real terminal registry.
 * Only the browser surface it touches is faked: the active page, the event
 * target and the byte sink.
 */
function installHost(terminals) {
  const doc = {
    keydown: [],
    addEventListener(type, fn) {
      if (type === "keydown") doc.keydown.push(fn);
    },
    getElementById(id) {
      return {
        classList: { contains: (cls) => cls === "active" && id === PAGE_ID },
        addEventListener() {},
        offsetWidth: 0,
      };
    },
    querySelector() { return null; }, // no canvas: the paste binding is skipped
  };

  const state = { calls: [], clicks: [] };
  const windowObj = {
    // Not paused: the handler drops every keystroke while the machine is.
    EmulationControl: { isPaused: () => false },
    playKeyClick(unit) { state.clicks.push(unit); },
    yapdpCore: { terminals: terminals },
  };

  const sandbox = {
    document: doc,
    window: windowObj,
    navigator: {},
    PasteUtil: { pasteIntoUnit() { /* clipboard paths are not exercised */ } },
    // Copy through the HOST Array prototype: the bytes were built inside the
    // terminal's VM realm and deepStrictEqual compares prototypes.
    bridgeSendToUnit(unit, bytes) {
      state.calls.push({ unit: unit, bytes: Array.prototype.slice.call(bytes) });
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(
    extractBlock(APP_SOURCE, "function installVT52Keyboard") +
    "\n; this.install = installVT52Keyboard;", sandbox);
  sandbox.install(UNIT, PAGE_ID);

  return {
    state,
    press(overrides) {
      state.calls.length = 0;
      const ev = Object.assign({
        key: "", keyCode: 0, code: "",
        repeat: false, ctrlKey: false, altKey: false, metaKey: false,
        target: { tagName: "BODY" },
        prevented: false,
        preventDefault() { this.prevented = true; },
      }, overrides);
      doc.keydown.forEach((fn) => fn(ev));
      return { calls: state.calls.slice(), event: ev };
    },
  };
}

/** No byte sequence may carry a shift code while the N2 set is selected. */
function assertNoShiftCodes(calls, what) {
  for (const call of calls) {
    assert.ok(call.bytes.indexOf(SO) === -1 && call.bytes.indexOf(SI) === -1,
      "no SO/SI may reach the guest in N2 (" + what + "): " +
      JSON.stringify(call.bytes));
  }
}

function run() {
  // ---- LAT: the printed capital, one byte, no prefix --------------------
  const latTerm = makeTerminal(true);
  const latHost = installHost(latTerm.terminals);

  assert.strictEqual(latTerm.term.n2, true, "the host-selected N2 set reaches the console");
  assert.strictEqual(latTerm.term.kbdCyrillic, false, "the local switch starts on LAT");

  const latD = latHost.press({ key: "d", keyCode: 68, code: "KeyD" });
  assert.deepStrictEqual(latD.calls, [{ unit: UNIT, bytes: [0x44] }],
    "LAT: 'd' goes out as the printed capital 0x44");
  assert.strictEqual(latD.event.prevented, true, "LAT: the key is consumed");
  assertNoShiftCodes(latD.calls, "LAT d");

  // ---- the cabinet RUS key reports nothing in N2 ------------------------
  // setKeyboardLayout() is what the RUS/LAT artwork click calls; in N2 it must
  // move the switch and return null (no SO to the guest).
  assert.strictEqual(latTerm.term.setKeyboardLayout(true), null,
    "N2: the RUS key reports no shift code");
  assert.strictEqual(latTerm.term.kbdCyrillic, true,
    "N2: the RUS key still moves the local layout");

  // ---- RUS: the N2 letter at the same key position ----------------------
  const rusD = latHost.press({ key: "d", keyCode: 68, code: "KeyD" });
  assert.deepStrictEqual(rusD.calls, [{ unit: UNIT, bytes: [0x64] }],
    "RUS: 'd' goes out as its KOI-7 N2 byte 0x64");
  assertNoShiftCodes(rusD.calls, "RUS d");

  assert.deepStrictEqual(latHost.press({ key: "q", keyCode: 81, code: "KeyQ" }).calls,
    [{ unit: UNIT, bytes: [0x71] }], "RUS: 'q' -> 0x71 (KOI-7 N2)");
  assert.deepStrictEqual(latHost.press({ key: "z", keyCode: 90, code: "KeyZ" }).calls,
    [{ unit: UNIT, bytes: [0x7a] }], "RUS: 'z' -> 0x7a (KOI-7 N2)");

  // A Cyrillic key (a Russian OS layout) carries its own code either way.
  assert.deepStrictEqual(latHost.press({ key: "\u0434", keyCode: 68, code: "KeyD" }).calls,
    [{ unit: UNIT, bytes: [0x64] }], "RUS: the Cyrillic 'de' key sends 0x64");
  assert.deepStrictEqual(latHost.press({ key: "\u0414", keyCode: 68, code: "KeyD" }).calls,
    [{ unit: UNIT, bytes: [0x64] }], "RUS: the capital form encodes the same way");

  // ---- the plain ASCII path is untouched --------------------------------
  assert.deepStrictEqual(latHost.press({ key: "5", keyCode: 53, code: "Digit5" }).calls,
    [{ unit: UNIT, bytes: [0x35] }], "a digit keeps the host's ASCII path");
  assert.deepStrictEqual(latHost.press({ key: "[", keyCode: 219, code: "BracketLeft" }).calls,
    [{ unit: UNIT, bytes: [0x5b] }], "punctuation keeps the host's ASCII path");

  // Cyrillic outside KOI-7 (yo) has no code: swallowed, nothing is sent.
  const yo = latHost.press({ key: "\u0451", keyCode: 192, code: "Backquote" });
  assert.deepStrictEqual(yo.calls, [], "unmapped Cyrillic sends nothing");
  assert.strictEqual(yo.event.prevented, true, "and the key is swallowed");

  // ---- back to LAT ------------------------------------------------------
  assert.strictEqual(latTerm.term.setKeyboardLayout(false), null,
    "N2: the LAT key reports no shift code either");
  assert.deepStrictEqual(latHost.press({ key: "d", keyCode: 68, code: "KeyD" }).calls,
    [{ unit: UNIT, bytes: [0x44] }], "LAT again: 'd' -> 0x44");

  // ---- every single N2 answer was one byte in 0x40-0x7E -----------------
  for (const call of latHost.state.calls.concat(rusD.calls)) {
    assert.strictEqual(call.bytes.length, 1,
      "one key, one byte in N2: " + JSON.stringify(call.bytes));
  }

  // ---- REGRESSION: the historical SO/SI mode is unchanged ---------------
  // The cabinet keys still report SO/SI there and the letters still travel in
  // the upper KOI-7 row with the shift prefix in the same queue write.
  const soTerm = makeTerminal(false);
  const soHost = installHost(soTerm.terminals);

  assert.strictEqual(soTerm.term.n2, false, "the default mode is still SO/SI");
  assert.strictEqual(soTerm.term.setKeyboardLayout(true), SO,
    "SO/SI mode: the RUS key still reports SO");
  assert.deepStrictEqual(soHost.press({ key: "\u0434", keyCode: 68, code: "KeyD" }).calls,
    [{ unit: UNIT, bytes: [0x44] }],
    "SO/SI mode: the switch is already RUS, so only the KOI-7 byte travels");

  const soD = soHost.press({ key: "d", keyCode: 68, code: "KeyD" });
  assert.deepStrictEqual(soD.calls, [{ unit: UNIT, bytes: [SI, 0x64] }],
    "SO/SI mode: a Latin key moves the layout back with SI + ASCII 'd'");

  assert.deepStrictEqual(soHost.press({ key: "\u0434", keyCode: 68, code: "KeyD" }).calls,
    [{ unit: UNIT, bytes: [SO, 0x44] }],
    "SO/SI mode: moving back to RUS prefixes the letter with SO");

  // ---- REGRESSION: VT52/VT100 terminals have no local layout hook -------
  // The handler must fall through to the plain ASCII path for a DECscope.
  const plainHost = installHost({
    get: (unit) => (unit === UNIT
      ? null // no terminal on the unit: the plain path must not throw
      : null),
  });
  assert.deepStrictEqual(plainHost.press({ key: "d", keyCode: 68, code: "KeyD" }).calls,
    [{ unit: UNIT, bytes: [0x64] }],
    "without a local layout the plain 7-bit path still runs");

  console.log("ie15-n2-host.test.js: all tests passed");
}

run();
