#!/usr/bin/env node
/**
 * SnapshotStore modular tests.
 *
 * Extracts the SnapshotStore IIFE from the real src/snapshots.js and runs
 * it in an isolated VM context with:
 *   - a fake in-memory IndexedDB (same stub pattern as diskstore.test.js)
 *   - a minimal CPU stub (registers + memory as Uint16Array)
 *   - native CompressionStream/DecompressionStream (Node >= 18)
 *
 * Run with:  node tests/snapshotstore.test.js
 */
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");
const { ImageFingerprint } = require("../src/imagefingerprint.js");
const SnapshotService = require("../src/snapshot-service.js");
const MediaLifecycleLock = require("../src/media-lifecycle-lock.js");

const SOURCE_PATH = path.join(__dirname, "..", "src", "snapshots.js");
const STATE_FORMAT_PATH = path.join(__dirname, "..", "src", "state-format.js");
const SF_SOURCE = fs.readFileSync(STATE_FORMAT_PATH, "utf8");
// src/state-frame.js — the frame contract (zstd / gzip / bare) the store reads
// its .state bytes through. Loaded into the sandbox after state-format.js, in
// the same order the page loads them.
const STATE_FRAME_PATH = path.join(__dirname, "..", "src", "state-frame.js");
const FRAME_SOURCE = fs.readFileSync(STATE_FRAME_PATH, "utf8");

// ------------------------------------------------------------------
// Extract the SnapshotStore IIFE (balanced braces)
// ------------------------------------------------------------------
function extractIIFE(src, startMarker) {
  const start = src.indexOf(startMarker);
  if (start === -1) throw new Error("marker not found: " + startMarker);
  const braceOpen = src.indexOf("{", start);
  let depth = 0;
  for (let i = braceOpen; i < src.length; i++) {
    const c = src[i];
    if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) {
        // IIFE ends with })(); — swallow the trailing call too
        return src.slice(start, i + 2 + 2); // "})();" is 4 chars from '}'
      }
    }
  }
  throw new Error("unbalanced braces for: " + startMarker);
}

// ------------------------------------------------------------------
// Fake in-memory IndexedDB (auto-fires onsuccess via setTimeout)
// ------------------------------------------------------------------
function makeFakeIndexedDB() {
  const store = new Map();

  const objectStore = {
    put(value, key) { store.set(key, value); },
    get(key) {
      const req = { onsuccess: null, onerror: null, result: store.get(key) };
      setTimeout(() => { if (req.onsuccess) req.onsuccess(); }, 0);
      return req;
    },
    getAll() {
      const req = { onsuccess: null, onerror: null, result: Array.from(store.values()) };
      setTimeout(() => { if (req.onsuccess) req.onsuccess(); }, 0);
      return req;
    },
    delete(key) { store.delete(key); },
    clear() { store.clear(); },
    _store: store
  };

  const fakeDB = {
    objectStoreNames: { contains: () => true },
    createObjectStore: () => objectStore,
    transaction: () => {
      const tx = { oncomplete: null, onerror: null };
      setTimeout(() => { if (tx.oncomplete) tx.oncomplete(); }, 0);
      tx.objectStore = () => objectStore;
      return tx;
    }
  };

  const req = { result: fakeDB, onupgradeneeded: null, onsuccess: null, onerror: null };
  const indexedDB = {
    open: () => {
      setTimeout(() => { if (req.onsuccess) req.onsuccess(); }, 0);
      return req;
    },
    _store: store
  };
  return indexedDB;
}

// Minimal in-memory DiskStore: enough of the production surface for the
// machine-state tests to exercise the write-back OVERLAY (the blocks a guest
// wrote, e.g. COPY onto a disk) through save/export/import/restore. The real
// module normalises block bytes on restore (src/diskstore.js); this double
// mirrors that so a broken serialisation in src/snapshots.js is what a test
// failure points at.
function makeFakeDiskStore() {
  const images = new Map(); // url -> { fp, blocks: Map(block -> Uint8Array) }
  function image(url) {
    let im = images.get(url);
    if (!im) { im = { fp: null, blocks: new Map() }; images.set(url, im); }
    return im;
  }
  function normalizeBytes(v) {
    if (v instanceof Uint8Array) return new Uint8Array(v);
    if (Array.isArray(v)) return Uint8Array.from(v);
    if (v && typeof v === "object") return new Uint8Array(Object.values(v));
    return new Uint8Array(0);
  }
  return {
    IMAGE_VERSION: "0.1.0",
    // test helpers
    setBlock(url, block, bytes) { image(url).blocks.set(block, Uint8Array.from(bytes)); },
    getBlockBytes(url, block) {
      const im = images.get(url);
      const b = im && im.blocks.get(block);
      return b ? Uint8Array.from(b) : undefined;
    },
    setFingerprint(url, fp) { image(url).fp = fp; },
    // production-facing API
    fingerprintOf(url) { const im = images.get(url); return im ? im.fp : null; },
    captureOverlay() {
      const out = {};
      images.forEach((im, url) => {
        if (im.blocks.size === 0) return;
        const blocks = {};
        im.blocks.forEach((bytes, b) => { blocks[b] = Uint8Array.from(bytes); });
        out[url] = { v: im.fp, blocks: blocks };
      });
      return Promise.resolve(out);
    },
    restoreOverlay(overlay) {
      if (!overlay || typeof overlay !== "object") return Promise.resolve();
      Object.keys(overlay).forEach((url) => {
        const rec = overlay[url] || {};
        const im = image(url);
        im.blocks = new Map();
        const raw = rec.blocks || {};
        Object.keys(raw).forEach((b) => {
          im.blocks.set(parseInt(b, 10), normalizeBytes(raw[b]));
        });
        if (rec.v !== undefined) im.fp = rec.v;
      });
      return Promise.resolve();
    },
    clearAll() { images.forEach((im) => { im.blocks = new Map(); }); return Promise.resolve(); },
  };
}

function buildSandbox() {
  const fakeIDB = makeFakeIndexedDB();
  const cpu = {
    runState: 3, // STATE_HALT
    PSW: 0xf,
    registerVal: new Uint16Array(8),
    registerAlt: new Uint16Array(6),
    stackPointer: new Uint16Array(4),
    mmuPAR: new Uint16Array(64),
    mmuPDR: new Uint16Array(64),
    unibusMap: new Uint32Array(32),
    memory: new Uint16Array(4096), // small test RAM
    MMR0: 0,
    flagC: NaN,
    displayAddress: 0,
  };
  // Fill memory with a known pattern.
  for (let i = 0; i < cpu.memory.length; i++) cpu.memory[i] = (i * 7) & 0xffff;

  return {
    console,
    Uint8Array, Uint16Array, Uint32Array, ArrayBuffer, DataView,
    Map, Set, Promise,
    setTimeout, clearTimeout, setInterval: () => 0,
    indexedDB: fakeIDB,
    CompressionStream, DecompressionStream,
    // src/state-format.js — the shared container (loaded into the sandbox by
    // loadSnapshotStore; declared here so captureMemory can reach it).
    StateFormat: undefined,
    // src/state-frame.js — the frame around that container, same treatment.
    StateFrame: undefined,
    Response,
    // The page resolves a relative ?state= against location.href and compares
    // origins for the bundled-state path, so the sandbox needs the same URL
    // implementation the browser has (a vm context does not get it for free).
    URL,
    TextEncoder, TextDecoder,
    STATE_HALT: 3,
    STATE_RUN: 0,
    STATE_WAIT: 2,
    EmulationControl: {
      _leases: 0,
      _userPaused: false,
      isPaused() { return this._userPaused || this._leases > 0; },
      acquirePause() {
        this._leases++;
        let released = false;
        return () => {
          if (released) return false;
          released = true;
          this._leases--;
          return true;
        };
      },
    },
    CPU: cpu,
    DataLoader: {
      _resources: new Map(),
      list: () => ["rk0.dsk", "rk1.dsk"],
      get(url) {
        const bytes = this._resources.get(url);
        return bytes ? new Uint8Array(bytes) : null;
      },
      has(url) { return this._resources.has(url); },
      mount(url, bytes) { this._resources.set(url, new Uint8Array(bytes)); },
    },
    iopage: {
      _devices: { "17777560": { rcsr: 0x80, iMask: 0 }, "17777400": { rkcs: 0x80, iMask: 1 } },
      snapshotDevices() { return JSON.parse(JSON.stringify(this._devices)); },
      restoreDevices(state) { this._devices = JSON.parse(JSON.stringify(state)); },
    },
    ImageFingerprint,
    DiskStore: makeFakeDiskStore(),
    Config: {
      _cfg: { consoleType: "teletype", userTerminals: 0, printer: false, vt11: false },
      get() { return Object.assign({}, this._cfg); },
      set(patch) { Object.assign(this._cfg, patch); },
    },
    localStorage: {
      _m: new Map(),
      getItem(k) { return this._m.has(k) ? this._m.get(k) : null; },
      setItem(k, v) { this._m.set(k, String(v)); },
      removeItem(k) { this._m.delete(k); },
    },
    location: { reload: () => { /* no-op in tests */ } },
    document: {
      getElementById: () => null,
      addEventListener: () => {},
    },
    window: {
      ttyMode: "line",
      setTtyMode(mode) { this.ttyMode = mode; },
      paperTape: {
        _buffer: [0x11, 0x22, 0x33],
        snapshot() { return { buffer: this._buffer.slice() }; },
        restore(state) {
          // Production snapshots now carry { buffer, armedDepth }; retain
          // compatibility with legacy snapshots that stored the byte array.
          const bytes = Array.isArray(state) ? state : state && state.buffer;
          this._buffer = bytes ? bytes.slice() : [];
        },
      },
      g60printer: {
        _state: { rows: [] },
        snapshot() { return JSON.parse(JSON.stringify(this._state)); },
        restore(state) { this._state = JSON.parse(JSON.stringify(state)); },
      },
    },
  };
}

