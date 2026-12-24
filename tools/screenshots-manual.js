#!/usr/bin/env node
/**
 * yaPDP — User-manual screenshot generator.
 *
 * Renders every emulator page through puppeteer-core and saves viewport
 * screenshots into assets/images/manual/ so the user manual (manual.html)
 * can illustrate each page with a real picture.
 *
 * puppeteer-core drives the locally installed Edge/Chrome (no Chromium
 * download). The repository's own static server (tools/serve.js) is started
 * on a private port for the duration of the run, so the emulator loads its
 * media over HTTP exactly like in production.
 *
 * Usage:
 *   node tools/screenshots-manual.js            # all shots
 *   node tools/screenshots-manual.js panel      # only the 'panel' shot (file
 *                                               # name without the .png suffix)
 *   node tools/screenshots-manual.js storage,printer,config-equipment
 *                                               # a comma-separated batch
 *   npm run screenshots:manual
 *
 * Output: assets/images/manual/<name>.png (the repo-root copy, which is the
 * canonical one) and landing/public/assets/images/manual/<name>.png (the React
 * landing mirror). The emulator manual page and the landing's User Manual
 * section must show identical illustrations, so every shot is written to both
 * tracked locations to keep them from drifting apart.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const http = require("http");
const net = require("net");
const { spawn } = require("child_process");
const puppeteer = require("puppeteer-core");

const ROOT = path.resolve(__dirname, "..");
// Each generated shot is written to every tracked manual-images directory so
// the docs and the React landing can never drift apart. Order: canonical
// repo-root copy first, then the landing mirror.
const OUT_DIRS = [
    path.join(ROOT, "assets", "images", "manual"),
    path.join(ROOT, "landing", "public", "assets", "images", "manual")
];

// Write one PNG into every OUT_DIR under the given file name, making the
// parent directory on demand. Returns the canonical (first) path so callers
// can report/stat a single representative file.
function writeShot(fileName, buf) {
    const canonical = path.join(OUT_DIRS[0], fileName);
    for (const dir of OUT_DIRS) {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, fileName), buf);
    }
    return canonical;
}
// The port is overridable because Windows can exclude a range from the
// ephemeral pool (Hyper-V/WinNAT), which makes a fixed port fail with EACCES.
// An override alone is not enough when the blocked range is unknown, so the
// candidates below are probed and the first one that can actually be bound
// wins — 11790 itself sits inside such a range on some machines, and the old
// behaviour was a bare "Static server did not start" with no way to tell why.
const PORT_CANDIDATES = [
    Number(process.env.YAPDP_SHOT_PORT) || 11790,
    11791, 11880, 13080, 13380
].filter((p, i, all) => all.indexOf(p) === i);
let PORT = PORT_CANDIDATES[0];
let BASE = `http://127.0.0.1:${PORT}`;
const VIEWPORT = { width: 1280, height: 800 };

// --- Config seeded into localStorage (merged over Config.DEFAULTS) -------
// Run A: Model 33 ASR teletype console + every optional peripheral enabled.
const CFG_TTY = {
    consoleType: "teletype",
    userTerminals: 2,
    printer: true,
    vt11: true,
    teletypeSpeed: "fast", // accelerate the console echo for the boot banner
    powerOn: true,         // machine powered on at startup
    bootDevice: "interactive@"  // start the default bootstrap -> prints the "@" prompt
};
// Run B: DECscope VT52 as the operator console.
const CFG_VT52 = Object.assign({}, CFG_TTY, { consoleType: "vt52" });
// Run D: the OTHER video terminal — a DEC VT100 console, with the second user
// terminal a VT100 as well (the first one stays a DECscope, so the two
// cabinets can be compared side by side in the manual). The VT100 keeps its
// default white P4 tube: the green P1 is a CONFIG option, not the shipped
// phosphor, and the manual illustrates it with the Look & sound tab instead.
const CFG_VT100 = Object.assign({}, CFG_TTY, {
    consoleType: "vt100",
    userTerminalTypes: ["vt52", "vt100"]
});
// Run E: the Soviet 15IE-00-013 ("Elektronika") as the operator console, with
// the second user terminal a 15IE as well (the first one stays a DECscope, so
// the two cabinets can be compared side by side in the manual).
const CFG_IE15 = Object.assign({}, CFG_TTY, {
    consoleType: "ie15",
    userTerminalTypes: ["vt52", "ie15"]
});
// Run C: Lunar Lander profile — teletype console, VT11 display on, no printer.
// autoboot is off because the quick-boot wizard reboots the machine itself.
const CFG_LANDER = Object.assign({}, CFG_TTY, {
    consoleType: "teletype",
    printer: false,
    vt11: true,
    bootDevice: "none"
});

// --- Sample content injected so the illustrations look alive -------------
const SAMPLE_TTY1 = [
    "2.11 BSD UNIX  PDP-11/70  tty1",
    "",
    "login: root",
    "# ls -l /usr",
    "total 6",
    "drwxr-xr-x  2 root  wheel   512 Sep  2 14:31 bin",
    "drwxr-xr-x  2 root  wheel   512 Sep  2 14:31 games",
    "drwxr-xr-x  2 root  wheel   512 Sep  2 14:31 include",
    "drwxr-xr-x  2 root  wheel   512 Sep  2 14:31 lib",
    "drwxr-xr-x  2 root  wheel   512 Sep  2 14:31 local",
    "drwxr-xr-x  2 root  wheel   512 Sep  2 14:31 man",
    "# "
].join("\n");

const SAMPLE_TTY2 = [
    "RSX-11M-PLUS V4.6  BL86  tty2",
    "",
    "> hello, operator",
    "MCR> show time",
    "14:31:52  02-SEP-26",
    "MCR> "
].join("\n");

const SAMPLE_LP11 = [
    "              L P 1 1   L I N E   P R I N T E R   -   J O B   L I S T I N G",
    "",
    "              /usr/src/cmd   -   2.11BSD source listing",
    "",
    "              total 846",
    "              -rw-rw-rw-  1 bin     wheel    39518 Sep  2 14:31 cc.c",
    "              -rw-rw-rw-  1 bin     wheel    22184 Sep  2 14:31 cpp.c",
    "              -rw-rw-rw-  1 bin     wheel    11062 Sep  2 14:31 ccom.c",
    "              -rw-rw-rw-  1 bin     wheel    14224 Sep  2 14:31 cgram.y",
    "              -rw-rw-rw-  1 bin     wheel     6178 Sep  2 14:31 c0.c",
    "              -rw-rw-rw-  1 bin     wheel     3942 Sep  2 14:31 c1.c",
    "              -rw-rw-rw-  1 bin     wheel    12872 Sep  2 14:31 c2.c",
    "",
    "              End of listing"
].join("\n");

// --- Inject helpers (run inside the page context) ------------------------

// Feed sample text into a VT52 terminal unit (0 = console, 1/2 = user tty).
// Real terminal output moves the cursor with CR LF pairs; a bare LF only
// advances the line and leaves the column where it was, so the injected
// sample text must use CR LF too — otherwise the lines step diagonally
// ("\r not working") in the screenshot while live sessions look fine.
async function vt52Text(page, unit, text) {
    await page.evaluate((u, s) => {
        if (typeof window.vt52Write === "function") window.vt52Write(u, s);
    }, unit, text.replace(/\n/g, "\r\n"));
}

// Print a sample job on the LP11 line-printer paper.
async function lp11Text(page, text) {
    await page.evaluate((s) => {
        const p = window.lp11G60Printer;
        if (p && typeof p.writeString === "function") {
            p.writeString(s);
            if (typeof p.flush === "function") p.flush();
        }
    }, text);
}

// Activate one CONFIG tab (equipment | visual | behaviour | development) by
// clicking its tab button; the app wires the click listener in initConfigTabs.
async function selectConfigTab(page, name) {
    await page.evaluate((n) => {
        const btn = document.getElementById("config-tab-" + n);
        if (btn && typeof btn.click === "function") btn.click();
    }, name);
}

// Activate one Storage tab (images | tapes) the same way.
async function selectStorageTab(page, name) {
    await page.evaluate((n) => {
        const btn = document.getElementById("storage-tab-" + n);
        if (btn && typeof btn.click === "function") btn.click();
    }, name);
}

// --- Shot lists -----------------------------------------------------------
// `wait` is the settle delay (ms) after switching pages / injecting content,
// letting paced printing and layout animations finish before the capture.
const SHOTS_TTY = [
    { page: "panel",        file: "panel.png",               wait: 1500 },
    { page: "teletype",     file: "console-teletype.png",    wait: 1800 },
    { page: "vt52",         file: "terminal-vt52.png",       wait: 2000, prep: (p) => vt52Text(p, 1, SAMPLE_TTY1) },
    { page: "printer",      file: "printer.png",             wait: 3500, prep: (p) => lp11Text(p, SAMPLE_LP11) },
    // The VT11 page is captured separately with Lunar Lander running (see
    // captureVt11Lander), so the illustration shows a real landing scene.
    { page: "storage",      file: "storage.png",             wait: 1500 },
    // The Storage page has three tabs; capture each so the manual can show all.
    { page: "storage",      file: "storage-assign.png",      wait: 1500, prep: (p) => selectStorageTab(p, "assign") },
    { page: "storage",      file: "storage-tapes.png",       wait: 1500, prep: (p) => selectStorageTab(p, "tapes") },
    // Config page: one screenshot per tab, cropped to the page's own content
    // column (heading, tabs and the Apply bar — no sidebar, no empty
    // backdrop gutters). The Equipment form is the tallest, so the viewport
    // is raised for every tab and the crop keeps only what is needed.
    { page: "config",       file: "config-equipment.png",    wait: 1500, height: 1560, clip: true, prep: (p) => selectConfigTab(p, "equipment") },
    { page: "config",       file: "config-visual.png",       wait: 1500, height: 950, clip: true, prep: (p) => selectConfigTab(p, "visual") },
    { page: "config",       file: "config-behaviour.png",    wait: 1500, height: 950, clip: true, prep: (p) => selectConfigTab(p, "behaviour") },
    { page: "config",       file: "config-development.png",  wait: 1500, height: 950, clip: true, prep: (p) => selectConfigTab(p, "development") }
];

const SHOTS_VT52 = [
    { page: "vt52-console", file: "console-vt52.png",        wait: 1800 }
];

// The VT100 run: the same two pages, drawn in the VT100's own cabinet. The
// page ids still say "vt52" — they predate the second dialect — but the rig
// states data-dialect="vt100" and the engine swaps the artwork with it.
const SHOTS_VT100 = [
    { page: "vt52-console", file: "console-vt100.png",       wait: 1800 },
    { page: "vt52-2",       file: "terminal-vt100.png",      wait: 2000, prep: (p) => vt52Text(p, 2, SAMPLE_TTY2) }
];

// The 15IE run: the same two pages (the console and the second user
// terminal), drawn in the 15IE's own green cabinet. The page ids still say
// "vt52" — the 15IE shares the DECscope's ESC grammar and page — but the rig
// states data-dialect="ie15" and the engine swaps the artwork with it.
const SHOTS_IE15 = [
    { page: "vt52-console", file: "console-ie15.png",        wait: 1800 },
    { page: "vt52-2",       file: "terminal-ie15.png",       wait: 2000, prep: (p) => vt52Text(p, 2, SAMPLE_TTY2) }
];

// Floating UI buttons captured as crisp close-ups (deviceScaleFactor 2), so
// the "Buttons, Shortcuts & Indicators" section can show the actual widgets.
const BUTTON_SHOTS = [
    { id: "#quick-boot-btn", file: "btn-magicwand.png" },
    { id: "#pause-btn",      file: "btn-pause.png" },
    { id: "#reboot-btn",     file: "btn-reboot.png" },
    { id: "#state-btn",      file: "btn-state.png" },
    { id: "#mute-btn",       file: "btn-mute.png" },
    { id: "#screenshot-btn", file: "btn-screenshot.png" },
    { id: "#zoom-btn",       file: "btn-zoom.png", page: "vt52" },
    { id: "#fullscreen-btn", file: "btn-fullscreen.png" }
];

// Close-ups of things larger than a single control. Same mechanism as the
// buttons — an element selector and its own bounding box — with padding so a
// keycap's two legends are not clipped at the frame edge.
//
// The keyboard is here because the fourth devlog post explains bit-paired
// codes (SHIFT flips 0x10, CTRL flips 0x40) and that argument is carried by the
// keycaps themselves: the legend above each letter is the code CTRL produces.
const REGION_SHOTS = [
    { id: "#punchkeyboard", file: "console-teletype-keyboard.png",
      page: "teletype", pad: { x: 14, y: 20 } }
];

// --- Utilities ------------------------------------------------------------

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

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

// Can this port be bound at all? Probing first turns a Windows "excluded
// range" (EACCES) into "try the next candidate" instead of a silent hang in
// the readiness loop below, where the child's error is swallowed by
// stdio: "ignore".
function canBind(port) {
    return new Promise((resolve) => {
        const srv = net.createServer();
        srv.once("error", () => resolve(false));
        srv.once("listening", () => srv.close(() => resolve(true)));
        srv.listen(port, "127.0.0.1");
    });
}

// Start the repo's static server unless something already serves the port.
async function ensureServer() {
    if (await serverAlive()) return null;
    for (const candidate of PORT_CANDIDATES) {
        if (!await canBind(candidate)) continue;
        PORT = candidate;
        BASE = `http://127.0.0.1:${PORT}`;
        const child = spawn(process.execPath, [
            path.join(ROOT, "tools", "serve.js"),
            "--port", String(PORT)
        ], { cwd: ROOT, stdio: "ignore" });
        for (let i = 0; i < 60; i++) {
            if (await serverAlive()) return child;
            await sleep(200);
        }
        child.kill();
        throw new Error(`Static server did not start on port ${PORT}`);
    }
    throw new Error("no port could be bound for the static server (tried " +
        PORT_CANDIDATES.join(", ") + "); set YAPDP_SHOT_PORT to a free port");
}

// Resolve an installed Edge/Chrome for puppeteer-core.
function findBrowserExecutable() {
    const candidates = [
        process.env.PUPPETEER_EXECUTABLE_PATH,
        "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
        "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
        "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
        "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe"
    ].filter(Boolean);
    for (const p of candidates) {
        if (p && fs.existsSync(p)) return p;
    }
    return null;
}

async function launchBrowser() {
    const executablePath = findBrowserExecutable();
    // Sandboxed CI/container environments (no unprivileged user namespaces)
    // need --no-sandbox; opt in via PUPPETEER_NO_SANDBOX=1 so desktop runs
    // keep the default sandbox.
    const args = process.env.PUPPETEER_NO_SANDBOX ? ["--no-sandbox"] : [];
    if (executablePath) {
        return puppeteer.launch({ executablePath, headless: true, args });
    }
    for (const channel of ["msedge", "chrome"]) {
        try {
            return await puppeteer.launch({ channel, headless: true, args });
        } catch (err) { /* try the next channel */ }
    }
    throw new Error(
        "No Edge/Chrome found. Install one or set PUPPETEER_EXECUTABLE_PATH."
    );
}

