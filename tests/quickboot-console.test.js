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

  // The scenario's medium has to be in the drive BEFORE boot() presets the
  // device: otherwise the ROM loads whatever the Storage page assigned there.
  const mountAt = launch.indexOf("mountScenarioMedium(");
  assert.ok(mountAt !== -1 && mountAt < bootAt,
    "launch() must bind the scenario image before boot():\n" + launch);

  // ...but only after asking, when the drive holds another image: the prompt
  // is what keeps the operator in control of their Drive Assignments.
  const conflictAt = launch.indexOf("assignmentConflict(");
  assert.ok(conflictAt !== -1 && conflictAt < mountAt,
    "launch() must check the drive assignment before mounting:\n" + launch);
  assert.ok(/confirmSwap\s*\(/.test(launch),
    "and ask the operator before replacing an assignment:\n" + launch);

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
function launchSandbox(device, options) {
  const scenario = OSBOOT.scenarioFor(device);
  assert.ok(scenario, "no scenario named " + device);
  const opts = options || {};
  // The drive table the scenario is expected to overwrite, a recording
  // MountMap stand-in and the seams launch() calls on the window.
  const bindings = new Map(Object.entries(opts.bindings || {}));
  const saves = [];
  const providers = [];
  const forgotten = [];
  let refreshes = 0;
  const storage = {
    getItem: function () { return null; },
    setItem: function () {},
    removeItem: function () {}
  };
  const cfg = {
    consoleType: scenario.hardware.console,
    printer: scenario.hardware.printer === null ? true : scenario.hardware.printer,
    vt11: !!scenario.hardware.vt11,
    userTerminals: scenario.hardware.userTerminals || 0,
    userTerminalTypes: (scenario.hardware.userTerminalTypes || []).slice(),
    // A fast teletype keeps the expected delay small and readable.
    teletypeSpeed: "fast",
  };
  if (opts.cfg) Object.assign(cfg, opts.cfg);
  const configSets = [];
  const sent = [];
  const boots = [];
  const timers = [];
  const sandbox = {
    console: console,
    MountMap: {
      get: function (key) { return bindings.get(String(key).toLowerCase()); },
      set: function (key, url) { bindings.set(String(key).toLowerCase(), String(url)); },
      list: function () {
        const out = {};
        bindings.forEach(function (url, key) { out[key] = url; });
        return out;
      },
      save: function (s) { saves.push({ storage: s, table: this.list() }); }
    },
    window: {
      ttyMode: "line",
      ttyReaderMode: "stop",
      localStorage: storage,
      applyMachinePower: function () {},
      __yapdpMountProvider: function (url) { providers.push(url); },
      __yapdpForgetDriveMounts: function (drive) { forgotten.push(drive); },
      yapdpExportList: {
        refreshMountedList: function () { refreshes += 1; }
      },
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
    Config: {
      get: function () { return cfg; },
      set: function (patch) { configSets.push(patch); }
    },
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
    bindings: bindings,
    saves: saves,
    providers: providers,
    forgotten: forgotten,
    storage: storage,
    configSets: configSets,
    refreshes: function () { return refreshes; },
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

  // RAFOS is a scenario key for the free RK05 drive rk5: launch() presets
  // rk5 and binds its own rafos.dsk image there.
  {
    const rec = launchSandbox("rafos");
    rec.quickboot.launch("rafos", true);
    assert.strictEqual(rec.boots[0].device, "rk5",
      "RAFOS must preset the drive it boots (bootDev rk5)");
    assert.strictEqual(rec.bindings.get("rk5"), "rafos.dsk",
      "RAFOS must mount rafos.dsk in rk5");
  }

  // Unix V5 with 2dl+LP11: a separate image on the stock rk0 drive; the first
  // input typed is the kernel name as installed in that image (/unix).
  {
    const rec = launchSandbox("unix-v5-ttys");
    rec.quickboot.launch("unix-v5-ttys", true);
    assert.strictEqual(rec.boots[0].device, "rk0",
      "unix-v5-ttys must preset the stock rk0 drive");
    assert.strictEqual(rec.bindings.get("rk0"), "unix-v5-ttys.dsk",
      "unix-v5-ttys must mount its own image on rk0");
    rec.runTimers(1);
    assertList(rec.sent, ["unix\r"],
      "the first input typed must be the kernel name from the image");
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

// --- The drive assignment the wizard has to replace --------------------
// Regression (Drive Assignments vs the wizard): rk0 assigned to another guest
// used to be what a Unix V5 quick boot loaded — the ROM presets the DRIVE and
// the controller resolves the drive's image through MountMap, so the
// assignment won over the scenario. launch() must bind the scenario's own
// image, and it must ASK first when that would replace an assignment.
function loadAssignmentConflict() {
  const src = fs.readFileSync(QB_SOURCE_PATH, "utf8");
  const urlFn = extractBlock(src, "function scenarioImageUrl", "");
  const fn = extractBlock(src, "function assignmentConflict", "");
  const sandbox = {
    MountMap: null,
    OSBoot: OSBOOT,
  };
  vm.createContext(sandbox);
  vm.runInContext(urlFn + "\n" + fn +
    "\n; this.assignmentConflict = assignmentConflict;", sandbox);
  return function (scenario, table) {
    sandbox.MountMap = {
      get: function (key) {
        const k = String(key).toLowerCase();
        return Object.prototype.hasOwnProperty.call(table, k) ? table[k] : undefined;
      }
    };
    return sandbox.assignmentConflict(scenario);
  };
}

function testAssignmentConflict() {
  const conflictOf = loadAssignmentConflict();

  // Another image on the scenario's drive: that is exactly the bug's setup.
  let c = conflictOf(OSBOOT.scenarioFor("rk0"), { rk0: "rafos.dsk" });
  assert.ok(c, "an assignment on rk0 must be reported as a conflict");
  assert.strictEqual(c.drive, "rk0", "the conflict names the drive");
  assert.strictEqual(c.assigned, "rafos.dsk", "and the assigned image");
  assert.strictEqual(c.url, "rk0.dsk", "and the scenario's own image");

  // The scenario's own image (or no assignment at all) needs no prompt.
  assert.strictEqual(conflictOf(OSBOOT.scenarioFor("rk0"), { rk0: "rk0.dsk" }),
    null, "an assignment of the scenario's image is not a conflict");
  assert.strictEqual(conflictOf(OSBOOT.scenarioFor("rk0"), {}),
    null, "an unassigned drive is not a conflict");
  assert.strictEqual(conflictOf(OSBOOT.scenarioFor("rk1"), { rk0: "rafos.dsk" }),
    null, "another drive's assignment is not a conflict");

  // A console variant targets the DRIVE of its underlying image.
  c = conflictOf(OSBOOT.scenarioFor("rk1tty"), { rk1: "other.dsk" });
  assert.ok(c, "rk1tty must check the drive it boots (bootDev)");
  assert.strictEqual(c.drive, "rk1", "which is rk1, not the variant key");
  assert.strictEqual(c.url, "rk1.dsk", "and its image is rk1.dsk");

  // Paper tapes boot from the #ptr reader: no drive, nothing to ask.
  assert.strictEqual(conflictOf(OSBOOT.scenarioFor("basic"), { rk0: "rafos.dsk" }),
    null, "a paper tape must never ask about a drive assignment");

  console.log("quickboot-swap-conflict: OK (the wizard detects a replaced drive)");
}

// With nobody to ask (no DOM, as in a headless caller) launch() proceeds and
// the scenario's image wins; the prompt is a UI gate, not a data gate.
function testScenarioMediumBinding() {
  // A drive bound to ANOTHER guest is re-bound to the scenario's image.
  {
    const rec = launchSandbox("rk0", { bindings: { rk0: "rafos.dsk" } });
    rec.quickboot.launch("rk0", true);
    assert.strictEqual(rec.bindings.get("rk0"), "rk0.dsk",
      "launch() must point rk0 at the scenario's image");
    assert.strictEqual(rec.saves.length, 1,
      "the binding must be persisted like a Drive Assignment");
    assert.strictEqual(rec.saves[0].table.rk0, "rk0.dsk",
      "and the persisted table must hold the scenario's image");
    assert.strictEqual(rec.saves[0].storage, rec.storage,
      "the table is saved on the page's localStorage");
    assertList(rec.providers, ["rk0.dsk"],
      "the scenario's image provider must be registered");
    assertList(rec.forgotten, ["rk0"],
      "the drive's cached control blocks must be dropped");
    assert.ok(rec.refreshes() > 0,
      "the Storage rows must be refreshed to show the new medium");
    assert.strictEqual(rec.boots.length, 1, "and the machine reboots once");
    assert.strictEqual(rec.boots[0].device, "rk0",
      "the preset boot still names the drive");
  }

  // A console variant binds the DRIVE of the underlying image.
  {
    const rec = launchSandbox("rk1tty");
    rec.quickboot.launch("rk1tty", true);
    assert.strictEqual(rec.bindings.get("rk1"), "rk1.dsk",
      "rk1tty must bind rk1 to its own rk1.dsk image");
    assert.strictEqual(rec.boots[0].device, "rk1",
      "while booting the underlying drive");
  }

  // A rollin tape keeps its .tap convention.
  {
    const rec = launchSandbox("tm0");
    rec.quickboot.launch("tm0", true);
    assert.strictEqual(rec.bindings.get("tm0"), "tm0.tap",
      "a tape scenario must bind the .tap image");
  }

  // Paper tapes are selected through #ptr — the drive table is not touched.
  {
    const rec = launchSandbox("basic", { bindings: { rk0: "rafos.dsk" } });
    rec.quickboot.launch("basic", true);
    assert.strictEqual(rec.bindings.get("rk0"), "rafos.dsk",
      "a paper-tape boot must leave the drive bindings alone");
    assertList(rec.providers, [], "and must not register a disk provider");
    assertList(rec.forgotten, [], "and must not drop any drive's mounts");
    assert.strictEqual(rec.saves.length, 0, "and must not persist a table");
  }

  console.log("quickboot-medium-binding: OK (the scenario's image wins)");
}

// A CRT console must start unzoomed: a stale vt52Zoom[0] flag from an earlier
// session must not maximize the console after the wizard boot. A teletype
// scenario has no zoom and must leave the flag untouched.
function testCrtZoomReset() {
  const crt = launchSandbox("unix-v5-ttys", {
    cfg: { vt52Zoom: [true, false, true] }
  });
  crt.quickboot.launch("unix-v5-ttys", true);
  const zoomSets = crt.configSets.filter((p) => p && p.vt52Zoom);
  assert.strictEqual(zoomSets.length, 1,
    "launch() must reset vt52Zoom once for a CRT console");
  assertList(zoomSets[0].vt52Zoom, [false, false, false],
    "a CRT scenario must start with every zoom flag cleared");

  const tty = launchSandbox("rk0", {
    cfg: { vt52Zoom: [true, false, false] }
  });
  tty.quickboot.launch("rk0", true);
  const ttyZoomSets = tty.configSets.filter((p) => p && p.vt52Zoom);
  assertList(ttyZoomSets, [],
    "a teletype scenario must not touch vt52Zoom");

  console.log("quickboot-crt-zoom: OK (CRT starts unzoomed, teletype untouched)");
}

// ie15N2 is a LIVE per-terminal option (Config.ie15N2): the quick-boot
// profile carries it, hardwareDirty() never asks for a reload because of it,
// and liveProfile() reports the change so launch() can Config.set() it.
function testIe15N2LiveProfile() {
  const sandbox = { console, window: {}, setTimeout };
  vm.createContext(sandbox);
  for (const file of [OSBOOT_PATH, SOURCE_PATH, QB_SOURCE_PATH]) {
    vm.runInContext(fs.readFileSync(file, "utf8"), sandbox);
  }
  const QuickBoot = sandbox.QuickBoot;
  const plain = (value) => JSON.parse(JSON.stringify(value));
  const base = { consoleType: "ie15", printer: false, vt11: false,
    ie15N2: [false, false, false] };
  const profile = { console: "ie15", printer: false, vt11: false,
    forceUpperCaseOut: null, ie15N2: [true, true, true] };

  assert.deepStrictEqual(plain(QuickBoot.mergeHardware(base, profile)),
    { consoleType: "ie15", printer: false, vt11: false,
      ie15N2: [true, true, true] },
    "mergeHardware must copy the ie15N2 triple into Config's field name");
  assert.strictEqual(QuickBoot.hardwareDirty(base, profile), false,
    "ie15N2 is live and must not force a layout reload");
  assert.deepStrictEqual(plain(QuickBoot.liveProfile(base, profile)),
    { changed: true, ie15N2: [true, true, true] },
    "liveProfile must report the N2 change");
  assert.deepStrictEqual(plain(QuickBoot.liveProfile(base,
    { ie15N2: [false, false, false] })),
    { changed: false, ie15N2: [false, false, false] },
    "matching N2 slots must report no change");
  assert.strictEqual(QuickBoot.requirementText(profile),
    "15IE-00-013 console (KOI-7 N2) · no printer",
    "the requirement badge should name KOI-7 N2");

  const rafos = OSBOOT.scenarioFor("rafos");
  assert.ok(rafos, "the RAFOS scenario must exist");
  assert.deepStrictEqual(plain(rafos.hardware.ie15N2), [true, true, true],
    "RAFOS must request KOI-7 N2 on the 15IE console");

  console.log("quickboot-ie15-n2: OK (N2 is applied live, no reload)");
}

testConsoleWorkingState();
testLaunchWiring();
testLaunchBootPath();
testAssignmentConflict();
testScenarioMediumBinding();
testCrtZoomReset();
testIe15N2LiveProfile();