// Run the extracted IIFE in the sandbox and return the module.
function loadSnapshotStore(sb) {
  const src = fs.readFileSync(SOURCE_PATH, "utf8");
  const code = extractIIFE(src, "var SnapshotStore = (() => {");
  sb.SnapshotService = SnapshotService;
  sb.window.__yapdpMediaLifecycleLock = MediaLifecycleLock.create();
  vm.createContext(sb);
  // The shared state container first: SnapshotStore delegates the FORMAT to
  // it (src/state-format.js), so it must be in the sandbox before the store.
  // We also expose it on the sandbox object so the test can drive it directly.
  vm.runInContext(SF_SOURCE, sb);
  sb.StateFormat = vm.runInContext("StateFormat", sb);
  // The frame contract next: the store reads .state bytes (zstd, gzip, or a
  // bare container) through it, so it must be there before the store.
  vm.runInContext(FRAME_SOURCE, sb);
  sb.StateFrame = vm.runInContext("StateFrame", sb);
  vm.runInContext(code, sb);
  return sb.SnapshotStore;
}

async function run() {
  // ---- Test 1: save() captures CPU + RAM, list() shows it -----------
  {
    const sb = buildSandbox();
    const SS = loadSnapshotStore(sb);
    const snap = await SS.save("test snapshot");
    assert.ok(snap.id, "snapshot has id");
    assert.strictEqual(snap.name, "test snapshot");
    assert.strictEqual(snap.schemaVersion, SS.SCHEMA_VERSION);
    assert.strictEqual(snap.asrMode, "line", "ASR CCU defaults to LINE and is captured");
    // Image identity is now COMPUTED (a fingerprint per mounted url), not a
    // hand-maintained version string. No DiskStore in this sandbox means no
    // fingerprints were learned, which is recorded as an empty map — and an
    // empty map, like an unknown fingerprint, never refuses a restore.
    // (deepStrictEqual would compare prototypes across the VM realm)
    assert.strictEqual(Object.keys(snap.imageFingerprints || {}).length, 0);
    assert.deepStrictEqual(snap.mounted, ["rk0.dsk", "rk1.dsk"]);
    assert.ok(snap.memory.data instanceof ArrayBuffer, "RAM is ArrayBuffer");
    assert.strictEqual(snap.memory.format, "gzip");
    assert.deepStrictEqual(snap.devices, {
      "17777560": { rcsr: 0x80, iMask: 0 },
      "17777400": { rkcs: 0x80, iMask: 1 },
    }, "devices captured (L2)");

    const items = await SS.list();
    assert.strictEqual(items.length, 1);
    assert.strictEqual(items[0].name, "test snapshot");
    console.log("PASS test 1: save() captures CPU/RAM/mounted, list() works");
  }

  // ---- Test 2: rename / remove --------------------------------------
  {
    const sb = buildSandbox();
    const SS = loadSnapshotStore(sb);
    const snap = await SS.save("original");
    await SS.rename(snap.id, "renamed");
    let items = await SS.list();
    assert.strictEqual(items[0].name, "renamed");

    await SS.remove(snap.id);
    items = await SS.list();
    assert.strictEqual(items.length, 0);
    console.log("PASS test 2: rename + remove");
  }

  // ---- Test 3: restore() puts CPU + RAM back -------------------------
  {
    const sb = buildSandbox();
    const SS = loadSnapshotStore(sb);

    // Mutate the machine after the snapshot.
    sb.CPU.registerVal[7] = 0x1234; // PC
    sb.CPU.PSW = 0x1f;
    sb.CPU.memory[100] = 0xDEAD;

    const snap = await SS.save("pre-mutation");
    // Older/prepared states may not contain captured teletype paper. A restore
    // must clear paper left by the previously loaded guest instead of retaining
    // its output.
    delete snap.teletypepaper;
    sb.window.g60printer._state = { rows: [{ text: "SPACE INVADERS" }] };
    sb.CPU.registerVal[7] = 0x9999;
    sb.CPU.PSW = 0;
    sb.CPU.memory[100] = 0;

    const ok = await SS.restore(snap);
    assert.strictEqual(ok, true);
    assert.deepStrictEqual(sb.window.g60printer._state.rows, [],
      "restore without teletype paper clears output from the previous guest");
    assert.strictEqual(sb.CPU.registerVal[7], 0x1234, "PC restored");
    assert.strictEqual(sb.CPU.PSW, 0x1f, "PSW restored");
    assert.strictEqual(sb.CPU.memory[100], 0xDEAD, "RAM restored");
    assert.strictEqual(sb.window.ttyMode, "line", "ASR CCU selector restored");
    // Whole RAM must match the pre-mutation pattern.
    assert.strictEqual(sb.CPU.memory[0], 0, "mem[0] restored from pattern");
    assert.strictEqual(sb.CPU.memory[1], 7, "mem[1] restored from pattern");
    console.log("PASS test 3: restore() restores CPU + full RAM");
  }

  // ---- Test 3b: ASR CCU OFF state is restored as a real interlock ----
  {
    const sb = buildSandbox();
    const SS = loadSnapshotStore(sb);
    sb.window.ttyMode = "off";
    const snap = await SS.save("ASR switched off");
    assert.strictEqual(snap.asrMode, "off", "OFF selector captured");

    sb.window.ttyMode = "local";
    await SS.restore(snap);
    assert.strictEqual(sb.window.ttyMode, "off",
      "restore reapplies OFF through the peripheral control path");

    // Old shared states have no asrMode. They must not inherit a stale OFF
    // selector from the machine that happened to be active before restore.
    delete snap.asrMode;
    sb.window.ttyMode = "off";
    await SS.restore(snap);
    assert.strictEqual(sb.window.ttyMode, "line",
      "legacy states default to the powered LINE position");
    console.log("PASS test 3b: ASR CCU OFF selector and legacy default");
  }

  // ---- Test 4: restore() with raw (non-gzip) memory ------------------
  {
    const sb = buildSandbox();
    const SS = loadSnapshotStore(sb);
    // Build a raw snapshot manually: RAM words -> little-endian bytes.
    const words = sb.CPU.memory;
    const raw = new Uint8Array(words.length * 2);
    for (let i = 0; i < words.length; i++) {
      raw[i * 2] = words[i] & 0xff;
      raw[i * 2 + 1] = words[i] >>> 8;
    }
    const snap = {
      id: "snap-raw",
      name: "raw test",
      createdAt: Date.now(),
      schemaVersion: SS.SCHEMA_VERSION,
      imageVersion: "0.1.0",
      cpu: { runState: 3, PSW: 0xf, registerVal: { t: "u16", d: Array.from(new Uint16Array(8)) } },
      memory: { format: "raw", data: raw.buffer },
      mounted: [],
    };
    sb.CPU.memory[50] = 0xABCD;
    await SS.restore(snap);
    assert.strictEqual(sb.CPU.memory[50], (50 * 7) & 0xffff, "raw restore works");
    assert.strictEqual(sb.CPU.PSW, 0xf, "cpu fields restored from raw snapshot");
    console.log("PASS test 4: restore() raw memory path");
  }

  // ---- Test 5: load() sets pending key, init() applies it ------------
  {
    const sb = buildSandbox();
    const SS = loadSnapshotStore(sb);
    sb.CPU.registerVal[0] = 0x7777; // state to persist
    const snap = await SS.save("pending test");

    // "Reload": pending key set, then machine state changes before init
    // runs (as it would on a fresh page).
    await SS.load(snap.id);
    assert.ok(sb.localStorage.getItem("yapdp-pending-snapshot"), "pending key set");

    sb.CPU.registerVal[0] = 0; // machine changed before init
    const applied = await SS.init();
    assert.strictEqual(applied, true, "init applied pending snapshot");
    assert.strictEqual(sb.localStorage.getItem("yapdp-pending-snapshot"), null, "pending cleared");
    assert.strictEqual(sb.CPU.registerVal[0], 0x7777, "register restored via init");
    console.log("PASS test 5: load() + init() pending flow");
  }

  // ---- Test 6: MAX_SNAPSHOTS bounds the store ------------------------
  {
    const sb = buildSandbox();
    const SS = loadSnapshotStore(sb);
    for (let i = 0; i < 12; i++) {
      await SS.save("snap " + i);
    }
    const items = await SS.list();
    assert.strictEqual(items.length, 10, "store capped at MAX_SNAPSHOTS");
    console.log("PASS test 6: MAX_SNAPSHOTS bound");
  }

  // ---- Test 7: restore() applies device registers (L2) ---------------
  {
    const sb = buildSandbox();
    const SS = loadSnapshotStore(sb);

    const snap = await SS.save("device test");
    assert.deepStrictEqual(snap.devices["17777400"], { rkcs: 0x80, iMask: 1 });

    // Mutate device state, then restore.
    sb.iopage._devices["17777400"] = { rkcs: 0, iMask: 0 };
    await SS.restore(snap);
    assert.deepStrictEqual(sb.iopage._devices["17777400"], { rkcs: 0x80, iMask: 1 }, "device regs restored");
    console.log("PASS test 7: restore() applies device registers (L2)");
  }

  // ---- Test 8: punched tape captured + restored (L2) ------------------
  {
    const sb = buildSandbox();
    const SS = loadSnapshotStore(sb);

    const snap = await SS.save("tape test");
    assert.deepStrictEqual(snap.punchtape, { buffer: [0x11, 0x22, 0x33] }, "tape captured");

    // Mutate tape, then restore.
    sb.window.paperTape._buffer = [0xFF];
    await SS.restore(snap);
    assert.deepStrictEqual(sb.window.paperTape._buffer, [0x11, 0x22, 0x33], "tape restored");
    console.log("PASS test 8: punched tape captured + restored (L2)");
  }

  // ---- Test 9: snapshot captures the structural config (device set) ---
  {
    const sb = buildSandbox();
    const SS = loadSnapshotStore(sb);

    sb.Config.set({ consoleType: "vt52", userTerminals: 1, printer: true, vt11: true });
    const snap = await SS.save("config test");
    // JSON round-trip: snap.config is created inside the VM realm, so its
    // prototype differs from a host literal (deepStrictEqual would fail).
    assert.deepStrictEqual(JSON.parse(JSON.stringify(snap.config)), {
      consoleType: "vt52", userTerminals: 1, printer: true, vt11: true,
    }, "structural config captured");
    console.log("PASS test 9: snapshot captures structural config");
  }

  // ---- Test 10: load() applies a differing hardware config -----------
  // Simulates: snapshot saved with a printer/VT52 console, then the user
  // quick-boots another OS (which changes consoleType/printer). load() must
  // apply the snapshot's config before the single reload, so the next boot
  // (init) restores with the correct device set.
  {
    const sb = buildSandbox();
    const SS = loadSnapshotStore(sb);

    sb.Config.set({ consoleType: "vt52", userTerminals: 1, printer: true, vt11: true });
    sb.CPU.registerVal[0] = 0x4242;
    const snap = await SS.save("hw test");

    // User then quick-boots another OS: hardware config changes.
    sb.Config.set({ consoleType: "teletype", userTerminals: 0, printer: false, vt11: false });
    sb.CPU.registerVal[0] = 0;

    let reloads = 0;
    sb.location.reload = () => { reloads++; };

    await SS.load(snap.id);
    assert.strictEqual(reloads, 1, "load() reloads once");
    assert.ok(sb.localStorage.getItem("yapdp-pending-snapshot"), "pending key set for next boot");
    assert.deepStrictEqual(sb.Config.get(), {
      consoleType: "vt52", userTerminals: 1, printer: true, vt11: true,
    }, "snapshot hardware config applied before reload");

    // Next boot: config now matches, init restores directly.
    const applied = await SS.init();
    assert.strictEqual(applied, true, "init restores on the next boot");
    assert.strictEqual(reloads, 1, "no extra reload from init");
    assert.strictEqual(sb.localStorage.getItem("yapdp-pending-snapshot"), null, "pending cleared");
    assert.strictEqual(sb.CPU.registerVal[0], 0x4242, "register restored after config applied");
    console.log("PASS test 10: load() applies differing hardware config before reload");
  }

  // ---- Test 10b: init() safety net for config mismatch ----------------
  // If the pending snapshot was queued by something other than load() (or
  // the config changed between load() and boot), init() itself must apply
  // the snapshot's config, reload and keep the pending key.
  {
    const sb = buildSandbox();
    const SS = loadSnapshotStore(sb);

    sb.Config.set({ consoleType: "vt52", userTerminals: 1, printer: true, vt11: true });
    sb.CPU.registerVal[0] = 0x5151;
    const snap = await SS.save("hw test 2");

    // Config changed after the snapshot was queued (e.g. quickboot raced).
    sb.Config.set({ consoleType: "teletype", userTerminals: 0, printer: false, vt11: false });
    sb.CPU.registerVal[0] = 0;

    let reloads = 0;
    sb.location.reload = () => { reloads++; };

    // Queue the pending snapshot directly (bypassing load()).
    sb.localStorage.setItem("yapdp-pending-snapshot", snap.id);
    const applied = await SS.init();
    assert.strictEqual(applied, false, "init defers restore on config mismatch");
    assert.strictEqual(reloads, 1, "init reloads to apply the device set");
    assert.ok(sb.localStorage.getItem("yapdp-pending-snapshot"), "pending key kept for second boot");
    assert.deepStrictEqual(sb.Config.get(), {
      consoleType: "vt52", userTerminals: 1, printer: true, vt11: true,
    }, "snapshot hardware config applied by init");

    // Second boot: config matches, restore proceeds.
    const applied2 = await SS.init();
    assert.strictEqual(applied2, true, "second boot restores");
    assert.strictEqual(sb.localStorage.getItem("yapdp-pending-snapshot"), null, "pending cleared");
    assert.strictEqual(sb.CPU.registerVal[0], 0x5151, "register restored after config applied");
    console.log("PASS test 10b: init() safety net applies config + keeps pending");
  }

  // ---- Test 11: old snapshots without config stay backward compatible --
  {
    const sb = buildSandbox();
    const SS = loadSnapshotStore(sb);

    sb.Config.set({ consoleType: "vt52", userTerminals: 1, printer: true, vt11: true });
    sb.CPU.registerVal[0] = 0x5151;
    const snap = await SS.save("old-style");
    delete snap.config; // simulate a pre-config snapshot

    sb.CPU.registerVal[0] = 0;
    let reloads = 0;
    sb.location.reload = () => { reloads++; };

    const ok = await SS.restore(snap);
    assert.strictEqual(ok, true, "restore works without config field");
    assert.strictEqual(reloads, 0, "no reload for snapshots without config");
    assert.strictEqual(sb.CPU.registerVal[0], 0x5151, "state restored");
    console.log("PASS test 11: snapshots without config field restore as before");
  }

  // ---- Test 12: save() with steps stores steps in the snapshot ----------
  {
    const sb = buildSandbox();
    const SS = loadSnapshotStore(sb);
    const testSteps = [{ send: "root" }, { waitFor: "login:" }];
    const snap = await SS.save("with steps", testSteps, "test steps");
    assert.deepStrictEqual(snap.steps, testSteps, "steps stored in snapshot");
    assert.strictEqual(snap.stepsMessage, "test steps", "stepsMessage stored in snapshot");
    console.log("PASS test 12: save() with steps stores steps in snapshot");
  }

  // ---- Test 13: save() without steps leaves steps as null ---------------
  {
    const sb = buildSandbox();
    const SS = loadSnapshotStore(sb);
    const snap = await SS.save("no steps");
    assert.strictEqual(snap.steps, null, "steps is null when not provided");
    assert.strictEqual(snap.stepsMessage, null, "stepsMessage is null when not provided");
    console.log("PASS test 13: save() without steps leaves steps as null");
  }

  // ---- Test 14: a GZIP state (what the page itself exports) applies -----
  // Every state exported from the browser is gzip (it has only
  // CompressionStream), and a shared .state.zst arrives by URL or by drop.
  // Reading it must not depend on the frame being zstd; a bare container — a
  // writer with no compressor at all — must keep working too.
  {
    const zlib = require("zlib");
    const sb = buildSandbox();
    const SS = loadSnapshotStore(sb);

    sb.CPU.registerVal[0] = 0x7777;
    const container = Buffer.from(sb.StateFormat.pack({
      schemaVersion: SS.SCHEMA_VERSION,
      label: "gzip share",
      device: "rk1",
      cpu: { registerVal: [0x7777] },
    }, sb.CPU.memory));

    sb.CPU.registerVal[0] = 0;
    const viaGzip = await SS.applyStateBytes(
      new Uint8Array(zlib.gzipSync(container)), "shared.state.zst");
    assert.strictEqual(viaGzip.ok, true,
      "a gzip state must apply: " + JSON.stringify(viaGzip));
    assert.strictEqual(sb.CPU.registerVal[0], 0x7777,
      "the gzip state's registers landed");

    sb.CPU.registerVal[0] = 0;
    const bare = await SS.applyStateBytes(new Uint8Array(container), "local.state");
    assert.strictEqual(bare.ok, true, "a bare container must still apply");
    assert.strictEqual(sb.CPU.registerVal[0], 0x7777,
      "the bare state's registers landed");

    const foreign = await SS.applyStateBytes(new Uint8Array([1, 2, 3, 4]), "no.state");
    assert.strictEqual(foreign.ok, false, "a foreign file is refused");
    assert.strictEqual(foreign.reason, "not-a-state", "and the reason says why");
    console.log("PASS test 14: gzip and bare states apply, foreign bytes refused");
  }

  // ---- Test 15: overlay (write-back disk blocks) survives export/import --
  // The bug this pins: overlay.blocks held Uint8Array, JSON.stringify (inside
  // StateFormat.pack) turned it into a plain object, and restoreOverlay read
  // that object as an empty block — the exported/imported snapshot "lost its
  // disk" (guest writes on RK1 vanished, DIR hung). The bytes must survive
  // save -> exportSnapshot -> importState -> restore unchanged.
  {
    const sb = buildSandbox();
    const SS = loadSnapshotStore(sb);
    const url = "rk5.dsk";
    const sentinel = [0xDE, 0xAD, 0xBE, 0xEF, 0x11, 0x22, 0x33, 0x44];
    sb.DiskStore.setFingerprint(url, "fp-rk5");
    sb.DiskStore.setBlock(url, 42, sentinel);

    const snap = await SS.save("overlay test");
    assert.ok(snap.overlay && snap.overlay[url], "overlay captured at save");

    const bytes = await SS.exportSnapshot(snap.id);
    assert.ok(bytes && bytes.length > 0, "snapshot exported");

    // Import the exported file, then restore it onto a wiped disk.
    const imported = await SS.importState(new Uint8Array(bytes));
    assert.strictEqual(imported.ok, true, "import ok: " + JSON.stringify(imported));

    const stored = sb.indexedDB._store.get(imported.id);
    assert.ok(stored && stored.overlay && stored.overlay[url], "imported overlay present");
    assert.deepStrictEqual(Array.from(stored.overlay[url].blocks[42]), sentinel,
      "imported overlay block bytes match the original");

    sb.DiskStore.setBlock(url, 42, [0, 0, 0, 0, 0, 0, 0, 0]);
    const ok = await SS.restore(stored);
    assert.strictEqual(ok, true, "restore ok");
    assert.deepStrictEqual(Array.from(sb.DiskStore.getBlockBytes(url, 42)), sentinel,
      "restored disk block bytes match the original");
    console.log("PASS test 15: overlay survives export/import/restore");
  }

  // ---- Test 16: schema MAJOR branching on import ------------------------
  // A state whose manifest schema is a later MAJOR (e.g. 2.0.0 — a binary
  // overlay this reader does not understand) must be REFUSED, not
  // half-applied; a legacy numeric schemaVersion (1) must still import.
  {
    const sb = buildSandbox();
    const SS = loadSnapshotStore(sb);

    const future = Buffer.from(sb.StateFormat.pack(
      { schemaVersion: "2.0.0", label: "future", device: "rk1" }, sb.CPU.memory));
    const refused = await SS.importState(new Uint8Array(future));
    assert.strictEqual(refused.ok, false, "a future MAJOR schema is refused");
    assert.strictEqual(refused.reason, "unsupported-version",
      "and the reason is unsupported-version");

    const legacy = Buffer.from(sb.StateFormat.pack(
      { schemaVersion: 1, label: "legacy", device: "rk1" }, sb.CPU.memory));
    const accepted = await SS.importState(new Uint8Array(legacy));
    assert.strictEqual(accepted.ok, true,
      "a legacy numeric schemaVersion imports: " + JSON.stringify(accepted));
    console.log("PASS test 16: schema MAJOR branching on import");
  }

  // ---- Test 17: Share can bundle standard/versioned images -----------
  {
    const sb = buildSandbox();
    const SS = loadSnapshotStore(sb);
    const url = "media/rk0.dsk.zst";
    const diskBytes = Uint8Array.from([0x52, 0x4B, 0x30, 0x11, 0x22, 0x33]);
    sb.DataLoader.mount(url, diskBytes);

    const source = sb.StateFormat.pack({
      schemaVersion: SS.SCHEMA_VERSION,
      label: "standard image",
      mounted: [url],
      imageVersions: { [url]: { version: "1.0", sha256: "test-sha256" } },
    }, sb.CPU.memory, []);
    const importedSource = await SS.importState(new Uint8Array(source));
    assert.strictEqual(importedSource.ok, true, "source state imports");

    const compactBytes = await SS.createShareableState(importedSource.id, {});
    const compact = await SS.importState(new Uint8Array(compactBytes));
    assert.strictEqual(compact.ok, true, "compact share imports");
    const compactSnap = sb.indexedDB._store.get(compact.id);
    assert.strictEqual(
      Object.keys(compactSnap.embeddedResources || {}).length,
      0,
      "compact share keeps standard media external"
    );

    const portableBytes = await SS.createShareableState(
      importedSource.id, { selfContained: true }
    );
    const portable = await SS.importState(new Uint8Array(portableBytes));
    assert.strictEqual(portable.ok, true, "self-contained share imports");
    const portableSnap = sb.indexedDB._store.get(portable.id);
    assert.deepStrictEqual(
      Array.from(new Uint8Array(portableSnap.embeddedResources[url])),
      Array.from(diskBytes),
      "self-contained share embeds exact image bytes"
    );
    assert.strictEqual(
      Object.prototype.hasOwnProperty.call(portableSnap.imageVersions || {}, url),
      false,
      "embedded image no longer requests a versioned external replacement"
    );
    console.log("PASS test 17: Share can bundle standard/versioned images");
  }

  // ---- Test 18: self-contained Share flattens a matching disk overlay ----
  {
    const sb = buildSandbox();
    const SS = loadSnapshotStore(sb);
    const url = "media/rk5.dsk.zst";
    const blockSize = 128 * 1024;
    const baseBytes = new Uint8Array(blockSize * 2);
    const overlayBytes = new Uint8Array(blockSize);
    for (let i = 0; i < baseBytes.length; i++) baseBytes[i] = (i * 3 + 1) & 0xFF;
    for (let i = 0; i < overlayBytes.length; i++) overlayBytes[i] = (i * 7 + 0xA5) & 0xFF;
    const baseFingerprint = sb.ImageFingerprint.ofBytes(baseBytes);
    sb.DataLoader.mount(url, baseBytes);

    const source = sb.StateFormat.pack({
      schemaVersion: SS.SCHEMA_VERSION,
      label: "disk with overlay",
      mounted: [url],
      imageFingerprints: { [url]: baseFingerprint },
      overlay: { [url]: { v: baseFingerprint, blocks: { "0": overlayBytes } } },
      embeddedImages: { [url]: "base-disk" },
    }, sb.CPU.memory, [{
      id: "base-disk",
      mediaType: "application/octet-stream",
      bytes: baseBytes,
    }]);
    const importedSource = await SS.importState(new Uint8Array(source));
    assert.strictEqual(importedSource.ok, true,
      "source state with disk overlay imports");

    const compactBytes = await SS.createShareableState(importedSource.id, {});
    const compactImport = await SS.importState(new Uint8Array(compactBytes));
    assert.strictEqual(compactImport.ok, true, "compact share imports");
    const compactSnap = sb.indexedDB._store.get(compactImport.id);
    assert.ok(compactSnap.overlay && compactSnap.overlay[url],
      "compact share preserves overlay separately");
    assert.deepStrictEqual(Array.from(new Uint8Array(compactSnap.embeddedResources[url])),
      Array.from(baseBytes), "compact share keeps the original base image");

    const selfContainedBytes = await SS.createShareableState(
      importedSource.id, { selfContained: true }
    );
    const selfContainedImport = await SS.importState(new Uint8Array(selfContainedBytes));
    assert.strictEqual(selfContainedImport.ok, true, "self-contained share imports");
    const selfContainedSnap = sb.indexedDB._store.get(selfContainedImport.id);
    const expectedBytes = new Uint8Array(baseBytes);
    expectedBytes.set(overlayBytes, 0);
    assert.deepStrictEqual(
      Array.from(new Uint8Array(selfContainedSnap.embeddedResources[url])),
      Array.from(expectedBytes),
      "self-contained image contains the complete overlay block"
    );
    assert.ok(!selfContainedSnap.overlay || !selfContainedSnap.overlay[url],
      "merged overlay is removed so it cannot be applied twice");
    assert.strictEqual(
      selfContainedSnap.imageFingerprints[url],
      sb.ImageFingerprint.ofBytes(expectedBytes),
      "fingerprint describes the merged image"
    );
    console.log("PASS test 18: self-contained Share flattens matching full-size disk overlays");
  }

  // ---- Test 18b: malformed partial overlay block is preserved, not flattened ----
  {
    const sb = buildSandbox();
    const SS = loadSnapshotStore(sb);
    const url = "media/rk5-malformed.dsk.zst";
    const baseBytes = new Uint8Array(128 * 1024);
    for (let i = 0; i < baseBytes.length; i++) baseBytes[i] = (i * 5 + 9) & 0xFF;
    const malformedBlock = Uint8Array.from([0xAA, 0xBB, 0xCC]);
    const baseFingerprint = sb.ImageFingerprint.ofBytes(baseBytes);
    sb.DataLoader.mount(url, baseBytes);

    const source = sb.StateFormat.pack({
      schemaVersion: SS.SCHEMA_VERSION,
      label: "disk with malformed partial overlay block",
      mounted: [url],
      imageFingerprints: { [url]: baseFingerprint },
      overlay: { [url]: { v: baseFingerprint, blocks: { "0": malformedBlock } } },
      embeddedImages: { [url]: "base-disk" },
    }, sb.CPU.memory, [{
      id: "base-disk",
      mediaType: "application/octet-stream",
      bytes: baseBytes,
    }]);
    const importedSource = await SS.importState(new Uint8Array(source));
    assert.strictEqual(importedSource.ok, true, "source with malformed overlay imports");

    const sharedBytes = await SS.createShareableState(
      importedSource.id, { selfContained: true }
    );
    const sharedImport = await SS.importState(new Uint8Array(sharedBytes));
    assert.strictEqual(sharedImport.ok, true, "self-contained share imports");
    const sharedSnap = sb.indexedDB._store.get(sharedImport.id);
    assert.deepStrictEqual(
      Array.from(new Uint8Array(sharedSnap.embeddedResources[url])),
      Array.from(baseBytes),
      "malformed partial block does not modify the embedded base image"
    );
    assert.ok(sharedSnap.overlay && sharedSnap.overlay[url],
      "malformed partial block keeps the overlay separate");
    assert.strictEqual(
      sharedSnap.imageFingerprints[url],
      baseFingerprint,
      "base fingerprint remains unchanged when overlay is not flattened"
    );
    console.log("PASS test 18b: malformed partial overlay block is preserved");
  }

  // ---- Test 18c: invalid byte values are not silently coerced ---------
  {
    const sb = buildSandbox();
    const SS = loadSnapshotStore(sb);
    const url = "media/rk5-invalid-byte.dsk.zst";
    const blockSize = 128 * 1024;
    const baseBytes = new Uint8Array(blockSize);
    baseBytes.fill(0x31);
    const malformedBlock = new Array(blockSize).fill(0xA5);
    malformedBlock[17] = 256; // Uint8Array.from() would silently turn this into 0
    const baseFingerprint = sb.ImageFingerprint.ofBytes(baseBytes);
    sb.DataLoader.mount(url, baseBytes);

    const source = sb.StateFormat.pack({
      schemaVersion: SS.SCHEMA_VERSION,
      label: "disk with invalid overlay byte",
      mounted: [url],
      imageFingerprints: { [url]: baseFingerprint },
      overlay: { [url]: { v: baseFingerprint, blocks: { "0": malformedBlock } } },
      embeddedImages: { [url]: "base-disk" },
    }, sb.CPU.memory, [{
      id: "base-disk",
      mediaType: "application/octet-stream",
      bytes: baseBytes,
    }]);
    const importedSource = await SS.importState(new Uint8Array(source));
    assert.strictEqual(importedSource.ok, true, "source with invalid overlay byte imports");
    // Inject malformed in-memory data after container decoding: the container
    // format itself stores overlay blocks as bytes and therefore cannot encode
    // an out-of-range byte value without coercing it first.
    sb.indexedDB._store.get(importedSource.id).overlay[url].blocks["0"] = malformedBlock;

    const sharedBytes = await SS.createShareableState(importedSource.id, { selfContained: true });
    const sharedImport = await SS.importState(new Uint8Array(sharedBytes));
    assert.strictEqual(sharedImport.ok, true, "self-contained share imports");
    const sharedSnap = sb.indexedDB._store.get(sharedImport.id);
    assert.deepStrictEqual(
      Array.from(new Uint8Array(sharedSnap.embeddedResources[url])),
      Array.from(baseBytes),
      "invalid byte does not alter embedded base image"
    );
    assert.ok(sharedSnap.overlay && sharedSnap.overlay[url],
      "invalid byte causes overlay to remain separate");
    assert.strictEqual(sharedSnap.imageFingerprints[url], baseFingerprint,
      "fingerprint stays with unchanged base image");
    console.log("PASS test 18c: invalid overlay byte values are preserved, not coerced and merged");
  }

  // ---- Test 18d: overlay with a mismatched base fingerprint is retained ----
  {
    const sb = buildSandbox();
    const SS = loadSnapshotStore(sb);
    const url = "media/rk5-stale-overlay.dsk.zst";
    const blockSize = 128 * 1024;
    const baseBytes = new Uint8Array(blockSize);
    baseBytes.fill(0x42);
    const overlayBytes = new Uint8Array(blockSize);
    overlayBytes.fill(0xB6);
    const baseFingerprint = sb.ImageFingerprint.ofBytes(baseBytes);
    const staleFingerprint = "0".repeat(64);
    assert.notStrictEqual(staleFingerprint, baseFingerprint, "test fingerprint differs from base");
    sb.DataLoader.mount(url, baseBytes);

    const source = sb.StateFormat.pack({
      schemaVersion: SS.SCHEMA_VERSION,
      label: "disk with stale overlay",
      mounted: [url],
      imageFingerprints: { [url]: baseFingerprint },
      overlay: { [url]: { v: staleFingerprint, blocks: { "0": overlayBytes } } },
      embeddedImages: { [url]: "base-disk" },
    }, sb.CPU.memory, [{
      id: "base-disk",
      mediaType: "application/octet-stream",
      bytes: baseBytes,
    }]);
    const importedSource = await SS.importState(new Uint8Array(source));
    assert.strictEqual(importedSource.ok, true, "source with stale overlay imports");

    const sharedBytes = await SS.createShareableState(importedSource.id, { selfContained: true });
    const sharedImport = await SS.importState(new Uint8Array(sharedBytes));
    assert.strictEqual(sharedImport.ok, true, "self-contained share imports");
    const sharedSnap = sb.indexedDB._store.get(sharedImport.id);
    assert.deepStrictEqual(
      Array.from(new Uint8Array(sharedSnap.embeddedResources[url])),
      Array.from(baseBytes),
      "stale overlay cannot alter embedded base image"
    );
    assert.ok(sharedSnap.overlay && sharedSnap.overlay[url],
      "stale overlay remains separate");
    assert.strictEqual(sharedSnap.imageFingerprints[url], baseFingerprint,
      "fingerprint stays with unchanged base image");
    console.log("PASS test 18d: stale overlay fingerprint prevents flattening");
  }

  // ---- Test 19: plain export tolerates an unavailable mounted image ------
  // buildSandbox's DataLoader.list() advertises rk0.dsk/rk1.dsk while no
  // bytes are mounted for them — the same shape as a snapshot saved with a
  // disk that has since been unmounted. Exporting/compact-sharing such a
  // snapshot must not fail: the resource simply stays an external reference
  // (the pre-bundling contract). selfContained, which promises portability,
  // must still refuse when a byte cannot be obtained.
  {
    const sb = buildSandbox();
    // A Toasts stub records what the module reports to the operator. Real pages
    // wire Toasts to the toast UI (the same guard the clipboard code uses); the
    // sandbox of other tests has no Toasts at all, exercising the guard path.
    const toastCalls = [];
    sb.Toasts = { show(call) { toastCalls.push(call); } };
    const SS = loadSnapshotStore(sb);

    const snap = await SS.save("unmounted image");
    const exported = await SS.exportSnapshot(snap.id);
    assert.ok(exported && exported.length > 0,
      "export succeeds even when a mounted image's bytes are unavailable");

    assert.ok(toastCalls.some((t) => t && t.category === "warning"),
      "a warning toast explains that an external image was kept");
    assert.ok(toastCalls.some((t) => t && t.text && t.text.indexOf("rk0.dsk") !== -1),
      "the toast names the image that stayed external");

    const compact = await SS.createShareableState(snap.id, {});
    assert.ok(compact && compact.length > 0,
      "compact share tolerates the unavailable image as well");

    await assert.rejects(
      SS.createShareableState(snap.id, { selfContained: true }),
      /Cannot bundle state resource/,
      "self-contained share still refuses an unobtainable image"
    );
    console.log("PASS test 19: plain export tolerates unavailable images, self-contained refuses");
  }

  // ---- Test 20: a state without steps must not inherit the previous one's --
  // Reported: restoring states/rt-11-adventure.state.zst (steps "R ADVENTURE")
  // and then states/rp1-ready.state.zst (no steps, different device set) typed
  // "R ADVENTURE" into the freshly restored 2.11 BSD console. The share
  // metadata a device-set reload parks in sessionStorage belongs to exactly ONE
  // apply; a state that carries no steps of its own must not inherit it.
  {
    // sessionStorage survives the reload, so one stub is shared by every page.
    const storage = {
      _m: new Map(),
      getItem(k) { return this._m.has(k) ? this._m.get(k) : null; },
      setItem(k, v) { this._m.set(k, String(v)); },
      removeItem(k) { this._m.delete(k); },
    };

    function page(cfg) {
      const sb = buildSandbox();
      sb.sessionStorage = storage;
      sb.Config.set(cfg);   // the device set this page booted with
      // Steps are executed through the global StepEngine; the stub records
      // what would have been typed into the console.
      sb.StepEngine = {
        calls: [],
        stepBytes: () => [],
        sendBytes: () => {},
        outputContains: () => false,
        runSteps(steps) { this.calls.push(steps); return Promise.resolve(); },
      };
      const SS = loadSnapshotStore(sb);
      return { sb, SS };
    }

    // fetch returns the packed container for one state, the way the deep link
    // fetches it (twice: before the reload and after it).
    function serve(sb, manifest, words) {
      const bytes = sb.StateFormat.pack(manifest, words);
      sb.fetch = () => Promise.resolve({
        ok: true,
        headers: { get: () => null },
        arrayBuffer: () => Promise.resolve(
          bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)),
      });
    }

    const ADVENTURE = {
      schemaVersion: "1.0.0", label: "Colossal Cave", device: "rk4",
      profile: { consoleType: "vt100", userTerminals: 0, printer: false, vt11: false },
      steps: [{ send: "R ADVENTURE" }],
      stepsMessage: "Colossal Cave",
    };
    const BSD = {
      schemaVersion: "1.0.0", label: "2.11 BSD ready", device: "rp1",
      profile: { consoleType: "vt100", userTerminals: 0, printer: true, vt11: false },
    };
    const onRestored = () => Promise.resolve();

    // Page 1: the operator's own machine (teletype console, no printer). The
    // adventure state's device set differs, so it parks its metadata and asks
    // for a reload.
    const p1 = page({ consoleType: "teletype", userTerminals: 0, printer: false, vt11: false });
    serve(p1.sb, ADVENTURE, p1.sb.CPU.memory);
    const first = await p1.SS.loadFromUrl("states/a.state", { onRestored });
    assert.strictEqual(first.reloading, true, "the adventure state asks for a reload");
    assert.strictEqual(storage.getItem("yapdp.state-steps"),
      JSON.stringify([{ send: "R ADVENTURE" }]), "its steps are parked for the reload");

    // Page 2: the reload — the device set now matches the adventure state, so
    // it applies and its own steps run.
    const p2 = page({ consoleType: "vt100", userTerminals: 0, printer: false, vt11: false });
    serve(p2.sb, ADVENTURE, p2.sb.CPU.memory);
    const applied = await p2.SS.loadFromUrl("states/a.state", { onRestored });
    assert.strictEqual(applied.ok, true, "the adventure state applies: " + JSON.stringify(applied));
    assert.strictEqual(JSON.stringify(p2.sb.StepEngine.calls),
      JSON.stringify([[{ send: "R ADVENTURE" }]]), "its own steps run once");
    assert.strictEqual(storage.getItem("yapdp.state-steps"), null,
      "the parked copy is consumed, not left for the next state");

    // The same page now restores the BSD state: no steps of its own, and a
    // device set (printer) that reloads again.
    serve(p2.sb, BSD, p2.sb.CPU.memory);
    const bsdReload = await p2.SS.loadFromUrl("states/b.state", { onRestored });
    assert.strictEqual(bsdReload.reloading, true, "the BSD state asks for a reload too");
    assert.strictEqual(storage.getItem("yapdp.state-steps"), null,
      "a state without steps clears the previous state's parked steps");

    // Page 3: the BSD reload — the console must stay untouched.
    const p3 = page({ consoleType: "vt100", userTerminals: 0, printer: true, vt11: false });
    serve(p3.sb, BSD, p3.sb.CPU.memory);
    const bsdApplied = await p3.SS.loadFromUrl("states/b.state", { onRestored });
    assert.strictEqual(bsdApplied.ok, true, "the BSD state applies: " + JSON.stringify(bsdApplied));
    assert.strictEqual(JSON.stringify(p3.sb.StepEngine.calls), "[]",
      "no keystrokes from the previous guest are replayed into the new machine");
    console.log("PASS test 20: steps are never inherited across states");
  }

  // ---- Test 21: the desktop build reads its own states from the resource dir -
  // In the packaged app the pre-built states ship as Tauri resources next to the
  // executable, so `states/<file>` has NO HTTP path: it must go through
  // BundledFs -> the Rust `load_bundled_file` command. Everything else keeps the
  // network path, and the resource name is never widened — a `..` segment, a
  // non-state file or a foreign host must not reach the resource reader at all.
  {
    const PROFILE = {
      consoleType: "teletype", userTerminals: 0, printer: false, vt11: false,
    };
    const MANIFEST = {
      schemaVersion: "1.0.0", label: "RT-11 ready", device: "rk1", profile: PROFILE,
    };
    const STATE = "states/rk1-ready.state.zst";

    // One page of the desktop build: Tauri runtime present, no HTTP at all.
    function desktopPage() {
      const sb = buildSandbox();
      sb.sessionStorage = {
        _m: new Map(),
        getItem(k) { return this._m.has(k) ? this._m.get(k) : null; },
        setItem(k, v) { this._m.set(k, String(v)); },
        removeItem(k) { this._m.delete(k); },
      };
      sb.location = {
        reload: () => {},
        href: "http://tauri.localhost/pdp11.html",
        origin: "http://tauri.localhost",
        pathname: "/pdp11.html",
      };
      sb.Config.set(PROFILE);
      const calls = { bundled: [], fetch: [] };
      // Stands in for src/tauri-bundled.js -> invoke("load_bundled_file").
      sb.window.BundledFs = {
        isTauri: () => true,
        readBytes(rel) {
          calls.bundled.push(rel);
          if (rel !== STATE) {
            return Promise.reject(new Error("cannot read bundled resource " + rel));
          }
          const bytes = sb.StateFormat.pack(MANIFEST, sb.CPU.memory);
          return Promise.resolve(new Uint8Array(bytes));
        },
      };
      // Any HTTP request in this build is a bug: answer like a 404 and record it.
      sb.fetch = (url) => {
        calls.fetch.push(String(url));
        return Promise.resolve({ ok: false, status: 404, headers: { get: () => null } });
      };
      const SS = loadSnapshotStore(sb);
      return { sb, SS, calls };
    }

    // A Scenario card: the relative path the wizard hands to loadFromUrl.
    {
      const p = desktopPage();
      const result = await p.SS.loadFromUrl(STATE);
      assert.strictEqual(result.ok, true,
        "the bundled state must apply: " + JSON.stringify(result));
      assert.deepStrictEqual(p.calls.bundled, [STATE],
        "states/<file> must be read through load_bundled_file, exactly as stored");
      assert.deepStrictEqual(p.calls.fetch, [],
        "a bundled state must not be fetched over HTTP (there is no such path)");
    }

    // A restore that reloaded the page for a profile change comes back with the
    // RESOLVED url from sessionStorage, not with the relative path.
    {
      const p = desktopPage();
      const result = await p.SS.loadFromUrl("http://tauri.localhost/" + STATE);
      assert.strictEqual(result.ok, true,
        "the same-origin absolute url must resolve to the resource: " +
        JSON.stringify(result));
      assert.deepStrictEqual(p.calls.bundled, [STATE]);
      assert.deepStrictEqual(p.calls.fetch, []);
    }

    // Somebody else's state keeps the network path.
    {
      const p = desktopPage();
      const result = await p.SS.loadFromUrl("https://example.com/" + STATE);
      assert.strictEqual(result.ok, false, "a foreign state cannot be a resource");
      assert.strictEqual(result.reason, "http-404");
      assert.deepStrictEqual(p.calls.bundled, [],
        "a foreign host must never reach the resource reader");
      assert.deepStrictEqual(p.calls.fetch, ["https://example.com/" + STATE]);
    }

    // The resource name is not widened: traversal and non-state files fall back
    // to the network path (where they die) instead of being read from the app.
    {
      const p = desktopPage();
      for (const bad of ["states/../../secrets.state.zst", "states/manifest.json"]) {
        p.calls.bundled.length = 0;
        p.calls.fetch.length = 0;
        const result = await p.SS.loadFromUrl(bad);
        assert.strictEqual(result.ok, false, "must be refused: " + bad);
        assert.deepStrictEqual(p.calls.bundled, [],
          "the resource reader must not be asked for " + bad);
        assert.strictEqual(p.calls.fetch.length, 1,
          bad + " must keep the network path");
      }
    }

    // A state the variant does not ship is reported like a missing file, not
    // thrown: the wizard shows its usual "not restored" dialog.
    {
      const p = desktopPage();
      const result = await p.SS.loadFromUrl("states/rk5-ready.state.zst");
      assert.strictEqual(result.ok, false);
      assert.strictEqual(result.reason, "http-404",
        "a resource that is absent from this installer is a 404, not a crash");
    }

    console.log("PASS test 21: desktop states come from the resource dir, nothing else");
  }


  // ---- Test 22: restore orders binding/provider/media reconciliation before resume
  {
    const sb = buildSandbox();
    const SS = loadSnapshotStore(sb);
    const events = [];
    let bindings = { rk0: "previous.dsk", rl0: "keep.dsk" };
    sb.window.localStorage = sb.localStorage;
    sb.MountMap = {
      applySnapshot(table) {
        events.push("mountmap.apply");
        // Production MountMap.applySnapshot is replace-not-merge.
        bindings = Object.assign({}, table || {});
      },
      save() { events.push("mountmap.save"); },
      list() { return Object.assign({}, bindings); },
    };
    sb.window.__yapdpMountProvider = (url) => events.push("provider:" + url);
    sb.window.__yapdpSyncDriveMotors = () => {
      events.push("drive-motors.sync");
      assert.strictEqual(sb.CPU.memory[20], (20 * 7) & 0xffff,
        "drive mechanics are reconciled only after restored RAM is present");
    };
    const originalFingerprintOf = sb.DiskStore.fingerprintOf.bind(sb.DiskStore);
    sb.DiskStore.fingerprintOf = (url) => {
      events.push("image-compatibility:" + url);
      return originalFingerprintOf(url);
    };
    const originalRestoreCPU = sb.StateFormat.restoreCPU;
    sb.StateFormat.restoreCPU = function () {
      events.push("cpu.restore");
      return originalRestoreCPU.apply(this, arguments);
    };
    const originalRestoreDevices = sb.iopage.restoreDevices.bind(sb.iopage);
    sb.iopage.restoreDevices = (state) => {
      events.push("devices.restore");
      return originalRestoreDevices(state);
    };
    const originalClearAll = sb.DiskStore.clearAll.bind(sb.DiskStore);
    sb.DiskStore.clearAll = () => {
      events.push("overlay.clear");
      return originalClearAll();
    };
    sb.DiskStore.restoreOverlay = () => {
      events.push("overlay.restore");
      return Promise.resolve();
    };

    const snap = await SS.save("restore ordering");
    const fingerprint = "a".repeat(64);
    sb.DataLoader.mount("rk0.dsk", new Uint8Array([1, 2, 3]), "local");
    sb.DiskStore.setFingerprint("rk0.dsk", fingerprint);
    snap.mounted = ["rk0.dsk"];
    snap.imageFingerprints = { "rk0.dsk": fingerprint };
    snap.mountmap = { rk1: "state-rk1.dsk" };
    snap.cpu.runState = 0;
    sb.CPU.memory[20] = 0;

    let runState = sb.CPU.runState;
    Object.defineProperty(sb.CPU, "runState", {
      configurable: true,
      get() { return runState; },
      set(value) {
        events.push("cpu.runState:" + value);
        runState = value;
      },
    });

    const ok = await SS.restore(snap);
    assert.strictEqual(ok, true, "the compatible snapshot restores");
    assert.deepStrictEqual(bindings, { rk1: "state-rk1.dsk" },
      "a present snapshot table replaces prior drive assignments");

    const at = (name) => {
      const index = events.indexOf(name);
      assert.notStrictEqual(index, -1, "missing event: " + name + " in " + events.join(", "));
      return index;
    };
    assert.ok(at("image-compatibility:rk0.dsk") < at("mountmap.apply"),
      "image identity preflight precedes any binding mutation");
    assert.ok(at("mountmap.apply") < at("mountmap.save"),
      "the replacement binding is persisted after application");
    assert.ok(at("mountmap.save") < at("provider:state-rk1.dsk"),
      "providers for snapshot-bound drives are registered after the table is applied");
    assert.ok(at("provider:state-rk1.dsk") < at("cpu.restore"),
      "the state drive table is established before device state is restored");
    assert.ok(at("cpu.restore") < at("devices.restore"),
      "device registers restore after CPU state");
    assert.ok(at("devices.restore") < at("overlay.clear"),
      "old disk overlays are cleared after device/RAM restore");
    assert.ok(at("overlay.clear") < at("provider:rk0.dsk"),
      "mounted media providers are registered after the stale overlay is cleared");
    assert.ok(at("provider:rk0.dsk") < at("drive-motors.sync"),
      "drive mechanics reconcile after media providers are ready");
    assert.ok(at("drive-motors.sync") < at("overlay.restore"),
      "the snapshot overlay is applied after media reconciliation");
    assert.ok(at("overlay.restore") < at("cpu.runState:0"),
      "the restored guest is released only after overlay restoration");
    assert.strictEqual(sb.CPU.memory[20], (20 * 7) & 0xffff,
      "RAM is restored before the guest resumes");
    console.log("PASS test 22: restore orders compatibility, bindings, media and resume");
  }

  // ---- Test 23: capture leases freeze WAIT across asynchronous work ----
  {
    const sb = buildSandbox();
    const SS = loadSnapshotStore(sb);
    sb.CPU.runState = sb.STATE_WAIT;
    let finishOverlay;
    let markOverlayStarted;
    const overlayStarted = new Promise((resolve) => { markOverlayStarted = resolve; });
    sb.DiskStore.captureOverlay = () => {
      markOverlayStarted();
      return new Promise((resolve) => { finishOverlay = resolve; });
    };

    let bindings = { rk0: "before.dsk" };
    sb.MountMap = { list() { return Object.assign({}, bindings); } };
    let mounted = ["rk0.dsk"];
    sb.DataLoader.list = () => mounted.slice();
    sb.CPU.registerVal[0] = 0x1234;
    sb.CPU.memory[20] = 0x2345;
    sb.iopage._devices["17777560"].rcsr = 0x55;
    sb.Config.set({ consoleType: "vt100" });

    const pending = SS.save("WAIT capture barrier");
    assert.strictEqual(sb.EmulationControl.isPaused(), true,
      "save acquires a host-pause lease synchronously");
    assert.strictEqual(sb.CPU.runState, sb.STATE_WAIT,
      "capture does not rewrite guest-visible WAIT");
    await overlayStarted;
    assert.strictEqual(sb.EmulationControl.isPaused(), true,
      "capture reaches the asynchronous disk-overlay phase while still paused");
    assert.strictEqual(sb.EmulationControl.isPaused(), true,
      "host remains paused while disk overlay is captured");
    // Simulate operator-facing state changes during asynchronous storage work.
    // The saved snapshot must retain the synchronous capture-boundary values.
    sb.CPU.registerVal[0] = 0x9999;
    sb.CPU.memory[20] = 0x8888;
    sb.iopage._devices["17777560"].rcsr = 0x66;
    bindings = { rk0: "after.dsk" };
    mounted = ["rk1.dsk"];
    sb.Config.set({ consoleType: "vt52" });
    finishOverlay({});
    const saved = await pending;
    assert.strictEqual(saved.cpu.runState, sb.STATE_WAIT,
      "the snapshot preserves WAIT");
    assert.strictEqual(saved.cpu.registerVal.d[0], 0x1234,
      "CPU registers are captured before asynchronous compression");
    assert.strictEqual(saved.devices["17777560"].rcsr, 0x55,
      "device registers are captured at the same synchronous boundary");
    assert.strictEqual(saved.mountmap.rk0, "before.dsk",
      "drive bindings are captured before asynchronous overlay reads");
    assert.deepStrictEqual(saved.mounted, ["rk0.dsk"],
      "the mounted-media list is captured at the boundary");
    assert.strictEqual(saved.config.consoleType, "vt100",
      "machine profile is captured at the boundary");
    const savedDs = new DecompressionStream("gzip");
    const savedWriter = savedDs.writable.getWriter();
    savedWriter.write(new Uint8Array(saved.memory.data));
    savedWriter.close();
    const savedRaw = await new Response(savedDs.readable).arrayBuffer();
    const savedWords = sb.StateFormat.bytesToMemory(new Uint8Array(savedRaw));
    assert.strictEqual(savedWords[20], 0x2345,
      "RAM is captured from the same boundary as the CPU/device projection");
    assert.strictEqual(sb.EmulationControl.isPaused(), false,
      "the temporary pause lease is released after save");

    const exportSb = buildSandbox();
    const exportSS = loadSnapshotStore(exportSb);
    exportSb.CPU.runState = exportSb.STATE_WAIT;
    let exportBindings = { rk0: "export-before.dsk" };
    exportSb.MountMap = { list() { return Object.assign({}, exportBindings); } };
    let exportMounted = ["rk0.dsk"];
    exportSb.DataLoader.list = () => exportMounted.slice();
    const originalDisk = new Uint8Array([1, 2, 3, 4]);
    const capturedDiskBytes = Array.from(originalDisk);
    exportSb.DataLoader.mount("rk0.dsk", originalDisk);
    exportSb.CPU.registerVal[0] = 0x1357;
    exportSb.CPU.memory[21] = 0x2468;
    exportSb.iopage._devices["17777560"].rcsr = 0x44;
    exportSb.Config.set({ consoleType: "vt100" });
    let finishExportOverlay;
    let markExportOverlayStarted;
    const exportOverlayStarted = new Promise((resolve) => { markExportOverlayStarted = resolve; });
    exportSb.DiskStore.captureOverlay = () => {
      markExportOverlayStarted();
      return new Promise((resolve) => { finishExportOverlay = resolve; });
    };
    const exporting = exportSS.exportBytes("WAIT export");
    assert.strictEqual(exportSb.EmulationControl.isPaused(), true,
      "exportBytes acquires the same host-pause barrier");
    assert.strictEqual(exportSb.CPU.runState, exportSb.STATE_WAIT);
    await exportOverlayStarted;
    assert.strictEqual(exportSb.EmulationControl.isPaused(), true,
      "export reaches asynchronous overlay capture while still paused");
    exportSb.CPU.registerVal[0] = 0x9999;
    exportSb.CPU.memory[21] = 0x8888;
    exportSb.iopage._devices["17777560"].rcsr = 0x66;
    exportBindings = { rk0: "export-after.dsk" };
    exportMounted = ["rk1.dsk"];
    exportSb.DataLoader.mount("rk0.dsk", new Uint8Array([9, 9, 9, 9]));
    exportSb.Config.set({ consoleType: "vt52" });
    // DataLoader exposes a mutable Uint8Array. Mutating the original buffer
    // while export waits for asynchronous overlay/version work must not alter
    // the bytes belonging to the already-established snapshot boundary.
    originalDisk[0] = 0xff;
    finishExportOverlay({});
    const bytes = await exporting;
    assert.ok(bytes && bytes.length > 0);
    const imported = await exportSS.importState(new Uint8Array(bytes));
    assert.strictEqual(imported.ok, true, "the exported boundary snapshot can be imported");
    const exportedSnap = exportSb.indexedDB._store.get(imported.id);
    assert.strictEqual(exportedSnap.cpu.registerVal.d[0], 0x1357,
      "export captures CPU registers before async packaging");
    assert.strictEqual(exportedSnap.devices["17777560"].rcsr, 0x44,
      "export captures device registers before async packaging");
    assert.strictEqual(exportedSnap.mountmap.rk0, "export-before.dsk",
      "export captures drive bindings before async packaging");
    assert.strictEqual(Array.from(exportedSnap.mounted).join(","), "rk0.dsk",
      "export captures mounted-media identity before async packaging");
    assert.strictEqual(exportedSnap.config.consoleType, "vt100",
      "export captures the machine profile before async packaging");
    assert.deepStrictEqual(Array.from(new Uint8Array(exportedSnap.embeddedResources["rk0.dsk"])),
      capturedDiskBytes,
      "embedded media bytes are copied at the snapshot boundary before async packaging");
    const exportDs = new DecompressionStream("gzip");
    const exportWriter = exportDs.writable.getWriter();
    exportWriter.write(new Uint8Array(exportedSnap.memory.data));
    exportWriter.close();
    const exportRaw = await new Response(exportDs.readable).arrayBuffer();
    const exportWords = exportSb.StateFormat.bytesToMemory(new Uint8Array(exportRaw));
    assert.strictEqual(exportWords[21], 0x2468,
      "export RAM is copied before asynchronous media packaging");
    assert.strictEqual(exportSb.EmulationControl.isPaused(), false,
      "export releases its lease after packing");
    console.log("PASS test 23: capture/export hold transient host pause through async work");
  }

  // ---- Test 24: exportBytes restores the guest after capture failures ----
  {
    const sb = buildSandbox();
    const SS = loadSnapshotStore(sb);
    sb.CPU.runState = sb.STATE_RUN;
    sb.iopage.snapshotDevices = () => {
      throw new Error("device snapshot failed");
    };
    await assert.rejects(SS.exportBytes("sync failure"), /device snapshot failed/);
    assert.strictEqual(sb.CPU.runState, sb.STATE_RUN,
      "a synchronous peripheral snapshot failure must release the temporary pause");

    const asyncSb = buildSandbox();
    const asyncSS = loadSnapshotStore(asyncSb);
    asyncSb.CPU.runState = asyncSb.STATE_RUN;
    asyncSb.DiskStore.captureOverlay = () =>
      Promise.reject(new Error("overlay capture failed"));
    await assert.rejects(asyncSS.exportBytes("async failure"), /overlay capture failed/);
    assert.strictEqual(asyncSb.CPU.runState, asyncSb.STATE_RUN,
      "an asynchronous overlay capture failure must release the temporary pause");
    console.log("PASS test 24: exportBytes restores guest run state after sync/async failure");
  }
  // ---- Test 25: capture() releases its pause lease if memory capture throws synchronously ----
  {
    const sb = buildSandbox();
    const SS = loadSnapshotStore(sb);
    sb.CPU.runState = sb.STATE_RUN;
    sb.StateFormat.memoryToBytes = () => {
      throw new Error("memory capture failed");
    };
    await assert.rejects(async () => SS.save("sync memory failure"), /memory capture failed/);
    assert.strictEqual(sb.CPU.runState, sb.STATE_RUN,
      "a synchronous memory-capture failure must release the temporary pause");
    console.log("PASS test 25: capture() releases its pause lease after synchronous memory failure");
  }
  // ---- Test 26: capture waits for disk callbacks and dirty-block handoff ----
  {
    for (const method of ["save", "exportBytes"]) {
      const sb = buildSandbox();
      const SS = loadSnapshotStore(sb);
      sb.CPU.runState = sb.STATE_RUN;
      const order = [];
      let releaseQuiesce;
      let releaseFlush;
      sb.iopage.quiesceDiskIO = () => {
        order.push("quiesce:start");
        return new Promise((resolve) => { releaseQuiesce = () => {
          order.push("quiesce:done"); resolve();
        }; });
      };
      sb.iopage.flushDirtyDisks = () => {
        order.push("flush:start");
        return new Promise((resolve) => { releaseFlush = () => {
          order.push("flush:done"); resolve();
        }; });
      };
      sb.iopage.snapshotDevices = () => {
        order.push("snapshot:devices");
        return {};
      };
      const pending = method === "save" ? SS.save("disk quiescence") : SS.exportBytes("disk quiescence");
      assert.deepStrictEqual(order, ["quiesce:start"],
        method + " must not read device state before disk callbacks settle");
      releaseQuiesce();
      await Promise.resolve();
      await Promise.resolve();
      assert.deepStrictEqual(order, ["quiesce:start", "quiesce:done", "flush:start"],
        method + " must hand dirty blocks to DiskStore before snapshot projection");
      releaseFlush();
      await pending;
      assert.deepStrictEqual(order, [
        "quiesce:start", "quiesce:done", "flush:start", "flush:done", "snapshot:devices"
      ], method + " captures devices only after the complete disk barrier");
      assert.strictEqual(sb.EmulationControl.isPaused(), false,
        method + " releases the pause lease after the capture");
    }
    console.log("PASS test 26: capture/export quiesce disk callbacks and flush dirty blocks first");
  }
  // ---- Test 27: a drained device completion determines the captured run state ----
  {
    for (const method of ["save", "exportBytes"]) {
      const sb = buildSandbox();
      const SS = loadSnapshotStore(sb);
      sb.CPU.runState = sb.STATE_WAIT;
      sb.iopage.quiesceDiskIO = () => {
        sb.CPU.runState = sb.STATE_RUN; // completion callback wakes WAIT
        return Promise.resolve();
      };
      let exportedManifest = null;
      if (method === "exportBytes") {
        const pack = sb.StateFormat.pack;
        sb.StateFormat.pack = function (manifest) {
          exportedManifest = manifest;
          return pack.apply(this, arguments);
        };
      }
      const result = method === "save"
        ? await SS.save("completion wakes guest")
        : await SS.exportBytes("completion wakes guest");
      if (method === "save") {
        assert.strictEqual(result.cpu.runState, sb.STATE_RUN,
          "saved snapshot records the post-callback RUN state");
      } else {
        assert.ok(result && result.length > 0, "export returns a state container");
        assert.strictEqual(exportedManifest.cpu.runState, sb.STATE_RUN,
          "exported state records the post-callback RUN state");
      }
      assert.strictEqual(sb.CPU.runState, sb.STATE_RUN,
        method + " leaves the guest in the state established by the completion");
    }
    console.log("PASS test 27: capture records run state after draining disk completions");
  }
  // ---- Test 28: disk-barrier setup failures release the capture lease ----
  {
    const syncSb = buildSandbox();
    const syncSS = loadSnapshotStore(syncSb);
    syncSb.CPU.runState = syncSb.STATE_RUN;
    syncSb.iopage.quiesceDiskIO = () => {
      throw new Error("disk quiescence setup failed");
    };
    await assert.rejects(syncSS.save("quiescence setup failure"),
      /disk quiescence setup failed/);
    assert.strictEqual(syncSb.EmulationControl.isPaused(), false,
      "a synchronous quiescence setup failure releases the capture lease");

    const asyncSb = buildSandbox();
    const asyncSS = loadSnapshotStore(asyncSb);
    asyncSb.CPU.runState = asyncSb.STATE_RUN;
    asyncSb.iopage.quiesceDiskIO = () => Promise.resolve();
    asyncSb.iopage.flushDirtyDisks = () =>
      Promise.reject(new Error("dirty disk flush failed"));
    await assert.rejects(asyncSS.exportBytes("dirty flush failure"),
      /dirty disk flush failed/);
    assert.strictEqual(asyncSb.EmulationControl.isPaused(), false,
      "an asynchronous dirty-disk flush failure releases the capture lease");
    console.log("PASS test 28: capture lease is released after disk-barrier setup failures");
  }
  // ---- Test 28: a post-mutation restore failure remains safely halted ----
  {
    const sb = buildSandbox();
    const SS = loadSnapshotStore(sb);
    const snap = await SS.save("partial restore failure");
    snap.cpu.runState = sb.STATE_RUN;
    snap.mountmap = { rk0: "restored.dsk" };
    sb.CPU.runState = sb.STATE_RUN;

    let appliedBindings = null;
    sb.MountMap = {
      applySnapshot(table) { appliedBindings = Object.assign({}, table || {}); },
      save() {},
      list() { return Object.assign({}, appliedBindings || {}); },
    };
    sb.DiskStore.restoreOverlay = () =>
      Promise.reject(new Error("overlay restore failed"));

    await assert.rejects(SS.restore(snap), /overlay restore failed/);
    assert.deepStrictEqual(appliedBindings, { rk0: "restored.dsk" },
      "the test reaches a failure after the snapshot's live binding table was applied");
    assert.strictEqual(sb.CPU.runState, sb.STATE_HALT,
      "a failure after partial application must leave the guest halted");
    console.log("PASS test 29: partial restore failure remains halted");
  }

  // ---- Test 30: synchronous presentation failure after CPU release fails closed ----
  {
    const sb = buildSandbox();
    const SS = loadSnapshotStore(sb);
    const snap = await SS.save("presentation restore failure");
    snap.cpu.runState = sb.STATE_RUN;
    sb.CPU.runState = sb.STATE_RUN;
    sb.window.__yapdpPanelState = {
      capture() { return null; },
      restore() { throw new Error("panel restore failed"); },
    };

    await assert.rejects(SS.restore(snap), /panel restore failed/);
    assert.strictEqual(sb.CPU.runState, sb.STATE_HALT,
      "a synchronous presentation failure after run-state release must fail closed");
    console.log("PASS test 30: synchronous presentation restore failure leaves guest halted");
  }

  console.log("\nAll SnapshotStore tests passed.");
}

run().catch((err) => {
  console.error("FAIL:", err);
  process.exit(1);
});