// --- One scenario ---------------------------------------------------------
// Seeds the config + onboarding flag, loads pdp11.html, lets the autoboot
// banner print, then captures every requested page.
async function captureScenario(browser, cfg, shots, label) {
    const page = await browser.newPage();
    await page.setViewport(VIEWPORT);
    await page.evaluateOnNewDocument((c) => {
        try {
            localStorage.setItem("yapdp.config.v1", JSON.stringify(c));
            localStorage.setItem("yapdp.onboarding.v1", "done");
        } catch (err) { /* ignore storage errors */ }
    }, cfg);

    console.log(`\n== ${label} ==`);
    await page.goto(`${BASE}/pdp11.html`, { waitUntil: "load", timeout: 60000 });
    await page.waitForFunction(() => typeof window.switchPage === "function",
        { timeout: 30000 });
    try {
        await page.evaluate(() => document.fonts.ready);
    } catch (err) { /* fonts API may be missing in headless */ }

    // Let the autoboot bootstrap print its banner at fast teletype speed.
    await sleep(5000);

    for (const shot of shots) {
        try {
            // A shot may override the viewport height (e.g. the tall Config
            // form); re-layout before switching so the target page uses it.
            await page.setViewport({
                width: VIEWPORT.width,
                height: shot.height || VIEWPORT.height
            });
            await page.evaluate((p) => window.switchPage(p), shot.page);
            if (shot.prep) await shot.prep(page);
            await sleep(shot.wait);
            const opts = { type: "png" };
            // `clip: true` crops to the page's own content column: from the
            // first child (the page heading) down to the .config-actions bar,
            // at the page block's width — the sidebar and the empty backdrop
            // gutters around the centred column are left out.
            if (shot.clip) {
                const clip = await page.evaluate(() => {
                    const pg = document.getElementById("page-config");
                    if (!pg) return null;
                    const pr = pg.getBoundingClientRect();
                    const first = pg.firstElementChild;
                    const fr = first ? first.getBoundingClientRect() : pr;
                    const actions = document.querySelector(".config-actions");
                    const ar = actions ? actions.getBoundingClientRect() : null;
                    const top = Math.max(0, Math.round(fr.top));
                    const bottom = Math.min(window.innerHeight,
                        Math.round(ar ? ar.bottom : pr.bottom));
                    return {
                        x: Math.round(pr.left),
                        y: top,
                        width: Math.round(pr.width),
                        height: Math.max(1, bottom - top)
                    };
                });
                if (clip) opts.clip = clip;
            }
            const png = await page.screenshot(opts);
            const file = writeShot(shot.file, png);
            const kb = Math.round(fs.statSync(file).size / 1024);
            console.log(`  saved ${shot.file} (${kb} kB)`);
        } catch (err) {
            console.error(`  FAILED ${shot.file}: ${err.message}`);
        }
    }
    await page.close();
}

