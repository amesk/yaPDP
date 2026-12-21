#!/usr/bin/env node
/**
 * export-state.js — take a machine state from a headless boot and write it
 * as a .state.zst file.
 *
 * The state FORMAT is src/state-format.js, the same module the browser store
 * uses. This tool adds the two Node ends: driving a headless machine to the
 * SAME readiness point the quick-boot wizard reaches, and compressing the
 * container to disk.
 *
 * The steps are the scenario's own (`src/osboot.js` -> steps[]), replayed in
 * the order the wizard plays them, waiting for each step's prompt before the
 * next one goes out. That is the whole point: a state is taken where the
 * "magic wand" finishes, which is where a user of the wizard ends up. Taking
 * it anywhere else (e.g. waiting for a prompt nobody sent the keystrokes for)
 * is a different, and wrong, moment.
 *
 * Usage:
 *   node tools/export-state.js <device> [out.state.zst]
 *   node tools/export-state.js rk0
 *   node tools/export-state.js rp1 states/rp1-ready.state.zst
 */
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.join(__dirname, "..");
const { bootHeadless } = require("./headless-machine.js");
const { StateFormat } = require(path.join(ROOT, "src", "state-format.js"));
const { MountMap } = require(path.join(ROOT, "src", "mountmap.js"));
const { ImageFingerprint } = require(path.join(ROOT, "src", "imagefingerprint.js"));
const StateIO = require("./state-io.js");
const statesAnnotate = require("./states-annotate.js");

// Human metadata for this state (tools/state-annotations.json, the same table
// tools/states-annotate.js applies to the committed states). The exported file
// must describe itself: the wizard's toast and the Scenario card read label /
// stepsMessage / screenshot out of the container, never out of a manifest.json
// the recipient may not have.
const ANNOTATIONS = statesAnnotate.loadAnnotations();

function annotationFor(device) {
    return statesAnnotate.annotationFor(ANNOTATIONS, device + "-ready.state.zst");
}

// The application version this tool speaks for — the same source the page uses
// (package.json, which src/version.js mirrors on the browser side). Stamped
// into every state as yaPDPVersion for the newer-snapshot warning.
const YA_PDP_VERSION = require(path.join(ROOT, "package.json")).version;

function loadScenarios() {
    const sb = { console, window: {} };
    vm.createContext(sb);
    vm.runInContext(fs.readFileSync(path.join(ROOT, "src", "osboot.js"), "utf8"), sb);
    return sb.OSBoot;
}

function scenarioFor(osboot, device) {
    const sc = osboot.BOOT_SCENARIOS.find((s) => s.device === device);
    if (!sc) {
        throw new Error("no scenario '" + device + "' (known: " +
            osboot.BOOT_SCENARIOS.map((s) => s.device).join(", ") + ")");
    }
    return sc;
}

function profileKey(sc) {
    const h = sc.hardware || {};
    const types = Array.isArray(h.userTerminalTypes)
        ? h.userTerminalTypes.join("/") : "";
    return [h.console, h.printer, h.vt11,
        Number(h.userTerminals) || 0, types].map(String).join("|");
}

// The machine profile in the Config key space (the names restore applies),
// so a restored browser gets the same device set the headless boot ran with:
// console type, the extra DL11 user terminals and the LP11 printer. A null
// printer in a scenario means "no preference" and stays off here, the same
// default the headless scaffold has.
function hardwareProfile(sc) {
    const h = (sc && sc.hardware) || {};
    const profile = {
        consoleType: h.console || "teletype",
        userTerminals: Math.max(0, Math.min(2, Number(h.userTerminals) || 0)),
        userTerminalTypes: Array.isArray(h.userTerminalTypes)
            ? h.userTerminalTypes.slice() : ["vt52", "vt52"],
        printer: h.printer === true,
        vt11: h.vt11 === true,
        // Full Config shape for the per-terminal zoom flags. Headless exports
        // have no DOM to zoom anything, but a profile without the key would
        // let a stale vt52Zoom[0] flag in the operator's localStorage survive
        // the restore and maximize the console.
        vt52Zoom: [false, false, false],
    };
    if (typeof h.forceUpperCaseOut === "boolean") {
        profile.forceUpperCaseOut = h.forceUpperCaseOut;
    }
    return profile;
}

