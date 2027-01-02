#!/usr/bin/env node
/**
 * DiskStore write-back cache modular tests.
 *
 * These tests extract the DiskStore section from the real source file
 * (src/diskstore.js, the home of the write-back layer) so they exercise the
 * actual production code rather than a copy, and run it in an isolated VM
 * context with a lightweight in-memory IndexedDB stub. The read side of the
 * overlay is exercised through the core DiskService (src/devices/
 * disk-service.js), exactly as browser-machine.js consumes it.
 *
 * Run with:  node tests/diskstore.test.js
 *
 * Exit code 0 = all tests passed, non-zero = failure.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const { DiskService, IO_BLOCKSIZE, OP_READ } = require("../src/devices/disk-service.js");

const DISKSTORE_PATH = path.join(__dirname, "..", "src", "diskstore.js");

// ------------------------------------------------------------------
// Minimal brace-balancing extractor for a single top-level declaration
// (same helper as dataloader.test.js)
// ------------------------------------------------------------------
function extractBlock(src, startMarker, tail) {
  const start = src.indexOf(startMarker);
  if (start === -1) {
    throw new Error("marker not found: " + startMarker);
  }
  const braceOpen = src.indexOf("{", start);
  if (braceOpen === -1) {
    throw new Error("no opening brace for: " + startMarker);
  }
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

// ------------------------------------------------------------------
// Minimal in-memory IndexedDB stub
// ------------------------------------------------------------------
// Supports the subset of the API DiskStore uses: open(), objectStore,
// transaction, put/get/delete/getAllKeys/clear, onupgradeneeded.
function makeFakeIndexedDB() {
  const store = new Map(); // key -> value
  const listeners = [];

  const objectStore = {
    put(value, key) { store.set(key, value); },
    get(key) {
      const req = { onsuccess: null, onerror: null, result: this._view.get(key) };
      const delay = indexedDB._delayGetForKey ? indexedDB._delayGetForKey(key) : 0;
      setTimeout(() => { if (req.onsuccess) req.onsuccess(); }, delay);
      return req;
    },
    delete(key) { this._view.delete(key); },
    getAllKeys() {
      const req = {
        onsuccess: null, onerror: null, result: Array.from(this._view.keys()),
      };
      setTimeout(() => { if (req.onsuccess) req.onsuccess(); }, 0);
      return req;
    },
    clear() { this._view.clear(); },
    _store: store
  };

  const fakeDB = {
    objectStoreNames: { contains: () => true },
    createObjectStore: () => objectStore,
    transaction: (_name, mode) => {
      const tx = { oncomplete: null, onerror: null };
      const view = mode === "readonly" ? new Map(store) : store;
      const txStore = Object.create(objectStore);
      txStore._view = view;
      // Writes from a readwrite transaction must target the shared store.
      if (mode !== "readonly") {
        txStore.put = (value, key) => store.set(key, value);
        txStore.delete = (key) => {
          if (indexedDB._failNextDelete) {
            indexedDB._failNextDelete = false;
            tx.error = new Error("simulated IndexedDB delete failure");
            return;
          }
          store.delete(key);
        };
        txStore.clear = () => {
          if (indexedDB._failNextClear) {
            indexedDB._failNextClear = false;
            tx.error = new Error("simulated IndexedDB clear failure");
            return;
          }
          store.clear();
        };
      }
      setTimeout(() => {
        if (tx.error) { if (tx.onerror) tx.onerror(); }
        else if (tx.oncomplete) tx.oncomplete();
      }, 0);
      tx.objectStore = () => txStore;
      return tx;
    }
  };

  const req = {
    result: fakeDB,
    onupgradeneeded: null, onsuccess: null, onerror: null,
    _fire() { if (this.onsuccess) this.onsuccess(); }
  };

  const indexedDB = {
    open: () => {
      // Fire success on next tick (mirrors async reality); onsuccess is
      // assigned synchronously right after open() returns, so this fires
      // after the handler is installed.
      setTimeout(() => req._fire(), 0);
      return req;
    },
    _store: store,
  };
  indexedDB._delayGetForKey = null;
  indexedDB._failNextDelete = false;
  indexedDB._failNextClear = false;
  return indexedDB;
}

function buildSandbox() {
  const fakeIDB = makeFakeIndexedDB();
  return {
    console,
    Uint8Array,
    Uint16Array,
    ArrayBuffer,
    DataView,
    Map,
    Set,
    setTimeout,
    clearInterval,
    setInterval: () => 0, // no real periodic flush in tests
    indexedDB: fakeIDB,
    fzstd: { decompress: null },
    downLoadAdd: () => {},
  };
}

function loadSections() {
  const diskSrc = fs.readFileSync(DISKSTORE_PATH, "utf8");
  const diskStore = extractBlock(diskSrc, "var DiskStore = (() => {", ")();");
  return { diskStore };
}

function makeContext(sandbox, sections) {
  const code = [
    sections.diskStore,
  ].join("\n");

  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  return sandbox;
}

function makeCtrl(url, compressed) {
  return { cache: [], url, compressed: !!compressed };
}

async function run() {
  const sections = loadSections();

  // ---- Test 1: markDirty + flush persists a block to IDB -----------
  {
    const sb = buildSandbox();
    makeContext(sb, sections);
    const DiskStore = sb.DiskStore;
    await DiskStore.init();

    const ctrl = makeCtrl("rk0.dsk", true);
    ctrl.cache[0] = new Uint16Array(131072 >>> 1);
    ctrl.cache[0][0] = 0xABCD;
    ctrl.cache[0][1] = 0x1234;

    DiskStore.markDirty(ctrl, 0);
    assert.strictEqual(DiskStore.hasDirty("rk0.dsk"), true);

    await DiskStore.flush("rk0.dsk");
    assert.strictEqual(DiskStore.hasDirty("rk0.dsk"), false, "dirty cleared after flush");

    const saved = await DiskStore.getBlock("rk0.dsk", 0);
    assert.ok(saved instanceof Uint8Array, "saved block is Uint8Array");
    assert.strictEqual(saved.length, 131072, "saved block is full IO_BLOCKSIZE bytes");
    assert.strictEqual(saved[0], 0xCD, "little-endian low byte");
    assert.strictEqual(saved[1], 0xAB, "little-endian high byte");
    console.log("PASS test 1: markDirty + flush persists a block to IDB");
  }

  // ---- Test 2: getBlock returns undefined for never-written block ----
  {
    const sb = buildSandbox();
    makeContext(sb, sections);
    const DiskStore = sb.DiskStore;
    await DiskStore.init();
    const saved = await DiskStore.getBlock("rk0.dsk", 7);
    assert.strictEqual(saved, undefined);
    console.log("PASS test 2: getBlock undefined for unwritten block");
  }

  // ---- Test 3: DiskService reads the saved block (core overlay) -----
  {
    const sb = buildSandbox();
    makeContext(sb, sections);
    const DiskStore = sb.DiskStore;
    await DiskStore.init();

    // Write a distinctive pattern to block 3 of rp1.dsk.
    const ctrl = makeCtrl("rp1.dsk", true);
    ctrl.cache[3] = new Uint16Array(IO_BLOCKSIZE >>> 1);
    for (let i = 0; i < 8; i++) ctrl.cache[3][i] = 0xDEAD + i;
    DiskStore.markDirty(ctrl, 3);
    await DiskStore.flush("rp1.dsk");

    // Fresh control block (new page state) — the core DiskService must see
    // the saved bytes through a provider that consults DiskStore, exactly
    // like browser-machine.js dataLoaderProvider does. There is no base
    // image at all, so the saved overlay is the only possible source.
    const mem = new Uint16Array(8);
    const completed = [];
    const host = {
      busReadWord: () => -1,
      busWriteWord: (a, d) => { mem[a >>> 1] = d; return d; },
      writeByteByPhysical: (a, d) => { mem[a >>> 1] = d; return d; },
      mapUnibus: (a) => a,
      scheduleCallback: (fn, ...args) => { fn(...args); },
    };
    const disk = new DiskService(host);
    disk.mountDrive("rp1.dsk", {
      readBlock: async (n) => (await DiskStore.getBlock("rp1.dsk", n)) || new Uint8Array(0),
      writeBlock: async () => {},
    });
    const cb = { url: "rp1.dsk", callback: (controlBlock, code) => completed.push(code) };
    await disk.io(cb, OP_READ, 3 * IO_BLOCKSIZE, 0, 16, null); // 8 words

    assert.deepStrictEqual(completed, [0], "the read completed");
    assert.strictEqual(mem[0], 0xDEAD, "the saved word reached guest memory");
    assert.strictEqual(mem[7], 0xDEAD + 7, "the saved block is intact");
    console.log("PASS test 3: DiskService overlays a saved block without a base image");
  }

  // ---- Test 4: listDirty / dirtyBlockCount --------------------------
  {
    const sb = buildSandbox();
    makeContext(sb, sections);
    const DiskStore = sb.DiskStore;
    await DiskStore.init();

    const ctrl = makeCtrl("rk2.dsk", true);
    ctrl.cache[0] = new Uint16Array(131072 >>> 1);
    ctrl.cache[1] = new Uint16Array(131072 >>> 1);
    DiskStore.markDirty(ctrl, 0);
    DiskStore.markDirty(ctrl, 1);
    await DiskStore.flush("rk2.dsk");

    assert.deepStrictEqual(JSON.parse(JSON.stringify(DiskStore.listDirty())), ["rk2.dsk"]);
    assert.strictEqual(DiskStore.dirtyBlockCount("rk2.dsk"), 2);
    console.log("PASS test 4: listDirty / dirtyBlockCount");
  }

  // ---- Test 4b: blocksFor lists the saved block numbers -------------
  {
    const sb = buildSandbox();
    makeContext(sb, sections);
    const DiskStore = sb.DiskStore;
    await DiskStore.init();

    assert.deepStrictEqual(
      JSON.parse(JSON.stringify(DiskStore.blocksFor("rk2.dsk"))), [],
      "no saved blocks before any write");

    const ctrl = makeCtrl("rk2.dsk", true);
    ctrl.cache[0] = new Uint16Array(131072 >>> 1);
    ctrl.cache[5] = new Uint16Array(131072 >>> 1);
    DiskStore.markDirty(ctrl, 0);
    DiskStore.markDirty(ctrl, 5);
    await DiskStore.flush("rk2.dsk");

    assert.deepStrictEqual(
      JSON.parse(JSON.stringify(DiskStore.blocksFor("rk2.dsk"))).sort((a, b) => a - b),
      [0, 5],
      "blocksFor lists every saved block");
    console.log("PASS test 4b: blocksFor lists saved block numbers");
  }

  // ---- Test 4c: changedBlockCount counts saved + pending -------------
  {
    const sb = buildSandbox();
    makeContext(sb, sections);
    const DiskStore = sb.DiskStore;
    await DiskStore.init();

    const ctrl = makeCtrl("rl1.dsk", true);
    ctrl.cache[0] = new Uint16Array(131072 >>> 1);
    ctrl.cache[1] = new Uint16Array(131072 >>> 1);
    ctrl.cache[2] = new Uint16Array(131072 >>> 1);
    DiskStore.markDirty(ctrl, 0);
    DiskStore.markDirty(ctrl, 1);
    await DiskStore.flush("rl1.dsk"); // blocks 0 and 1 land in IDB
    DiskStore.markDirty(ctrl, 2);     // block 2 is still pending in memory

    assert.strictEqual(DiskStore.dirtyBlockCount("rl1.dsk"), 2, "saved-only count");
    assert.strictEqual(DiskStore.changedBlockCount("rl1.dsk"), 3, "saved + pending");
    console.log("PASS test 4c: changedBlockCount counts saved + pending blocks");
  }

  // ---- Test 5: clear discards saved blocks --------------------------
  {
    const sb = buildSandbox();
    makeContext(sb, sections);
    const DiskStore = sb.DiskStore;
    await DiskStore.init();

    const ctrl = makeCtrl("rl0.dsk", true);
    ctrl.cache[0] = new Uint16Array(131072 >>> 1);
    ctrl.cache[0][0] = 0xBEEF;
    DiskStore.markDirty(ctrl, 0);
    await DiskStore.flush("rl0.dsk");
    assert.strictEqual((await DiskStore.getBlock("rl0.dsk", 0)) !== undefined, true);

    await DiskStore.clear("rl0.dsk");
    assert.strictEqual((await DiskStore.getBlock("rl0.dsk", 0)), undefined);
    assert.deepStrictEqual(JSON.parse(JSON.stringify(DiskStore.listDirty())), []);
    console.log("PASS test 5: clear discards saved blocks");
  }

  // ---- Test 6: clearAll discards everything -------------------------
  {
    const sb = buildSandbox();
    makeContext(sb, sections);
    const DiskStore = sb.DiskStore;
    await DiskStore.init();

    for (const url of ["rk0.dsk", "rk1.dsk"]) {
      const ctrl = makeCtrl(url, true);
      ctrl.cache[0] = new Uint16Array(131072 >>> 1);
      DiskStore.markDirty(ctrl, 0);
      await DiskStore.flush(url);
    }
    assert.strictEqual(DiskStore.listDirty().length, 2);

    await DiskStore.clearAll();
    assert.deepStrictEqual(JSON.parse(JSON.stringify(DiskStore.listDirty())), []);
    assert.strictEqual((await DiskStore.getBlock("rk0.dsk", 0)), undefined);
    console.log("PASS test 6: clearAll discards everything");
  }

  // ---- Test 7: flush with no dirty blocks resolves false ------------
  {
    const sb = buildSandbox();
    makeContext(sb, sections);
    const DiskStore = sb.DiskStore;
    await DiskStore.init();
    const ok = await DiskStore.flush("rk0.dsk");
    assert.strictEqual(ok, false);
    console.log("PASS test 7: flush with no dirty blocks resolves false");
  }

  // ---- Test 8: captureOverlay skips zero-length blocks ----------------
  {
    const sb = buildSandbox();
    makeContext(sb, sections);
    const DiskStore = sb.DiskStore;
    await DiskStore.init();

    // Write a normal block (block 0) and a zero-length block (block 1).
    const ctrl = makeCtrl("rp1.dsk", true);
    ctrl.cache[0] = new Uint16Array(131072 >>> 1);
    ctrl.cache[0][0] = 0xABCD;
    // Simulate a zero-length cache block (the bug: block was marked dirty
    // but cache has no data, e.g. due to a failed read or race condition).
    ctrl.cache[1] = new Uint16Array(0);

    DiskStore.markDirty(ctrl, 0);
    DiskStore.markDirty(ctrl, 1);
    await DiskStore.flush("rp1.dsk");

    // captureOverlay must include block 0 but skip block 1 (zero length).
    const overlay = await DiskStore.captureOverlay();
    const rp1 = overlay["rp1.dsk"] || {};
    const blockKeys = Object.keys(rp1.blocks || {});
    assert.ok(blockKeys.indexOf("0") >= 0, "block 0 should be in overlay");
    assert.strictEqual(blockKeys.indexOf("1"), -1, "zero-length block 1 should be skipped");
    assert.strictEqual(blockKeys.length, 1, "only one block in overlay");
    console.log("PASS test 8: captureOverlay skips zero-length blocks");
  }

  // ---- Test 9: captureOverlay snapshots cache bytes while IDB flush is pending ----
  {
    const sb = buildSandbox();
    makeContext(sb, sections);
    const DiskStore = sb.DiskStore;
    await DiskStore.init();

    const ctrl = makeCtrl("rk0.dsk", true);
    ctrl.cache[0] = new Uint16Array(131072 >>> 1);
    ctrl.cache[0][0] = 0x1357;
    DiskStore.markDirty(ctrl, 0);

    // flush() snapshots the dirty index and starts asynchronous IndexedDB
    // writes. captureOverlay() must still capture the authoritative live
    // cache bytes without waiting for that unrelated persistence operation.
    let flushSettled = false;
    const flushing = DiskStore.flush("rk0.dsk").then(() => { flushSettled = true; });
    const capture = DiskStore.captureOverlay();
    ctrl.cache[0][0] = 0x2468; // prove captureOverlay copied the bytes synchronously
    const overlay = await capture;

    assert.strictEqual(flushSettled, false,
      "the IndexedDB flush is still pending when the cache-backed overlay is captured");
    assert.strictEqual(overlay["rk0.dsk"].blocks["0"][0], 0x57,
      "captureOverlay copies the low byte from the cache at its capture boundary");
    assert.strictEqual(overlay["rk0.dsk"].blocks["0"][1], 0x13,
      "captureOverlay copies the high byte from the cache at its capture boundary");

    await flushing;
    assert.strictEqual(flushSettled, true, "the independent IndexedDB flush eventually settles");
    console.log("PASS test 9: captureOverlay copies authoritative cache bytes during an IDB flush");
  }

  // ---- Test 10: captureOverlay is stable against concurrent image deletion ----
  {
    const sb = buildSandbox();
    const idb = sb.indexedDB;
    const url = "rk3.dsk";
    const bytes0 = new Uint8Array([0x10, 0x11, 0x12, 0x13]);
    const bytes1 = new Uint8Array([0x20, 0x21, 0x22, 0x23]);
    idb._store.set(url + "::0", { v: null, b: bytes0.buffer, t: 1 });
    idb._store.set(url + "::1", { v: null, b: bytes1.buffer, t: 1 });
    idb._store.set(url + "::meta", { v: null, blocks: [0, 1], t: 1 });
    makeContext(sb, sections);
    const DiskStore = sb.DiskStore;
    await DiskStore.init();

    // Delay the first block read. A concurrent delete can complete while
    // captureOverlay is awaiting that read; the capture must nevertheless
    // represent the complete overlay as it existed when capture began.
    idb._delayGetForKey = (key) => key === url + "::0" ? 30 : 0;
    const capture = DiskStore.captureOverlay();
    const deletion = DiskStore.clear(url);
    const overlay = await capture;
    await deletion;

    assert.deepStrictEqual(
      Object.keys((overlay[url] && overlay[url].blocks) || {}).sort(),
      ["0", "1"],
      "the in-flight snapshot must retain every saved block despite concurrent clear");
    assert.deepStrictEqual(
      Array.from(overlay[url].blocks["0"]),
      Array.from(bytes0),
      "block zero comes from the pre-clear image overlay");
    assert.deepStrictEqual(
      Array.from(overlay[url].blocks["1"]),
      Array.from(bytes1),
      "block one comes from the same pre-clear image overlay");
    console.log("PASS test 10: captureOverlay is stable against concurrent image deletion");
  }

  // ---- Test 11: failed clear rejects and preserves in-memory state ----
  {
    const sb = buildSandbox();
    makeContext(sb, sections);
    const DiskStore = sb.DiskStore;
    await DiskStore.init();

    const ctrl = makeCtrl("delete-failure.dsk", true);
    ctrl.cache[0] = new Uint16Array(131072 >>> 1);
    ctrl.cache[0][0] = 0xCAFE;
    DiskStore.markDirty(ctrl, 0);
    await DiskStore.flush("delete-failure.dsk");
    const idb = sb.indexedDB;
    assert.ok(idb._store.has("delete-failure.dsk::0"));

    idb._failNextDelete = true;
    await assert.rejects(
      DiskStore.clear("delete-failure.dsk"),
      /simulated IndexedDB delete failure/,
      "clear must reject when its readwrite transaction fails"
    );
    assert.strictEqual(DiskStore.dirtyBlockCount("delete-failure.dsk"), 1,
      "the in-memory saved index is retained after failed persistent deletion");
    assert.ok(idb._store.has("delete-failure.dsk::0"),
      "the failed transaction leaves the persistent overlay intact");
    assert.ok(await DiskStore.getBlock("delete-failure.dsk", 0),
      "the saved block remains readable after failed clear");
    console.log("PASS test 11: failed clear rejects without discarding overlay state");
  }

  // ---- Test 12: clearAll rejects and preserves state on IDB failure ----
  {
    const sb = buildSandbox();
    makeContext(sb, sections);
    const DiskStore = sb.DiskStore;
    await DiskStore.init();

    const ctrl = makeCtrl("clear-all-failure.dsk", true);
    ctrl.cache[0] = new Uint16Array(131072 >>> 1);
    ctrl.cache[0][0] = 0xCAFE;
    DiskStore.markDirty(ctrl, 0);
    await DiskStore.flush("clear-all-failure.dsk");
    assert.strictEqual(DiskStore.changedBlockCount("clear-all-failure.dsk"), 1);
    assert.ok(sb.indexedDB._store.has("clear-all-failure.dsk::0"));

    sb.indexedDB._failNextClear = true;
    await assert.rejects(
      DiskStore.clearAll(),
      /simulated IndexedDB clear failure/,
      "clearAll must reject when its persistent transaction fails"
    );
    assert.strictEqual(DiskStore.changedBlockCount("clear-all-failure.dsk"), 1,
      "clearAll must retain its in-memory index after a failed transaction");
    assert.ok(sb.indexedDB._store.has("clear-all-failure.dsk::0"),
      "the failed transaction must leave the persisted overlay intact");
    assert.ok(await DiskStore.getBlock("clear-all-failure.dsk", 0),
      "the persisted block must remain readable after failed clearAll");
    console.log("PASS test 12: failed clearAll rejects and preserves overlay state");
  }

  console.log("\nAll DiskStore tests passed.");
}

run().catch((err) => {
  console.error("FAIL:", err);
  process.exit(1);
});
