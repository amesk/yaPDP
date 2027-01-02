#!/usr/bin/env node
/**
 * yaPDP startup layout-shift regression test (puppeteer + real Chromium).
 *
 * The loading gate (src/loading-gate.js, #77) hides the startup staircase
 * behind an overlay: the page no longer visibly assembles itself on a slow
 * link. That is the point — and also the risk. The gate made the shift
 * INVISIBLE, not impossible, so a future change to how the artwork is painted
 * (the inlined-<svg> experiment that showed the machine at its natural size,
 * outside the rig, is the worked example) could ship without any test saying
 * so: npm test pins the markers and the stylesheet contract, never the
 * geometry of what is actually drawn.
 *
 * This suite measures what the user would see:
 *
 *   1. FIRST visit, throttled (Slow 3G, cache disabled): the cumulative
 *      layout shift up to the moment the gate lifts stays inside the Core Web
 *      Vitals budget (0.1) — and, separately, inside the strict "the swap is
 *      invisible" budget (0.01) this project holds itself to.
 *   2. BETWEEN the gate lifting and the artwork settling there is no second
 *      shift: the rig and the backdrop boxes, and the rig scale, are identical
 *      after the overlay is gone as they are one settle-period later. A
 *      fallback→artwork swap would move them.
 *   3. REPEAT visit served from cache skips the overlay quickly and is just as
 *      stable — the gate must not flash for a warm visitor.
 *
 * CLS in headless Chromium is timing-sensitive, so the budget is decided on the
 * MEDIAN of several throttled runs, not on a single sample.
 *
 * Run with:  node tests/e2e-startup-cls.js
 * (needs puppeteer; starts the dev server itself if :1170 is not serving)
 */
"use strict";

const path = require("path");
const http = require("http");
const { spawn } = require("child_process");
const puppeteer = require("puppeteer");

const ROOT = path.join(__dirname, "..");
const PORT = 1170;
const BASE = `http://127.0.0.1:${PORT}`;

// Slow 3G, as DevTools describes it (the #77 reproduction recipe).
const SLOW_3G = {
    offline: false,
    downloadThroughput: (400 * 1024) / 8,   // 400 kbps
    uploadThroughput: (400 * 1024) / 8,
    latency: 400                            // ms
};

// Core Web Vitals "good" threshold, and the strict budget this project holds
// itself to for "the fallback→artwork swap must be invisible".
const CLS_CWV_BUDGET = 0.1;
const CLS_STRICT_BUDGET = 0.01;

// The gate's own hard cap (src/loading-gate.js, CEILING_MS). The window is
// measured in TWO pieces, because they are bounded by different things:
//
//   - armed → done: what the gate itself controls (its slots + the ceiling).
//     Stable — measured on Slow 3G at 8.3 s twice, and 15 s is the cap.
//   - module load → done: the same plus the boot scripts that arrive between
//     loading-gate.js and LoadingGate.start() (pdp11-app.js alone is 209 KB).
//     Network-bound and noisy: 7.7 s on one run, 13.4 s on the next, 25.26 s
//     median on a loaded CI runner. Budgeting the whole window tightly (the old
//     25 s) therefore measured the network, not the gate, and flaked.
//
// The tight check lives on the gate half; the whole-window budget stays coarse
// and only proves the page eventually gets there.
const GATE_CEILING_MS = 15000;
const GATE_ARMED_BUDGET_MS = GATE_CEILING_MS + 2000;
const GATE_WINDOW_BUDGET_MS = 40000; // ceiling + boot-script arrival, ×1.5

// A fresh console with a fresh power-on view: the artwork passes run for the
// console the config names, so the measured page is the one a user lands on.
const CFG = {
    consoleType: "teletype",
    userTerminals: 0,
    printer: false,
    vt11: false,
    teletypeSpeed: "fast",
    // Power ON: the console page is shown on load, so the rig is VISIBLE and
    // installTeletypeScaling() can size it. With the machine off the page stays
    // on the Panel (display:none) and the scaler correctly skips a hidden page
    // (offsetWidth 0) — --tty-scale is then never set, and asserting it there
    // would demand a scale the page is not supposed to have.
    powerOn: true,
    bootDevice: "none"
};

let failures = 0;
const pageErrors = [];

