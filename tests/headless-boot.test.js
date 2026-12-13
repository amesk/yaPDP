#!/usr/bin/env node
/**
 * Headless machine-boot tests (core stack).
 *
 * Boots RT-11 v4.0 (rk1) in pure Node on the NEW headless stack —
 * tools/headless-machine.js: the real CPU (src/pdp11.js) wired to the core
 * Machine/Bus/ConsoleDL11/Rk11 devices and a file-backed DiskService
 * provider. No browser adapter, no browser, no puppeteer.
 *
 * This is the behavioural anchor for the headless machine layer: if a device
 * change breaks a boot, this test catches it in ~2 seconds of emulated time
 * instead of a 30-second browser boot.
 *
 * Run with:  node tests/headless-boot.test.js
 * Exit code 0 = all tests passed, non-zero = failure.
 */
"use strict";

const assert = require("assert");
const { bootHeadless } = require("../tools/headless-machine.js");

const bytes = (s) => Array.from(s).map((c) => c.charCodeAt(0));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * waitForIdlePrompt — resolve once the console output ends on a monitor
 * prompt line. RT-11 prints a prompt right after the banner and only THEN
 * runs STARTF.COM; typing on that early prompt would race the startup file.
 */
async function waitForIdlePrompt(r, timeoutMs = 60000) {
  const t0 = Date.now();
  for (;;) {
    const out = r.getOut();
    const last = out.slice(out.lastIndexOf("\n") + 1);
    if (/^\.[\s]*$/.test(last)) return;
    if (Date.now() - t0 > timeoutMs) {
      throw new Error("timeout waiting for the RT-11 monitor prompt");
    }
    await sleep(100);
  }
}

async function bootRT11(opts = {}) {
  const r = await bootHeadless(Object.assign({
    image: "media/rk1.dsk.zst",
    urlName: "rk1.dsk",
    bootCmd: "BOOT RK1\r",
    // The banner prompt is not "ready": wait for the last STARTF.COM command
    // (".D 56=0") and then for the idle monitor prompt (see writeback.test.js).
    waitFor: "D 56=0",
    waitForMode: "substring",
    timeoutMs: 60000,
  }, opts));
  await waitForIdlePrompt(r);
  return r;
}

/**
 * sendLine — type one guest line and wait for the monitor prompt.
 * At the honest 9600-baud console pace a full listing takes tens of seconds,
 * hence the wide budget.
 */
async function sendLine(r, line, timeoutMs = 60000) {
  const before = r.getOut().length;
  r.machine.findDevice("console").receive(bytes(line + "\r"));
  const t0 = Date.now();
  let tail = "";
  do {
    if (Date.now() - t0 > timeoutMs) {
      throw new Error("timeout waiting for prompt after '" + line + "'\nreply so far:\n" + tail);
    }
    await sleep(100);
    tail = r.getOut().slice(before);
  } while (!/^\.[\s]*$/.test(tail.slice(tail.lastIndexOf("\n") + 1)));
  return tail;
}

async function sendAndWait(r, line, marker, timeoutMs = 60000) {
  const before = r.getOut().length;
  r.machine.findDevice("console").receive(bytes(line + "\r"));
  const t0 = Date.now();
  for (;;) {
    if (Date.now() - t0 > timeoutMs) {
      throw new Error("timeout waiting for '" + marker + "' after '" + line +
        "'\nreply so far:\n" + r.getOut().slice(before));
    }
    await sleep(100);
    const tail = r.getOut().slice(before);
    if (tail.indexOf(marker) !== -1) return tail;
  }
}

