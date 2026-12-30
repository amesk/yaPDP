#!/usr/bin/env node
/**
 * Pure Text Input contract tests.
 *
 * Exercises the production 15IE text encoder and Model 33 text policy without
 * wiring either one into PasteUtil or simulating physical keyboard events.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

function extractFunction(src, marker) {
  const start = src.indexOf(marker);
  assert.notStrictEqual(start, -1, "source marker exists: " + marker);
  const open = src.indexOf("{", start);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}" && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error("unterminated function: " + marker);
}

function loadIE15() {
  const src = fs.readFileSync(path.join(__dirname, "..", "src", "dialect", "ie15.js"), "utf8");
  class Terminal52 {}
  const terminals = { set() {}, get() { return null; } };
  const sandbox = {
    window: {
      yapdpCore: { SO: 0x0E, SI: 0x0F, DEL: 0x7F, terminals,
        registerDialect() {} },
      yapdpDialects: { VT52: Terminal52 }
    }
  };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);
  return sandbox.window.yapdpDialects.IE15;
}

function loadModel33Policy() {
  const src = fs.readFileSync(path.join(__dirname, "..", "src", "pdp11-app.js"), "utf8");
  const fn = extractFunction(src, "function model33TextInputPolicy");
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(fn + "; this.policy = model33TextInputPolicy;", sandbox);
  return sandbox.policy;
}

function run() {
  const IE15 = loadIE15();
  const encode = IE15.encodeText;
  const rusA = IE15.KOI7_KEY_BYTES["\u0410".charCodeAt(0)];
  const rusB = IE15.KOI7_KEY_BYTES["\u0411".charCodeAt(0)];
  const rusV = IE15.KOI7_KEY_BYTES["\u0412".charCodeAt(0)];

  // Fixed RUS and LAT layouts never switch mid-paste.
  assert.deepStrictEqual(Array.from(encode("\u0410\u0411\u0412", "rus", false)), [rusA, rusB, rusV]);
  assert.deepStrictEqual(Array.from(encode("ABC", "lat", false)), [65, 66, 67]);
  assert.deepStrictEqual(Array.from(encode("A\u0411B", "rus", false)), [rusB]);
  assert.deepStrictEqual(Array.from(encode("\u0410B\u0411", "lat", false)), [66]);

  // Unsupported Cyrillic (\u0401) and non-ASCII symbols are omitted, not masked.
  assert.deepStrictEqual(Array.from(encode("\u0410\u0401\u0411€\u0412", "rus", false)), [rusA, rusB, rusV]);
  assert.deepStrictEqual(Array.from(encode("A€B", "lat", false)), [65, 66]);

  // N2 uses the upper 31 cells; hard sign would collide with DEL and is omitted.
  assert.deepStrictEqual(Array.from(encode("\u0410\u0411", "rus", true)), [rusA + 0x20, rusB + 0x20]);
  assert.deepStrictEqual(Array.from(encode("\u042a\u0410", "rus", true)), [rusA + 0x20]);

  // ASCII controls and CR/LF normalization remain ordered and 7-bit clean.
  assert.deepStrictEqual(Array.from(encode("A\r\nB\nC", "lat", false)), [65, 13, 66, 13, 67]);
  assert.deepStrictEqual(Array.from(encode("\u0001\u007f", "lat", false)), [1, 127]);

  // Encoding does not mutate the live operator switch.
  const terminal = new IE15();
  terminal.kbdCyrillic = false;
  encode("\u0410", "rus", false);
  assert.strictEqual(terminal.kbdCyrillic, false);
  assert.throws(() => encode("text", "auto", false), error => error && error.name === "RangeError");

  const policy = loadModel33Policy();
  assert.deepStrictEqual(JSON.parse(JSON.stringify(policy("ab\r\nc", "line", false))),
    { accepted: true, route: "line", text: "ab\rc" });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(policy("ab\nc", "local", true))),
    { accepted: true, route: "local", text: "AB\rC" });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(policy("ignored", "off", true))),
    { accepted: false, route: "off", text: "" });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(policy("", "line", false))),
    { accepted: true, route: "line", text: "" });
  assert.throws(() => policy("x", "unknown", false), error => error && error.name === "RangeError");

  console.log("All Text Input contract tests passed.");
}

run();
