#!/usr/bin/env node
/**
 * CRT state screen-snapshot regression tests.
 *
 * A ready-state for a guest with a CRT console or extra DL11 terminals must
 * carry the VT52 terminal screens (manifest.vt52). tools/export-state.js runs
 * headless and has no terminal renderer, so a state made with it restores
 * alive but blind: the console and TTY1/TTY2 screens are blank, the operator
 * presses Enter into nothing, and Unix V5 latches LCASE on an empty Enter.
 * Export such a state with tools/export-state-browser.js instead.
 *
 * Run with:  node tests/crt-state-snapshots.test.js
 */
"use strict";

const fs = require("fs");
const path = require("path");
const assert = require("assert");

const ROOT = path.join(__dirname, "..");
const STATES = path.join(ROOT, "states");
const { StateFormat } = require(path.join(ROOT, "src", "state-format.js"));
const StateIO = require(path.join(ROOT, "tools", "state-io.js"));

const CRT_CONSOLE_TYPES = ["vt52", "ie15", "vt100"];

function readManifest(file) {
  const parsed = StateFormat.unpack(StateIO.readBytes(file).container);
  assert.ok(parsed && parsed.manifest, file + ": unreadable state container");
  return parsed.manifest;
}

const files = fs.readdirSync(STATES)
  .filter((f) => /\.state\.zst$/.test(f) && !f.startsWith("."))
  .sort();

let checked = 0;
for (const f of files) {
  const m = readManifest(path.join(STATES, f));
  const profile = m.profile || {};
  const consoleType = profile.consoleType;
  const userTerminals = Math.max(0, Number(profile.userTerminals) || 0);
  const crtConsole = CRT_CONSOLE_TYPES.indexOf(consoleType) !== -1;
  if (!crtConsole && userTerminals === 0) continue;
  checked += 1;

  // Units the browser registers: the CRT console is unit 0 and the extra
  // DL11 lines are units 1..userTerminals.
  const required = [];
  if (crtConsole) required.push(0);
  for (let i = 1; i <= userTerminals; i++) required.push(i);

  assert.ok(Array.isArray(m.vt52),
    f + ": missing manifest.vt52 screen snapshots for a CRT/terminal state " +
    "(re-export with node tools/export-state-browser.js " +
    (m.device || "<device>") + ")");
  const captured = new Map();
  for (const entry of m.vt52) {
    if (!entry || typeof entry.unit !== "number") continue;
    assert.ok(entry.state && typeof entry.state === "object",
      f + ": vt52 unit " + entry.unit + " has no state payload");
    captured.set(entry.unit, entry.state);
  }
  for (const unit of required) {
    assert.ok(captured.has(unit),
      f + ": no vt52 snapshot for terminal unit " + unit +
      " (captured units: " + Array.from(captured.keys()).join(", ") + ")");
    const screen = captured.get(unit).screen;
    assert.ok(Array.isArray(screen) && screen.length > 0,
      f + ": vt52 unit " + unit + " snapshot has no screen rows");
  }
}

// The Unix V5 2dl+LP11 state is the one that exposed the headless export:
// VT52 console (unit 0), two extra terminals (units 1 and 2), and a full
// profile whose zoom flags must be present and reset.
{
  const file = path.join(STATES, "unix-v5-ttys-ready.state.zst");
  assert.ok(fs.existsSync(file), "unix-v5-ttys-ready.state.zst must exist");
  const m = readManifest(file);
  const p = m.profile || {};
  assert.strictEqual(p.consoleType, "vt52", "consoleType must be vt52");
  assert.strictEqual(Number(p.userTerminals), 2, "two extra DL11 terminals");
  assert.deepStrictEqual(Array.from(p.vt52Zoom || []), [false, false, false],
    "profile.vt52Zoom must be the full [false, false, false] triple");
  const units = (m.vt52 || []).map((e) => e && e.unit).sort();
  assert.deepStrictEqual(units, [0, 1, 2],
    "console and both user terminals must have vt52 screen snapshots");
  assert.ok(m.imageVersions && m.imageVersions["unix-v5-ttys.dsk"] &&
    Number(m.imageVersions["unix-v5-ttys.dsk"].version) === 1,
    "the state must pin unix-v5-ttys.dsk to the published v1");
}

assert.ok(checked > 0, "at least one CRT/terminal state was checked");
console.log("PASS crt-state-snapshots: " + checked +
  " CRT/terminal state(s) carry their vt52 screens");
