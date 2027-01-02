#!/usr/bin/env node
/**
 * DataLoader + block-cache tests (core stack).
 *
 * DataLoader (src/dataloader.js) is the "get the bytes" half of the storage
 * split: it holds decompressed image bytes by logical url. The block cache
 * that used to be tested as createCache/fetchBlock now lives in
 * src/devices/disk-service.js, where the mount provider is the only byte
 * source. Both modules are imported directly here — no VM sandbox, no
 * VM-extracted source snippets.
 *
 * What the old fetchBlock tests covered that has no core analogue:
 *   - HTTP Range / .zst transport, content-length truncation, SPA-fallback
 *     probes and page-relative media URLs are properties of the legacy
 *     browser fetch layer. On the core stack the bytes are supplied by a
 *     provider (DataLoader or the network), so those transport checks are
 *     gone with the old browser fetch layer; image load errors are covered by
 *     tests/imgerror.test.js and the browser e2e tests.
 *
 * Run with:  node tests/dataloader.test.js
 * Exit code 0 = all tests passed, non-zero = failure.
 */
"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { DataLoader } = require("../src/dataloader.js");
const {
  DiskService, IO_BLOCKSIZE, OP_READ, createCache,
} = require("../src/devices/disk-service.js");

// ------------------------------------------------------------------
// Helpers
// ------------------------------------------------------------------
function makeHost(mem) {
  const completed = [];
  const host = {
    busReadWord: (a) => (a >>> 1 < mem.length ? mem[a >>> 1] : -1),
    busWriteWord: (a, d) => { mem[a >>> 1] = d; return d; },
    writeByteByPhysical: (a, d) => { mem[a >>> 1] = d; return d; },
    mapUnibus: (a) => a,
    scheduleCallback: (fn, ...args) => { fn(...args); },
  };
  return { host, completed };
}


function extractFunction(source, marker) {
  const start = source.indexOf(marker);
  assert.notStrictEqual(start, -1, "source marker exists: " + marker);
  const open = source.indexOf("{", start);
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}" && --depth === 0) return source.slice(start, i + 1);
  }
  throw new Error("unterminated function: " + marker);
}

function extractAssignedFunction(source, name) {
  const marker = "window." + name + " =";
  const start = source.indexOf(marker);
  assert.notStrictEqual(start, -1, "source marker exists: " + marker);
  const fn = source.indexOf("function", start);
  const open = source.indexOf("{", fn);
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}" && --depth === 0) return source.slice(start, i + 1) + ";";
  }
  throw new Error("unterminated assigned function: " + name);
}

// A provider that serves a mounted DataLoader image block by block — the
// headless analogue of browser-machine.js dataLoaderProvider.
function mountedProvider(url) {
  const reads = { count: 0 };
  const provider = {
    reads,
    readBlock: async (n) => {
      reads.count++;
      const local = DataLoader.get(url);
      if (local === undefined) return new Uint8Array(0);
      const start = n * IO_BLOCKSIZE;
      if (start >= local.length) return new Uint8Array(0);
      return local.subarray(start, Math.min(start + IO_BLOCKSIZE, local.length));
    },
    writeBlock: async () => {},
  };
  return provider;
}

