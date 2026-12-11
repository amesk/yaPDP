#!/usr/bin/env node
/**
 * Quick-boot console preparation tests.
 *
 * The wizard types its steps straight into the MACHINE (the DL11 receive
 * queue), but everything the machine answers is printed only while the CCU is
 * on LINE: with the teletype left in OFF or LOCAL the paper stays blank and a
 * perfectly booted guest reads as a hung machine. consoleWorkingState() is the
 * pure decision that puts the operator's controls right before a boot, so it is
 * verified here without a DOM — the source text is scraped out of
 * src/quickboot.js and driven from a VM sandbox, exactly like the other pure
 * helpers (see tests/punchtape.test.js).
 *
 * Run with:  node tests/quickboot-console.test.js
 *
 * Exit code 0 = all tests passed, non-zero = failure.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const SOURCE_PATH = path.join(__dirname, "..", "src", "step-engine.js");
const QB_SOURCE_PATH = path.join(__dirname, "..", "src", "quickboot.js");
const OSBOOT_PATH = path.join(__dirname, "..", "src", "osboot.js");

// The real scenario data, loaded once for the launch() boot-path test below:
// profiles and steps are pure data, so no machine is needed to read them.
const OSBOOT = (function () {
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(OSBOOT_PATH, "utf8"), sandbox);
  return sandbox.OSBoot;
})();

// ------------------------------------------------------------------
// Minimal brace-balancing extractor for a single top-level function.
// ------------------------------------------------------------------
function extractBlock(src, startMarker, tail) {
  const start = src.indexOf(startMarker);
  assert.ok(start !== -1, "marker not found: " + startMarker);
  const braceOpen = src.indexOf("{", start);
  assert.ok(braceOpen !== -1, "no opening brace for: " + startMarker);
  let depth = 0;
  for (let i = braceOpen; i < src.length; i++) {
    const c = src[i];
    if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) {
        if (tail) {
          const rest = src.slice(i + 1, i + 1 + tail.length);
          if (rest !== tail) {
            throw new Error("expected tail '" + tail + "' after " + startMarker);
          }
          return src.slice(start, i + 1 + tail.length);
        }
        return src.slice(start, i + 1);
      }
    }
  }
  throw new Error("unbalanced braces for: " + startMarker);
}

function loadSource() {
  return fs.readFileSync(SOURCE_PATH, "utf8");
}

function loadConsoleWorkingState() {
  const src = loadSource();
  const fn = extractBlock(src, "function consoleWorkingState", "");
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(fn + "\n; this.consoleWorkingState = consoleWorkingState;", sandbox);
  return sandbox.consoleWorkingState;
}

// Compare element-by-element with strictEqual: deepStrictEqual would fail
// because the helper runs in an isolated VM realm and its array prototype
// differs from the main realm's Array.prototype even though the values are
// identical (the same pitfall as tests/punchtape.test.js).
function assertList(actual, expected, desc) {
  assert.strictEqual(actual.length, expected.length,
    desc + " (expected " + JSON.stringify(expected) + ", got " +
    JSON.stringify(actual) + ")");
  for (let i = 0; i < expected.length; i++) {
    assert.strictEqual(actual[i], expected[i],
      desc + ": item " + i + " (expected " + JSON.stringify(expected) +
      ", got " + JSON.stringify(actual) + ")");
  }
}

// A recording stand-in for the console controls: every call is appended to
// `calls` as "<name>:<argument>".
function recorder(state) {
  const calls = [];
  return {
    state: state || {},
    calls: calls,
    api: {
      setTtyMode: function (mode) { calls.push("setTtyMode:" + mode); },
      setReaderMode: function (mode) { calls.push("setReaderMode:" + mode); }
    }
  };
}

function testConsoleWorkingState() {
  const prepare = loadConsoleWorkingState();

  // The CCU must end up on LINE: off line the machine's own output never
  // reaches the teletype paper (g60ConsoleWrite only prints on LINE).
  for (const mode of ["off", "local"]) {
    const rec = recorder({ ttyMode: mode, readerMode: "stop" });
    const done = prepare(rec.state, rec.api);
    assertList(rec.calls, ["setTtyMode:line"],
      "CCU in '" + mode + "' must be switched to LINE before the boot");
    assertList(done, ["line"],
      "the action list must report the CCU switch");
  }

  // Already on LINE: nothing to correct, and nothing to report.
  {
    const rec = recorder({ ttyMode: "line", readerMode: "stop" });
    const done = prepare(rec.state, rec.api);
    assertList(rec.calls, [], "a console already on LINE must not be touched");
    assertList(done, [], "no actions for an already good console");
  }

  // A feeding tape must be stopped: START runs continuously, and in AUTO the
  // guest's own X-ON can start it — either way its bytes would land in the
  // middle of the boot. STOP and FREE never feed, so the operator's lever stays.
  for (const mode of ["start", "auto"]) {
    const rec = recorder({ ttyMode: "line", readerMode: mode });
    const done = prepare(rec.state, rec.api);
    assertList(rec.calls, ["setReaderMode:stop"],
      "reader in '" + mode + "' must be stopped before the boot");
    assertList(done, ["reader-stop"],
      "the action list must report the reader stop");
  }
  for (const mode of ["stop", "free"]) {
    const rec = recorder({ ttyMode: "line", readerMode: mode });
    const done = prepare(rec.state, rec.api);
    assertList(rec.calls, [], "reader in '" + mode + "' must be left alone");
    assertList(done, [], "no actions for an idle reader");
  }

  // Both wrong at once: both are corrected, the CCU first (the line switch is
  // what makes the boot visible; the tape stop can print nothing).
  {
    const rec = recorder({ ttyMode: "local", readerMode: "start" });
    const done = prepare(rec.state, rec.api);
    assertList(rec.calls, ["setTtyMode:line", "setReaderMode:stop"],
      "both the CCU and the reader must be corrected");
    assertList(done, ["line", "reader-stop"],
      "the action list must report both");
  }

  // Defensive: no console controls (headless / core build) and no state.
  {
    const none = prepare({ ttyMode: "local", readerMode: "start" },
      { setTtyMode: null, setReaderMode: null });
    assertList(none, [], "a missing control must be skipped, not thrown on");
    assertList(prepare(null, null), [], "no state: no actions");
    assertList(prepare({}, {}), [], "an empty api: no actions");
  }

  console.log("quickboot-console: OK (the wizard's console preparation)");
}

// The decision only helps if the wizard actually asks for it, so the call site
// is pinned too: launch() must run consoleWorkingState() with the live CCU and
// reader state before it reboots and types.
function testLaunchWiring() {
  const src = fs.readFileSync(QB_SOURCE_PATH, "utf8");
  const launch = extractBlock(src, "function launch(device, force)", "");
  assert.ok(/\bconsoleWorkingState\s*\(/.test(launch),
    "launch() must run consoleWorkingState() before it types the boot:\n" + launch);
  assert.ok(/ttyMode\s*:\s*window\.ttyMode/.test(launch),
    "launch() must pass the live CCU mode to consoleWorkingState():\n" + launch);
  assert.ok(/readerMode\s*:\s*window\.ttyReaderMode/.test(launch),
    "launch() must pass the live reader mode to consoleWorkingState():\n" + launch);
  assert.ok(/setTtyMode\s*:/.test(launch) && /setReaderMode\s*:/.test(launch),
    "launch() must hand both console controls to consoleWorkingState():\n" + launch);

  // The preparation has to happen BEFORE the reboot and the typed steps.
  const prepareAt = launch.indexOf("consoleWorkingState(");
  const bootAt = launch.search(/\bboot\s*\(/);
  assert.ok(bootAt !== -1 && prepareAt < bootAt,
    "the console must be prepared before the machine is rebooted");
  const runAt = launch.indexOf("runSteps(");
  assert.ok(runAt !== -1 && prepareAt < runAt,
    "the console must be prepared before the boot steps are typed");

  // ...and a disk guest boots through the Boot ROM's PRESET path: the ROM
  // loads the medium itself, so there is no "@" prompt and no boot command.
  assert.ok(/boot\s*\(\s*\{\s*device\s*:/.test(launch),
    "launch() must boot a disk scenario with boot({device}):\n" + launch);
  assert.ok(/scenario\.paperTape/.test(launch),
    "launch() must keep the paper tapes on the interactive loader:\n" + launch);

  console.log("quickboot-console-wiring: OK (launch() prepares the console)");
}

// --- The boot path launch() takes -------------------------------------
// A disk or rollin-tape guest is booted by the Boot ROM's preset path:
// boot({device}) makes the ROM load that medium with no '@' prompt, so the
// first input the wizard types belongs to the GUEST (the kernel name, a
// login), never a "BOOT RK0" command handed to the interactive loader.
// Paper tapes are the exception — the ROM cannot boot PR by itself — and keep
// the interactive loader plus scenario.boot, exactly as before.
//
// Driven the same way as tests/osboot.test.js: the real modules in a VM
// sandbox, the machine's globals are recording stand-ins and the step timers
// are captured instead of run, so nothing waits on a real clock.
function launchSandbox(device) {
  const scenario = OSBOOT.scenarioFor(device);
  assert.ok(scenario, "no scenario named " + device);
  const cfg = {
    consoleType: scenario.hardware.console,
    printer: scenario.hardware.printer === null ? true : scenario.hardware.printer,
    vt11: !!scenario.hardware.vt11,
    userTerminals: scenario.hardware.userTerminals || 0,
    userTerminalTypes: (scenario.hardware.userTerminalTypes || []).slice(),
    // A fast teletype keeps the expected delay small and readable.
    teletypeSpeed: "fast",
  };
  const sent = [];
  const boots = [];
  const timers = [];
  const sandbox = {
    console: console,
    window: {
      ttyMode: "line",
      ttyReaderMode: "stop",
      applyMachinePower: function () {},
      // StepEngine.sendBytes() reaches the console through this hook.
      dlReceiveQueue: function (unit, bytes) {
        sent.push(Array.prototype.map.call(bytes, function (b) {
          return String.fromCharCode(b);
        }).join(""));
      }
    },
    setTimeout: function (fn, ms) {
      timers.push({ fn: fn, ms: ms });
      return timers.length;
    },
    clearTimeout: function () {},
    Date: Date,
    // The machine already matches the scenario, so launch() never reloads.
    Config: { get: function () { return cfg; }, set: function () {} },
    LastBoot: { remember: function () {} },
    boot: function (opts) { boots.push(opts || {}); },
    switchPage: function () {}
  };
  vm.createContext(sandbox);
  for (const file of [OSBOOT_PATH, SOURCE_PATH, QB_SOURCE_PATH]) {
    vm.runInContext(fs.readFileSync(file, "utf8"), sandbox);
  }
  return {
    quickboot: sandbox.QuickBoot,
    sent: sent,
    boots: boots,
    timers: timers,
    // Run the first `count` captured step timers (the drains a live page
    // would do); prompt polls are left where they are.
    runTimers: function (count) {
      for (let n = 0; n < count && timers.length; n++) timers.shift().fn();
    }
  };
}

function testLaunchBootPath() {
  // A disk guest that HAS follow-up steps: only those are typed.
  {
    const rec = launchSandbox("rk0");
    rec.quickboot.launch("rk0", true);
    assert.strictEqual(rec.boots.length, 1, "launch() must reboot the machine once");
    assert.strictEqual(rec.boots[0].device, "rk0",
      "a disk guest must boot through boot({device})");
    assert.strictEqual(rec.boots[0].interactive, undefined,
      "a disk guest must NOT force the interactive '@' loader");
    rec.runTimers(1);
    assertList(rec.sent, ["unix\r"],
      "the first input typed for rk0 must be the kernel name, not a boot command");
  }

  // A disk guest with no follow-up steps: nothing is typed at all.
  {
    const rec = launchSandbox("rk1");
    rec.quickboot.launch("rk1", true);
    assert.strictEqual(rec.boots[0].device, "rk1", "rk1 boots through its preset");
    rec.runTimers(2);
    assertList(rec.sent, [],
      "a scenario without steps must type nothing into the console");
    assert.strictEqual(rec.timers.length, 0, "and schedule no step timer");
  }

  // A console variant boots its underlying DRIVE, not its own scenario key.
  {
    const rec = launchSandbox("rk1tty");
    rec.quickboot.launch("rk1tty", true);
    assert.strictEqual(rec.boots[0].device, "rk1",
      "a console variant must preset the drive it boots (bootDev)");
  }

  // Paper tapes keep the interactive loader and the typed BOOT PR.
  {
    const rec = launchSandbox("basic");
    rec.quickboot.launch("basic", true);
    assert.strictEqual(rec.boots[0].interactive, true,
      "a paper tape must still use the interactive '@' loader");
    assert.strictEqual(rec.boots[0].device, undefined,
      "and must not preset a ROM device");
    rec.runTimers(1);
    assertList(rec.sent, ["BOOT PR\r"],
      "a paper tape must keep typing its boot command at '@'");
  }

  // Invariant: no disk/tape scenario may wait for the interactive loader —
  // its steps start on the guest's own output now.
  for (const s of OSBOOT.BOOT_SCENARIOS) {
    if (s.paperTape) continue;
    for (const step of s.steps || []) {
      assert.ok(step.waitFor !== "@",
        s.device + " must not wait for the interactive '@' prompt");
    }
  }

  console.log("quickboot-boot-path: OK (preset boot for disks, '@' for paper tapes)");
}

testConsoleWorkingState();
testLaunchWiring();
testLaunchBootPath();
