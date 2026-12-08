#!/usr/bin/env node
/**
 * Disk-path tests (core stack) — the write-back loop without a browser.
 *
 * The original version of this file drove a real guest OS through the old
 * browser machine and persisted blocks to an IndexedDB stub via DiskStore.
 * On the core stack the block layer is src/devices/disk-service.js and its
 * persistence target is the mount provider (readBlock/writeBlock), so the
 * same loop is exercised here at the service boundary:
 *
 *   1. guest write   — DiskService.io(OP_WRITE) copies memory words into the
 *                      drive cache and marks the block dirty;
 *   2. write-back    — flushDrive() pushes the block to provider.writeBlock,
 *                      which stores it in an in-memory "disk image";
 *   3. restore       — a FRESH DiskService mounted over that image reads the
 *                      written words back (the overlay survives a reboot);
 *   4. control       — the pristine image still holds the original word.
 *
 * The end-to-end twin (a real RT-11 COPY, flush, reboot from imageBytes) is
 * tests/writeback.test.js; this file pins the service contract it rests on
 * and runs in milliseconds instead of booting three guests.
 *
 * Run with:  node tests/disk-path.test.js
 * Exit code 0 = all tests passed, non-zero = failure.
 */
"use strict";

const assert = require("assert");
const {
  DiskService, IO_BLOCKSIZE, OP_WRITE, OP_READ,
} = require("../src/devices/disk-service.js");

const URL = "rk1.dsk";
const BLOCK = 1; // a non-zero block keeps the position arithmetic honest

// In-memory "disk image" the provider reads from and writes back into.
function makeImage() {
  const image = new Uint8Array(3 * IO_BLOCKSIZE);
  // A recognisable original word at the start of the block under test.
  image[BLOCK * IO_BLOCKSIZE] = 0x11;
  image[BLOCK * IO_BLOCKSIZE + 1] = 0x11; // word 0x1111
  return image;
}

// File-style provider: 2-byte little-endian blocks, exactly like the Node
// file provider of tools/headless-machine.js.
function imageProvider(image) {
  return {
    readBlock: async (n) => {
      const start = n * IO_BLOCKSIZE;
      if (start >= image.length) return new Uint8Array(0);
      return image.subarray(start, Math.min(start + IO_BLOCKSIZE, image.length));
    },
    writeBlock: async (n, bytes) => {
      const start = n * IO_BLOCKSIZE;
      if (start + bytes.length <= image.length) image.set(bytes, start);
    },
  };
}

// Guest memory + synchronous callback scheduling (CPU-context stub).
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

async function run() {
  // ==================================================================
  // Test 1: a guest write lands in the cache and marks the block dirty
  // ==================================================================
  const image = makeImage();
  const mem = new Uint16Array(8);
  mem[0] = 0xBEEF;
  mem[1] = 0xCAFE;

  const { host, completed } = makeHost(mem);
  const disk1 = new DiskService(host);
  disk1.mountDrive(URL, imageProvider(image));
  const cb = { url: URL, callback: (controlBlock, code) => completed.push(code) };

  await disk1.io(cb, OP_WRITE, BLOCK * IO_BLOCKSIZE, 0, 4, null);
  assert.deepStrictEqual(completed, [0], "OP_WRITE completed successfully");
  assert.strictEqual(disk1.dirtyBlockCount(URL), 1,
    "the guest write marked exactly one block dirty");
  console.log("PASS test 1: guest OP_WRITE lands in the cache and marks the block dirty");

  // ==================================================================
  // Test 2: flushDrive persists the block through provider.writeBlock
  // ==================================================================
  await disk1.flushDrive(URL);
  assert.strictEqual(disk1.dirtyBlockCount(URL), 0, "no dirty blocks after flushDrive");
  const at = BLOCK * IO_BLOCKSIZE;
  assert.strictEqual(image[at], 0xEF, "little-endian low byte written to the image");
  assert.strictEqual(image[at + 1], 0xBE, "little-endian high byte written to the image");
  assert.strictEqual(image[at + 2], 0xFE, "second word low byte written");
  assert.strictEqual(image[at + 3], 0xCA, "second word high byte written");
  console.log("PASS test 2: flushDrive persisted the block into the image");

  // ==================================================================
  // Test 3: a fresh machine reads the written-back block (restore)
  // ==================================================================
  // A brand-new service over the same image — exactly what a page reload or
  // a reboot from the written-back image does.
  const mem2 = new Uint16Array(8);
  const second = makeHost(mem2);
  const disk2 = new DiskService(second.host);
  disk2.mountDrive(URL, imageProvider(image));
  const cb2 = { url: URL, callback: (controlBlock, code) => second.completed.push(code) };

  await disk2.io(cb2, OP_READ, BLOCK * IO_BLOCKSIZE, 0, 4, null);
  assert.deepStrictEqual(second.completed, [0], "OP_READ completed successfully");
  assert.strictEqual(mem2[0], 0xBEEF, "the written word survived the reboot");
  assert.strictEqual(mem2[1], 0xCAFE, "the second written word survived the reboot");
  console.log("PASS test 3: the write survives a fresh mount (cache -> provider -> reader)");

  // ==================================================================
  // Test 4: the pristine image is untouched (control)
  // ==================================================================
  // Without the write-back the same block must still hold the original word,
  // proving test 3's result came from the flushed write, not from the base.
  const pristine = makeImage();
  const mem3 = new Uint16Array(8);
  const third = makeHost(mem3);
  const disk3 = new DiskService(third.host);
  disk3.mountDrive(URL, imageProvider(pristine));
  const cb3 = { url: URL, callback: (controlBlock, code) => third.completed.push(code) };

  await disk3.io(cb3, OP_READ, BLOCK * IO_BLOCKSIZE, 0, 4, null);
  assert.strictEqual(mem3[0], 0x1111, "pristine image keeps its original word");
  assert.strictEqual(mem3[1], 0, "pristine image has no copied data (control)");
  console.log("PASS test 4: pristine image keeps the original word (control)");

  console.log("\nAll disk-path tests passed.");
}

run().catch((err) => {
  console.error("FAIL:", err.message);
  process.exit(1);
});
