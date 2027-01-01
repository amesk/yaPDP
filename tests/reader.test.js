#!/usr/bin/env node
/**
 * Model 33 ASR paper-tape reader tests.
 *
 * Three layers:
 *   1. Modular: extracts the pure bytesFromFile() helper straight from the
 *      real source (src/reader.js) and verifies .ptap raw bytes, .txt
 *      ASCII mapping and the empty-tape rejection (the .zst path needs the
 *      browser fzstd, so it is only checked structurally).
 *   2. Structural: string checks on the production markup (pdp11.html) —
 *      the #readertape window, the Load tape / Remove tape from reader
 *      buttons, the hidden file input with its accept list, the script tag —
 *      and on css/g60printer.css (the hanging-tape rules),
 *      src/browser-machine.js (the "input drained" signal),
 *      src/pdp11-app.js (mode wiring) and src/snapshots.js (L2 capture/restore).
 *   3. Behaviour (browser): a Puppeteer probe loads a real .ptap into the
 *      reader, checks the hanging tape, the FREE-only Remove button and the
 *      START-mode feed. Run with the dev server on :1170:
 *        node tests/reader.test.js --browser
 *
 * Run with:  node tests/reader.test.js
 *
 * Exit code 0 = all tests passed, non-zero = failure.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const SOURCE_PATH = path.join(__dirname, "..", "src", "reader.js");
const HTML_PATH = path.join(__dirname, "..", "pdp11.html");
const CSS_PATH = path.join(__dirname, "..", "css", "g60printer.css");
const MACHINE_PATH = path.join(__dirname, "..", "src", "browser-machine.js");
const APP_PATH = path.join(__dirname, "..", "src", "pdp11-app.js");
const SNAPSHOTS_PATH = path.join(__dirname, "..", "src", "snapshots.js");

// ------------------------------------------------------------------
// Minimal brace-balancing extractor for a single top-level function.
// ------------------------------------------------------------------
function extractBlock(src, startMarker, tail) {
  const start = src.indexOf(startMarker);
  if (start === -1) {
    throw new Error("marker not found: " + startMarker);
  }
  const open = src.indexOf("{", start);
  let depth = 0;
  let i = open;
  for (; i < src.length; i++) {
    const c = src[i];
    if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) break;
    }
  }
  return src.slice(start, i + 1) + (tail || "");
}

function loadReaderModule() {
  const src = fs.readFileSync(SOURCE_PATH, "utf8");
  // Stub the browser-only bits the module touches at load time.
  const sandbox = {
    window: {},
    document: undefined,
    fzstd: undefined,
    Config: undefined,
    Uint8Array,
    ArrayBuffer,
    TextDecoder,
    console,
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  // The module defines window.tapeReader inside an IIFE; run it and pull the
  // pure helper out of the exposed object.
  vm.runInContext(src, sandbox);
  return sandbox.window.tapeReader;
}

function loadReaderTimerHarness() {
  let now = 10000;
  let nextId = 1;
  const timers = new Map();
  const handlers = {};
  const root = {
    ttyReaderCanFeed: true,
    ttyReaderMode: "stop",
    ttyMode: "line",
    EmulationControl: {
      isPaused: () => !!root._paused,
      register(name, handler) {
        handlers[name] = handler;
        if (root._paused) handler.pause();
        else if (handler["resume-if-needed"]) handler["resume-if-needed"]();
      },
    },
    setTimeout(fn, delay) {
      const id = nextId++;
      timers.set(id, { fn, due: now + delay, delay });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
  };
  root.window = root;
  const sandbox = {
    window: root,
    document: undefined,
    fzstd: undefined,
    Config: { get: () => ({ teletypeSpeed: "authentic" }) },
    Uint8Array, ArrayBuffer, TextDecoder,
    Date: { now: () => now },
    setTimeout: root.setTimeout,
    clearTimeout: root.clearTimeout,
    console,
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(SOURCE_PATH, "utf8"), sandbox);
  function fireNext() {
    const next = Array.from(timers.entries()).sort((a, b) => a[1].due - b[1].due)[0];
    if (!next) throw new Error("no timer is scheduled");
    timers.delete(next[0]);
    now = Math.max(now, next[1].due);
    next[1].fn();
  }
  return {
    reader: root.tapeReader, root, handlers, timers,
    now: () => now,
    advance: (ms) => { now += ms; },
    fireNext,
  };
}

// ------------------------------------------------------------------
// 1. Pure bytesFromFile() behaviour
// ------------------------------------------------------------------
{
  const reader = loadReaderModule();
  assert.ok(reader, "tapeReader exposed");

  // .ptap: raw bytes pass through unchanged.
  const raw = new Uint8Array([0x48, 0x49, 0x0d, 0x00, 0x7f]).buffer;
  const ptap = reader.bytesFromFile(raw, "tape.ptap");
  assert.deepStrictEqual(Array.from(ptap), [0x48, 0x49, 0x0d, 0x00, 0x7f],
    ".ptap bytes pass through unchanged");

  // .txt: characters become 7-bit ASCII codes (CR/LF and FF kept).
  const enc = new TextEncoder();
  const txt = reader.bytesFromFile(enc.encode("HI\r\n\f").buffer, "listing.txt");
  assert.deepStrictEqual(Array.from(txt), [0x48, 0x49, 0x0d, 0x0a, 0x0c],
    ".txt maps characters to 7-bit ASCII");

  // .txt masks to 7 bits (e.g. 'Ä' -> 0xC4 & 0x7F = 0x44).
  const utf = reader.bytesFromFile(enc.encode("Ä").buffer, "u.txt");
  assert.strictEqual(utf[0], 0x44, ".txt bytes are masked to 7 bits");

  // Empty tape is rejected.
  assert.strictEqual(reader.bytesFromFile(new ArrayBuffer(0), "empty.ptap"), null,
    "empty tape rejected");

  // Unknown extension: treated as raw bytes.
  const other = reader.bytesFromFile(raw, "tape.bin");
  assert.deepStrictEqual(Array.from(other), [0x48, 0x49, 0x0d, 0x00, 0x7f],
    "unknown extension treated as raw bytes");

  // .zst without fzstd (Node): rejected cleanly.
  assert.strictEqual(reader.bytesFromFile(raw, "tape.ptap.zst"), null,
    ".zst without fzstd rejected");
  console.log("OK  bytesFromFile (.ptap/.txt/empty/zst-without-fzstd)");
}

// ------------------------------------------------------------------
// 2. Host-pause behaviour: START and AUTO preserve their remaining delay.
// ------------------------------------------------------------------
{
  const h = loadReaderTimerHarness();
  h.reader.loadBytes(new Uint8Array([0x41, 0x42, 0x43]));
  h.root.ttyReaderMode = "start";
  h.reader.setMode("start");
  const startTimer = Array.from(h.timers.values())[0];
  assert.ok(startTimer, "START arms its motor timer");
  const startRemaining = startTimer.due - h.now();
  h.advance(40);
  h.handlers["tape-reader"].pause();
  assert.strictEqual(h.timers.size, 0, "host pause cancels START feed timer");
  assert.strictEqual(h.reader.snapshot().pos, 0, "no byte is consumed while paused");
  assert.strictEqual(h.reader.snapshot().startWaitMs, startRemaining - 40,
    "the snapshot preserves the remaining START interval while paused");
  h.advance(1000);
  h.handlers["tape-reader"].resume();
  const resumedStart = Array.from(h.timers.values())[0];
  assert.strictEqual(resumedStart.due - h.now(), startRemaining - 40,
    "START resumes with the saved remaining delay");
  h.fireNext();
  assert.strictEqual(h.reader.snapshot().pos, 1, "START feeds after its remaining delay");

  const restored = loadReaderTimerHarness();
  restored.reader.restore({
    bytes: [0x61, 0x62], pos: 0, mode: "start",
    startWaitMs: 37, pendingAuto: false
  });
  assert.strictEqual(Array.from(restored.timers.values())[0].due - restored.now(), 37,
    "restoring a snapshot preserves the remaining START interval");

  const a = loadReaderTimerHarness();
  a.reader.loadBytes(new Uint8Array([0x51, 0x52, 0x53]));
  a.root.ttyReaderMode = "auto";
  a.reader.setMode("auto");
  assert.strictEqual(a.reader.snapshot().pos, 1, "AUTO sends its first byte on engagement");
  a.root.onConsoleInputDrained();
  const autoTimer = Array.from(a.timers.values())[0];
  assert.ok(autoTimer, "AUTO arms its pacing timer after input drain");
  const autoRemaining = autoTimer.due - a.now();
  const elapsedBeforePause = a.reader.snapshot().elapsedSinceLastFeed;
  a.advance(35);
  a.handlers["tape-reader"].pause();
  assert.strictEqual(a.timers.size, 0, "host pause cancels AUTO pacing timer");
  assert.strictEqual(a.reader.snapshot().pos, 1, "AUTO does not feed while paused");
  assert.strictEqual(a.reader.snapshot().autoWaitMs, autoRemaining - 35,
    "the snapshot preserves the remaining AUTO delay while host-paused");
  const elapsedAtPause = a.reader.snapshot().elapsedSinceLastFeed;
  assert.strictEqual(elapsedAtPause, elapsedBeforePause + 35,
    "the snapshot records elapsed motor time only up to the pause boundary");
  a.advance(900);
  assert.strictEqual(a.reader.snapshot().elapsedSinceLastFeed, elapsedAtPause,
    "host-paused wall time is excluded from the snapshot's AUTO motor age");
  a.handlers["tape-reader"].resume();
  const resumedAuto = Array.from(a.timers.values())[0];
  assert.strictEqual(resumedAuto.due - a.now(), autoRemaining - 35,
    "AUTO resumes with the saved remaining pacing delay");
  a.fireNext();
  assert.strictEqual(a.reader.snapshot().pos, 2, "AUTO feeds after the remaining delay");
  const immediate = loadReaderTimerHarness();
  immediate.reader.loadBytes(new Uint8Array([0x31, 0x32]));
  immediate.handlers["tape-reader"].pause();
  immediate.root.ttyReaderMode = "auto";
  immediate.reader.setMode("auto");
  assert.strictEqual(immediate.reader.snapshot().pos, 0,
    "AUTO engagement while paused does not feed");
  immediate.handlers["tape-reader"].resume();
  assert.strictEqual(immediate.reader.snapshot().pos, 1,
    "an immediate AUTO byte is delivered on resume without an extra motor delay");
  console.log("OK  reader START/AUTO timers preserve their remaining delay across host pause");
}

// ------------------------------------------------------------------
// 3. Structural checks on the production sources
// ------------------------------------------------------------------
{
  const html = fs.readFileSync(HTML_PATH, "utf8");
  const css = fs.readFileSync(CSS_PATH, "utf8");
  const machine = fs.readFileSync(MACHINE_PATH, "utf8");
  const app = fs.readFileSync(APP_PATH, "utf8");
  const snaps = fs.readFileSync(SNAPSHOTS_PATH, "utf8");
  const src = fs.readFileSync(SOURCE_PATH, "utf8");

  // pdp11.html: the hanging-tape window inside the ASR tape unit, the two
  // operator buttons, the hidden file input with the .ptap/.ptap.zst/.txt
  // accept list, and the script tag.
  assert.ok(html.includes('<div id="readertape"></div>'),
    "pdp11.html has the #readertape window");
  assert.ok(html.includes('id="tty-load-tape"'),
    "pdp11.html has the Load tape button");
  assert.ok(html.includes('id="tty-remove-tape"'),
    "pdp11.html has the Remove tape from reader button");
  {
    // The button also wears the generic .action-secondary hook now (a narrow
    // phone folds it into "More…" — src/action-overflow.js), so match the tag
    // itself rather than a fixed class list; the point is that it STARTS hidden
    // and is toggled by setReaderMode().
    const removeBtn = /<button[^>]*id="tty-remove-tape"[^>]*>/.exec(html);
    assert.ok(removeBtn, "Remove tape from reader starts hidden");
    assert.ok(/\bhidden\b/.test(removeBtn[0]),
      "Remove tape from reader starts hidden");
  }
  assert.ok(html.includes('id="tty-tape-file" accept=".ptap,.ptap.zst,.txt"'),
    "file input accepts .ptap, .ptap.zst and .txt");
  assert.ok(html.includes("src='src/reader.js'"),
    "pdp11.html loads src/reader.js");

  // css/g60printer.css: the reader tape hangs from the artwork's own ReaderTape
  // marker (the reader unit is split into the switch area and the tape) with the
  // same ragged-end treatment as the punched tape.
  assert.ok(css.includes("#readertape"), "css styles #readertape");
  assert.ok(css.includes("var(--tty-rtape-cy)") && css.includes("var(--tty-rtape-cx)"),
    "reader tape hangs on the ReaderTape marker's axis and lower edge");
  assert.ok(css.includes("#readertape__body::after"), "reader tape has the ragged end");
  assert.ok(css.includes(".tty-btn.hidden"), "css hides the Remove tape button");

  // The reader tape shares the punch tape's box rules: a scroll container (the
  // operator scrolls it with the wheel) that paints NO scrollbar, with its own
  // 97px body width — the one-step kick overshoots the tape's rest position,
  // and a painted scrollbar would flash on a short tape. The working tree is
  // checked out with CRLF, so multi-line matching needs normalized newlines.
  const cssNl = css.replace(/\r\n/g, "\n");
  assert.ok(/scrollbar-width:\s*none/.test(cssNl),
    "css must hide the hanging tapes' scrollbars");
  assert.ok(/#readertape::-webkit-scrollbar/.test(cssNl),
    "css must zero the reader tape's WebKit scrollbar");
  assert.ok(/#readertape__body\s*\{[^}]*width:\s*97px/.test(cssNl),
    "#readertape__body must state its own 97px width (no scrollbar reserves it)");

  // browser-machine.js: the core DL11 console input signals "drained" for the
  // AUTO reader (the ConsoleDL11 onDrained seam).
  assert.ok(machine.includes("window.onConsoleInputDrained"),
    "browser-machine.js fires the input-drained signal");

  // pdp11-app.js: the reader switch drives the mechanism and the FREE-only
  // button; X-ON kicks the AUTO reader.
  assert.ok(app.includes("window.tapeReader.setMode"),
    "pdp11-app.js drives the reader on mode change");
  assert.ok(app.includes("tty-remove-tape") &&
    app.includes("mode === 'start' || mode === 'auto'"),
    "pdp11-app.js shows Remove tape only in STOP/FREE");
  assert.ok(app.includes("window.tapeReader.kick"),
    "pdp11-app.js kicks the AUTO reader on X-ON");
  assert.ok(app.includes("tty-load-tape") && app.includes("tty-tape-file"),
    "pdp11-app.js wires the Load tape button + file input");
  assert.ok(app.includes("window.tapeReader.removeTape"),
    "pdp11-app.js wires Remove tape");

  // snapshots.js: the reader tape joins the machine-state capture/restore.
  assert.ok(snaps.includes("readertape: readertape"),
    "snapshots.js captures the reader tape");
  assert.ok(snaps.includes("window.tapeReader.restore"),
    "snapshots.js restores the reader tape");
  assert.ok(!/window\.setReaderMode\(["']stop["']\)/.test(snaps),
    "snapshots.js must not force a restored reader into STOP");
  assert.ok(/mode:\s*window\.ttyReaderMode/.test(src),
    "reader snapshot preserves the operator switch position");
  assert.ok(/xoffPaused:/.test(src),
    "reader snapshot preserves the DC3/X-OFF pause latch");
  assert.ok(/setTtyReaderXoffPaused\(snap\.xoffPaused === true\)/.test(src),
    "reader restore reinstates X-OFF before restoring the switch mode");
  assert.ok(/getTtyReaderXoffPaused/.test(app) &&
    /setTtyReaderXoffPaused/.test(app),
    "pdp11-app.js exposes the CCU X-OFF latch to the reader snapshot");
  assert.ok(/pendingAuto:\s*pendingAuto/.test(src),
    "reader snapshot preserves a paced AUTO feed");
  assert.ok(/autoWaitMs:/.test(src),
    "reader snapshot preserves the remaining AUTO pacing delay");
  assert.ok(/elapsedSinceLastFeed:/.test(src),
    "reader snapshot preserves AUTO motor pacing history");
  assert.ok(/window\.setReaderMode\(mode\)/.test(src),
    "reader restore updates the switch UI and resumes the saved mode");
  assert.ok(/restoredAutoWaiting/.test(src),
    "AUTO/LINE restore waits for the outstanding DL11 drain instead of duplicating input");

  // reader.js itself: the AUTO signal listener is exposed, and the tape is
  // kicked through the punch tape's shared motion model, so both hanging tapes
  // swing alike.
  assert.ok(src.includes('register("tape-reader"'),
    "reader START/AUTO timers subscribe to host pause/resume");
  assert.ok(src.includes("window.onConsoleInputDrained = onDrained"),
    "reader.js exposes the drained listener");
  assert.ok(/window\.paperTape\.tapeKick\(\s*body,\s*1\s*\)/.test(
      src.replace(/\r\n/g, "\n")),
    "reader.js must kick the reader tape through window.paperTape.tapeKick");
  console.log("OK  structural checks (html/css/machine/app/snapshots)");
}

// ------------------------------------------------------------------
// 4. Optional browser behaviour probe (needs the dev server on :1170)
// ------------------------------------------------------------------
async function browserProbe() {
  const puppeteer = require("puppeteer");
  const browser = await puppeteer.launch({ args: ["--no-sandbox"] });
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 800 });
    await page.evaluateOnNewDocument(() => {
      try { localStorage.setItem("yapdp.onboarding.v1", "done"); } catch (e) {}
    });
    await page.goto("http://localhost:1170/pdp11.html", { waitUntil: "load", timeout: 60000 });
    await new Promise((r) => setTimeout(r, 1200));

    // Open the teletype page (the reader lives in the ASR unit there).
    await page.click('[data-page="teletype"]');
    await new Promise((r) => setTimeout(r, 400));

    // Build a real .ptap fixture (36 bytes) and load it through the dialog.
    const fixture = Buffer.from(Array.from({ length: 36 }, (_, i) => 0x41 + (i % 26)));
    const tmp = path.join(require("os").tmpdir(), "reader-fixture.ptap");
    fs.writeFileSync(tmp, fixture);
    const input = await page.$("#tty-tape-file");
    await input.uploadFile(tmp);

    const loaded = await page.evaluate(() => {
      const rows = document.querySelectorAll("#readertape__body .pt-row").length;
      const btnHidden = document.getElementById("tty-remove-tape").classList.contains("hidden");
      const has = window.tapeReader.hasTape();
      return { rows, btnHidden, has };
    });
    assert.strictEqual(loaded.rows, 0,
      "a freshly loaded tape sits INSIDE the reader - nothing hangs out yet");
    assert.strictEqual(loaded.has, true, "the tape is loaded (hasTape)");
    assert.strictEqual(loaded.btnHidden, false,
      "loading forces STOP, so Remove tape is visible right away");
    console.log("OK  browser: tape loaded inside the reader (0 rows out)");

    // Remove tape shows in STOP and FREE (reader paused), hides in START
    // and AUTO (reader running).
    const btnHidden = () => page.evaluate(() =>
      document.getElementById("tty-remove-tape").classList.contains("hidden"));
    assert.strictEqual(await btnHidden(), false, "Remove tape visible in STOP");
    await page.click('[data-reader-mode="free"]');
    assert.strictEqual(await btnHidden(), false, "Remove tape visible in FREE");
    await page.click('[data-reader-mode="start"]');
    assert.strictEqual(await btnHidden(), true, "Remove tape hidden in START");
    await page.click('[data-reader-mode="auto"]');
    assert.strictEqual(await btnHidden(), true, "Remove tape hidden in AUTO");
    await page.click('[data-reader-mode="stop"]');
    assert.strictEqual(await btnHidden(), false, "Remove tape visible again in STOP");
    console.log("OK  browser: Remove tape button STOP/FREE-only");

    // Loading a tape while the reader is running forces STOP.
    await page.click('[data-reader-mode="start"]');
    const reloadInput = await page.$("#tty-tape-file");
    await reloadInput.uploadFile(tmp);
    await new Promise((r) => setTimeout(r, 300));
    const afterReload = await page.evaluate(() => ({
      mode: window.ttyReaderMode,
      rows: document.querySelectorAll("#readertape__body .pt-row").length,
    }));
    assert.strictEqual(afterReload.mode, "stop", "Load tape forces STOP");
    assert.strictEqual(afterReload.rows, 0,
      "a reloaded tape starts inside the reader again (nothing out)");
    console.log("OK  browser: Load tape forces STOP");

    const countRows = () => page.evaluate(() =>
      document.querySelectorAll("#readertape__body .pt-row").length);

    // START feeds: the tape comes OUT of the reader slot and spills downwards
    // (same mechanic as the punched tape), so the row count GROWS.
    await page.click('[data-reader-mode="start"]');
    await new Promise((r) => setTimeout(r, 1500));
    const fed = await page.evaluate(() => {
      const rows = document.querySelectorAll("#readertape__body .pt-row").length;
      const has = window.tapeReader.hasTape();
      return { rows, has };
    });
    assert.ok(fed.rows > 0,
      "START makes the tape come out of the slot (" + fed.rows + " rows out)");
    console.log("OK  browser: START feeds, tape comes out of the slot (" +
      fed.rows + " rows out)");

    // LOCAL: the tape becomes paper text only — nothing reaches the DL11.
    // Spy on dlReceiveQueue and count characters actually rendered on paper
    // via the render hook (the machine is halted, so only the reader prints).
    await page.click('[data-reader-mode="stop"]');
    await page.click('[data-tty-mode="local"]');
    await new Promise((r) => setTimeout(r, 200));
    await page.evaluate(() => {
      window.__dlCalls = 0;
      window.__rendered = 0;
      window.__dbg = [];
      const original = window.dlReceiveQueue;
      window.dlReceiveQueue = function () {
        window.__dlCalls++;
        return original.apply(null, arguments);
      };
      window.__consoleRenderHook = function (code) {
        window.__rendered++;
        window.__dbg.push(code);
      };
    });
    // Let the printer's queue drain from the earlier LINE test, then reset
    // the render counter so it counts only the LOCAL read.
    await new Promise((r) => setTimeout(r, 1000));
    await page.evaluate(() => { window.__rendered = 0; });
    const localBefore = await countRows();
    await page.click('[data-reader-mode="start"]');
    await new Promise((r) => setTimeout(r, 1500));
    // Stop the reader FIRST, then measure: the row count is only stable
    // once the reader is stopped (a byte can slip in between a measurement
    // and the stop click). Then wait for the paper printer's paced queue to
    // drain (__rendered stabilises) before comparing rendered vs consumed.
    await page.click('[data-reader-mode="stop"]');
    let localRendered = -1, prevRendered = -2;
    const drainStart = Date.now();
    while (Date.now() - drainStart < 5000) {
      localRendered = await page.evaluate(() => window.__rendered);
      if (localRendered === prevRendered) break;
      prevRendered = localRendered;
      await new Promise((r) => setTimeout(r, 200));
    }
    const local = await page.evaluate(() => ({
      rows: document.querySelectorAll("#readertape__body .pt-row").length,
      dlCalls: window.__dlCalls,
    }));
    const localConsumed = local.rows - localBefore;
    assert.ok(localConsumed > 5, "LOCAL read rows (" + localConsumed + ")");
    assert.strictEqual(local.dlCalls, 0,
      "LOCAL sends nothing to the machine (dlReceiveQueue calls: " + local.dlCalls + ")");
    const dbg = await page.evaluate(() =>
      window.__dbg.map((c) => String.fromCharCode(c)).join(""));
    assert.strictEqual(localRendered, localConsumed,
      "LOCAL printed every read byte on paper (" + localRendered + " of " + localConsumed + ", dbg: " + dbg + ")");
    await page.click('[data-reader-mode="stop"]');
    await page.click('[data-tty-mode="line"]');
    await new Promise((r) => setTimeout(r, 200));
    console.log("OK  browser: LOCAL tape-to-paper copy, no DL11 traffic");

    // AUTO: one byte goes out immediately on engagement; the next byte
    // follows the DL11 "input drained" signal. The machine here is halted,
    // so the receiver never frees on its own — drive the signal directly to
    // verify the handshake chain deterministically. The paced feed runs on
    // the reader-motor timer (~100ms), so wait for the row count to move
    // instead of a fixed sleep (a fixed sleep flakes under load).
    const waitForRows = async (target, timeoutMs) => {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        const rows = await countRows();
        if (rows >= target) return rows;
        await new Promise((r) => setTimeout(r, 50));
      }
      return countRows();
    };
    await page.click('[data-reader-mode="stop"]');
    const beforeAuto = await countRows();
    await page.click('[data-reader-mode="auto"]');
    const afterKick = await waitForRows(beforeAuto + 1, 2000);
    assert.strictEqual(afterKick, beforeAuto + 1,
      "AUTO sends one byte on engagement");

    // Drained signal -> the next byte goes out.
    await page.evaluate(() => window.onConsoleInputDrained());
    const afterDrained = await waitForRows(afterKick + 1, 2000);
    assert.strictEqual(afterDrained, afterKick + 1,
      "AUTO feeds one byte per drained signal");

    // DC3 (X-OFF) pauses the AUTO reader; drained signals feed nothing.
    await page.evaluate(() => window.g60ConsoleWrite(0x13));
    await page.evaluate(() => window.onConsoleInputDrained());
    await new Promise((r) => setTimeout(r, 250));
    const afterXoff = await countRows();
    assert.strictEqual(afterXoff, afterDrained,
      "DC3/X-OFF pauses the AUTO reader");

    // DC1 (X-ON) resumes: one byte goes out again.
    await page.evaluate(() => window.g60ConsoleWrite(0x11));
    const afterXon = await waitForRows(afterXoff + 1, 2000);
    assert.strictEqual(afterXon, afterXoff + 1,
      "DC1/X-ON resumes the AUTO reader");
    console.log("OK  browser: AUTO per-byte handshake + X-ON/X-OFF");

    // Tape-to-tape duplication: punch ON + reader START punches every
    // read byte onto the output tape (the classic ASR copy trick).
    // Load a fresh tape first (the AUTO tests nearly consumed the old one).
    // Duplication runs in LOCAL: the reader drives the printer, and the
    // punch (on the same local loop) duplicates every byte onto the output
    // tape — the classic ASR copy, no computer involved.
    await page.click('[data-reader-mode="stop"]');
    await page.click('[data-tty-mode="local"]');
    await new Promise((r) => setTimeout(r, 200));
    const input2 = await page.$("#tty-tape-file");
    await input2.uploadFile(tmp);
    await new Promise((r) => setTimeout(r, 400));
    await page.evaluate(() => {
      if (window.paperTape && typeof window.paperTape.clear === "function") {
        window.paperTape.clear();
      }
      window.__rendered = 0;
    });
    await page.click("#punch-on");
    await new Promise((r) => setTimeout(r, 200));
    const dupBefore = await countRows();
    await page.click('[data-reader-mode="start"]');
    await new Promise((r) => setTimeout(r, 1200));
    await page.click('[data-reader-mode="stop"]');
    await new Promise((r) => setTimeout(r, 700));
    const dup = await page.evaluate(() => ({
      readerRows: document.querySelectorAll("#readertape__body .pt-row").length,
      punchRows: document.querySelectorAll("#punchtape__body .pt-row").length,
      rendered: window.__rendered,
    }));
    const dupConsumed = dup.readerRows - dupBefore;
    assert.ok(dupConsumed > 3, "duplication read rows (" + dupConsumed + ")");
    // Nothing is punched automatically: the tape holds one row per
    // duplicated byte and nothing else. (A leader is the operator's business
    // — punched by hand with Ctrl+@ — so it must not appear here.)
    assert.strictEqual(dup.punchRows, dupConsumed,
      "punch duplicated every read byte (" + dup.punchRows + " rows for " +
      dupConsumed + " bytes)");
    await page.click("#punch-off");
    console.log("OK  browser: punch duplicates the read tape (tape-to-tape)");

    // LINE with a halted machine: the reader sends bytes to the DL11 but
    // prints nothing locally — the guest's echo is the only print (BASIC
    // would otherwise double every entered character). The halted machine
    // echoes nothing, so rendered must stay 0.
    await page.click('[data-reader-mode="stop"]');
    // Tear off the punched tape first: a hanging punched tape passes in
    // front of the reader switch (authentic), so the switch is only
    // reachable once the tape is off.
    await page.evaluate(() => {
      if (window.paperTape && typeof window.paperTape.clear === "function") {
        window.paperTape.clear();
      }
    });
    await page.click('[data-tty-mode="line"]');
    await new Promise((r) => setTimeout(r, 200));
    const input3 = await page.$("#tty-tape-file");
    await input3.uploadFile(tmp);
    await new Promise((r) => setTimeout(r, 400));
    await page.evaluate(() => {
      window.__dlCalls = 0;
      window.__rendered = 0;
    });
    const lineBefore = await countRows();
    await page.click('[data-reader-mode="start"]');
    await new Promise((r) => setTimeout(r, 1200));
    await page.click('[data-reader-mode="stop"]');
    await new Promise((r) => setTimeout(r, 700));
    const line = await page.evaluate(() => ({
      rows: document.querySelectorAll("#readertape__body .pt-row").length,
      dlCalls: window.__dlCalls,
      rendered: window.__rendered,
    }));
    const lineConsumed = line.rows - lineBefore;
    assert.ok(lineConsumed > 3, "LINE read rows (" + lineConsumed + ")");
    assert.strictEqual(line.dlCalls, lineConsumed,
      "LINE sent every byte to the machine (" + line.dlCalls + " of " + lineConsumed + ")");
    assert.strictEqual(line.rendered, 0,
      "LINE prints nothing locally (echo prints; rendered: " + line.rendered + ")");
    console.log("OK  browser: LINE sends to the machine, no local print");

    // Remove tape in FREE clears the reader.
    await page.click('[data-reader-mode="free"]');
    await page.click("#tty-remove-tape");
    const cleared = await page.evaluate(() => ({
      rows: document.querySelectorAll("#readertape__body .pt-row").length,
      has: window.tapeReader.hasTape(),
    }));
    assert.strictEqual(cleared.rows, 0, "reader empty after Remove tape");
    assert.strictEqual(cleared.has, false, "no tape after Remove tape");
    console.log("OK  browser: Remove tape clears the reader");
  } finally {
    await browser.close();
  }
}

if (process.argv.includes("--browser")) {
  browserProbe().then(() => {
    console.log("ALL BROWSER PROBES PASSED");
  }).catch((e) => {
    console.error("BROWSER PROBE FAILED:", e.message);
    process.exit(1);
  });
} else {
  console.log("All reader tests passed.");
}
