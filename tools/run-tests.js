#!/usr/bin/env node
/**
 * yaPDP unit-test runner.
 *
 * Runs every tests/*.test.js in the canonical order (the same order the
 * package.json && chain used), then prints a summary and exits non-zero if
 * any test failed. Unlike the old chain it does NOT stop at the first
 * failure — you see every broken file in one run.
 *
 * Usage:
 *   node tools/run-tests.js          run the full suite (this is `npm test`)
 *   node tools/run-tests.js reader   run only tests whose file name contains
 *                                    "reader" (any number of substrings ok)
 *   node tools/run-tests.js --list   print the run order and exit
 *
 * New test files dropped into tests/ are picked up automatically (appended
 * after the canonical list, with a notice); nothing is ever skipped in
 * silence. e2e tests (tests/e2e-*.js) need a live server + puppeteer and
 * stay separate by design.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const ROOT = path.join(__dirname, "..");
const TESTS = path.join(ROOT, "tests");

// Canonical order — the historical package.json && chain, kept as-is so the
// run order never changes underneath the suite.
const ORDER = [
    "emulation-control.test.js",
    "kw11-pause.test.js",
    "deadline-queue.test.js",
    "core.test.js",
    "headless-machine.test.js",
    "unix-v5-ttys-boot.test.js",
    "config.test.js",
    "snapshot-service.test.js",
    "media-lifecycle-lock.test.js",
    "snapshotstore.test.js",
    "image-fingerprint.test.js",
    "image-fingerprint-invalidation.test.js",
    "punchtape.test.js",
    "reader.test.js",
    "pasteutil.test.js",
    "paper-geometry.test.js",
    "lp11-text.test.js",
    "lp11-compose.test.js",
    "lp11-print.test.js",
    "lp11-sheet-aspect.test.js",
    "lp11-print-symmetry.test.js",
    "lp11-scaling.test.js",
    "panel-scaling.test.js",
    "teletype-scaling.test.js",
    "lp11-cabinet-css.test.js",
    "lp11-online.test.js",
    "teletype-paper-css.test.js",
    "teletype-paper-growth.test.js",
    "teletype-brandplate-css.test.js",
    "teletype-cabinet-css.test.js",
    "teletype-svg-backdrop.test.js",
    "dataloader.test.js",
    "mountmap.test.js",
    "drive-geometry.test.js",
    "compare-shots.test.js",
    "diskstore.test.js",
    "disk-audio-routing.test.js",
    "drive-mechanics.test.js",
    "diskstore-origin.test.js",
    "onboarding.test.js",
    "imgerror.test.js",
    "osboot.test.js",
    "os-gallery-run.test.js",
    "games-gallery.test.js",
    "quickboot-wait.test.js",
    "overlay-during-autoload.test.js",
    "media-manifest.test.js",
    "media-registry.test.js",
    "changelog-format.test.js",
    "ascii-guard.test.js",
    "manual-generation.test.js",
    "manual-pdf-colours.test.js",
    "landing-manual-coverage.test.js",
    "devlog.test.js",
    "desktop-bundle.test.js",
    "desktop-manifests.test.js",
    "vt52.test.js",
    "ie15-svg-backdrop.test.js",
    "ie15-auto-layout.test.js",
    "ie15-zoom-layout-keys.test.js",
    "mobile-input-encode.test.js",
    "g60printer-flush.test.js",
    "g60printer-seam.test.js",
    "dl11-recv.test.js",
    "dl11-feed-stall.test.js",
    "dl11-tx-timing.test.js",
    "dl11-baud.test.js",
    "interrupt-cycle.test.js",
    "interrupt-frames.test.js",
    "vt11.test.js",
    "contextmenu.test.js",
    "fullscreen.test.js",
    "audio-engine.test.js",
    "hum.test.js",
    "model33-keyboard.test.js",
    "navactivity.test.js",
    "nav-led-css.test.js",
    "nav-tooltip.test.js",
    "panel-led.test.js",
    "screenshots-os-config.test.js",
    "tape-archive.test.js",
    "media-zst.test.js",
    "v5fs-util.test.js",
    "state-frame.test.js",
    "state-pack-digests.test.js",
    "share-busy.test.js",
    "state-manifest.test.js",
    "maintenance-reset.test.js",
    "idle-manager.test.js",
    "version-loader.test.js",
    "validate-suites.test.js",
];

function allTestFiles() {
    return fs.readdirSync(TESTS)
        .filter((f) => f.endsWith(".test.js"))
        .sort();
}

function runOrder() {
    const known = new Set(ORDER);
    const files = allTestFiles();
    const ordered = ORDER.filter((f) => files.includes(f));
    const leftovers = files.filter((f) => !known.has(f)); // already sorted
    return { ordered, leftovers };
}

const args = process.argv.slice(2);
if (args.includes("--list")) {
    const { ordered, leftovers } = runOrder();
    ordered.concat(leftovers).forEach((f) => console.log(f));
    process.exit(0);
}

const filters = args.filter((a) => !a.startsWith("-"));

const { ordered, leftovers } = runOrder();
let files = ordered.concat(leftovers);

if (filters.length) {
    files = files.filter((f) =>
        filters.every((sub) => f.includes(sub)));
    if (!files.length) {
        console.error(`No test files match: ${filters.join(" ")}`);
        process.exit(1);
    }
}

if (leftovers.length) {
    console.log(`note: ${leftovers.length} new test file(s) not in the ` +
        "canonical order — appended:\n  " + leftovers.join("\n  "));
}

const results = [];
for (const file of files) {
    const r = spawnSync(process.execPath, [path.join(TESTS, file)], {
        stdio: "inherit",
    });
    results.push({ file, ok: r.status === 0 });
}

const failed = results.filter((r) => !r.ok);
console.log(
    `\n${results.length - failed.length}/${results.length} test file(s) passed`
);
if (failed.length) {
    console.error("Failed:");
    failed.forEach((r) => console.error("  " + r.file));
    process.exit(1);
}
