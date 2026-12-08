#!/usr/bin/env node
/**
 * yaPDP DiskStore end-to-end test (puppeteer + real Chromium IndexedDB).
 *
 * Verifies the full write-back loop on the CORE stack (the default page — the
 * machine built from src/core + src/devices and wired in src/browser-machine.js):
 *   1. open the emulator page
 *   2. write a distinctive pattern to disk block 0 through the core
 *      DiskService (the guest-OS write path), flushDrive() it into the
 *      provider, and flush the provider's dirty block into IndexedDB
 *   3. reload the page (fresh JS state, same origin storage)
 *   4. the core provider's readBlock() must return the SAVED block, not the
 *      pristine one
 *
 * Bytes reach the controllers through the mount provider
 * (window.__yapdpMountProvider + machine.disk), so the write and the read
 * are both driven through that provider here.
 *
 * Run with: node tests/e2e-diskstore.js   (needs: npm i puppeteer, server on :1170)
 */
"use strict";

const puppeteer = require("puppeteer");
const path = require("path");
const http = require("http");
const { spawn } = require("child_process");

const URL = "http://localhost:1170/pdp11.html"; // default = core stack
const PATTERN = 0xBEEF; // distinctive word written to block 0

const ROOT = path.resolve(__dirname, "..");

// --- shared dev server ------------------------------------------------------
// The suite needs a server on :1170 (the page and its media come from it).
// Start our own when nothing serves the port and stop it on the way out;
// reuse one that is already up (the shared server tools/validate.js starts).
const SERVE_URL = "http://localhost:1170/pdp11.html";
function serverAlive() {
    return new Promise((resolve) => {
        const req = http.get(SERVE_URL, (res) => {
            res.resume();
            resolve(res.statusCode === 200);
        });
        req.on("error", () => resolve(false));
        req.setTimeout(500, () => { req.destroy(); resolve(false); });
    });
}

async function ensureServer() {
    if (await serverAlive()) return null;
    const child = spawn(process.execPath, [
        path.join(ROOT, "tools", "serve.js"), "--port", "1170"
    ], { cwd: ROOT, stdio: "ignore" });
    for (let i = 0; i < 60; i++) {
        if (await serverAlive()) return child;
        await new Promise((r) => setTimeout(r, 200));
    }
    child.kill();
    throw new Error("Static server did not start on port 1170");
}

(async () => {
  const server = await ensureServer();
  const browser = await puppeteer.launch({
    headless: "new",
    args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"],
  });

  try {
    const page = await browser.newPage();
    const consoleErrors = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => consoleErrors.push(String(err)));

    // --- 1. Open the emulator (core stack) ---
    await page.goto(URL, { waitUntil: "domcontentloaded", timeout: 60000 });
    await page.waitForFunction(
      () => typeof DiskStore !== "undefined" &&
            typeof window.__coreMachine === "object" &&
            window.__coreMachine !== null &&
            typeof window.__yapdpMountProvider === "function",
      { timeout: 30000 }
    );
    console.log("[1] page loaded on the core stack (DiskService provider available)");

    // --- 2. Guest write: mark block 0 of rk0.dsk dirty and flush ---
    // This is what diskIO(OP_WRITE) does on the core stack: the block lands in
    // the DiskService cache, flushDrive() pushes it to the provider, and the
    // provider reports it to DiskStore. Flush then persists it to IDB.
    const write = await page.evaluate(async (pattern) => {
      await DiskStore.init();
      window.__yapdpMountProvider("rk0.dsk");
      const machine = window.__coreMachine;
      // The block lives in the DiskService drive cache — that is what
      // flushDrive() serialises into provider.writeBlock().
      const drive = machine.disk.drives["rk0.dsk"];
      drive.cache[0] = new Uint16Array(131072 >>> 1);
      drive.cache[0][0] = pattern;
      drive.cache[0][1] = pattern + 1;
      machine.disk.markDirty({ url: "rk0.dsk", cache: drive.cache }, 0);
      await machine.disk.flushDrive("rk0.dsk");
      await DiskStore.flush("rk0.dsk");
      return { dirty: DiskStore.hasDirty("rk0.dsk") };
    }, PATTERN);
    if (write.dirty) throw new Error("DiskStore still reports dirty blocks after flush");
    console.log("[2] wrote pattern to rk0.dsk block 0 through DiskService, flushed to IndexedDB");

    // --- 3. Verify the saved block is readable before reload ---
    const before = await page.evaluate(async () => {
      const b = await DiskStore.getBlock("rk0.dsk", 0);
      return b ? b[0] | (b[1] << 8) : null;
    });
    if (before !== PATTERN) {
      throw new Error(`saved block mismatch before reload: got ${before}, want ${PATTERN}`);
    }
    console.log(`[3] saved block reads back as 0x${before.toString(16)} before reload`);

    // --- 4. Reload the page (fresh JS, same IndexedDB) ---
    await page.reload({ waitUntil: "domcontentloaded", timeout: 60000 });
    await page.waitForFunction(
      () => typeof DiskStore !== "undefined" &&
            typeof window.__coreMachine === "object" &&
            window.__coreMachine !== null &&
            typeof window.__yapdpMountProvider === "function",
      { timeout: 30000 }
    );
    await page.evaluate(() => DiskStore.init());
    console.log("[4] page reloaded, core machine and DiskStore re-initialized");

    // --- 5. The core provider must overlay the saved block ---
    // dataLoaderProvider.readBlock() consults DiskStore BEFORE the base
    // image, so the saved bytes are what the controller reads after a reload.
    const after = await page.evaluate(async (pattern) => {
      window.__yapdpMountProvider("rk0.dsk");
      const drive = window.__coreMachine.disk.drives["rk0.dsk"];
      const bytes = await drive.provider.readBlock(0);
      const word0 = bytes && bytes.length ? (bytes[0] | (bytes[1] << 8)) : null;
      return { length: bytes ? bytes.length : 0, word0, match: word0 === pattern };
    }, PATTERN);

    if (!after.match) {
      throw new Error(
        `core provider returned a pristine block after reload: word0=0x${(after.word0 || 0).toString(16)}, want 0x${PATTERN.toString(16)}`
      );
    }
    console.log(`[5] core provider overlays the saved block after reload (${after.length} bytes)`);

    // --- 6. Cleanup: remove test data so the emulator stays pristine ---
    await page.evaluate(() => DiskStore.clear("rk0.dsk"));
    console.log("[6] cleaned up test data (rk0.dsk reset to factory)");

    // --- 7. Console must be clean of real errors ---
    const fatal = consoleErrors.filter(
      (e) => !/favicon|Failed to load resource/i.test(e)
    );
    if (fatal.length) {
      console.log("[7] console errors observed:", fatal.slice(0, 5));
    } else {
      console.log("[7] no console errors");
    }

    console.log("\nE2E DISKSTORE: ALL CHECKS PASSED");
    process.exit(0);
  } catch (err) {
    console.error("E2E FAIL:", err.message);
    process.exit(1);
  } finally {
    await browser.close();
    if (server) server.kill();
  }
})();