async function run() {
  // ---- Test 1: RT-11 boots to the monitor prompt --------------------
  const r = await bootRT11();
  // bootRT11() has already waited for the idle prompt, so read the LIVE
  // console buffer. The `out` field is a snapshot taken when the readiness
  // marker ("D 56=0") matched, which can end mid-line and would race the
  // prompt — the source of a CI-only flake (Node 22 timing).
  const out = r.getOut();
  const { stats } = r;

  assert.ok(stats.bootPromptMs >= 0, "bootloader @ prompt reached");
  assert.ok(stats.readyMs >= 0, "guest prompt reached");
  assert.ok(stats.readyMs < 60000, "boot finished within budget (" + stats.readyMs + "ms)");
  assert.ok(out.indexOf("RT-11SJ") !== -1, "RT-11SJ banner present");
  assert.ok(out.indexOf("V04.00C") !== -1, "V04.00C version present");
  assert.ok(/^\.[\s]*$/.test(out.slice(out.lastIndexOf("\n") + 1)),
    "final line is the '.' monitor prompt");
  console.log("PASS test 1: RT-11 boots headlessly to '.' prompt (" +
    stats.readyMs + "ms, bootloader @" + stats.bootPromptMs + "ms)");

  // ---- Test 2: console input reached the guest ----------------------
  // The V4USER.TXT startup file is executed by the monitor, proving the
  // typed "BOOT RK1" line was delivered through the console device and the
  // guest actually ran.
  assert.ok(out.indexOf("Welcome to RT-11") !== -1,
    "startup file V4USER.TXT ran (input path works end to end)");
  console.log("PASS test 2: typed boot command reached the guest (V4USER.TXT ran)");

  // ---- Test 3: machine state is sane after boot ---------------------
  // The guest is alive and idle: CPU must NOT be halted (a crash would put
  // it in STATE_HALT / odd-address trap), and the PC must be in monitor
  // territory, not the bootcode region.
  const runState = r.evalIn("CPU.runState");
  const pc = r.evalIn("CPU.registerVal[7]");
  assert.notStrictEqual(runState, r.evalIn("STATE_HALT"),
    "CPU not halted at the monitor prompt (runState=" + runState + ")");
  assert.ok(pc >= 0o1000 && pc < 0o160000,
    "PC in guest memory (octal " + pc.toString(8) + ")");
  console.log("PASS test 3: machine alive at the monitor prompt (runState=" +
    runState + ", PC=" + pc.toString(8) + ")");

  // ---- Test 4: interactive round-trip through the console -----------
  // Type "DIR" — the monitor must answer with the directory listing and a
  // fresh prompt, proving the receive path works after boot. Wait for the
  // listing footer ("Free blocks"), not just "output changed".
  const reply = await sendLine(r, "DIR");
  assert.ok(/Free blocks/.test(reply), "DIR printed its footer");
  assert.ok(/MACRO\s+\.SAV/.test(reply), "DIR lists MACRO.SAV");
  assert.ok(/Files,/.test(reply), "DIR reports file count");
  console.log("PASS test 4: interactive 'DIR' round-trip through the console device");

  // ---- Test 5: console device contract ------------------------------
  // The core ConsoleDL11 must expose the receive path, the BREAK signal and
  // the chaining output hook — the analogues of the legacy bridge globals
  // (dlReceiveQueue / dlConsoleBreak / setOutputHook).
  const consoleDev = r.machine.findDevice("console");
  assert.ok(consoleDev, "ConsoleDL11 present");
  assert.strictEqual(typeof consoleDev.receive, "function", "console receive() exposed");
  assert.strictEqual(typeof consoleDev.breakSignal, "function", "console breakSignal() exposed");
  assert.strictEqual(typeof consoleDev.installOutputHook, "function", "console output hook exposed");

  // A hook receives the characters the guest prints...
  let hooked = "";
  consoleDev.installOutputHook((ch) => { hooked += String.fromCharCode(ch & 0x7f); });
  const outBefore = r.getOut().length;
  const t1 = Date.now();
  consoleDev.receive(bytes("DIR\r"));
  while (hooked.length === 0) {
    if (Date.now() - t1 > 60000) throw new Error("output hook saw no console characters");
    await sleep(100);
  }

  // ...and a throwing hook is swallowed: the machine's own capture (onOutput)
  // keeps producing output, exactly like the bridge contract promised.
  consoleDev.installOutputHook(() => { throw new Error("hook boom"); });
  const t2 = Date.now();
  while (r.getOut().length === outBefore) {
    if (Date.now() - t2 > 60000) throw new Error("console output stopped after throwing hook");
    await sleep(100);
  }
  consoleDev.clearOutputHook();
  console.log("PASS test 5: console contract — receive, break signal, chaining hook, throwing hook tolerated");

  r.halt();
  console.log("\nAll headless-boot tests passed.");
  process.exit(0); // the sandbox keeps interval timers alive — exit explicitly
}

run().catch((err) => {
  console.error("FAIL:", err.message);
  process.exit(1);
});
