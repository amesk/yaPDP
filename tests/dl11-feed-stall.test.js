#!/usr/bin/env node
/**
 * Console input feed: a mistimed timer must not stall the queue.
 *
 * Reported from the browser: load a guest, work, press Reboot (auto-boot on),
 * then type `boot rk0` — the console goes deaf until the page is reloaded.
 *
 * The cause was in the feed's pacing:
 *
 *   _pump() paces itself with a timer. A timer can fire in the window
 *   between placing a byte in RBUF and the guest reading it. _acceptChar()
 *   then refuses (DONE is still set), the feed leaves receiverBusy set, and
 *   nothing restarts it: the timer is gone and the queue stands still.
 *   Reading RBUF is the event that frees the receiver, so it is the event
 *   that must resume the feed — and it did not.
 *
 * The device under test is the core ConsoleDL11 (src/devices/dl11.js).
 *
 * Run with:  node tests/dl11-feed-stall.test.js
 *
 * Exit code 0 = all tests passed, non-zero = failure.
 */
"use strict";

const path = require("path");
const assert = require("assert");

const RBUF = 0o2;
const DL_RCSR_DONE = 0x80;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function coreStall() {
  const { ConsoleDL11 } = require(path.join(__dirname, "..", "src", "devices", "dl11.js"));
  const machine = {
    io: { setTimer: (fn, ms) => setTimeout(fn, ms), clearTimer: (h) => clearTimeout(h) },
    host: { cpu: { interruptRequested: 0, runState: 0 } },
  };
  const dev = new ConsoleDL11(machine, "console", { unit: 0, vector: 0o60 });

  dev.receive([0x41, 0x42]);
  await delay(30);
  assert.strictEqual(dev.rbuf, 0x41, "first byte is 'A'");

  // Read RBUF through the device's own bus access path — the same call the
  // guest makes. Only a read value (data < 0) counts.
  const taken = dev.access(RBUF, -1, false);
  assert.strictEqual(taken, 0x41, "the guest reads 'A'");
  assert.strictEqual(dev.rcsr & DL_RCSR_DONE, 0, "reading RBUF clears DONE");

  await delay(40);
  assert.strictEqual(dev.rbuf, 0x42,
    "the second byte must arrive after RBUF is read — a mistimed timer " +
    "left receiverBusy set and nothing resumed the feed (see _pump)");

  // And reset must not leave a feed in flight: after a bus reset the receiver
  // is free and the flag is clear, so a later feed starts from a clean state.
  dev.receive([0x43]);
  dev.reset();
  assert.strictEqual(dev.receiverBusy, false,
    "reset must clear receiverBusy, or every later _pump returns at once");
  assert.strictEqual(dev._timer, null,
    "reset must cancel a feed timer that is still scheduled");
}

async function run() {
  await coreStall();
  console.log("OK  core:   the queue keeps moving after RBUF is read");
  console.log("OK  core:   reset leaves no feed in flight");

  console.log("dl11 feed-stall tests: all passed");
}

run().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
