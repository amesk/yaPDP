#!/usr/bin/env node
/**
 * yaPDP quick-boot Scenario tab end-to-end test (puppeteer + real Chromium).
 *
 * Covers the seven behavioural contracts of the Scenario tab:
 *   1. manifest loaded  -> the tab lists every state from states/manifest.json
 *   2. manifest absent  -> the tab shows "No saved machine states available."
 *   3. card click       -> launches the state (the preparing indicator appears)
 *   4. thumbnail click  -> opens the lightbox, does NOT launch the state
 *   5. load error       -> imgerror dialog appears, input is not blocked
 *   6. reopen           -> no duplicate elements or handlers
 *   7. metadata         -> every card carries a description taken from its own
 *                          state, and no state is named by its device key
 *
 * The manifest and state-file responses are intercepted with
 * page.setRequestInterception, so no real files are touched.
 * Run with:  node tests/e2e-quickboot-scenario.js
 * (needs puppeteer, server on :1170 — see tools/serve.js)
 */
"use strict";

const puppeteer = require("puppeteer");
const path = require("path");
const http = require("http");
const { spawn } = require("child_process");

const URL = "http://localhost:1170/pdp11.html";
const ROOT = path.resolve(__dirname, "..");

// --- shared dev server ------------------------------------------------------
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

// --- helpers ----------------------------------------------------------------

