#!/usr/bin/env node
/**
 * yaPDP quick-boot vs Drive Assignments end-to-end test (puppeteer + Chromium).
 *
 * Reported bug: rk0 was assigned to another image (a dropped guest) on the
 * Storage page, and a Unix V5 quick boot loaded THAT image instead of Unix.
 * Root cause: the wizard only presets the DRIVE (boot({device})), and the
 * controller resolves the drive's image through MountMap — so the assignment
 * won over the scenario, and nothing mounted the scenario's own disk.
 *
 * The fix binds the scenario's image to its drive, but only after telling the
 * operator that their assignment is about to be replaced. This suite pins the
 * user-visible half of that contract in a real browser:
 *
 *   1. a scenario whose drive holds another image raises the confirmation;
 *   2. Cancel leaves the assignment, the stored table and the machine alone
 *      (and the wizard stays open so the operator can pick something else);
 *   3. "Replace and boot" rebinds the drive to the scenario's own image,
 *      persists it, and starts the boot.
 *
 * Run with:  node tests/e2e-quickboot-drive-swap.js
 * (needs puppeteer; starts the dev server if :1170 is not serving)
 */
"use strict";

const puppeteer = require("puppeteer");

const h = require("./e2e-teletype-harness.js");

// The drive and the foreign image we pretend the operator assigned there.
const DRIVE = "rk0";
const FOREIGN = "other-guest.dsk";
// Unix V5 (src/osboot.js) boots from rk0.dsk; its hardware profile matches
// h.CFG except the LP11 flag, which the scenario leaves alone (printer: null),
// so the accepted boot never reloads the page mid-assertion.
const SCENARIO = "rk0";
const SCENARIO_IMAGE = "rk0.dsk";

const sleep = h.sleep;

async function openSeededPage(browser) {
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 800 });

  await page.evaluateOnNewDocument((seed, drive, url) => {
    try {
      localStorage.setItem("yapdp.config.v1", JSON.stringify(seed));
      localStorage.setItem("yapdp.onboarding.v1", "done");
      // The Drive Assignment the wizard has to ask about.
      localStorage.setItem("yapdp.mountmap.v1", JSON.stringify({ [drive]: url }));
    } catch (err) { /* ignore storage errors */ }
  }, h.CFG, DRIVE, FOREIGN);

  await page.goto(`${h.BASE}/pdp11.html?bridge=1&cfg=teletype`,
    { waitUntil: "load", timeout: 90000 });
  await page.waitForFunction(() => typeof window.switchPage === "function",
    { timeout: 30000 });
  // A dropped/imported image is MOUNTED as well as assigned — that is how the
  // operator reached the reported state, and the wizard lists a scenario whose
  // drive override is mounted (src/osboot.js: filterAvailable).
  await page.evaluate((url) => {
    if (typeof DataLoader !== "undefined" && typeof DataLoader.mount === "function") {
      DataLoader.mount(url, new Uint8Array(263168), "local");
    }
  }, FOREIGN);
  await h.installHooks(page);
  return page;
}

// Click the magic wand, switch to the Boot tab and pick the scenario — the
// real operator path. Returns true when the option was found and clicked.
async function pickScenario(page, device) {
  await page.evaluate(() => {
    const btn = document.getElementById("quick-boot-btn");
    if (btn) btn.click();
  });
  await sleep(300);
  await page.evaluate(() => {
    const tab = document.querySelector(".quickboot-tab[data-tab='boot']");
    if (tab) tab.click();
  });
  const clicked = await h.waitFor(async () => page.evaluate((d) => {
    const opt = document.querySelector(
      '.quickboot-option[data-quickboot-device="' + d + '"]');
    if (!opt) return false;
    opt.click();
    return true;
  }, device), 10000);
  return clicked;
}

function uiState(page) {
  return page.evaluate((drive) => {
    const swap = document.getElementById("quickboot-swap-confirm");
    const wizard = document.getElementById("quick-boot-overlay");
    const balloon = document.getElementById("quick-boot-balloon");
    let persisted = null;
    try { persisted = JSON.parse(localStorage.getItem("yapdp.mountmap.v1") || "{}"); }
    catch (err) { persisted = null; }
    return {
      swapVisible: !!(swap && swap.classList.contains("visible")),
      swapText: swap ? swap.textContent : "",
      wizardVisible: !!(wizard && wizard.classList.contains("visible")),
      balloonVisible: !!(balloon && balloon.classList.contains("visible")),
      bound: (typeof MountMap !== "undefined" && MountMap.get)
        ? MountMap.get(drive) : undefined,
      persisted: persisted,
    };
  }, DRIVE);
}

