#!/usr/bin/env node
/**
 * Disk service: reads PAST the end of a mounted image (core DiskService).
 *
 * Regression anchor for a silent hang. createCache() with zero-length data
 * creates NO cache block, so a read whose cache block lies past the end of
 * the image stayed a cache miss and the transfer loop re-entered the block
 * loader forever: the guest never received a completion and the machine
 * simply stopped producing output. This bites a short dropped `.tap`/`.dsk`,
 * an HTTP 416 range answer and a truncated `.zst` image alike.
 *
 * DiskService._loadBlock() (src/devices/disk-service.js) must materialise an
 * explicit all-zero block instead. Reading zeros is also the semantics the
 * tape controllers need past EOF: a zero record length is a tape mark, so the
 * guest stops instead of stalling.
 *
 * The service is the direct replacement for the old fetchBlock(); this
 * test drives it directly, without booting a guest.
 *
 * Run with:  node tests/iopage-pastend.test.js
 * Exit code 0 = passed, non-zero = failure.
 */
"use strict";

const path = require("path");
const assert = require("assert");

const { DiskService, IO_BLOCKSIZE, OP_ACCUM, OP_READ } = require(
  path.join(__dirname, "..", "src", "devices", "disk-service.js"));

const SHORT_IMAGE = 1000; // one partial cache block, block 1 is past the end
const MAX_CALLBACK_ROUNDS = 100;

// Host glue: guest memory words plus the CPU-loop callback queue.
function makeHost() {
  const queue = [];
  const memory = new Uint16Array(1 << 16);
  return {
    queue,
    memory,
    busReadWord: (address) => memory[(address >>> 1) & 0xffff],
    busWriteWord: (address, data) => {
      memory[(address >>> 1) & 0xffff] = data & 0xFFFF;
      return 0;
    },
    writeByteByPhysical: (address, data) => {
      const word = (address >>> 1) & 0xffff;
      const shift = (address & 1) ? 8 : 0;
      memory[word] = (memory[word] & ~(0xFF << shift)) | ((data & 0xFF) << shift);
      return 0;
    },
    mapUnibus: (address) => address,
    scheduleCallback: (fn, ...args) => queue.push(() => fn(...args)),
  };
}

// Drain what the CPU loop would drain: each scheduled callback runs, and the
// async continuations it arms get a turn on the microtask queue.
async function drainHost(host) {
  let rounds = 0;
  for (;;) {
    await new Promise((resolve) => setImmediate(resolve));
    if (host.queue.length === 0) break;
    if (rounds++ > MAX_CALLBACK_ROUNDS) {
      throw new Error("callback loop did not settle (" + rounds + " rounds)");
    }
    host.queue.shift()();
  }
  return rounds;
}

// A provider shaped like the file system: block 0 exists (short image), every
// other block lies past the end of the image.
function shortProvider(length) {
  let reads = 0;
  return {
    length,
    reads: () => reads,
    readBlock: async (block) => {
      reads++;
      return block === 0 ? new Uint8Array(length) : null;
    },
  };
}

async function run() {
  // ---- test 1: _loadBlock materialises an explicit zero block -----------
  {
    const host = makeHost();
    const disk = new DiskService(host);
    const provider = shortProvider(SHORT_IMAGE);
    disk.mountDrive("short.tap", provider);

    await disk._loadBlock({ url: "short.tap" }, 1);
    const drive = disk.drives["short.tap"];
    assert.ok(drive.cache[1] !== undefined,
      "an explicit cache block exists past the end of the image");
    assert.strictEqual(drive.cache[1].length, IO_BLOCKSIZE >>> 1,
      "the empty block is a full-size word block");
    assert.strictEqual(drive.cache[1][0], 0, "the empty block reads as zeros");
    assert.ok(provider.reads() <= 1,
      "loading a block past the image reads the provider at most once");
    console.log("PASS test 1: a read past EOF materialises a zero block");
  }

  // ---- test 1b: a zero-length provider answer (HTTP 416 / truncated zst) --
  {
    const host = makeHost();
    const disk = new DiskService(host);
    disk.mountDrive("truncated.tap", {
      readBlock: async () => new Uint8Array(0), // empty answer, not an error
    });

    await disk._loadBlock({ url: "truncated.tap" }, 0);
    const block = disk.drives["truncated.tap"].cache[0];
    assert.ok(block !== undefined,
      "a zero-length provider answer still caches an explicit block");
    assert.strictEqual(block.length, IO_BLOCKSIZE >>> 1,
      "the zero-length answer becomes a full-size word block");
    assert.strictEqual(block[0], 0, "the block reads as zeros");
    console.log("PASS test 1b: a zero-length provider answer reads as zeros");
  }

  // ---- test 2: OP_ACCUM (tape record length) past the end of the image --
  {
    const host = makeHost();
    const disk = new DiskService(host);
    const provider = shortProvider(SHORT_IMAGE);
    disk.mountDrive("short.tap", provider);

    const completions = [];
    const cb = {
      url: "short.tap", position: IO_BLOCKSIZE, command: 0,
      callback: (controlBlock, code, position, address) => {
        completions.push({ code: code, position: position, address: address });
      },
    };

    disk.io(cb, OP_ACCUM, IO_BLOCKSIZE, 0, 4, null);
    await drainHost(host);

    assert.strictEqual(completions.length, 1,
      "OP_ACCUM past the end of the image completes (no stuck retry)");
    assert.strictEqual(completions[0].code, 0,
      "the read completes successfully (code 0)");
    // Zeros accumulate into address 0 = a tape mark, so a tape guest sees EOF.
    assert.strictEqual(completions[0].address, 0,
      "a zero record length past EOF accumulates to address 0 (tape mark)");
    assert.ok(provider.reads() <= 2,
      "the block loader is entered a bounded number of times (got " +
      provider.reads() + ")");
    console.log("PASS test 2: OP_ACCUM past EOF completes, zeros -> tape mark");
  }

  // ---- test 3: OP_READ (data copy) past the end of the image ------------
  {
    const host = makeHost();
    const disk = new DiskService(host);
    const provider = shortProvider(SHORT_IMAGE);
    disk.mountDrive("read.tap", provider);

    const completions = [];
    const cb = {
      url: "read.tap", position: IO_BLOCKSIZE + 4, command: 0,
      callback: (controlBlock, code) => completions.push(code),
    };

    disk.io(cb, OP_READ, IO_BLOCKSIZE + 4, 0o1000, 16, null);
    await drainHost(host);

    assert.strictEqual(completions.length, 1,
      "OP_READ past the end of the image completes");
    assert.strictEqual(completions[0], 0,
      "the data copy completes exactly once (no repeated rescheduling)");
    console.log("PASS test 3: OP_READ past EOF completes once");
  }

  console.log("\nAll disk-service past-end tests passed.");
}

run().then(() => process.exit(0)).catch((err) => {
  console.error("FAIL:", err.message);
  process.exit(1);
});