// The console page a restored state opens on (mirrors
// QuickBoot.consolePageFor): the video terminals share the VT52 console page.
function consolePage(sc) {
    const t = (sc && sc.hardware && sc.hardware.console) || "";
    return (t === "vt52" || t === "ie15" || t === "vt100")
        ? "vt52-console" : "teletype";
}

// Drive → image bindings the SCENARIO itself requires: a scenario that boots
// its own image on a stock drive (unix-v5-ttys on rk0) must bind that drive,
// otherwise RK11 reads the default rk0.dsk and the guest never loads. A
// binding that equals the drive's default template is omitted, so the state
// keeps an empty mountmap for the common case. Paper tapes are selected in
// the reader, not drive-bound.
function scenarioMountMap(sc, osboot) {
    if (!sc || sc.paperTape) return {};
    const drive = String(sc.bootDev || sc.device || "").toLowerCase();
    const url = sc.url || osboot.urlFor(sc.device);
    if (!drive || !url) return {};
    const isTape = /\.(ptap|tap)$/.test(url);
    const fallback = drive + (isTape ? ".tap" : ".dsk");
    return (url !== fallback) ? { [drive]: url } : {};
}

// SHA-256 of the decompressed boot image plus the published registry version
// whose digest matches it. This pins the exact bytes the state rests on
// (docs/STATE-FORMAT.md: imageFingerprints / imageVersions / mounted) so a
// restore refuses a different image of the same name.
function imageIdentity(imageRel, urlName) {
    const compressed = fs.readFileSync(path.join(ROOT, imageRel));
    const raw = /\.zst$/.test(imageRel)
        ? StateIO.zstdDecode(compressed)
        : new Uint8Array(compressed);
    const sha256 = ImageFingerprint.ofBytes(raw);
    const fingerprints = {};
    const versions = {};
    if (sha256) {
        fingerprints[urlName] = sha256;
        try {
            const doc = JSON.parse(fs.readFileSync(
                path.join(ROOT, "media", "manifest.json"), "utf8"));
            const entry = doc && doc["media-versioned"] && doc["media-versioned"][urlName];
            const table = (entry && entry.versions) || {};
            for (const key of Object.keys(table)) {
                const v = table[key];
                if (v && v.sha256 === sha256) {
                    versions[urlName] = { version: v.version, sha256: v.sha256 };
                    break;
                }
            }
        } catch (e) { /* registry unavailable: the fingerprint still identifies the bytes */ }
    }
    return { fingerprints, versions, mounted: [urlName], sha256 };
}

// The front panel the headless machine was left in. The harness loads the real
// src/pdp11.js, so the panel object exists and its block is exactly what the
// browser would write. An exported state describes a RUNNING machine, so the
// POWER LOCK points at POWER — a state without the block is treated the same
// way by StateFormat.panelPowerOn(), but writing it explicitly keeps the file
// self-describing.
function capturePanel(booted) {
    try { return StateFormat.capturePanel(booted.evalIn("panel")); }
    catch (e) { return null; }
}

function firstExisting(candidates) {
    for (const c of candidates) {
        if (fs.existsSync(path.join(ROOT, c))) return c;
    }
    throw new Error("no image found, tried: " + candidates.join(", "));
}

function imageFor(osboot, sc) {
    if (sc.paperTape) {
        return {
            image: firstExisting([
                "media/" + sc.paperTape + ".ptap.zst",
                "media/" + sc.paperTape + ".ptap"]),
            urlName: sc.paperTape + ".ptap",
        };
    }
    const url = sc.url || osboot.urlFor(sc.device);
    return {
        image: firstExisting([
            "media/" + url.replace(/\.dsk$/, "") + ".dsk.zst",
            "media/" + url]),
        urlName: url,
    };
}

// --- the wizard's step loop, headless ----------------------------------
// Mirrors runSteps()/waitForPrompt() in src/quickboot.js, TIMING INCLUDED.
// The timing is not decoration: the console is an authentic 110-baud
// teletype, and a step that goes out before the guest is ready for it gets
// its first byte swallowed by the previous command (measured: "@boot rk0u"
// then "@nixr" — the 'u' of "unix" and the 'r' of "root" eaten).
//
//   step 0 (the boot command) waits delayFor(0) = 2 x base
//   a plain step waits base before sending
//   a step with waitFor sends only once its marker appears, then waits base
//
// base = stepDelayMs(speed): 800ms fast, 1600ms authentic.
function stepDelayMs(speed) {
    return (speed === "authentic") ? 1600 : 800;
}