// Capture the floating UI buttons (magic wand, REBOOT, mute, fullscreen) as
// individual close-ups. Runs on the Panel page where all four are visible.
async function captureButtons(browser, wants) {
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 800, deviceScaleFactor: 2 });
    await page.evaluateOnNewDocument((c) => {
        try {
            localStorage.setItem("yapdp.config.v1", JSON.stringify(c));
            localStorage.setItem("yapdp.onboarding.v1", "done");
        } catch (err) { /* ignore storage errors */ }
    }, CFG_TTY);

    console.log("\n== floating buttons ==");
    await page.goto(`${BASE}/pdp11.html`, { waitUntil: "load", timeout: 60000 });
    await page.waitForFunction(() => typeof window.switchPage === "function",
        { timeout: 30000 });
    try {
        await page.evaluate(() => document.fonts.ready);
    } catch (err) { /* ignore */ }
    await sleep(3000);

    for (const b of BUTTON_SHOTS.filter((x) => wants(x.file))) {
        try {
            // The floating controls do not all live on the same page: the VT52
            // zoom button is HIDDEN by design wherever no VT52 terminal is
            // shown, so it only exists on a VT52 page. Switch to the page the
            // shot needs before capturing (screenshot() throws on a hidden
            // element, which is how the shipped behaviour caught this).
            await page.evaluate((page) => window.switchPage(page),
                b.page || "panel");
            await sleep(400);
            const el = await page.$(b.id);
            if (!el) {
                console.log(`  MISSING ${b.file} (${b.id})`);
                continue;
            }
            const png = await el.screenshot();
            writeShot(b.file, png);
            console.log(`  saved ${b.file}`);
        } catch (err) {
            console.error(`  FAILED ${b.file}: ${err.message}`);
        }
    }

    // Larger regions, clipped from a screenshot rather than from the element:
    // el.screenshot() crops to the element's own box, which cuts the keycap
    // legends that sit above the keys. A padded clip keeps them in frame.
    for (const r of REGION_SHOTS.filter((x) => wants(x.file))) {
        try {
            await page.evaluate((page) => window.switchPage(page),
                r.page || "panel");
            await sleep(400);
            const el = await page.$(r.id);
            if (!el) {
                console.log(`  MISSING ${r.file} (${r.id})`);
                continue;
            }
            const box = await el.boundingBox();
            if (!box) {
                console.log(`  MISSING ${r.file} (${r.id} has no box)`);
                continue;
            }
            const pad = r.pad || { x: 0, y: 0 };
            const png = await page.screenshot({
                clip: {
                    x: Math.max(0, box.x - pad.x),
                    y: Math.max(0, box.y - pad.y),
                    width: Math.min(box.width + pad.x * 2, VIEWPORT.width),
                    height: box.height + pad.y * 2
                }
            });
            writeShot(r.file, png);
            console.log(`  saved ${r.file}`);
        } catch (err) {
            console.error(`  FAILED ${r.file}: ${err.message}`);
        }
    }
    await page.close();
}