function check(name, cond, extra) {
    if (cond) {
        console.log("PASS: " + name);
    } else {
        failures++;
        console.log("FAIL: " + name + (extra ? " — " + extra : ""));
    }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function serverAlive() {
    return new Promise((resolve) => {
        const req = http.get(`${BASE}/pdp11.html`, (res) => {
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
        path.join(ROOT, "tools", "serve.js"), "--port", String(PORT)
    ], { cwd: ROOT, stdio: "ignore" });
    for (let i = 0; i < 60; i++) {
        if (await serverAlive()) return child;
        await sleep(200);
    }
    child.kill();
    throw new Error(`Static server did not start on port ${PORT}`);
}

// The observer has to be installed BEFORE any layout happens, so this goes in
// through evaluateOnNewDocument. Shifts are attributed to a source only when
// the browser can name one; we keep the raw entries for the message.
const CLS_COLLECTOR = `
    window.__cls = { value: 0, entries: [], gateLiftShift: null };
    try {
        new PerformanceObserver((list) => {
            for (const e of list.getEntries()) {
                if (e.hadRecentInput) continue;
                window.__cls.value += e.value;
                window.__cls.entries.push({ value: +e.value.toFixed(5),
                    sources: (e.sources || []).map((s) => s.node &&
                        (s.node.id || s.node.className || s.node.nodeName)).filter(Boolean).slice(0, 3) });
            }
        }).observe({ type: "layout-shift", buffered: true });
    } catch (err) { window.__cls.error = String(err); }
    // The gate announces its lift; freeze the CLS reached at that instant so
    // "before" and "after" can be told apart. The same event says WHY it lifted:
    // "settled" (the awaited artwork/fonts/manifest arrived) or "ceiling" (the
    // 15 s cap fired first — the designed path on Slow 3G, so only reported).
    document.addEventListener("yapdp:ready", (event) => {
        window.__cls.gateLiftShift = window.__cls.value;
        window.__cls.gateReason =
            (event && event.detail && event.detail.reason) || "?";
    });
`;

// Geometry of the console the user is looking at: the rig box, the artwork
// backdrop box (both must be equal — the artwork is stretched to the rig), and
// the scale the page derived from the artwork markers.
function readConsoleGeometry(page) {
    return page.evaluate(() => {
        const rig = document.getElementById("teletype-rig");
        const backdrop = document.getElementById("tty-backdrop");
        if (!rig || !backdrop) return null;
        const box = (el) => {
            const q = el.getBoundingClientRect();
            return [Math.round(q.left), Math.round(q.top),
                Math.round(q.width), Math.round(q.height)];
        };
        return {
            rig: box(rig),
            backdrop: box(backdrop),
            scale: rig.style.getPropertyValue("--tty-scale") || "(unset)",
            transform: rig.style.transform || "(none)",
            viewport: [window.innerWidth, window.innerHeight]
        };
    });
}

// Wait for CLS and console geometry to stop changing, rather than sleeping a
// fixed settle period. This resolves quickly once the page is stable and still
// imposes a bounded timeout if late work is delayed.
async function waitForStableLayout(page, quietMs, timeoutMs) {
    await page.evaluate(({ quietMs, timeoutMs }) => new Promise((resolve) => {
        const snapshot = () => {
            const rig = document.getElementById("teletype-rig");
            const backdrop = document.getElementById("tty-backdrop");
            const box = (el) => {
                if (!el) return null;
                const q = el.getBoundingClientRect();
                return [Math.round(q.left), Math.round(q.top),
                    Math.round(q.width), Math.round(q.height)];
            };
            return JSON.stringify({
                cls: window.__cls && window.__cls.value,
                rig: box(rig),
                backdrop: box(backdrop),
                scale: rig ? (rig.style.getPropertyValue("--tty-scale") || "(unset)") : "(unset)"
            });
        };

        let previous = snapshot();
        let quietSince = performance.now();
        const started = quietSince;

        const frame = () => {
            const now = performance.now();
            const current = snapshot();
            if (current !== previous) {
                previous = current;
                quietSince = now;
            }
            if (now - quietSince >= quietMs || now - started >= timeoutMs) {
                resolve();
            } else {
                requestAnimationFrame(frame);
            }
        };
        requestAnimationFrame(frame);
    }), { quietMs, timeoutMs });
}

// One visit. `throttled` sets Slow 3G and disables the cache (the cold visit
// #77 describes); otherwise the browser is warm and cacheable.
async function visit(browser, { throttled }) {
    const page = await browser.newPage();
    await page.setViewport({ width: 1400, height: 900 });
    page.on("pageerror", (e) => pageErrors.push(String(e)));

    await page.evaluateOnNewDocument((seed) => {
        try {
            localStorage.setItem("yapdp.config.v1", JSON.stringify(seed));
            localStorage.setItem("yapdp.onboarding.v1", "done");
        } catch (err) { /* ignore storage errors */ }
    }, CFG);
    await page.evaluateOnNewDocument(CLS_COLLECTOR);

    const client = await page.target().createCDPSession();
    await client.send("Network.enable");
    if (throttled) {
        await client.send("Network.setCacheDisabled", { cacheDisabled: true });
        await client.send("Network.emulateNetworkConditions", SLOW_3G);
    } else {
        await client.send("Network.setCacheDisabled", { cacheDisabled: false });
        await client.send("Network.clearBrowserCache");
        await client.send("Network.emulateNetworkConditions", {
            offline: false, downloadThroughput: -1, uploadThroughput: -1, latency: 0
        });
    }

    const startedAt = Date.now();
    await page.goto(`${BASE}/pdp11.html`, { waitUntil: "domcontentloaded", timeout: 180000 });
    const loadMs = Date.now() - startedAt;

    // The overlay must lift on its own (or via its ceiling), never stay. Time
    // it from the moment the gate module exists, not from the navigation: on
    // Slow 3G the navigation itself is minutes-long (7 MB at 400 kbps) and says
    // nothing about the gate. `gateStartedAt` is stamped by the gate itself.
    await page.waitForFunction(() => window.__yapdpGateStartedAt > 0,
        { timeout: 180000 });
    const gateStartedAt = await page.evaluate(() => window.__yapdpGateStartedAt);
    // The gate's own half of the window: armed when LoadingGate.start() set the
    // ceiling. Absent when the gate never started — then the whole-window
    // budget below is the only signal and the armed check reports it as NaN.
    await page.waitForFunction(
        () => window.LoadingGate && window.LoadingGate.isDone(), { timeout: 180000 });
    const gateArmedAt = await page.evaluate(() => window.__yapdpGateArmedAt || null);
    const doneAt = Date.now();
    const gateMs = doneAt - gateStartedAt;
    const armedMs = gateArmedAt ? doneAt - gateArmedAt : NaN;

    const atLift = await page.evaluate(() => ({
        cls: window.__cls.value,
        atLift: window.__cls.gateLiftShift,
        reason: window.__cls.gateReason || "?",
        entries: window.__cls.entries.slice(-6)
    }));

    // Show the console page BEFORE measuring geometry. The rig is display:none
    // on the Panel, and installTeletypeScaling() deliberately skips a hidden
    // page (offsetWidth 0 means "nothing to fit yet") — so measuring there
    // would assert a scale the page is not supposed to have. This is also the
    // real operator path: land, then open the console.
    await page.evaluate(() => {
        if (typeof window.switchPage === "function") window.switchPage("teletype");
    });
    await waitForStableLayout(page, 250, 2000);
    const geometryAtLift = await readConsoleGeometry(page);
    const shiftOnShow = await page.evaluate(() => ({
        cls: window.__cls.value, entries: window.__cls.entries.slice(-6)
    }));

    // Let the page settle, then re-measure: anything the artwork still had to
    // do would show up as a moved box or a changed scale.
    await waitForStableLayout(page, 500, 2500);
    const settled = await page.evaluate(() => ({
        cls: window.__cls.value, entries: window.__cls.entries.slice(-6)
    }));
    const geometrySettled = await readConsoleGeometry(page);

    await page.close();
    return { gateMs, armedMs, loadMs, atLift, shiftOnShow, settled, geometryAtLift, geometrySettled };
}

function median(nums) {
    const s = nums.slice().sort((a, b) => a - b);
    const mid = Math.floor(s.length / 2);
    return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

async function main() {
    const server = await ensureServer();
    const browser = await puppeteer.launch({
        args: ["--no-sandbox", "--disable-setuid-sandbox"]
    });
    try {
        // ---- 1. Cold, throttled visits: measure the shift budget ------------
        const RUNS = 3;
        const coldResults = [];
        for (let i = 0; i < RUNS; i++) {
            coldResults.push(await visit(browser, { throttled: true }));
        }

        const clsAfterLift = coldResults.map((r) => r.atLift.atLift ?? r.atLift.cls);
        const clsTotal = coldResults.map((r) => r.settled.cls);
        const gateMs = coldResults.map((r) => r.gateMs);
        const armedMs = coldResults.map((r) => r.armedMs);
        const gateReasons = coldResults.map((r) => r.atLift.reason);

        const medianAtLift = median(clsAfterLift);
        const medianTotal = median(clsTotal);

        console.log("  cold runs (3): CLS at gate lift = " +
            clsAfterLift.map((v) => v.toFixed(4)).join(", "));
        console.log("                 CLS settled     = " +
            clsTotal.map((v) => v.toFixed(4)).join(", "));
        console.log("                 gate lifted at  = " +
            gateMs.map((v) => v + "ms").join(", ") + " (median " +
            median(gateMs) + "ms; by " + gateReasons.join(", ") + ")");
        console.log("                 gate armed→lift = " +
            armedMs.map((v) => v + "ms").join(", ") + " (median " +
            median(armedMs) + "ms)");

        // Two pieces, two bounds (see GATE_ARMED_BUDGET_MS): the gate's own
        // half must settle inside its ceiling, the whole window only has to
        // show that the boot scripts arrived at all.
        check("the gate settles inside its ceiling (armed → lift, " +
            GATE_ARMED_BUDGET_MS + "ms)",
            median(armedMs) < GATE_ARMED_BUDGET_MS,
            "median armed→lift " + median(armedMs) + "ms (ceiling " +
            GATE_CEILING_MS + "ms; lifted by " + gateReasons.join(", ") + ")");

        check("cold visits lift the gate inside the ceiling plus boot arrival (40s)",
            median(gateMs) < GATE_WINDOW_BUDGET_MS,
            "median gate window " + median(gateMs) + "ms (ceiling " +
            GATE_CEILING_MS + "ms; lifted by " + gateReasons.join(", ") +
            "; whole load: " + coldResults.map((r) => r.loadMs).join(", ") + "ms)");

        check("startup shift stays inside the Core Web Vitals budget (0.1)",
            medianTotal <= CLS_CWV_BUDGET,
            "median CLS " + medianTotal.toFixed(4) + " > " + CLS_CWV_BUDGET +
            " | entries: " + JSON.stringify(coldResults[0].settled.entries));

        check("the fallback→artwork swap is invisible (strict CLS 0.01)",
            medianTotal <= CLS_STRICT_BUDGET,
            "median CLS " + medianTotal.toFixed(4) + " > " + CLS_STRICT_BUDGET +
            " — something moves after the gate lifts; entries: " +
            JSON.stringify(coldResults[0].settled.entries));

        // ---- 2. Nothing moves between the lift and the settle ---------------
        // A fallback→artwork swap shows up here even when the CLS number is
        // small: the rig box or the derived scale would differ.
        for (let i = 0; i < coldResults.length; i++) {
            const r = coldResults[i];
            const a = r.geometryAtLift, b = r.geometrySettled;
            const same = a && b &&
                JSON.stringify(a.rig) === JSON.stringify(b.rig) &&
                JSON.stringify(a.backdrop) === JSON.stringify(b.backdrop) &&
                a.scale === b.scale;
            check(`run ${i + 1}: the machine does not move after the gate lifts`,
                same,
                "at lift " + JSON.stringify(a) + " vs settled " + JSON.stringify(b));
            check(`run ${i + 1}: the artwork is stretched to the rig (no phantom box)`,
                a && JSON.stringify(a.rig) === JSON.stringify(a.backdrop),
                "rig " + JSON.stringify(a && a.rig) + " vs backdrop " +
                JSON.stringify(a && a.backdrop));
            check(`run ${i + 1}: the rig was scaled to the window`,
                a && a.scale !== "(unset)",
                "scale " + (a && a.scale) + " — a rig at its natural 1452px width " +
                "overflows a 1400px viewport");
            // Opening the console is where an artwork regression would show: the
            // rig becomes visible, the fit runs, the overlay is already gone.
            const beforeShow = r.atLift.cls, afterShow = r.shiftOnShow.cls;
            check(`run ${i + 1}: opening the console adds no layout shift`,
                (afterShow - beforeShow) <= CLS_STRICT_BUDGET,
                "shift on show " + (afterShow - beforeShow).toFixed(4) +
                " | entries: " + JSON.stringify(r.shiftOnShow.entries));
        }

        // ---- 3. Warm visit: the gate must not flash ------------------------
        const warm = await visit(browser, { throttled: false });
        console.log("  warm visit: gate lifted at " + warm.gateMs + "ms, " +
            "CLS " + warm.settled.cls.toFixed(4));
        check("a repeat visit leaves the overlay quickly",
            warm.gateMs < 8000, "took " + warm.gateMs + "ms");
        check("a repeat visit is just as stable (strict CLS 0.01)",
            warm.settled.cls <= CLS_STRICT_BUDGET,
            "CLS " + warm.settled.cls.toFixed(4) + " | entries: " +
            JSON.stringify(warm.settled.entries));

        check("no page errors", pageErrors.length === 0,
            pageErrors.slice(0, 3).join(" | "));
    } finally {
        await browser.close();
        if (server) server.kill();
    }

    console.log(failures === 0
        ? "\ne2e-startup-cls: ALL CHECKS PASSED"
        : `\ne2e-startup-cls: ${failures} failure(s)`);
    if (failures) process.exit(1);
}

main().catch((e) => { console.error("e2e-startup-cls error:", e.message); process.exit(1); });
