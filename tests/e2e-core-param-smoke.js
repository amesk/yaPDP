#!/usr/bin/env node
/**
 * ?core=1 smoke — the historical core-stack switch must stay harmless.
 *
 * The core machine stack is the DEFAULT now (CHANGELOG: "Core machine stack
 * (?core=1 era ended — it is now the default"). The query parameter is still
 * accepted and must not break the page: links and bookmarks carrying it are in
 * the wild, and the Storage refactor touched exactly the surface they land on.
 *
 * Pinned here, in a real browser:
 *
 *   1. pdp11.html?core=1 loads and publishes the app seams;
 *   2. the Storage page opens, is active, and carries the refactored IDs
 *      (Images tab + three Drive Assignment rows);
 *   3. the page produced no uncaught error while doing it;
 *   4. the hidden #downLoadSelect compatibility seam is present but hidden.
 *
 * Run with:  node tests/e2e-core-param-smoke.js
 * (needs puppeteer; starts the dev server if :1170 is not serving)
 */
"use strict";

const puppeteer = require("puppeteer");

const h = require("./e2e-teletype-harness.js");

const REQUIRED_IDS = [
    "mounted-select", "mounted-delete", "mounted-count",
    "image-info", "download-btn",
    "persist-reset", "persist-reset-all", "persist-count",
    "drop-zone", "drop-file-input",
    "assign-image-1", "assign-image-2", "assign-image-3",
    "assign-device-1", "assign-device-2", "assign-device-3",
    "assign-toggle-1", "assign-toggle-2", "assign-toggle-3",
    "assign-boot-1", "assign-boot-2", "assign-boot-3"
];

async function main() {
    const server = await h.ensureServer();
    const browser = await puppeteer.launch({
        args: ["--no-sandbox", "--disable-setuid-sandbox"]
    });

    try {
        const page = await browser.newPage();
        await page.setViewport({ width: 1280, height: 800 });

        const pageErrors = [];
        page.on("pageerror", (err) => pageErrors.push(String(err && err.message || err)));

        await page.evaluateOnNewDocument(() => {
            try {
                // Keep the first-run hint out of the way: this suite is about
                // the page loading, not onboarding.
                localStorage.setItem("yapdp.onboarding.v1", "done");
            } catch (err) { /* ignore storage errors */ }
        });

        await page.goto(`${h.BASE}/pdp11.html?core=1`,
            { waitUntil: "load", timeout: 90000 });
        await page.waitForFunction(() => typeof window.switchPage === "function",
            { timeout: 30000 });

        h.check("?core=1 loads pdp11.html and publishes switchPage()", true);

        const seams = await page.evaluate(() => ({
            exportList: !!(window.yapdpExportList &&
                typeof window.yapdpExportList.refreshMountedList === "function" &&
                typeof window.yapdpExportList.exportableUrls === "function"),
            imagesReady: !!(window.__yapdpImagesReady &&
                typeof window.__yapdpImagesReady.whenReady === "function"),
            exportDiskImage: typeof window.exportDiskImage === "function"
        }));
        h.check("the Storage seams exist: yapdpExportList / imagesReady / exportDiskImage",
            seams.exportList && seams.imagesReady && seams.exportDiskImage,
            JSON.stringify(seams));

        const storage = await page.evaluate((required) => {
            window.switchPage("storage");
            const pageEl = document.getElementById("page-storage");
            const missing = required.filter((id) => !document.getElementById(id));
            const imagesTab = !!document.getElementById("storage-tab-images");
            const imagesPanel = document.getElementById("storage-panel-images");
            const legacy = document.getElementById("downLoadSelect");
            const select = document.getElementById("mounted-select");
            return {
                active: !!(pageEl && pageEl.classList.contains("active")),
                missing: missing,
                imagesTab: imagesTab,
                imagesPanel: !!imagesPanel,
                assignTab: !!document.getElementById("storage-tab-assign"),
                assignPanel: !!document.getElementById("storage-panel-assign"),
                legacyHidden: !!(legacy && legacy.hidden),
                librarySelect: !!(imagesPanel && select && imagesPanel.contains(select) &&
                    typeof select.options.length === "number"),
                anywaySlots: [1, 2, 3].filter((n) => document.getElementById(
                    n === 1 ? "assign-anyway-btn" : "assign-anyway-btn-" + n)).length
            };
        }, REQUIRED_IDS);

        h.check("the Storage page opens with ?core=1", storage.active,
            JSON.stringify(storage));
        h.check("every refactored Storage control is present",
            storage.missing.length === 0, "missing: " + storage.missing.join(", "));
        h.check("the Images tab is rendered and Drive Assignments has its own tab",
            storage.imagesTab && storage.imagesPanel &&
            storage.assignTab && storage.assignPanel,
            JSON.stringify(storage));
        h.check("the three assignment rows carry their 'Assign anyway' buttons",
            storage.anywaySlots === 3, JSON.stringify(storage));
        h.check("the Images tab select is a real list (it may be empty)",
            storage.librarySelect === true, JSON.stringify(storage));
        h.check("#downLoadSelect survives only as a hidden compatibility seam",
            storage.legacyHidden === true, JSON.stringify(storage));

        // The periodic Storage refreshers run every 1.5 s; give them a couple
        // of cycles so a missing global would surface as a page error.
        await new Promise((resolve) => setTimeout(resolve, 3500));
        h.check("no uncaught page error while Storage runs with ?core=1",
            pageErrors.length === 0, pageErrors.join(" | "));
    } finally {
        await browser.close();
        if (server) server.kill();
    }

    const failures = h.failureCount();
    console.log(failures === 0
        ? "core-param-smoke: all checks passed"
        : `core-param-smoke: ${failures} check(s) failed`);
    process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
    console.error("core-param-smoke: FAILED —", err && err.message);
    process.exit(1);
});