// Capture the modal dialogs / overlays the manual documents: the first-run
// onboarding hint, the quick-boot picker + autoloading balloon, the image-load
// failure dialog, the Bootstrap now! power-off guard, the unapplied-config
// leave warning and the reboot confirmation. Each opens a fresh emulator page
// so the overlay state is deterministic.
async function captureDialogs(browser, wants) {
    // Powered-off variant for the Bootstrap now! power-off guard.
    const CFG_POWEROFF = Object.assign({}, CFG_TTY, { powerOn: false, bootDevice: "none" });

    // Open a fresh emulator page with the given config; seeds the onboarding
    // "seen" flag unless opts.firstRun is set (so the welcome overlay shows).
    async function open(cfg, opts) {
        const page = await browser.newPage();
        await page.setViewport(VIEWPORT);
        await page.evaluateOnNewDocument((seed) => {
            try {
                localStorage.setItem("yapdp.config.v1", JSON.stringify(seed.cfg));
                // Seed the drive-assignment table when a scenario needs a drive
                // that is already bound to another image (the swap prompt).
                if (seed.mountmap) {
                    localStorage.setItem("yapdp.mountmap.v1", JSON.stringify(seed.mountmap));
                }
                if (seed.onboarding) {
                    localStorage.setItem("yapdp.onboarding.v1", "done");
                } else {
                    // First run: every scenario tab shares one browser-local
                    // storage for the same origin, so a "seen" flag written by
                    // an earlier page would otherwise suppress the overlay.
                    // Explicitly drop it to guarantee a genuine first launch.
                    localStorage.removeItem("yapdp.onboarding.v1");
                }
            } catch (err) { /* ignore storage errors */ }
        }, { cfg, onboarding: !(opts && opts.firstRun), mountmap: opts && opts.mountmap });
        await page.goto(`${BASE}/pdp11.html`, { waitUntil: "load", timeout: 60000 });
        await page.waitForFunction(() => typeof window.switchPage === "function",
            { timeout: 30000 });
        try {
            await page.evaluate(() => document.fonts.ready);
        } catch (err) { /* ignore */ }
        await sleep(2500);
        return page;
    }

    async function snap(page, file, wait) {
        try {
            await sleep(wait || 600);
            const png = await page.screenshot({ type: "png" });
            writeShot(file, png);
            console.log(`  saved ${file}`);
        } catch (err) {
            console.error(`  FAILED ${file}: ${err.message}`);
        } finally {
            await page.close();
        }
    }

    console.log("\n== dialogs & overlays ==");

    // 1. First-run onboarding hint (fresh profile, no "seen" flag).
    if (wants("dialog-onboarding")) {
        const page = await open(CFG_POWEROFF, { firstRun: true });
        await snap(page, "dialog-onboarding.png", 1500);
    }

    // 2. Quick-boot picker listing every guest OS.
    if (wants("dialog-quickboot")) {
        const page = await open(CFG_TTY);
        await page.evaluate(() => {
            const btn = document.getElementById("quick-boot-btn");
            if (btn) btn.click();
        });
        // The dialog has two tabs, ready machines first (Scenario / Boot). A
        // shot of the old single-list dialog is a wrong illustration, not a
        // stale one, so fail loudly instead of publishing it. The Scenario
        // tab must also be the active one whenever saved states are listed.
        await sleep(300);
        const tabs = await page.evaluate(() => Array.from(
            document.querySelectorAll(".quickboot-tab"), (t) => t.textContent.trim()));
        if (tabs.join("/") !== "Scenario/Boot") {
            throw new Error("dialog-quickboot: expected Scenario/Boot tabs, got " +
                JSON.stringify(tabs));
        }
        const activeTab = await page.evaluate(() => {
            const el = document.querySelector(".quickboot-tab.active");
            return el ? el.textContent.trim() : "";
        });
        const hasStates = await page.evaluate(
            () => !!document.querySelector(".quickboot-scenario-option"));
        if (hasStates && activeTab !== "Scenario") {
            throw new Error("dialog-quickboot: saved states are listed but the " +
                "active tab is " + JSON.stringify(activeTab) + ", expected Scenario");
        }
        await snap(page, "dialog-quickboot.png", 500);
    }

    // 2b. QuickBoot drive-conflict prompt: the scenario's drive is already
    // assigned to another image on the Storage page, so the wizard asks before
    // replacing that assignment. The seeded mountmap is the conflict itself.
    if (wants("dialog-quickboot-swap")) {
        const page = await open(CFG_TTY, { mountmap: { rk0: "other-guest.dsk" } });
        // A drive override that is neither in the build manifest nor mounted
        // makes filterAvailable() hide the scenario entirely, so register the
        // seeded image as mounted (empty bytes: the prompt appears before any
        // block is read).
        await page.evaluate(() => {
            if (typeof DataLoader !== "undefined" && DataLoader &&
                typeof DataLoader.mount === "function" &&
                !DataLoader.has("other-guest.dsk")) {
                DataLoader.mount("other-guest.dsk", new Uint8Array(0), "local");
            }
        });
        await page.evaluate(() => {
            const btn = document.getElementById("quick-boot-btn");
            if (btn) btn.click();
        });
        await sleep(300);
        await page.evaluate(() => {
            const tab = document.querySelector(".quickboot-tab[data-tab='boot']");
            if (tab) tab.click();
        });
        await page.waitForFunction(
            () => !!document.querySelector('.quickboot-option[data-quickboot-device="rk0"]'),
            { timeout: 5000 });
        await page.evaluate(() => {
            const opt = document.querySelector('.quickboot-option[data-quickboot-device="rk0"]');
            if (opt) opt.click();
        });
        // The prompt must be the real one: no overlay is a failure, not a
        // picture of an unchanged page.
        await page.waitForFunction(() => {
            const overlay = document.getElementById("quickboot-swap-confirm");
            const title = overlay && overlay.querySelector(".modal-title");
            return !!overlay && overlay.classList.contains("visible") && !!title &&
                title.textContent.indexOf("Replace the drive assignment?") !== -1;
        }, { timeout: 5000 });
        await snap(page, "dialog-quickboot-swap.png", 400);
    }

    // 3. "Autoloading in progress" balloon while the wizard types the boot.
    if (wants("dialog-autoload")) {
        const page = await open(CFG_TTY);
        await page.evaluate(() => {
            const btn = document.getElementById("quick-boot-btn");
            if (btn) btn.click();
        });
        await sleep(400);
        await page.evaluate(() => {
            const opt = document.querySelector(".quickboot-option");
            if (opt) opt.click();
        });
        await snap(page, "dialog-autoload.png", 1000);
    }

    // 4b. Halt notice — a REAL stop, not a mocked toast: deposit HALT, jump the
    // CPU there and let the core publish the event (notifyCpuHalt ->
    // src/halt-notice.js -> Toasts), which is the path the operator meets.
    if (wants("dialog-halt-toast")) {
        const page = await open(CFG_TTY);
        await page.evaluate(() => {
            CPU.mmuMode = 0;            // a HALT is a real halt only in kernel
            CPU.mmuEnable = 0;
            CPU.registerVal[7] = 0o1000;      // PC
            CPU.memory[0o1000 >> 1] = 0;      // HALT 000000
            CPU.runState = 0;                 // STATE_RUN
        });
        // Wait for the notice to reach the DOM instead of guessing a delay:
        // a toast that never appeared must fail here, not produce a silent
        // picture of an unchanged page.
        await page.waitForFunction(() => {
            const el = document.querySelector(".yapdp-toast");
            return !!el && el.classList.contains("visible");
        }, { timeout: 5000 });
        await snap(page, "dialog-halt-toast.png", 400);
    }

    // 4. Image load failure dialog (Offered "Open Storage").
    if (wants("dialog-imgerror")) {
        const page = await open(CFG_TTY);
        await page.evaluate(() => {
            if (typeof window.reportImageLoadError === "function") {
                window.reportImageLoadError("rp1.dsk", "network");
            }
        });
        await snap(page, "dialog-imgerror.png", 600);
    }

    // 4b. Snapshot taken on a different version of the disk (offered "Use my
    // own copy of this disk…" / "Delete this state"). Driven through the real
    // dialog builder, with realistic 64-digit identities, so the shot is the
    // shipping UI — short digests in the flow, full ones behind Technical
    // details — and not a hand-made mock-up.
    if (wants("dialog-snapshot-incompatible")) {
        const page = await open(CFG_TTY);
        await page.evaluate(() => {
            if (typeof SnapshotStore === "undefined" ||
                typeof SnapshotStore.showIncompatibleImageDialog !== "function") return;
            SnapshotStore.showIncompatibleImageDialog(
                { id: "snap-shot", name: "unix-v5 before the upgrade" },
                [{
                    url: "media/rk0.dsk.zst",
                    then: "2e5be12477eb3ec3c1fb7afe03bf17e43860ae337be20fcb75075637c0ffee1",
                    now: "14900310899f3551f076940f019e706f0c29a028f7dd30f70562e9091badc0de",
                    reason: "changed"
                }]);
        });
        await snap(page, "dialog-snapshot-incompatible.png", 600);
    }

    // 5. Bootstrap now! power-off guard (machine must be powered on).
    if (wants("dialog-poweroff")) {
        const page = await open(CFG_POWEROFF);
        await page.evaluate(() => window.switchPage("panel"));
        await sleep(400);
        await page.evaluate(() => {
            const btn = document.getElementById("panel-boot-btn");
            if (btn) btn.click();
        });
        await snap(page, "dialog-poweroff.png", 600);
    }

    // 6. Unapplied-configuration leave warning (dirty form, no Apply yet).
    if (wants("dialog-config-leave")) {
        const page = await open(CFG_TTY);
        await page.evaluate(() => window.switchPage("config"));
        await sleep(400);
        await page.evaluate(() => {
            const cb = document.getElementById("config-upperCaseOnly");
            if (cb) {
                cb.checked = !cb.checked;
                cb.dispatchEvent(new Event("change", { bubbles: true }));
            }
            if (typeof window.configConfirmLeave === "function") {
                window.configConfirmLeave(function () {}, function () {});
            }
        });
        await snap(page, "dialog-config-leave.png", 600);
    }

    // 7. Reboot confirmation dialog.
    if (wants("dialog-reboot")) {
        const page = await open(CFG_TTY);
        await page.evaluate(() => {
            const btn = document.getElementById("reboot-btn");
            if (btn) btn.click();
        });
        await snap(page, "dialog-reboot.png", 600);
    }

    // 8. Machine-state dialog (STATE button) with one freshly saved state.
    if (wants("dialog-state")) {
        const page = await open(CFG_TTY);
        await page.evaluate(() => {
            const btn = document.getElementById("state-btn");
            if (btn) btn.click();
        });
        await sleep(400);
        await page.evaluate(() => {
            const save = document.getElementById("snap-save");
            if (save) save.click();
        });
        await snap(page, "dialog-state.png", 900);
    }

    // 9. Share dialog — the same manager, one snapshot selected, then Share.
    // This is the dialog that turns a state into a file to hand to somebody
    // else, so the manual illustrates it rather than describing five fields in
    // prose. Save first (the button is disabled with no snapshot selected).
    if (wants("dialog-share")) {
        const page = await open(CFG_TTY);
        await page.evaluate(() => {
            const btn = document.getElementById("state-btn");
            if (btn) btn.click();
        });
        await sleep(400);
        await page.evaluate(() => {
            const save = document.getElementById("snap-save");
            if (save) save.click();
        });
        await sleep(1200);   // let the saved entry land in the list
        // Select the freshly saved snapshot so Share (and Export) enable.
        await page.evaluate(() => {
            const sel = document.getElementById("snap-select");
            if (sel && sel.options.length) {
                sel.selectedIndex = sel.options.length - 1;
                sel.dispatchEvent(new Event("change", { bubbles: true }));
            }
        });
        await sleep(300);
        await page.evaluate(() => {
            const share = document.getElementById("snap-share");
            if (share && !share.disabled) share.click();
        });
        // The dialog must show the "Make state self-contained" option. Without
        // the guard a shot of the older form looks plausible but documents a
        // dialog that can no longer be produced.
        await sleep(400);
        const shareFields = await page.evaluate(() => ({
            selfContained: !!document.getElementById("share-self-contained"),
            splitOutputs: !!document.getElementById("share-create-more"),
        }));
        if (!shareFields.selfContained || !shareFields.splitOutputs) {
            throw new Error("dialog-share: unexpected Share dialog, missing " +
                JSON.stringify(shareFields));
        }
        await snap(page, "dialog-share.png", 500);
    }

    // 10. Gist dialog — opened from the Share dialog's split-button menu.
    if (wants("dialog-gist")) {
        const page = await open(CFG_TTY);
        await page.evaluate(() => {
            const btn = document.getElementById("state-btn");
            if (btn) btn.click();
        });
        await sleep(400);
        await page.evaluate(() => {
            const save = document.getElementById("snap-save");
            if (save) save.click();
        });
        await sleep(1200);
        await page.evaluate(() => {
            const sel = document.getElementById("snap-select");
            if (sel && sel.options.length) {
                sel.selectedIndex = sel.options.length - 1;
                sel.dispatchEvent(new Event("change", { bubbles: true }));
            }
        });
        await sleep(300);
        await page.evaluate(() => {
            const share = document.getElementById("snap-share");
            if (share && !share.disabled) share.click();
        });
        await sleep(500);
        await page.evaluate(() => {
            const moreBtn = document.getElementById("share-create-more");
            if (moreBtn) moreBtn.click();
        });
        await sleep(200);
        await page.evaluate(() => {
            const gistBtn = document.getElementById("share-create-gist");
            if (gistBtn) gistBtn.click();
        });
        await snap(page, "dialog-gist.png", 1200);
    }

    // 11. About GitHub PAT dialog — opened from the Gist dialog's info button.
    if (wants("dialog-gist-about-pat")) {
        const page = await open(CFG_TTY);
        await page.evaluate(() => {
            const btn = document.getElementById("state-btn");
            if (btn) btn.click();
        });
        await sleep(400);
        await page.evaluate(() => {
            const save = document.getElementById("snap-save");
            if (save) save.click();
        });
        await sleep(1200);
        await page.evaluate(() => {
            const sel = document.getElementById("snap-select");
            if (sel && sel.options.length) {
                sel.selectedIndex = sel.options.length - 1;
                sel.dispatchEvent(new Event("change", { bubbles: true }));
            }
        });
        await sleep(300);
        await page.evaluate(() => {
            const share = document.getElementById("snap-share");
            if (share && !share.disabled) share.click();
        });
        await sleep(500);
        await page.evaluate(() => {
            const moreBtn = document.getElementById("share-create-more");
            if (moreBtn) moreBtn.click();
        });
        await sleep(200);
        await page.evaluate(() => {
            const gistBtn = document.getElementById("share-create-gist");
            if (gistBtn) gistBtn.click();
        });
        await sleep(600);
        // Click the info (i) button to open the About PAT dialog.
        await page.evaluate(() => {
            const infoBtn = document.getElementById("gist-pat-info");
            if (infoBtn) infoBtn.click();
        });
        await snap(page, "dialog-gist-about-pat.png", 800);
    }
}