function delayFor(index, base) {
    return (index === 0) ? base * 2 : base;
}

async function runSteps(booted, sc, opts, echo) {
    const base = stepDelayMs((opts && opts.speed) || "fast");
    // The wizard's own wait budget (WAIT_TIMEOUT_MS in src/quickboot.js).
    const waitTimeoutMs = (opts && opts.stepTimeoutMs) || 180000;
    const waitPollMs = 200;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    // Steps as the wizard builds them: the boot command first, then the
    // scenario's own follow-ups.
    const steps = [{ send: sc.boot }].concat(sc.steps || []);
    log("steps to run: " + steps.length + " (" + steps.map((s) =>
        s.ctrlD ? "^D" : JSON.stringify(s.send == null ? "" : s.send)).join(" -> ") + ")");

    // window.dlReceiveQueue feeds the console device (bridge contract).
    const queue = booted.evalIn("window.dlReceiveQueue");
    const send = (step) => {
        const bytes = step.ctrlD ? [4]
            : (step.send || "").split("").map((c) => c.charCodeAt(0)).concat([13]);
        log("  send | " + (step.ctrlD ? "^D" : JSON.stringify(step.send == null ? "" : step.send)) +
            "  (" + bytes.length + " bytes)");
        queue(0, bytes);
        if (echo) echo();
    };
    const contains = (needle) => booted.getOut().indexOf(needle) !== -1;

    for (let i = 0; i < steps.length; i++) {
        const step = steps[i];
        log("step " + (i + 1) + "/" + steps.length + (step.waitFor
            ? " waiting for " + JSON.stringify(step.waitFor) : " (no marker)"));
        if (step.wait) {
            // Pure delay step (no input): let the guest settle.
            await sleep(step.wait);
            continue;
        }
        if (step.waitFor) {
            // Do not send until the marker appears — but the step that CARRIES
            // the marker is sent first (it is the one that triggers it), so the
            // send happens after the wait, as in waitForPrompt().
            await sleep(step.wait || 0);
            const t0 = Date.now();
            let lastSeen = booted.getOut().length;
            while (!contains(step.waitFor)) {
                if (echo) echo();
                // While waiting, report the console growth so a long boot is
                // legible: "nothing new for 12.3s" is information, silence is
                // not. Printed every poll, which is cheap and bounded.
                const nowLen = booted.getOut().length;
                if (nowLen !== lastSeen) {
                    lastSeen = nowLen;
                    log("  waiting for " + JSON.stringify(step.waitFor) +
                        ": console at " + nowLen + " bytes (" +
                        ((Date.now() - t0) / 1000).toFixed(1) + "s)");
                }
                if (Date.now() - t0 > waitTimeoutMs) {
                    throw new Error("step " + (i + 1) + " timed out after " +
                        (Date.now() - t0) + "ms waiting for " +
                        JSON.stringify(step.waitFor) + "\n--- console tail ---\n" +
                        tail(booted.getOut(), 1200));
                }
                await sleep(waitPollMs);
            }
            log("  marker seen: " + JSON.stringify(step.waitFor) +
                " after " + (Date.now() - t0) + "ms");
            send(step);
            await sleep(base);
        } else {
            await sleep(delayFor(i, base));
            send(step);
        }
        if (echo) echo();
    }
    log("all steps done");
}

function tail(s, n) {
    return s.length <= n ? s : "…" + s.slice(s.length - n);
}

// --- logging ------------------------------------------------------------
// Every line carries a timestamp and a tag, and the guest's console is echoed
// as it grows, so a failed run is READ instead of guessed. The rule this
// enforces: never report "it worked" without the artifact or the error.
const T0 = Date.now();
function stamp() {
    const ms = Date.now() - T0;
    return "[" + String(ms).padStart(7) + "ms] ";
}
const log = (...a) => console.log(stamp() + a.join(" "));
const err = (...a) => console.error(stamp() + a.join(" "));

// Echo console output incrementally: print only what is new since the last
// pump, one line at a time, so the guest's progress is visible in the log.
function makeEchoer(booted) {
    let shown = 0;
    return function pump() {
        const out = booted.getOut();
        if (out.length === shown) return;
        const fresh = out.slice(shown);
        shown = out.length;
        fresh.split("\n").forEach((line) => {
            if (line.length) log("  guest | " + line);
        });
    };
}

