#!/usr/bin/env node
/**
 * Mobile on-screen keyboard — dialect encoder (encodeChar) tests.
 *
 * The mobile bridge used to mask every typed character with `ch & 0x7F`, so a
 * Cyrillic letter from a phone keyboard became a Latin one (`0x441 & 0x7F`
 * is 'A'). The 15IE now passes an encodeChar resolver that returns the KOI-7
 * N2 bytes (SO/SI prefix included), [] to swallow the character, or null to
 * leave it to the old 7-bit mask. CR/LF handling and the Ctrl latch keep their
 * priority.
 *
 * Loads the real src/mobile-input.js in a VM context; the helpers are
 * DOM-free by design.
 *
 * Run with:  node tests/mobile-input-encode.test.js
 *
 * Exit code 0 = all tests passed, non-zero = failure.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const MOBILE_PATH = path.join(__dirname, "..", "src", "mobile-input.js");

/** Copy a vm-realm array through the HOST prototype for deepStrictEqual. */
function host(arr) {
  return Array.prototype.slice.call(arr);
}

function load() {
  const sandbox = { console, window: {} };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(MOBILE_PATH, "utf8"), sandbox);
  return sandbox.MobileInput || sandbox.window.MobileInput;
}

function run() {
  const MobileInput = load();

  // ---- no encoder: the old masking is unchanged --------------------------
  // \u0444 \u044B \u0432 masked to 7 bits: 0x44 0x4B 0x32.
  assert.deepStrictEqual(host(MobileInput.translateInputData("\u0444\u044B\u0432")),
    [0x44, 0x4B, 0x32],
    "without an encoder Cyrillic is still masked to 7 bits (legacy behaviour)");

  // ---- an encoder owns the bytes -----------------------------------------
  const enc = (ch) => {
    if (ch === "\u0444") return [0x0E, 0x46];
    if (ch === "\u044B") return [0x59];
    if (ch === "\u0432") return [0x77];
    return null;
  };
  assert.deepStrictEqual(host(MobileInput.translateInputData("\u0444\u044B\u0432", enc)),
    [0x0E, 0x46, 0x59, 0x77],
    "the encoder bytes are concatenated in one array (SO prefix included)");

  // Latin keeps taking the plain mask when the encoder declines.
  assert.deepStrictEqual(host(MobileInput.translateInputData("a", enc)), [0x61],
    "a character the encoder declines keeps the 7-bit path");

  // ---- CRLF is folded BEFORE the encoder --------------------------------
  const always = () => [0x99];
  assert.deepStrictEqual(host(MobileInput.translateInputData("a\r\nb", always)),
    [0x99, 13, 0x99],
    "CRLF collapses into one CR even with an encoder present");

  // ---- the Ctrl latch keeps priority ------------------------------------
  const latched = MobileInput.applyCtrlLatch("c", true, enc);
  assert.deepStrictEqual(host(latched.bytes), [0x03],
    "a latched Ctrl still sends the control code, not a recoded letter");
  assert.strictEqual(latched.latch, false, "the latch is consumed");
  const notLatched = MobileInput.applyCtrlLatch("c", false, enc);
  assert.deepStrictEqual(host(notLatched.bytes), [0x63],
    "without the latch the same letter takes the encoder/ASCII path");

  // ---- [] swallows the character ----------------------------------------
  assert.deepStrictEqual(
    host(MobileInput.translateInputData("\u0451x", (ch) => (ch === "\u0451" ? [] : null))),
    [0x78],
    "an empty encoder result swallows the character and sends no garbage");

  console.log("mobile-input-encode: all checks passed");
}

try {
  run();
} catch (err) {
  console.error("mobile-input-encode: FAILED");
  console.error(err && err.message ? err.message : err);
  process.exit(1);
}
