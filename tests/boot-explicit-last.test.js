#!/usr/bin/env node
/**
 * boot({device}) and bootDevice 'last' — regression test.
 *
 * A boot from the Storage page's Drive Assignments row (boot({device})) is a
 * real start: with CONFIG bootDevice 'last' the NEXT boot() must replay that
 * device, not a stale manual BOOT promoted from the ROM's boot mailbox.
 *
 * Contract pinned here:
 *   1. a manual "BOOT RK1" at the '@' prompt leaves RK1 in the boot mailbox;
 *   2. boot({ device: "rl2" }) remembers rl2 — the mailbox promotion runs
 *      first, but the explicit device wins as the last booted medium;
 *   3. the following boot() with bootDevice 'last' presets RL2 (not RK1);
 *   4. a scenario variant key (rk1vt52) normalises to its device key (rk1).
 *
 * Runs against the REAL CPU and core devices through the headless harness
 * (tools/headless-machine.js), like tests/boot-preset.test.js.
 *
 * Run with:  node tests/boot-explicit-last.test.js
 * Exit code 0 = passed, non-zero = failure.
 */
"use strict";

const assert = require("assert");
const { bootHeadless } = require("../tools/headless-machine.js");

const DEVICE_CELL = 0o1000 >>> 1;   // preset cell: two-char device name
const UNIT_CELL = DEVICE_CELL + 1;
const word = (a, b) => a.charCodeAt(0) | (b.charCodeAt(0) << 8);
const RK = word("R", "K");
const RL = word("R", "L");

(async function run() {
  // ---- Manual BOOT RK1: the ROM records RK1 in the mailbox ---------------
  const r = await bootHeadless({
    image: "media/rk1.dsk.zst",
    urlName: "rk1.dsk",
    bootCmd: "BOOT RK1\r",
    waitFor: ".",
    timeoutMs: 120000,
  });
  const rec = r.evalIn("BootMailbox.peek()");
  assert.strictEqual(rec.code, RK, "the manual BOOT left RK in the mailbox");
  assert.strictEqual(rec.unit, 1, "and unit 1");

  // The 'last' boot device mocks the sandbox globals boot() reads.
  let seen = null;
  r.sandbox.Config = {
    get: function () { return { bootDevice: "last" }; },
    set: function () { return this.get(); },
  };
  r.sandbox.LastBoot = {
    get: function () { return seen; },
    remember: function (d) { seen = d; return d; },
  };
  r.sandbox.OSBoot = {
    scenarioFor: function (k) {
      if (k === "rk1") return { device: "rk1" };
      if (k === "rl2") return { device: "rl2" };
      if (k === "rk1vt52") return { device: "rk1vt52", bootDev: "rk1" };
      return null;
    },
  };

  const cells = "return [CPU.memory[" + DEVICE_CELL + "], CPU.memory[" +
    UNIT_CELL + "], LastBoot.get()];";

  // ---- Explicit device remembers itself after the mailbox promotion ------
  let res = r.evalIn(
    "(function(){ boot({ device: 'rl2' }); " + cells + " })()");
  assert.strictEqual(res[2], "rl2",
    "boot({device:'rl2'}) must remember rl2, not the stale mailbox RK1");
  assert.strictEqual(res[0], RL, "and preset the ROM cell with RL");
  assert.strictEqual(res[1], "2".charCodeAt(0), "and its unit (2)");

  // ---- The next boot() with bootDevice 'last' replays RL2 ----------------
  res = r.evalIn("(function(){ boot(); " + cells + " })()");
  assert.strictEqual(res[2], "rl2", "the last booted medium stays rl2");
  assert.strictEqual(res[0], RL,
    "bootDevice 'last' must replay RL2, not the earlier manual RK1");
  assert.strictEqual(res[1], "2".charCodeAt(0), "and its unit (2)");
  console.log("PASS 1: boot({device}) wins over a stale manual BOOT for 'last'");

  // ---- A scenario variant key normalises to its underlying device --------
  res = r.evalIn(
    "(function(){ boot({ device: ' rk1vt52 ' }); " + cells + " })()");
  assert.strictEqual(res[2], "rk1",
    "a scenario variant key (rk1vt52) is remembered as its device (rk1)");
  console.log("PASS 2: scenario variant keys normalise to the device key");

  r.halt();
  console.log("boot-explicit-last.test.js: all tests passed");
  process.exit(0); // the sandbox keeps interval timers alive — exit explicitly
})().catch(function (e) {
  console.error("boot-explicit-last.test.js: FAILED\n" +
    (e && e.message ? e.message : e));
  process.exit(1);
});