// Capture the VT11 Display page with Lunar Lander running. The quick-boot
// wizard selects the "lander" paper tape, reboots and types "boot pr"; the
// landing scene then draws on the vector display over the following seconds.
async function captureVt11Lander(browser) {
    const page = await browser.newPage();
    await page.setViewport(VIEWPORT);
    await page.evaluateOnNewDocument((seed) => {
        try {
            localStorage.setItem("yapdp.config.v1", JSON.stringify(seed.cfg));
            localStorage.setItem("yapdp.onboarding.v1", "done");
        } catch (err) { /* ignore storage errors */ }
    }, { cfg: CFG_LANDER });

    console.log("\n== VT11 Lunar Lander ==");
    await page.goto(`${BASE}/pdp11.html`, { waitUntil: "load", timeout: 60000 });
    await page.waitForFunction(() => typeof window.switchPage === "function",
        { timeout: 30000 });
    try {
        await page.evaluate(() => document.fonts.ready);
    } catch (err) { /* ignore */ }
    await sleep(2500);

    // Open the quick-boot picker and launch Lunar Lander.
    await page.evaluate(() => {
        const btn = document.getElementById("quick-boot-btn");
        if (btn) btn.click();
    });
    await sleep(500);
    await page.evaluate(() => {
        const opt = document.querySelector(
            '.quickboot-option[data-quickboot-device="lander"]');
        if (opt) opt.click();
    });

    // Wait until the wizard switches to the Display page (or time out), then
    // give the vector display a couple of minutes to draw the terrain and the
    // landing module. Moving the mouse across the window keeps the page
    // painting, so the VT11 vector updates become visible.
    let onDisplay = false;
    for (let i = 0; i < 60; i++) {
        await sleep(1000);
        onDisplay = await page.evaluate(() => {
            const p = document.getElementById("page-vt11");
            return !!(p && p.classList.contains("active"));
        });
        if (onDisplay) break;
    }
    if (onDisplay) {
        const total = 150000; // ~2.5 minutes of vector drawing
        const steps = 60;
        for (let i = 0; i < steps; i++) {
            await page.mouse.move(
                80 + ((i * 97) % 1100),
                80 + ((i * 71) % 620));
            await sleep(Math.round(total / steps));
        }
    }

    try {
        await page.evaluate(() => window.switchPage("vt11"));
        await sleep(1500);
        const png = await page.screenshot({ type: "png" });
        const file = writeShot("vt11.png", png);
        console.log(`  saved vt11.png (${Math.round(fs.statSync(file).size / 1024)} kB)`);
    } catch (err) {
        console.error(`  FAILED vt11.png: ${err.message}`);
    }
    await page.close();
}

