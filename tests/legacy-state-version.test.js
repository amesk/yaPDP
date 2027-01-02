#!/usr/bin/env node
/**
 * Legacy state image-version compatibility tests.
 *
 * Pins the version-selection chain of SnapshotStore.loadStateImages():
 *   1. explicit imageVersions[url] wins (pinned v2 stays v2);
 *   2. otherwise a valid 64-hex imageFingerprint is resolved through
 *      VersionedMedia.identify() (identity v1);
 *   3. a state with neither version nor usable fingerprint falls back to
 *      the registered legacy v1 (VersionedMedia.resolve(url, 1));
 *   4. an unavailable registry keeps the old unpinned load.
 *
 * The SnapshotStore IIFE is extracted from src/snapshots.js and run in an
 * isolated VM sandbox (the pattern tests/snapshotstore.test.js established).
 * Assertions inspect the versionInfo handed to window.__yapdpLoadImage, so
 * they check WHICH version was selected, not merely that restore did not
 * throw.
 *
 * Run with:  node tests/legacy-state-version.test.js
 */
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");
const { ImageFingerprint } = require("../src/imagefingerprint.js");
const MediaLifecycleLock = require("../src/media-lifecycle-lock.js");

const ROOT = path.join(__dirname, "..");
const SOURCE_PATH = path.join(ROOT, "src", "snapshots.js");
const SF_SOURCE = fs.readFileSync(path.join(ROOT, "src", "state-format.js"), "utf8");
const FRAME_SOURCE = fs.readFileSync(path.join(ROOT, "src", "state-frame.js"), "utf8");
const SNAPSHOT_SERVICE_SOURCE = fs.readFileSync(path.join(ROOT, "src", "snapshot-service.js"), "utf8");

const SHA_V1 = "a".repeat(64);
const SHA_V2 = "b".repeat(64);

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
        const tail = src.slice(i + 1, i + 5);
        if (tail !== ")();") throw new Error("unexpected IIFE tail: " + tail);
        return src.slice(start, i + 5);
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
  };
  const fakeDB = {
    objectStoreNames: { contains: () => true },
    createObjectStore: () => objectStore,
    transaction: () => {
      const tx = { oncomplete: null, onerror: null };
      setTimeout(() => { if (tx.oncomplete) tx.oncomplete(); }, 0);
      tx.objectStore = () => objectStore;
      return tx;
    },
  };
  return {
    open: () => {
      const req = { result: fakeDB, onupgradeneeded: null, onsuccess: null, onerror: null };
      setTimeout(() => { if (req.onsuccess) req.onsuccess(); }, 0);
      return req;
    },
    _store: store,
  };
}