async function main() {
  const server = await h.ensureServer();
  const browser = await puppeteer.launch({
    headless: "new",
    args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"],
  });

  try {
    const page = await openSeededPage(browser);
    const errors = [];
    page.on("pageerror", (err) => errors.push(String(err && err.message)));

    // ---- 0. the assignment is in place -----------------------------------
    let st = await uiState(page);
    h.check("the seeded assignment is in the drive table",
      st.bound === FOREIGN, JSON.stringify(st));
    h.check("no confirmation is raised before the operator asks for a boot",
      st.swapVisible === false, JSON.stringify(st));

    // ---- 1. the wizard asks before replacing the assignment --------------
    h.check("the quick-boot option was clicked",
      await pickScenario(page, SCENARIO));
    await sleep(300);
    st = await uiState(page);
    h.check("a drive holding another image raises the confirmation",
      st.swapVisible === true, JSON.stringify(st));
    h.check("the prompt names the drive, the assignment and the scenario image",
      st.swapText.indexOf(DRIVE) !== -1 &&
      st.swapText.indexOf(FOREIGN) !== -1 &&
      st.swapText.indexOf(SCENARIO_IMAGE) !== -1,
      JSON.stringify(st.swapText));
    h.check("nothing has been mounted or booted yet",
      st.bound === FOREIGN && st.balloonVisible === false, JSON.stringify(st));

    // ---- 2. Cancel keeps everything as it was ----------------------------
    await page.evaluate(() => {
      const btn = document.querySelector(
        '#quickboot-swap-confirm [data-swap-action="cancel"]');
      if (btn) btn.click();
    });
    await sleep(300);
    st = await uiState(page);
    h.check("Cancel closes the prompt", st.swapVisible === false,
      JSON.stringify(st));
    h.check("Cancel leaves the assignment in place", st.bound === FOREIGN,
      JSON.stringify(st));
    h.check("Cancel leaves the stored table in place",
      st.persisted && st.persisted[DRIVE] === FOREIGN, JSON.stringify(st.persisted));
    h.check("Cancel starts no boot", st.balloonVisible === false,
      JSON.stringify(st));
    h.check("the operator is back in the wizard (can pick another guest)",
      st.wizardVisible === true, JSON.stringify(st));

    // ---- 3. accepting swaps the medium and boots ------------------------
    h.check("the scenario can be picked again",
      await pickScenario(page, SCENARIO));
    await sleep(300);
    await page.evaluate(() => {
      const btn = document.querySelector(
        '#quickboot-swap-confirm [data-swap-action="swap"]');
      if (btn) btn.click();
    });
    const swapped = await h.waitFor(async () => {
      const s = await uiState(page);
      return s.bound === SCENARIO_IMAGE && s.persisted &&
        s.persisted[DRIVE] === SCENARIO_IMAGE;
    }, 15000);
    st = await uiState(page);
    h.check("accepting rebinds the drive to the scenario's own image",
      swapped, JSON.stringify(st));
    h.check("the new binding is persisted like a Drive Assignment",
      st.persisted && st.persisted[DRIVE] === SCENARIO_IMAGE,
      JSON.stringify(st.persisted));
    h.check("accepting closes the prompt", st.swapVisible === false,
      JSON.stringify(st));
    const booting = await h.waitFor(async () => {
      const s = await uiState(page);
      return s.balloonVisible === true;
    }, 15000);
    h.check("the accepted swap starts the boot", booting, JSON.stringify(st));

    // ---- 4. no page errors ----------------------------------------------
    h.check("no page errors during the swap flow", errors.length === 0,
      errors.join("; "));
  } finally {
    await browser.close();
    if (server) server.kill();
  }

  console.log(h.failureCount() === 0
    ? "quick-boot drive swap e2e: all checks passed"
    : `quick-boot drive swap e2e: ${h.failureCount()} check(s) failed`);
  process.exit(h.failureCount() === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("quick-boot drive swap e2e: FAILED —", err && err.message);
  process.exit(1);
});