// --- Main -----------------------------------------------------------------

(async function main() {
    let server = null;
    let browser = null;
    try {
        // Optional CLI selector: file names without the .png suffix, comma
        // separated. When given, only the matching screenshots are generated,
        // so the slow Lunar Lander capture does not force the whole manual
        // batch — and a UI change that touches one family of pages (the CONFIG
        // tabs, say) is regenerated in a single run.
        const selectors = (process.argv[2] || "")
            .toLowerCase()
            .split(",")
            .map((s) => s.trim().replace(/\.png$/, ""))
            .filter(Boolean);
        function wants(name) {
            return selectors.length === 0 ||
                selectors.indexOf(name.toLowerCase().replace(/\.png$/, "")) !== -1;
        }

        // Ensure every output directory exists up front (writeShot also
        // mkdirs lazily, so this is just insurance/consistency).
        for (const dir of OUT_DIRS) fs.mkdirSync(dir, { recursive: true });
        server = await ensureServer();
        browser = await launchBrowser();

        const shotsTTY = SHOTS_TTY.filter((s) => wants(s.file));
        const shotsVT52 = SHOTS_VT52.filter((s) => wants(s.file));
        const shotsVT100 = SHOTS_VT100.filter((s) => wants(s.file));
        const shotsIE15 = SHOTS_IE15.filter((s) => wants(s.file));
        if (shotsTTY.length) {
            await captureScenario(browser, CFG_TTY, shotsTTY, "teletype console");
        }
        if (shotsVT52.length) {
            await captureScenario(browser, CFG_VT52, shotsVT52, "VT52 console");
        }
        if (shotsVT100.length) {
            await captureScenario(browser, CFG_VT100, shotsVT100, "VT100 console");
        }
        if (shotsIE15.length) {
            await captureScenario(browser, CFG_IE15, shotsIE15, "15IE console");
        }
        if (BUTTON_SHOTS.some((b) => wants(b.file)) ||
            REGION_SHOTS.some((r) => wants(r.file))) {
            await captureButtons(browser, wants);
        }
        if (wants("dialog-onboarding") || wants("dialog-quickboot") ||
            wants("dialog-quickboot-swap") ||
            wants("dialog-autoload") || wants("dialog-halt-toast") ||
            wants("dialog-imgerror") ||
            wants("dialog-snapshot-incompatible") ||
            wants("dialog-poweroff") || wants("dialog-config-leave") ||
            wants("dialog-reboot") || wants("dialog-state") ||
            wants("dialog-share") || wants("dialog-gist") ||
            wants("dialog-gist-about-pat")) {
            await captureDialogs(browser, wants);
        }
        if (wants("vt11")) {
            await captureVt11Lander(browser);
        }

        console.log("\nDone. Screenshots written to " +
            OUT_DIRS.map((d) => path.relative(ROOT, d)).join(" and ") + ".");
    } catch (err) {
        console.error(err.message);
        process.exitCode = 1;
    } finally {
        if (browser) await browser.close();
        if (server) server.kill();
    }
})();