// --- mountmap -----------------------------------------------------------
// `--mountmap rk4=rk5.dsk` (repeatable): the state must remember WHICH image
// each drive held. Without it a state taken on a remapped drive restores on
// another machine reading the default rk4.dsk instead.
function parseMountMap(argv) {
    const out = {};
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] !== "--mountmap") continue;
        const spec = argv[i + 1] || "";
        const eq = spec.indexOf("=");
        const drive = eq > 0 ? spec.slice(0, eq).toLowerCase() : "";
        const url = eq > 0 ? spec.slice(eq + 1) : "";
        if (!/^[a-z]{2}\d+$/.test(drive) || !url) {
            throw new Error("--mountmap expects drive=image (e.g. rk4=rk5.dsk), got: " +
                JSON.stringify(spec));
        }
        out[drive] = url;
    }
    return out;
}

// Positional arguments only: a flag AND its value are not paths. Without this,
// `export-state.js rk1 --mountmap rk4=rk5.dsk` would take the binding spec as
// the output file name.
function positionalArgs(argv) {
    const out = [];
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === "--mountmap") { i++; continue; }
        if (argv[i].startsWith("--")) continue;
        out.push(argv[i]);
    }
    return out;
}

// --- capture ------------------------------------------------------------
// The PREVIEW cannot be shot here: this harness runs the emulator in Node with
// a stubbed canvas (tools/headless-machine.js), so there are no pixels to
// capture. When the annotation table names a source image it is used instead;
// otherwise the state is exported without a preview and the browser exporter
// (tools/export-state-browser.js) is the tool that supplies one.
async function captureState(booted, sc, ann, opts) {
    const CPU = booted.evalIn("CPU");
    const a = ann || {};
    const identity = (opts && opts.identity) ||
        { fingerprints: {}, versions: {}, mounted: [] };
    const manifest = {
        schemaVersion: (StateFormat.SCHEMA_VERSION || "1.0.0"),
        yaPDPVersion: YA_PDP_VERSION,
        base: null,                       // rests directly on the disk image
        device: sc.device,
        label: a.label || sc.label || sc.device,
        createdAt: new Date().toISOString(),
        // Config-compatible device set (console, DL11 terminals, LP11), so a
        // browser restore applies the same machine this boot ran on.
        profile: hardwareProfile(sc),
        // The image this state rests on, identified by content and by the
        // published registry version that carries those exact bytes.
        imageFingerprints: identity.fingerprints || {},
        imageVersions: identity.versions || {},
        cpu: StateFormat.captureCPU(CPU),
        devices: booted.machine.bus.snapshotDevices(),
        // The operator's side of the machine (POWER LOCK, rotary switches,
        // toggles) — see src/pdp11-panel.js.
        panel: capturePanel(booted),
        // What the machine had mounted and which drive held it.
        mounted: identity.mounted || [],
        // Always written ({} = no remapped drives), so a reader can tell this
        // state from a legacy one without the field.
        mountmap: (opts && opts.mountmap) || {},
        // The page a restored browser opens on (the console, printer, ...).
        page: consolePage(sc),
        // The description the wizard shows while restoring (and the Scenario
        // card lists). Same slot tools/gen-state-manifest.js reads.
        stepsMessage: a.description || null,
    };
    if (a.screenshot) {
        try {
            manifest.screenshot = await statesAnnotate.screenshotDataUri(a.screenshot);
        } catch (e) {
            err("WARN no preview: " + (e && e.message ? e.message : e));
        }
    }
    return StateFormat.pack(manifest, CPU.memory);
}