async function run() {
  // ---- Test 1: mount/get/has/list/unmount/sourceOf -----------------
  {
    const bytes = new Uint8Array([1, 2, 3, 4]);
    DataLoader.mount("rk0.dsk", bytes);

    assert.strictEqual(DataLoader.has("rk0.dsk"), true);
    assert.strictEqual(DataLoader.get("rk0.dsk"), bytes);
    assert.strictEqual(DataLoader.has("rp1.dsk"), false);
    assert.strictEqual(DataLoader.get("missing.dsk"), undefined);
    assert.deepStrictEqual(DataLoader.list(), ["rk0.dsk"]);
    assert.strictEqual(DataLoader.sourceOf("rk0.dsk"), "local");

    DataLoader.unmount("rk0.dsk");
    assert.strictEqual(DataLoader.has("rk0.dsk"), false);
    console.log("PASS test 1: mount/get/has/list/unmount/sourceOf");
  }

  // ---- Test 2: mountZst decompresses via fzstd ---------------------
  {
    global.fzstd = {
      decompress: (buf) => {
        assert.ok(buf instanceof Uint8Array, "fzstd should receive Uint8Array");
        return new Uint8Array(buf); // identity for the test
      },
    };
    try {
      const len = DataLoader.mountZst("tm0.tap", new Uint8Array([10, 20, 30]));
      assert.strictEqual(len, 3);
      assert.deepStrictEqual(Array.from(DataLoader.get("tm0.tap")), [10, 20, 30]);
    } finally {
      delete global.fzstd;
      DataLoader.unmount("tm0.tap");
    }
    console.log("PASS test 2: mountZst decompresses via fzstd");
  }

  // ---- Test 3: a mounted image fills the cache without any network --
  {
    // One full cache block + a partial tail, so slicing is exercised.
    const imgLen = IO_BLOCKSIZE + 64;
    const img = new Uint8Array(imgLen);
    for (let i = 0; i < imgLen; i++) img[i] = i & 0xFF;
    DataLoader.mount("rk0.dsk", img);

    const mem = new Uint16Array(IO_BLOCKSIZE >>> 1);
    const { host, completed } = makeHost(mem);
    const disk = new DiskService(host);
    const provider = mountedProvider("rk0.dsk");
    disk.mountDrive("rk0.dsk", provider);
    const cb = { url: "rk0.dsk", callback: (controlBlock, code) => completed.push(code) };

    await disk.io(cb, OP_READ, 0, 0, 4, null);
    assert.deepStrictEqual(completed, [0]);
    assert.strictEqual(provider.reads.count, 1,
      "the block came from the mounted provider, not from a fetch");
    // First word: packed little-endian from img[0], img[1].
    assert.strictEqual(mem[0], (img[0] & 0xFF) | (img[1] << 8));

    // Last word of the full block — the whole block was filled at once.
    await disk.io(cb, OP_READ, IO_BLOCKSIZE - 4, 0, 4, null);
    assert.strictEqual(mem[0], (img[IO_BLOCKSIZE - 4] & 0xFF) | (img[IO_BLOCKSIZE - 3] << 8));
    assert.strictEqual(mem[1], (img[IO_BLOCKSIZE - 2] & 0xFF) | (img[IO_BLOCKSIZE - 1] << 8));
    assert.strictEqual(provider.reads.count, 1,
      "a cache hit does not re-read the provider");

    DataLoader.unmount("rk0.dsk");
    console.log("PASS test 3: a mounted image fills the cache without any network");
  }

  // ---- Test 4: cache blocks are sliced at a non-zero offset --------
  {
    const img = new Uint8Array(3 * IO_BLOCKSIZE + 10);
    for (let i = 0; i < img.length; i++) img[i] = (i * 7) & 0xFF;
    DataLoader.mount("rk0.dsk", img);

    const mem = new Uint16Array(IO_BLOCKSIZE >>> 1);
    const { host, completed } = makeHost(mem);
    const disk = new DiskService(host);
    disk.mountDrive("rk0.dsk", mountedProvider("rk0.dsk"));
    const cb = { url: "rk0.dsk", callback: (controlBlock, code) => completed.push(code) };

    await disk.io(cb, OP_READ, IO_BLOCKSIZE, 0, 4, null); // the SECOND block
    assert.deepStrictEqual(completed, [0]);
    assert.strictEqual(mem[0], (img[IO_BLOCKSIZE] & 0xFF) | (img[IO_BLOCKSIZE + 1] << 8),
      "block 1 starts at byte IO_BLOCKSIZE in the mounted image");

    DataLoader.unmount("rk0.dsk");
    console.log("PASS test 4: the mounted image is sliced at a non-zero block");
  }

  // ---- Test 5: a mounted .ptap is served the same way --------------
  {
    const tape = new Uint8Array([0x55, 0xAA, 0x01, 0x02]);
    DataLoader.mount("foo.ptap", tape);

    const mem = new Uint16Array(8);
    const { host, completed } = makeHost(mem);
    const disk = new DiskService(host);
    disk.mountDrive("foo.ptap", mountedProvider("foo.ptap"));
    const cb = { url: "foo.ptap", callback: (controlBlock, code) => completed.push(code) };

    await disk.io(cb, OP_READ, 0, 0, 4, null);
    assert.deepStrictEqual(completed, [0]);
    assert.strictEqual(mem[0], 0xAA55); // little-endian packed word
    assert.strictEqual(mem[1], 0x0201);

    DataLoader.unmount("foo.ptap");
    console.log("PASS test 5: a mounted .ptap is served through the provider");
  }

  // ---- Test 6: createCache packs bytes into 16-bit words -----------
  {
    const cache = [];
    createCache(cache, 0, new Uint8Array([0x01, 0x02, 0x03, 0x04]));
    assert.ok(cache[0] !== undefined);
    assert.strictEqual(cache[0][0], 0x0201); // low byte first (little-endian)
    assert.strictEqual(cache[0][1], 0x0403);
    console.log("PASS test 6: createCache packs bytes little-endian");
  }

  // ---- Test 7: an image past the end reads as an explicit zero block --
  // A provider with no bytes for the block (past end of image) must still
  // produce a cache block, or the cache miss would repeat forever and the
  // guest would never see a completion (the machine looks hung).
  {
    const mem = new Uint16Array(8);
    mem[0] = 0xFFFF;
    const { host, completed } = makeHost(mem);
    const disk = new DiskService(host);
    disk.mountDrive("rk9.dsk", {
      readBlock: async () => new Uint8Array(0),
      writeBlock: async () => {},
    });
    const cb = { url: "rk9.dsk", callback: (controlBlock, code) => completed.push(code) };

    await disk.io(cb, OP_READ, 0, 0, 2, null);
    assert.deepStrictEqual(completed, [0], "past-end read completes");
    assert.strictEqual(mem[0], 0, "past-end block reads as zeros");
    console.log("PASS test 7: past-end reads complete with an explicit zero block");
  }

  // ---- Test 8: DataLoader unmount does not retire the DiskService cache --
  // This is the lower-level behavior behind Storage's current removeMounted()
  // path: it calls DataLoader.unmount(url), but the browser machine's mounted
  // DiskService record and its cache are separate objects. Characterize that
  // distinction before changing the UI/media lifecycle contract.
  {
    const original = new Uint8Array([0x34, 0x12]);
    DataLoader.mount("rk7.dsk", original);

    const mem = new Uint16Array(8);
    const { host, completed } = makeHost(mem);
    const disk = new DiskService(host);
    const provider = mountedProvider("rk7.dsk");
    disk.mountDrive("rk7.dsk", provider);
    const cb = { url: "rk7.dsk", callback: (controlBlock, code) => completed.push(code) };

    await disk.io(cb, OP_READ, 0, 0, 2, null);
    assert.strictEqual(mem[0], 0x1234, "the initial mounted medium is read");

    DataLoader.unmount("rk7.dsk");
    assert.strictEqual(DataLoader.has("rk7.dsk"), false,
      "DataLoader no longer exposes the image bytes");
    assert.strictEqual(disk.hasDrive("rk7.dsk"), true,
      "DataLoader unmount does not remove the DiskService provider record");

    mem[0] = 0;
    await disk.io(cb, OP_READ, 0, 0, 2, null);
    assert.strictEqual(mem[0], 0x1234,
      "a cache hit still serves the old medium after DataLoader unmount");
    assert.strictEqual(provider.reads.count, 1,
      "the second read bypasses the now-empty DataLoader provider");

    disk.unmountDrive("rk7.dsk");
    console.log("PASS test 8: DataLoader unmount leaves the DiskService cache alive");
  }

  // ---- Test 9: unmount preserves dirty cache, provider re-registration does not --
  // Storage Eject/Unmount only removes DataLoader residency. A dirty DiskService
  // cache therefore remains available until another lifecycle action replaces
  // the provider. registerMountProvider() calls mountDrive(), which replaces
  // the entire record; characterize the resulting loss before changing policy.
  {
    const original = new Uint8Array([0x34, 0x12]);
    DataLoader.mount("rk6.dsk", original);

    const mem = new Uint16Array(8);
    const { host } = makeHost(mem);
    const disk = new DiskService(host);
    const provider = mountedProvider("rk6.dsk");
    disk.mountDrive("rk6.dsk", provider);

    const drive = disk.drives["rk6.dsk"];
    drive.cache[0] = new Uint16Array(IO_BLOCKSIZE >>> 1);
    drive.cache[0][0] = 0xBEEF;
    disk.markDirty({ url: "rk6.dsk" }, 0);

    DataLoader.unmount("rk6.dsk");
    assert.strictEqual(disk.drives["rk6.dsk"].dirty.has(0), true,
      "Unmount/Eject does not itself discard dirty guest writes");
    assert.strictEqual(disk.drives["rk6.dsk"].cache[0][0], 0xBEEF,
      "the dirty session bytes remain in the existing DiskService record");

    // This models registerMountProvider() on the next assignment after
    // ensureMounted() has reloaded the stored image into DataLoader.
    disk.mountDrive("rk6.dsk", mountedProvider("rk6.dsk"));
    assert.strictEqual(disk.drives["rk6.dsk"].dirty.size, 0,
      "provider re-registration replaces the record and drops unflushed dirty state");
    assert.strictEqual(disk.drives["rk6.dsk"].cache[0], undefined,
      "the replacement provider starts with an empty block cache");

    console.log("PASS test 9: unmount preserves dirty cache until provider re-registration");
  }

  // ---- Test 10: a provider flush already in flight survives DataLoader unmount --
  {
    DataLoader.mount("rk5.dsk", new Uint8Array([0x11, 0x22]));
    const mem = new Uint16Array(8);
    const { host } = makeHost(mem);
    const disk = new DiskService(host);
    let resolveWrite;
    let persisted = null;
    disk.mountDrive("rk5.dsk", {
      async readBlock() { return new Uint8Array(0); },
      writeBlock(block, bytes) {
        persisted = new Uint8Array(bytes);
        return new Promise((resolve) => { resolveWrite = resolve; });
      },
    });

    const drive = disk.drives["rk5.dsk"];
    drive.cache[0] = new Uint16Array(IO_BLOCKSIZE >>> 1);
    drive.cache[0][0] = 0xCAFE;
    disk.markDirty({ url: "rk5.dsk" }, 0);
    const flushing = disk.flushDrive("rk5.dsk");
    await Promise.resolve();
    assert.ok(resolveWrite, "the provider write has started");

    DataLoader.unmount("rk5.dsk");
    assert.strictEqual(disk.pendingFlushCount(), 1,
      "DataLoader unmount does not cancel provider write-back");
    resolveWrite();
    await flushing;
    assert.strictEqual(persisted[0], 0xFE);
    assert.strictEqual(persisted[1], 0xCA);
    assert.strictEqual(drive.dirty.size, 0,
      "successful write-back clears the dirty generation after unmount");

    console.log("PASS test 10: in-flight provider flush completes after DataLoader unmount");
  }


  // ---- Test 11: the production browser registration seam reuses an existing record ----
  {
    const source = fs.readFileSync(path.join(__dirname, "../src/browser-machine.js"), "utf8");
    const declaration = extractFunction(source, "function ensureProvider(url)");
    const mem = new Uint16Array(8);
    const { host } = makeHost(mem);
    const disk = new DiskService(host);
    const originalProvider = { readBlock: async () => new Uint8Array([0x11, 0x22]) };
    disk.mountDrive("rk4.dsk", originalProvider);
    const drive = disk.drives["rk4.dsk"];
    drive.cache[0] = new Uint16Array(IO_BLOCKSIZE >>> 1);
    drive.cache[0][0] = 0xBEEF;
    disk.markDirty({ url: "rk4.dsk" }, 0);
    DataLoader.mount("rk4.dsk", new Uint8Array([0x11, 0x22]));
    DataLoader.unmount("rk4.dsk");

    const sandbox = {
      machine: {
        disk,
        mountDrive: (url, provider) => disk.mountDrive(url, provider),
      },
      dataLoaderProvider: () => ({ replacement: true }),
    };
    vm.runInNewContext(declaration + "; this.ensureProvider = ensureProvider;", sandbox);
    sandbox.ensureProvider("rk4.dsk");

    assert.strictEqual(disk.drives["rk4.dsk"], drive,
      "ordinary provider registration preserves the exact DiskService record after DataLoader unmount");
    assert.strictEqual(drive.provider, originalProvider,
      "ordinary remount keeps the lazy provider already attached to the URL");
    assert.strictEqual(drive.cache[0][0], 0xBEEF,
      "ordinary remount preserves cached guest data");
    assert.strictEqual(drive.dirty.has(0), true,
      "ordinary remount preserves unflushed dirty blocks");
    console.log("PASS test 11: production ensureProvider reuses an existing dirty record");
  }

  // ---- Test 12: replacement waits for the real old-provider flush under pause ----
  {
    const source = fs.readFileSync(path.join(__dirname, "../src/browser-machine.js"), "utf8");
    const prepareSource = extractAssignedFunction(source, "__yapdpPrepareDiskImageReplacement");
    const replaceSource = extractAssignedFunction(source, "__yapdpReplaceMountProvider");
    const mem = new Uint16Array(8);
    const { host } = makeHost(mem);
    const disk = new DiskService(host);
    let resolveWrite;
    let notifyWriteStarted;
    const writeStarted = new Promise((resolve) => { notifyWriteStarted = resolve; });
    let paused = false;
    const oldProvider = {
      readBlock: async () => new Uint8Array([0, 0]),
      writeBlock: () => {
        notifyWriteStarted();
        return new Promise((resolve) => { resolveWrite = resolve; });
      },
    };
    disk.mountDrive("rk3.dsk", oldProvider);
    const drive = disk.drives["rk3.dsk"];
    drive.cache[0] = new Uint16Array(IO_BLOCKSIZE >>> 1);
    drive.cache[0][0] = 0xCAFE;
    disk.markDirty({ url: "rk3.dsk" }, 0);

    const sandbox = {
      machine: {
        disk,
        mountDrive: (url, provider) => disk.mountDrive(url, provider),
      },
      dataLoaderProvider: () => ({ readBlock: async () => new Uint8Array([0x33, 0x44]) }),
      iopage: { quiesceDiskIO: async () => {} },
      EmulationControl: {
        acquirePause() {
          paused = true;
          return () => { paused = false; };
        },
      },
      window: {},
    };
    vm.runInNewContext(prepareSource + "\n" + replaceSource, sandbox);
    const prepared = sandbox.window.__yapdpPrepareDiskImageReplacement("rk3.dsk");
    // Synchronize on the provider call itself, not a guessed number of
    // microtask turns across the host and VM realms.
    await writeStarted;
    assert.strictEqual(paused, true,
      "the guest pause lease is acquired before the provider flush begins");
    assert.strictEqual(typeof resolveWrite, "function",
      "the existing dirty cache is flushed through the old provider");
    let settled = false;
    prepared.then(() => { settled = true; });
    await Promise.resolve();
    assert.strictEqual(settled, false,
      "replacement preparation remains pending while the old provider write is in flight");

    resolveWrite();
    const release = await prepared;
    assert.strictEqual(drive.dirty.size, 0,
      "the old provider flush completes and clears the persisted dirty generation");
    assert.strictEqual(paused, true,
      "the pause lease remains held after preparation for Storage overlay cleanup");
    sandbox.window.__yapdpReplaceMountProvider("rk3.dsk");
    assert.notStrictEqual(disk.drives["rk3.dsk"], drive,
      "explicit replacement installs a fresh provider/cache record");
    assert.strictEqual(disk.drives["rk3.dsk"].dirty.size, 0);
    release();
    assert.strictEqual(paused, false,
      "Storage releases the pause lease only after replacement is installed");
    console.log("PASS test 12: replacement waits for old flush and keeps guest paused");
  }

  console.log("\nAll DataLoader tests passed.");
}

run().catch((err) => {
  console.error("TEST FAILURE:", err.message);
  if (err.stack) console.error(err.stack);
  process.exit(1);
});