// Build a sandbox with a recording window.__yapdpLoadImage. The loader mounts
// the requested bytes into DataLoader so the later mountStateDisks() pass
// (which calls loadStateImages() with no version data) does not issue a
// second visible load.
function buildSandbox(options) {
  const opts = options || {};
  const calls = [];
  const resources = new Map();

  const cpu = {
    runState: 3, // STATE_HALT
    PSW: 0xf,
    registerVal: new Uint16Array(8),
    registerAlt: new Uint16Array(6),
    stackPointer: new Uint16Array(4),
    mmuPAR: new Uint16Array(64),
    mmuPDR: new Uint16Array(64),
    unibusMap: new Uint32Array(32),
    memory: new Uint16Array(64),
    MMR0: 0,
    flagC: NaN,
    displayAddress: 0,
  };

  const localStorage = {
    _m: new Map(),
    getItem(k) { return this._m.has(k) ? this._m.get(k) : null; },
    setItem(k, v) { this._m.set(k, String(v)); },
    removeItem(k) { this._m.delete(k); },
  };

  const windowObj = {
    localStorage,
    __yapdpMediaLifecycleLock: MediaLifecycleLock.create(),
    __yapdpLoadImage: function (url, versionInfo) {
      calls.push({ url, versionInfo });
      resources.set(url, new Uint8Array([1, 2, 3, 4]));
      return Promise.resolve();
    },
    __yapdpMountProvider: function () { /* no-op in tests */ },
  };

  const sb = {
    console,
    Uint8Array, Uint16Array, Uint32Array, ArrayBuffer, DataView,
    Map, Set, Promise, JSON, Object, Array, String, Number, Math, Date,
    setTimeout, clearTimeout, setInterval: () => 0,
    TextEncoder, TextDecoder,
    indexedDB: makeFakeIndexedDB(),
    localStorage,
    STATE_HALT: 3,
    STATE_RUN: 0,
    CPU: cpu,
    StateFormat: undefined,
    StateFrame: undefined,
    ImageFingerprint,
    DataLoader: {
      list: () => Array.from(resources.keys()),
      has: (url) => resources.has(url),
      get: (url) => (resources.has(url) ? new Uint8Array(resources.get(url)) : null),
      mount: (url, bytes) => { resources.set(url, new Uint8Array(bytes)); },
    },
    iopage: {
      _devices: {},
      snapshotDevices() { return JSON.parse(JSON.stringify(this._devices)); },
      restoreDevices(state) { this._devices = JSON.parse(JSON.stringify(state || {})); },
    },
    Config: {
      _cfg: { consoleType: "teletype", userTerminals: 0, printer: false, vt11: false },
      get() { return Object.assign({}, this._cfg); },
      set(patch) { Object.assign(this._cfg, patch); },
    },
    location: { reload: () => {} },
    window: windowObj,
  };
  // Registry double: omitted entirely to model an unavailable registry.
  if (opts.registry) sb.VersionedMedia = opts.registry;
  return { sb, calls };
}

function loadSnapshotStore(sb) {
  const code = extractIIFE(fs.readFileSync(SOURCE_PATH, "utf8"), "var SnapshotStore = (() => {");
  vm.createContext(sb);
  vm.runInContext(SNAPSHOT_SERVICE_SOURCE, sb);
  vm.runInContext(SF_SOURCE, sb);
  sb.StateFormat = vm.runInContext("StateFormat", sb);
  vm.runInContext(FRAME_SOURCE, sb);
  sb.StateFrame = vm.runInContext("StateFrame", sb);
  vm.runInContext(code, sb);
  return sb.SnapshotStore;
}

// Minimal state accepted by restoreApply(): no memory/CPU payload is needed
// to exercise image loading, which happens before CPU/RAM are touched.
function makeSnap(overrides) {
  return Object.assign({
    mounted: ["rk1.dsk"],
    cpu: {},
    devices: {},
  }, overrides || {});
}

