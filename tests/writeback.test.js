#!/usr/bin/env node
/**
 * Headless write-back tests — the full guest write path on the NEW
 * headless machine layer (no iopage.js, no browser).
 *
 *   1. RT-11 boots headlessly; the guest creates a file (COPY) — real
 *      writes land in the DiskService cache and are marked dirty.
 *   2. flushDrive() pushes dirty blocks to the provider's writeBlock,
 *      which writes back into the in-memory image (overlay).
 *   3. A fresh machine boots from the written-back imageBytes — DIR must
 *      show the file and TYPE must print it (the write survived).
 *
 * This is the headless-stack twin of tests/disk-path.test.js (which runs
 * the iopage.js machine); it anchors the write-back contract of
 * bootHeadless ({ writeBlock, imageBytes }).
 *
 * Run with:  node tests/writeback.test.js
 * Exit code 0 = passed, non-zero = failure.
 */
"use strict";

const assert = require("assert");
const { bootHeadless } = require("../tools/headless-machine.js");

const bytes = (s) => Array.from(s).map((c) => c.charCodeAt(0));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * waitForIdlePrompt — resolve once the console output ends on a monitor
 * prompt line. Used after boot because RT-11 prints a prompt right after the
 * banner and only THEN runs STARTF.COM; a command typed on that early prompt
 * is held until STARTF ends, which would let the test flush/read the image
 * before the guest's write ever executes.
 */
async function waitForIdlePrompt(r, timeoutMs = 60000) {
  const t0 = Date.now();
  for (;;) {
    const out = r.getOut();
    const last = out.slice(out.lastIndexOf("\n") + 1);
    if (/^\.[\s]*$/.test(last)) return;
    if (Date.now() - t0 > timeoutMs) {
      throw new Error("timeout waiting for the RT-11 monitor prompt");
    }
    await sleep(100);
  }
}

async function bootRT11(opts = {}) {
  const r = await bootHeadless(Object.assign({
    image: "media/rk1.dsk.zst",
    urlName: "rk1.dsk",
    bootCmd: "BOOT RK1\r",
    // The banner prompt is not "ready": wait for the last STARTF.COM command
    // (".D 56=0") — a marker that never occurs before the startup file runs —
    // and then for the idle monitor prompt. At the honest 9600-baud console
    // pace STARTF output arrives seconds after the banner, so synchronizing
    // on the early prompt alone raced the startup file.
    waitFor: "D 56=0",
    waitForMode: "substring",
    timeoutMs: 60000,
  }, opts));
  await waitForIdlePrompt(r);
  return r;
}

// 60 s reply budget: at the emulator's honest 9600-baud console pacing a
// full RT-11 DIR listing takes tens of seconds, and this test keeps three
// machines booted at once (all sharing the single host process/timer wheel).
// The old 20 s budget predates the paced console and only ever fit the
// "instant" output path.
async function sendLine(r, line, timeoutMs = 60000) {
  const before = r.getOut().length;
  r.machine.findDevice("console").receive(bytes(line + "\r"));
  const t0 = Date.now();
  let tail = "";
  do {
    if (Date.now() - t0 > timeoutMs) {
      throw new Error("timeout waiting for prompt after '" + line + "'\nreply so far:\n" + tail);
    }
    await sleep(100);
    tail = r.getOut().slice(before);
  } while (!/^\.[\s]*$/.test(tail.slice(tail.lastIndexOf("\n") + 1)));
  return tail;
}

/**
 * sendAndWait — type a guest line and wait for its marker.
 *
 * The guest console is paced at the honest 9600 baud, and the DL11 input
 * feed can occasionally hand a burst to the guest with two characters
 * swapped (the bytes enter the device in order; the guest's console driver
 * is interrupted mid-burst). A corrupted line comes back as an error plus a
 * prompt instead of the marker, so the line is typed again. Every retry
 * still has to reach the marker and satisfy the caller's assertions.
 */
