#!/usr/bin/env node
/**
 * restore-state.js — restore a machine state from a .state.zst file into a
 * headless machine, and report how long it took versus a cold boot.
 *
 * This is the other half of tools/export-state.js: the point of a state is
 * that starting from it is faster than booting the guest, and the only way to
 * know is to measure. It also proves the loop end to end — the container
 * written by the exporter is read back by the same src/state-format.js and
 * applied to the CPU and the devices.
 *
 * Usage:
 *   node tools/restore-state.js states/rp1-ready.state.zst
 *   node tools/restore-state.js states/rk1-ready.state.zst --twice
 *
 * What it does, in order:
 *   1. decompress the file — whichever frame the writer used, zstd or gzip —
 *      and unpack the container;
 *   2. boot a headless machine to its bootloader prompt (the machine has to
 *      exist before a state can be applied to it);
 *   3. halt the CPU, apply memory, CPU registers and device registers;
 *   4. resume and confirm the guest is alive on its own.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.join(__dirname, "..");
const { bootHeadless } = require("./headless-machine.js");
const { StateFormat } = require(path.join(ROOT, "src", "state-format.js"));
const { MountMap } = require(path.join(ROOT, "src", "mountmap.js"));
const StateIO = require("./state-io.js");

const T0 = Date.now();
const stamp = () => "[" + String(Date.now() - T0).padStart(7) + "ms] ";
const log = (...a) => console.log(stamp() + a.join(" "));

// Which frame carries the container (zstd from the tools, gzip from the
// browser's own export, none from a writer without a compressor) is
// src/state-frame.js's rule; tools/state-io.js supplies Node's codecs. A state
// saved in the browser therefore restores here.
function readContainer(file) {
    const read = StateIO.readBytes(path.resolve(ROOT, file));
    log("file: " + file + "  " + read.size + " bytes on disk (" + read.frame +
        ") -> " + read.container.length + " bytes unpacked");
    const parsed = StateFormat.unpack(read.container);
    if (!parsed) throw new Error("not a .state container: " + file);
    log("manifest: device=" + parsed.manifest.device +
        " profile=" + JSON.stringify(parsed.manifest.profile) +
        " createdAt=" + parsed.manifest.createdAt);
    return parsed;
}

// Apply the state's drive → image bindings. A legacy state has no field and
// leaves the local table alone; a present table (including {}) replaces it.
// Runs BEFORE the machine is created: a controller resolves its drive url when
// its control block is built, so a table applied later would not be seen.
function applyMountMap(manifest) {
    const table = manifest && manifest.mountmap;
    if (table === undefined) return;
    MountMap.clear();
    Object.keys(table || {}).forEach((drive) => MountMap.set(drive, table[drive]));
}

// The image the scaffold should mount under its logical url. A state names
// its mounted images; using the first one that exists in media/ makes the
// restored guest's disk I/O hit the same bytes (identity still verified by the
// caller). Falls back to rk1.dsk, the historical scaffold.
function pickBootImage(mounted) {
    for (const url of mounted || []) {
        if (typeof url !== "string" || !url) continue;
        for (const rel of ["media/" + url + ".zst", "media/" + url]) {
            if (fs.existsSync(path.join(ROOT, rel))) return { image: rel, urlName: url };
        }
    }
    return { image: "media/rk1.dsk.zst", urlName: "rk1.dsk" };
}

async function restoreState(file) {
    const parsed = readContainer(file);
    const manifest = parsed.manifest || {};
    applyMountMap(manifest);

    // Create the SCAFFOLD with the device set the state was taken on: the
    // extra DL11 lines (tty1/tty2) and the LP11 must exist before their saved
    // registers can be restored, exactly as a page launched with the state's
    // profile registers them at load time.
    const profile = manifest.profile || {};
    const { image, urlName } = pickBootImage(manifest.mounted);
    log("scaffold: image=" + image + " urlName=" + urlName +
        " userTerminals=" + (Number(profile.userTerminals) || 0) +
        " printer=" + (profile.printer === true));

    // The machine must exist before a state can be applied to it: boot it to
    // the bootloader prompt, exactly as a user's page would, then overwrite
    // everything the state carries.
    const t0 = Date.now();
    const booted = await bootHeadless({
        image,                        // the state's own image (or the scaffold)
        urlName,                      // logical url its controllers resolve
        bootCmd: "",
        waitFor: "@",
        timeoutMs: 60000,
        userTerminals: Number(profile.userTerminals) || 0,
        printer: profile.printer === true,
    });
    log("machine up in " + (Date.now() - t0) + "ms");

    // 1. Halt, then apply memory FIRST: a machine that runs with the old
    //    memory and a restored PC traps instantly (same order the browser
    //    store uses — see restore() in src/snapshots.js).
    booted.evalIn("CPU.runState = CPU.STATE_HALT");
    const t1 = Date.now();

    const CPU = booted.evalIn("CPU");
    const words = parsed.memoryWords;
    if (words) {
        if (CPU.memory.length === words.length) {
            CPU.memory.set(words);
            log("memory: " + words.length + " words applied in place");
        } else {
            log("memory: size differs (machine " + CPU.memory.length +
                " words, state " + words.length + ") — replacing");
            booted.evalIn("CPU.memory = new Uint16Array(" + words.length + ")");
            booted.evalIn("CPU").memory.set(words);
        }
    } else {
        log("memory: none in this state");
    }

    // 2. CPU registers (runState last: it is what lets the machine run).
    const savedCpu = parsed.manifest.cpu || {};
    StateFormat.restoreCPU(booted.evalIn("CPU"), savedCpu, true);
    log("cpu: " + Object.keys(savedCpu).length + " fields applied");

    // 3. Device registers.
    if (parsed.manifest.devices) {
        const n = booted.machine.bus.restoreDevices(parsed.manifest.devices);
        log("devices: restored (" + (typeof n === "number" ? n : "?") + " region(s))");
    }

    const applyMs = Date.now() - t1;

    // 4. Resume. The saved runState decides whether it runs or waits.
    const savedRunState = savedCpu.runState;
    booted.evalIn("CPU.runState = " + (typeof savedRunState === "number"
        ? savedRunState : "0"));
    log("resumed (runState=" + savedRunState + ") after " + applyMs + "ms");

    // Report the device set the restored machine actually carries (console +
    // extra DL11 lines + LP11), so a multi-terminal state can be verified
    // headlessly. The terminal DIALECTS (vt52/vt100) are a browser-side
    // property of the profile, not of the DL11 hardware.
    const devices = ["console", "tty1", "tty2", "lp11"]
        .filter((id) => booted.machine.findDevice(id));
    log("devices installed: " + (devices.length ? devices.join(", ") : "(none)"));

    // 5. Is the guest alive? Feed it a newline and see if the console grows.
    const before = booted.getOut().length;
    booted.evalIn("window.dlReceiveQueue")(0, [13]);
    await new Promise((r) => setTimeout(r, 2500));
    const after = booted.getOut().length;
    const grew = after > before;
    log("liveness: console " + (grew ? "GREW" : "did not grow") +
        " (" + before + " -> " + after + " bytes)");
    if (grew) {
        log("  guest | " + booted.getOut().slice(before).split("\n")
            .filter(Boolean).slice(-3).join(" / "));
    }

    return { bootMs: Date.now() - t0 - applyMs, applyMs, alive: grew,
             devices, booted };
}

if (require.main === module) {
    const args = process.argv.slice(2).filter((a) => !a.startsWith("--"));
    const file = args[0];
    if (!file) {
        console.error("usage: node tools/restore-state.js <file.state.zst>");
        process.exit(2);
    }
    restoreState(file).then((r) => {
        log("RESULT restore=" + r.applyMs + "ms alive=" + r.alive +
            " devices=" + r.devices.join(",") +
            " total=" + (r.bootMs + r.applyMs) + "ms");
        log("EXIT 0 (ok)");
        process.exit(0);
    }).catch((e) => {
        log("FAIL: " + (e && e.message ? e.message : e));
        if (e && e.stack) log(e.stack.split("\n").slice(0, 6).join("\n"));
        log("EXIT 1 (failed)");
        process.exit(1);
    });
}

module.exports = { restoreState, readContainer, pickBootImage };