async function run() {
  // ---- 1: fingerprint (64-hex) only -> identify() selects v1 -------------
  {
    const identifyCalls = [];
    const registry = {
      identify: async (url, fp) => {
        identifyCalls.push({ url, fp });
        return { version: 1, sha256: SHA_V1 };
      },
      resolve: async () => ({ version: 1, sha256: SHA_V1, url: "media/rk1.dsk" }),
    };
    const { sb, calls } = buildSandbox({ registry });
    const SS = loadSnapshotStore(sb);

    const snap = makeSnap({ imageFingerprints: { "rk1.dsk": SHA_V1 } });
    const ok = await SS.restoreApply(snap);
    assert.strictEqual(ok, true, "snapshot restores");
    assert.strictEqual(identifyCalls.length, 1, "identify() was consulted once");
    assert.strictEqual(identifyCalls[0].url, "rk1.dsk");
    assert.strictEqual(identifyCalls[0].fp, SHA_V1);
    assert.strictEqual(calls.length, 1, "one image load was issued");
    assert.strictEqual(calls[0].url, "rk1.dsk");
    assert.ok(calls[0].versionInfo, "the image was loaded as a pinned version");
    assert.strictEqual(calls[0].versionInfo.version, 1,
      "a v1 fingerprint resolves to the v1 registry entry");
    assert.strictEqual(calls[0].versionInfo.sha256, SHA_V1);
    console.log("PASS 1: imageFingerprints v1 without imageVersions selects v1 via identify()");
  }

  // ---- 2: no versions and no fingerprints -> legacy v1 pin ----------------
  {
    const resolveCalls = [];
    const registry = {
      identify: async () => null,
      resolve: async (url, version) => {
        resolveCalls.push({ url, version });
        return { version: 1, sha256: SHA_V1, url: "media/rk1.dsk" };
      },
    };
    const { sb, calls } = buildSandbox({ registry });
    const SS = loadSnapshotStore(sb);

    const snap = makeSnap(); // no imageVersions, no imageFingerprints
    const ok = await SS.restoreApply(snap);
    assert.strictEqual(ok, true, "legacy snapshot restores");
    assert.ok(resolveCalls.length >= 1, "the registry was asked for v1");
    assert.strictEqual(resolveCalls[0].url, "rk1.dsk");
    assert.strictEqual(resolveCalls[0].version, 1, "legacy fallback pins version 1");
    assert.strictEqual(calls.length, 1, "one image load was issued");
    assert.strictEqual(calls[0].url, "rk1.dsk");
    assert.ok(calls[0].versionInfo, "the legacy image is loaded pinned");
    assert.strictEqual(calls[0].versionInfo.version, 1,
      "a state without identity pins legacy v1, not latest");
    assert.strictEqual(calls[0].versionInfo.sha256, SHA_V1);
    console.log("PASS 2: no versions and no fingerprints pins legacy v1");
  }

  // ---- 3: explicit imageVersions v2 -> pinning wins -----------------------
  {
    let identifyCalled = false;
    const registry = {
      identify: async () => { identifyCalled = true; return { version: 1, sha256: SHA_V1 }; },
      resolve: async () => ({ version: 1, sha256: SHA_V1, url: "media/rk0.dsk" }),
    };
    const { sb, calls } = buildSandbox({ registry });
    const SS = loadSnapshotStore(sb);

    const pinned = { version: 2, sha256: SHA_V2 };
    const snap = makeSnap({
      mounted: ["rk0.dsk"],
      imageVersions: { "rk0.dsk": pinned },
    });
    const ok = await SS.restoreApply(snap);
    assert.strictEqual(ok, true, "pinned snapshot restores");
    assert.strictEqual(identifyCalled, false,
      "an explicit imageVersions entry is not overridden by identify()");
    assert.strictEqual(calls.length, 1, "one image load was issued");
    assert.strictEqual(calls[0].url, "rk0.dsk");
    assert.ok(calls[0].versionInfo, "the image is loaded with its pinned version");
    assert.strictEqual(calls[0].versionInfo.version, 2, "the pinned v2 is kept");
    assert.strictEqual(calls[0].versionInfo.sha256, SHA_V2);
    console.log("PASS 3: explicit imageVersions stays pinned to v2");
  }

  // ---- 4: registry unavailable -> old unpinned load ------------------------
  {
    // No VersionedMedia in the sandbox at all: legacyV1() resolves null and
    // the loader falls back to the pre-versioning unpinned call.
    const { sb, calls } = buildSandbox();
    const SS = loadSnapshotStore(sb);

    const snap = makeSnap({ mounted: ["rk0.dsk"] });
    const ok = await SS.restoreApply(snap);
    assert.strictEqual(ok, true, "snapshot restores without a registry");
    assert.strictEqual(calls.length, 1, "one image load was issued");
    assert.strictEqual(calls[0].url, "rk0.dsk");
    assert.strictEqual(calls[0].versionInfo, undefined,
      "without a registry the loader keeps the unpinned call");
    console.log("PASS 4: unavailable registry keeps the unpinned load");
  }

  console.log("legacy-state-version tests passed");
}

run().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