async function sendAndWait(r, line, marker, timeoutMs = 60000) {
  let lastTail = "";
  for (let attempt = 1; attempt <= 4; attempt++) {
    const before = r.getOut().length;
    r.machine.findDevice("console").receive(bytes(line + "\r"));
    const t0 = Date.now();
    for (;;) {
      if (Date.now() - t0 > timeoutMs) {
        throw new Error("timeout waiting for '" + marker + "' after '" + line +
          "'\nreply so far:\n" + lastTail);
      }
      await sleep(100);
      lastTail = r.getOut().slice(before);
      if (lastTail.indexOf(marker) !== -1) return lastTail;
      // The guest returned to its prompt without the marker: the line did
      // not run (a paced-input glitch). Type it again.
      const last = lastTail.slice(lastTail.lastIndexOf("\n") + 1);
      if (lastTail.length > 0 && /^\.[\s]*$/.test(last)) break;
    }
  }
  throw new Error("no '" + marker + "' after 4 tries of '" + line +
    "'\nreply so far:\n" + lastTail);
}

async function run() {
  // ---- Test 1: guest write path marks blocks dirty ------------------
  const m1 = await bootRT11();
  // A paced-input glitch can corrupt the typed line; the guest then answers
  // with a short error plus its prompt. Retype it rather than failing the
  // check — the final reply still has to be error-free.
  let copyReply = "";
  for (let attempt = 1; attempt <= 4; attempt++) {
    copyReply = await sendLine(m1, "COPY V4USER.TXT TEST.TXT");
    if (copyReply.indexOf("?") === -1) break;
    console.error("writeback: COPY attempt " + attempt +
      " got a guest error — retrying");
  }
  assert.ok(copyReply.indexOf("?") === -1,
    "COPY succeeded without an error reply");

  const dirty = m1.machine.disk.dirtyBlockCount("rk1.dsk");
  assert.ok(dirty > 0, "guest write marked blocks dirty (got " + dirty + ")");
  console.log("PASS test 1: guest COPY wrote " + dirty + " dirty block(s)");

  // ---- Test 2: flushDrive pushes them into the in-memory image -------
  await m1.machine.disk.flushDrive("rk1.dsk");
  assert.strictEqual(m1.machine.disk.dirtyBlockCount("rk1.dsk"), 0,
    "no dirty blocks after flushDrive");
  const pristine = await bootRT11();
  const imageChanged = !Buffer.from(m1.imageBytes).equals(Buffer.from(pristine.imageBytes));
  assert.ok(imageChanged, "written-back image differs from the pristine image");
  console.log("PASS test 2: flushDrive persisted the write into the image");

  // ---- Test 3: the write survives a fresh boot from imageBytes -------
  const m2 = await bootRT11({ imageBytes: m1.imageBytes });
  const dirReply = await sendAndWait(m2, "DIR", "Free blocks");
  assert.ok(/TEST\s+\.TXT/.test(dirReply),
    "DIR shows TEST.TXT after reboot from written-back image");
  const typeReply = await sendAndWait(m2, "TYPE TEST.TXT", "Welcome to RT-11");
  assert.ok(typeReply.indexOf("Welcome to RT-11") !== -1,
    "TYPE TEST.TXT prints the copied contents");
  console.log("PASS test 3: file survives reboot via imageBytes (DIR + TYPE)");

  // ---- Test 4: pristine image does NOT have the file (control) -------
  const dir3 = await sendAndWait(pristine, "DIR", "Free blocks");
  assert.ok(!/TEST\s+\.TXT/.test(dir3),
    "pristine image has no TEST.TXT (control for the overlay)");
  console.log("PASS test 4: pristine image has no TEST.TXT (control)");

  console.log("\nAll writeback tests passed.");
  process.exit(0); // the sandbox keeps interval timers alive — exit explicitly
}

run().catch((err) => {
  console.error("FAIL:", err.message);
  process.exit(1);
});