// --- main ---------------------------------------------------------------
async function exportState(device, outPath, opts) {
    const osboot = loadScenarios();
    const sc = scenarioFor(osboot, device);
    const { image, urlName } = imageFor(osboot, sc);
    const hw = hardwareProfile(sc);
    // The headless harness has no terminal renderer, so its states carry no
    // vt52 screen snapshots: a CRT console or extra DL11 terminals restored
    // from such a state would show blank screens. Use the browser exporter
    // for CRT/terminal guests.
    if (hw.consoleType !== "teletype" || hw.userTerminals > 0) {
        err("WARN: headless export does not save vt52 screens; use " +
            "tools/export-state-browser.js for CRT/terminal guests");
    }
    const bindings = scenarioMountMap(sc, osboot);
    const mountmap = Object.assign({}, bindings, (opts && opts.mountmap) || {});
    const identity = imageIdentity(image, urlName);

    // Bind the scenario's own drive before the machine starts, exactly as
    // QuickBoot does: the controllers resolve their url through MountMap at
    // their first I/O, and the boot command names the DRIVE, not the image.
    MountMap.clear();
    Object.keys(bindings).forEach((drive) => MountMap.set(drive, bindings[drive]));

    const timeoutMs = (opts && opts.timeoutMs) || 180000;
    log("=== export " + sc.device + " (" + (sc.label || "") + ") ===");
    log("image:   " + image);
    log("urlName: " + urlName);
    log("profile: " + profileKey(sc));
    log("boot cmd: " + JSON.stringify(sc.boot));
    log("mountmap: " + JSON.stringify(mountmap));
    log("image sha256: " + identity.sha256 +
        (identity.versions[urlName] ? " (published v" + identity.versions[urlName].version + ")" : ""));

    const t0 = Date.now();
    const booted = await bootHeadless({
        image,
        urlName,
        bootCmd: "",
        waitFor: "@",
        timeoutMs,
        // Same device set the scenario asks for in the browser: the extra DL11
        // lines and the LP11 printer must exist or a guest whose /etc/ttys
        // opens them traps on the missing CSR.
        userTerminals: hw.userTerminals,
        printer: hw.printer,
    });
    const bootMs = Date.now() - t0;
    log("bootloader prompt after " + bootMs + "ms");

    const echo = makeEchoer(booted);
    echo();

    const t1 = Date.now();
    await runSteps(booted, sc, opts, echo);
    const stepsMs = Date.now() - t1;
    log("steps finished in " + stepsMs + "ms");

    const capOpts = Object.assign({}, opts, { mountmap, identity });
    const packed = await captureState(booted, sc, annotationFor(sc.device), capOpts);
    log("container packed: " + packed.length + " bytes");
    const out = outPath || path.join(ROOT, "states", sc.device + "-ready.state.zst");
    fs.mkdirSync(path.dirname(out), { recursive: true });
    // The frame is tools/state-io.js's decision: zstd where this Node can, gzip
    // otherwise (Node 20 has no zstd in zlib). Never a bare container — that
    // would put the state back at its raw size on disk.
    const frame = StateIO.writeBytes(out, Buffer.from(packed));
    if (booted.halt) booted.halt();

    const written = fs.statSync(out);
    log("written: " + path.relative(ROOT, out) + "  " + written.size +
        " bytes (" + frame + ")");

    const kb = (n) => (n / 1024).toFixed(1) + " KB";
    log([
        "RESULT",
        sc.device,
        "profile=" + profileKey(sc),
        "boot=" + bootMs + "ms",
        "steps=" + stepsMs + "ms",
        kb(written.size),
        "(" + (written.size / packed.length * 100).toFixed(1) + "%)",
        "file=" + path.relative(ROOT, out),
    ].join(" "));

    return {
        device: sc.device,
        profile: profileKey(sc),
        packed: packed.length,
        compressed: written.size,
        bootMs, stepsMs,
    };
}

if (require.main === module) {
    const argv = process.argv.slice(2);
    const args = positionalArgs(argv);
    const device = args[0];
    if (!device) {
        console.error("usage: node tools/export-state.js <device> [out.state.zst] [--mountmap rk4=rk5.dsk]");
        process.exit(2);
    }
    let mountmap = {};
    try {
        mountmap = parseMountMap(argv);
    } catch (e) {
        console.error(e.message);
        process.exit(2);
    }
    exportState(device, args[1], { mountmap: mountmap }).then(() => {
        log("EXIT 0 (ok)");
        process.exit(0);
    }).catch((e) => {
        err("FAIL(" + device + "): " + (e && e.message ? e.message : e));
        if (e && e.stack) err(e.stack.split("\n").slice(0, 6).join("\n"));
        err("EXIT 1 (failed)");
        process.exit(1);
    });
}

module.exports = {
    exportState, scenarioFor, profileKey, hardwareProfile, consolePage,
    scenarioMountMap, imageIdentity, runSteps, parseMountMap, positionalArgs
};