let failures = 0;
function check(name, cond, detail) {
    if (cond) {
        console.log("  ok  " + name);
    } else {
        failures++;
        console.error("  FAIL " + name + (detail ? " — " + detail : ""));
    }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Seed a stable config so the page renders deterministically.
async function seededPage(browser) {
    const page = await browser.newPage();
    await page.evaluateOnNewDocument(() => {
        try {
            localStorage.setItem("yapdp.config.v1", JSON.stringify({
                consoleType: "teletype", printer: false, vt11: false,
                teletypeSpeed: "fast", powerOn: true, bootDevice: "none",
                hum: false, mute: false, userTerminals: 0
            }));
            localStorage.setItem("yapdp.onboarding.v1", "done");
        } catch (err) { /* ignore */ }
    });
    return page;
}

// Wait for the page to be ready (QuickBoot and OSBoot loaded).
async function waitReady(page) {
    await page.waitForFunction(
        () => typeof QuickBoot !== "undefined" && typeof OSBoot !== "undefined",
        { timeout: 30000 });
}

// Open the quick-boot dialog via QuickBoot.show() (same as other e2e suites).
async function openQuickBoot(page) {
    await page.evaluate(() => QuickBoot.show());
    await page.waitForSelector("#quick-boot-overlay.visible", { timeout: 10000 });
}

// Switch to the Scenario tab and wait for the list to render.
async function switchToScenario(page) {
    const tab = await page.waitForSelector(
        ".quickboot-tab[data-tab='scenario']", { timeout: 10000 });
    await tab.click();
    // Wait for the manifest request to settle. A loading placeholder is
    // not a final result: the request may fail just after the tab is shown.
    await page.waitForFunction(() => {
        const list = document.querySelector(".quickboot-list[data-tab='scenario']");
        return list && !list.querySelector(".quickboot-loading") &&
            (list.querySelector(".quickboot-scenario-option") ||
                list.querySelector(".quickboot-empty"));
    }, { timeout: 10000 });
}

// Count scenario option elements.
async function countScenarioOptions(page) {
    const els = await page.$$(".quickboot-scenario-option");
    return els.length;
}

// Read the empty-state message, or null when the list is not empty.
async function scenarioEmptyMessage(page) {
    const el = await page.$(".quickboot-empty");
    return el ? el.evaluate((node) => node.textContent) : null;
}

// The real manifest entries count (from the committed file).
const fs = require("fs");
const MANIFEST_PATH = path.join(ROOT, "states", "manifest.json");
const MANIFEST_ENTRIES = JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf8"));
const EXPECTED_COUNT = MANIFEST_ENTRIES.length;

// A minimal valid state container for the "load error" test (not actually used).
const FAKE_STATE = Buffer.from(new Uint8Array(64));

// --- tests ------------------------------------------------------------------

async function main() {
    const server = await ensureServer();
    const browser = await puppeteer.launch({
        headless: "new",
        args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"]
    });
    try {
        // ---- 1. Manifest loaded: the tab lists every state -----------------
        {
            const page = await seededPage(browser);
            await page.goto(URL, { waitUntil: "domcontentloaded", timeout: 60000 });
            await waitReady(page);
            await openQuickBoot(page);
            await switchToScenario(page);

            const count = await countScenarioOptions(page);
            check("scenario tab shows all states from manifest",
                count === EXPECTED_COUNT,
                "expected " + EXPECTED_COUNT + " options, got " + count);

            const empty = await scenarioEmptyMessage(page);
            check("scenario tab is not showing the empty message",
                empty === null, "unexpected empty message: " + empty);

            await page.close();
        }

        // ---- 1b. Default tab: ready machines come first ---------------------
        // With saved states available the dialog must open on Scenario with no
        // click at all — that is the friendly first screen for a new user.
        {
            const page = await seededPage(browser);
            // The state manifest is fetched at page load; wait for it so the
            // default-tab decision is made against a loaded, non-empty list.
            const manifestLoaded = page.waitForResponse(
                (res) => res.url().indexOf("states/manifest.json") !== -1,
                { timeout: 30000 }).catch(() => null);
            await page.goto(URL, { waitUntil: "domcontentloaded", timeout: 60000 });
            await waitReady(page);
            await manifestLoaded;
            await openQuickBoot(page);

            const tabs = await page.evaluate(() => Array.from(
                document.querySelectorAll(".quickboot-tab"),
                (t) => t.textContent.trim()));
            check("default tab: tabs read Scenario then Boot",
                tabs.join("/") === "Scenario/Boot", "got " + JSON.stringify(tabs));

            const view = await page.evaluate(() => {
                const active = document.querySelector(".quickboot-tab.active");
                const list = (tab) => document.querySelector(
                    ".quickboot-list[data-tab='" + tab + "']");
                const shown = (el) => !!el && getComputedStyle(el).display !== "none";
                return {
                    active: active ? active.getAttribute("data-tab") : null,
                    scenarioShown: shown(list("scenario")),
                    bootShown: shown(list("boot")),
                    count: document.querySelectorAll(".quickboot-scenario-option").length,
                };
            });
            check("default tab: Scenario is active without a click",
                view.active === "scenario", "active tab: " + view.active);
            check("default tab: scenario list visible, boot list hidden",
                view.scenarioShown && !view.bootShown,
                "scenario shown: " + view.scenarioShown +
                ", boot shown: " + view.bootShown);
            check("default tab: the visible list is already populated",
                view.count === EXPECTED_COUNT,
                "expected " + EXPECTED_COUNT + " options, got " + view.count);

            await page.close();
        }

        // ---- 1c. Boot tab: the guest OS list lives in its own pane ----------
        // Regression: the panes were reordered (Scenario first) while the boot
        // renderer still filled the FIRST .quickboot-list in the DOM, so the
        // Boot tab opened onto an empty pane and the scenario cards rendered
        // twice. Each pane must be filled and shown independently of order.
        {
            const page = await seededPage(browser);
            const manifestLoaded = page.waitForResponse(
                (res) => res.url().indexOf("states/manifest.json") !== -1,
                { timeout: 30000 }).catch(() => null);
            await page.goto(URL, { waitUntil: "domcontentloaded", timeout: 60000 });
            await waitReady(page);
            await manifestLoaded;
            await openQuickBoot(page);

            // Switch to Boot and wait for that pane to be filled.
            await page.click(".quickboot-tab[data-tab='boot']");
            await page.waitForFunction(() => {
                const panel = document.querySelector(
                    ".quickboot-list[data-tab='boot']");
                return panel && panel.querySelectorAll(".quickboot-option").length > 0;
            }, { timeout: 10000 }).catch(() => null);

            const view = await page.evaluate(() => {
                const panel = (tab) => document.querySelector(
                    ".quickboot-list[data-tab='" + tab + "']");
                const shown = (el) => !!el && getComputedStyle(el).display !== "none";
                const boot = panel("boot");
                const scenario = panel("scenario");
                const activeEl = document.querySelector(".quickboot-tab.active");
                return {
                    active: activeEl ? activeEl.getAttribute("data-tab") : null,
                    bootShown: shown(boot),
                    scenarioShown: shown(scenario),
                    bootOptions: boot
                        ? boot.querySelectorAll(".quickboot-option").length : -1,
                    scenarioCardsInBoot: boot
                        ? boot.querySelectorAll(".quickboot-scenario-option").length : -1,
                    bootOptionsInScenario: scenario
                        ? scenario.querySelectorAll(".quickboot-option").length : -1,
                    scenarioCards: scenario
                        ? scenario.querySelectorAll(".quickboot-scenario-option").length : -1,
                };
            });

            check("boot tab: the Boot tab is active", view.active === "boot",
                "active tab: " + view.active);
            check("boot tab: the boot pane is visible, scenario pane hidden",
                view.bootShown && !view.scenarioShown,
                "boot shown: " + view.bootShown + ", scenario shown: " + view.scenarioShown);
            check("boot tab: the boot pane lists guest OSes",
                view.bootOptions > 0, "boot pane options: " + view.bootOptions);
            check("boot tab: the scenario pane keeps its own cards",
                view.scenarioCards === EXPECTED_COUNT,
                "expected " + EXPECTED_COUNT + " cards, got " + view.scenarioCards);
            check("boot tab: the panes do not contain each other's items",
                view.scenarioCardsInBoot === 0 && view.bootOptionsInScenario === 0,
                "scenario cards in boot pane: " + view.scenarioCardsInBoot +
                ", boot options in scenario pane: " + view.bootOptionsInScenario);

            await page.close();
        }

        // ---- 2. Manifest absent: the tab shows the empty message -----------
        {
            const page = await seededPage(browser);
            // Return an actual 404 for the state manifest. This exercises the
            // normal "manifest absent" response path without depending on
            // browser-specific timing/handling of an aborted fetch.
            await page.setRequestInterception(true);
            page.on("request", (req) => {
                if (req.url().indexOf("states/manifest.json") !== -1) {
                    req.respond({ status: 404, contentType: "application/json",
                        body: JSON.stringify({ error: "not found" }) });
                } else {
                    req.continue();
                }
            });
            await page.goto(URL, { waitUntil: "domcontentloaded", timeout: 60000 });
            await waitReady(page);
            await openQuickBoot(page);

            // No saved states -> the dialog must open on Boot, never on an
            // empty Scenario tab.
            const defaultView = await page.evaluate(() => {
                const active = document.querySelector(".quickboot-tab.active");
                const list = document.querySelector(".quickboot-list[data-tab='boot']");
                return {
                    active: active ? active.getAttribute("data-tab") : null,
                    bootShown: !!list && getComputedStyle(list).display !== "none",
                };
            });
            check("absent manifest: the dialog opens on the Boot tab",
                defaultView.active === "boot" && defaultView.bootShown,
                "active: " + defaultView.active + ", boot shown: " + defaultView.bootShown);

            await switchToScenario(page);

            const empty = await scenarioEmptyMessage(page);
            check("absent manifest: shows 'No saved machine states available.'",
                empty && empty.indexOf("No saved machine states") !== -1,
                "got: " + empty);

            const count = await countScenarioOptions(page);
            check("absent manifest: no scenario options rendered",
                count === 0, "expected 0 options, got " + count);

            await page.close();
        }

        // ---- 3. Card click launches the state ------------------------------
        {
            const page = await seededPage(browser);
            // Intercept state-file fetches before the page loads.
            await page.setRequestInterception(true);
            page.on("request", (req) => {
                if (req.url().indexOf(".state.zst") !== -1) {
                    req.respond({ status: 200, contentType: "application/octet-stream",
                        body: FAKE_STATE });
                } else {
                    req.continue();
                }
            });
            await page.goto(URL, { waitUntil: "domcontentloaded", timeout: 60000 });
            await waitReady(page);
            await openQuickBoot(page);
            await switchToScenario(page);

            // Click the first scenario card.
            const cards = await page.$$(".quickboot-scenario-option");
            if (cards.length > 0) {
                await cards[0].click();
                // Wait for the shared-state error dialog (the fake container is not a valid state).
                const imgerror = await page.waitForSelector(
                    "#quickboot-link-error.visible", { timeout: 15000 }).catch(() => null);
                check("card click: state error dialog appears (fake state fails)",
                    !!imgerror, "no state error dialog after clicking a card with a fake state");
            } else {
                check("card click: at least one card exists (sanity)",
                    false, "no scenario cards rendered");
            }

            await page.close();
        }

        // ---- 4. Thumbnail click opens the lightbox, does not launch --------
        {
            const page = await seededPage(browser);
            await page.goto(URL, { waitUntil: "domcontentloaded", timeout: 60000 });
            await waitReady(page);
            await openQuickBoot(page);
            await switchToScenario(page);

            const imgs = await page.$$(".quickboot-scenario-preview");
            if (imgs.length > 0) {
                await imgs[0].click();
                await sleep(300);

                const lightbox = await page.$(".lightbox-overlay.visible");
                check("thumbnail click: lightbox opens",
                    !!lightbox, "lightbox overlay not visible");

                // The state must NOT have been launched.
                const balloon = await page.$("#quick-boot-balloon, #state-preparing");
                check("thumbnail click: state is not launched",
                    !balloon, "a launch indicator appeared on thumbnail click");

                // Close the lightbox.
                if (lightbox) {
                    await page.keyboard.press("Escape");
                    await sleep(200);
                    const stillOpen = await page.$(".lightbox-overlay.visible");
                    check("lightbox: Escape closes it",
                        !stillOpen, "lightbox stayed open after Escape");
                }
            } else {
                check("thumbnail click: at least one preview exists (sanity)",
                    false, "no preview images rendered");
            }

            await page.close();
        }

        // ---- 5. Load error shows the state-link error, input is not blocked --
        {
            const page = await seededPage(browser);
            // Intercept the state-manifest to return a valid list, but make
            // the state file itself fail.
            const realManifest = JSON.parse(
                fs.readFileSync(MANIFEST_PATH, "utf8"));
            await page.setRequestInterception(true);
            page.on("request", (req) => {
                const url = req.url();
                if (url.indexOf("states/manifest.json") !== -1) {
                    req.respond({ status: 200, contentType: "application/json",
                        body: JSON.stringify(realManifest) });
                } else if (url.indexOf(".state.zst") !== -1) {
                    req.respond({ status: 500, contentType: "text/plain",
                        body: "simulated error" });
                } else {
                    req.continue();
                }
            });

            await page.goto(URL, { waitUntil: "domcontentloaded", timeout: 60000 });
            await waitReady(page);
            await openQuickBoot(page);
            await switchToScenario(page);

            const cards = await page.$$(".quickboot-scenario-option");
            if (cards.length > 0) {
                await cards[0].click();
                // Wait for the shared-state error dialog.
                const imgerror = await page.waitForSelector(
                    "#quickboot-link-error.visible", { timeout: 15000 }).catch(() => null);
                check("load error: state error dialog appears",
                    !!imgerror, "state error dialog did not appear after a failed state load");

                // The chooser closes before restore to avoid stacked modals.
                // The error dialog must offer a direct route back to Quick Boot.
                if (imgerror) {
                    const chooseBtn = await page.$(
                        "#quickboot-link-error [data-bootlink-action='wizard']");
                    check("load error: offers a way back to Quick Boot",
                        !!chooseBtn, "no Choose a guest OS action in the state error dialog");
                    if (chooseBtn) {
                        await chooseBtn.click();
                        await sleep(300);
                        const errorClosed = await page.$("#quickboot-link-error.visible");
                        const wizardOpen = await page.$("#quick-boot-overlay.visible");
                        check("load error: Choose a guest OS reopens Quick Boot",
                            !errorClosed && !!wizardOpen,
                            "Quick Boot did not reopen after the error dialog action");
                    }
                }
            } else {
                check("load error: at least one card exists (sanity)",
                    false, "no scenario cards rendered");
            }

            await page.close();
        }

        // ---- 6. Reopen does not duplicate elements -------------------------
        {
            const page = await seededPage(browser);
            await page.goto(URL, { waitUntil: "domcontentloaded", timeout: 60000 });
            await waitReady(page);
            await openQuickBoot(page);
            await switchToScenario(page);
            const count1 = await countScenarioOptions(page);

            // Close and reopen.
            const closeBtn = await page.$(".quickboot-close");
            if (closeBtn) await closeBtn.click();
            await sleep(300);
            await openQuickBoot(page);
            await switchToScenario(page);
            const count2 = await countScenarioOptions(page);

            check("reopen: element count is stable",
                count1 === count2,
                "first open: " + count1 + ", second open: " + count2);

            await page.close();
        }

        // ---- 7. Every card can describe itself ----------------------------
        // The card's name and description come from the state's OWN manifest
        // (tools/gen-state-manifest.js publishes them), so a state captured
        // without them reads as a bare machine id — "RP1 (ready)" with nothing
        // else — and the restore toast then shows a lone "rp1". This checks the
        // committed collection, not a mock: a state that loses its metadata in
        // a re-export fails here.
        {
            const page = await seededPage(browser);
            await page.goto(URL, { waitUntil: "domcontentloaded", timeout: 60000 });
            await waitReady(page);
            await openQuickBoot(page);
            await switchToScenario(page);

            const cards = await page.evaluate(() => {
                const out = [];
                document.querySelectorAll(".quickboot-scenario-option").forEach((el) => {
                    const name = el.querySelector(".quickboot-name");
                    const desc = el.querySelector(".quickboot-scenario-desc");
                    const img = el.querySelector(".quickboot-scenario-preview");
                    out.push({
                        file: el.getAttribute("data-state-file"),
                        label: name ? name.textContent.trim() : null,
                        description: desc ? desc.textContent.trim() : null,
                        preview: img ? img.getAttribute("src") : null,
                    });
                });
                return out;
            });

            const mute = cards.filter((c) => !c.description);
            check("every scenario card carries a description",
                mute.length === 0, "no description: " + mute.map((c) => c.file).join(", "));

            const rp1 = cards.find((c) => c.file === "rp1-ready.state.zst");
            check("rp1 card exists (sanity)", !!rp1, "no card for rp1-ready.state.zst");
            if (rp1) {
                check("rp1 card is named by the guest, not by the device key",
                    rp1.label && rp1.label.toLowerCase() !== "rp1" &&
                    rp1.label.toLowerCase().indexOf("rp1") === -1,
                    "label reads: " + rp1.label);
                check("rp1 card shows its preview",
                    rp1.preview === "states/previews/rp1-ready-small.png",
                    "preview src: " + rp1.preview);
            }

            await page.close();
        }

    } finally {
        await browser.close();
        if (server) server.kill();
    }

    console.log(failures === 0
        ? "\ne2e-quickboot-scenario: ALL CHECKS PASSED"
        : `\ne2e-quickboot-scenario: ${failures} failure(s)`);
    if (failures) process.exit(1);
}

main().catch((e) => { console.error("e2e-quickboot-scenario error:", e.message); process.exit(1); });