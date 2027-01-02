#!/usr/bin/env node
/**
 * Unmount → REBOOT regression test (puppeteer + real Chromium).
 *
 * Reported symptom: boot RT-11 from RK1, unmount RK1 on the Storage page, then
 * REBOOT — every boot variant ended in "HALT at 2 PSW: 4", and the manual
 * BOOT RK1 typed at the '@' prompt did the same. The medium was still on the
 * server the whole time.
 *
 * Root cause: the lazy disk provider (src/browser-machine.js) latched its
 * "network attempt done" flag on the FIRST attempt — including successful ones
 * — so once Unmount dropped the bytes from DataLoader the provider served an
 * all-zero block forever. The boot ROM never checks the controller error bits
 * (macro-asm/boot.mac: bootrk does `clr pc`), so the CPU executed zeros and
 * halted.
 *
 * This suite pins the behaviour an operator expects:
 *
 *   1. Unmount does not destroy the medium: the next boot of a bundled image
 *      streams it again (through the image registry, mounted as "published").
 *   2. Both boot variants recover: the 'last medium' preset and a manual
 *      "BOOT RK1" at the interactive '@' prompt.
 *   3. Unmount releases the drive: the medium leaves the machine and the drive
 *      falls back to its bundled convention image on the next boot, while the
 *      imported image's stored copy survives Unmount (it is back after a reload).
 *
 * Run with:  node tests/e2e-unmount-reboot.js
 * (needs puppeteer; starts the dev server itself if :1170 is not serving)
 */
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const puppeteer = require("puppeteer");

const h = require("./e2e-teletype-harness.js");

// The reboot dialog must appear (we choose the boot device there) and the
// rest must match the rk1tty scenario profile, or the wizard reloads the page.
const CFG = Object.assign({}, h.CFG, { confirmReboot: true });

// The imported image lives only in IndexedDB. It must NOT be named after a
// bundled medium (media/rk3.dsk.zst exists), otherwise the broken provider
// would be masked by a successful re-stream from the server.
const LOCAL_IMAGE = "myrt.dsk";
const LOCAL_DRIVE = "rk4";

// A shipped image now arrives through the version registry ("published");
// the legacy fetch path keeps "network". Either label means the bytes came
// from the server, not from a local import.
const SERVER_SOURCES = ["published", "network"];
function fromServer(state, url) {
    return SERVER_SOURCES.some((source) =>
        state.sources.indexOf(url + ":" + source) !== -1);
}

const sleep = h.sleep;

// --- page ------------------------------------------------------------------

async function openTestPage(browser) {
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 800 });

    await page.evaluateOnNewDocument((seed) => {
        try {
            // Seed ONCE per browser profile: a reload has to keep what the
            // reboot dialog persisted (bootDevice) and what the ROM
            // remembered (yapdp.lastboot) — the test asserts on both.
            if (!localStorage.getItem("yapdp.config.v1")) {
                localStorage.setItem("yapdp.config.v1", JSON.stringify(seed));
            }
            localStorage.setItem("yapdp.onboarding.v1", "done");
        } catch (err) { /* ignore storage errors */ }
    }, CFG);

    await page.goto(`${h.BASE}/pdp11.html?bridge=1&cfg=teletype`,
        { waitUntil: "load", timeout: 90000 });
    await page.waitForFunction(() => typeof window.switchPage === "function",
        { timeout: 30000 });
    await h.installHooks(page);
    return page;
}

// --- reading / driving the machine -----------------------------------------

function machineState(page) {
    return page.evaluate(() => ({
        pc: (typeof CPU !== "undefined") ? CPU.registerVal[7].toString(8) : "?",
        runState: (typeof CPU !== "undefined") ? CPU.runState : "?",
        mounted: (typeof DataLoader !== "undefined") ? DataLoader.list() : [],
        sources: (typeof DataLoader !== "undefined")
            ? DataLoader.list().map((u) => u + ":" + DataLoader.sourceOf(u)) : [],
        // #mounted-select is the Image Library now: every stored image plus
        // whatever the machine holds. DataLoader.list() above is only the
        // mounted set — the pair tells an import from a mount.
        libraryOptions: (function () {
            const sel = document.getElementById("mounted-select");
            return sel ? Array.from(sel.options).map((o) => o.value) : [];
        })(),
        mountMap: (typeof MountMap !== "undefined") ? MountMap.list() : {},
        imageErrorShown: (function () {
            const el = document.getElementById("imgerror-overlay");
            return !!(el && el.classList.contains("visible"));
        })(),
        deleteEnabled: (function () {
            const btn = document.getElementById("mounted-delete");
            return !!(btn && !btn.disabled);
        })(),
        deleteDialogShown: (function () {
            const el = document.getElementById("imagedelete-overlay");
            return !!(el && el.classList.contains("visible"));
        })(),
    }));
}

// Select an entry of the Mounted images list (fires the change handler the
// Unmount / Delete / Bind controls depend on).
async function selectMounted(page, url) {
    return page.evaluate((u) => {
        const sel = document.getElementById("mounted-select");
        if (!sel) return "no mounted select";
        if (!Array.from(sel.options).some((o) => o.value === u)) return "not listed: " + u;
        sel.value = u;
        sel.dispatchEvent(new Event("change", { bubbles: true }));
        return "ok";
    }, url);
}

function outputMark(page) {
    return page.evaluate(() => (window.__osShotOutput || "").length);
}

function outputSince(page, mark) {
    return page.evaluate((m) => (window.__osShotOutput || "").slice(m), mark);
}

async function waitForOutput(page, mark, needle, timeout) {
    return h.waitFor(async () => (await outputSince(page, mark)).indexOf(needle) !== -1,
        timeout);
}

// The REBOOT button opens the machine dialog; the boot-device select there is
// the operator's choice ("none" / "interactive@" / "last").
async function reboot(page, bootDevice) {
    await page.evaluate(() => {
        const btn = document.getElementById("reboot-btn");
        if (btn) btn.click();
    });
    await sleep(500);
    const clicked = await page.evaluate((v) => {
        const sel = document.getElementById("machine-action-bootDevice");
        const primary = document.getElementById("machine-action-primary");
        if (!sel || !primary) return false;
        sel.value = v;
        sel.dispatchEvent(new Event("change", { bubbles: true }));
        primary.click();
        return true;
    }, bootDevice);
    if (!clicked) throw new Error("reboot dialog did not open");
await sleep(1000);
}

// Mount the image in the first Drive Assignment row: pick it, pick the device,
// press Mount (the refactored row layout, not the old Bind button).
async function bindDrive(page, url, drive) {
return page.evaluate((u, d) => {
    const imageSel = document.getElementById("assign-image-1");
    const driveSel = document.getElementById("assign-device-1");
    const toggle = document.getElementById("assign-toggle-1");
    if (!imageSel || !driveSel || !toggle) return "assign controls missing";
    imageSel.value = u;
    imageSel.dispatchEvent(new Event("change", { bubbles: true }));
    driveSel.value = d;
    driveSel.dispatchEvent(new Event("change", { bubbles: true }));
    if (toggle.disabled) return "mount disabled";
    toggle.click();
    return "ok";
}, url, drive);
}

// Detach the first row: pick the image, set "— device —", press the toggle
// (with no drive it is the detach action).
async function detachDrive(page, url) {
return page.evaluate((u) => {
    const imageSel = document.getElementById("assign-image-1");
    const driveSel = document.getElementById("assign-device-1");
    const toggle = document.getElementById("assign-toggle-1");
    if (!imageSel || !driveSel || !toggle) return "assign controls missing";
    imageSel.value = u;
    imageSel.dispatchEvent(new Event("change", { bubbles: true }));
    driveSel.value = "";
    driveSel.dispatchEvent(new Event("change", { bubbles: true }));
    if (toggle.disabled) return "detach disabled";
    toggle.click();
    return "ok";
}, url);
}
async function unmount(page, url) {
    return page.evaluate((u) => {
        const sel = document.getElementById("mounted-select");
        if (!sel) return "no mounted select";
        if (!Array.from(sel.options).some((o) => o.value === u)) {
            return "not listed: " + u;
        }
        // The library no longer has a standalone Unmount button: releasing a
        // medium is done from the Drive Assignment row. Resolve the drive from
        // MountMap (a page global) and press the row's toggle while it offers
        // "Unmount" (bound) or "Eject" (loaded but unbound).
        let drive = "";
        try {
            const map = (window.MountMap &&
                typeof window.MountMap.list === "function")
                ? window.MountMap.list() : {};
            Object.keys(map).forEach((d) => {
                if (!drive && map[d] === u) drive = d;
            });
        } catch (e) { /* ignore */ }
        for (let n = 1; n <= 3; n++) {
            const image = document.getElementById("assign-image-" + n);
            const device = document.getElementById("assign-device-" + n);
            const toggle = document.getElementById("assign-toggle-" + n);
            if (!image || !device || !toggle) continue;
            image.value = u;
            image.dispatchEvent(new Event("change", { bubbles: true }));
            // Point the row at the bound drive, or at "— device —" when the
            // image is mounted but unbound (the row then offers Eject).
            device.value = drive;
            device.dispatchEvent(new Event("change", { bubbles: true }));
            const label = toggle.textContent;
            if ((label === "Unmount" || label === "Eject") && !toggle.disabled) {
                toggle.click();
                return "ok";
            }
        }
        return "no row offers Unmount";
    }, url);
}

async function gotoStorage(page) {
    await page.evaluate(() => window.switchPage("storage"));
    await sleep(800);
}

// Storage | Paper Tapes controls: the reader select, its state label and the
// Download/Delete tape buttons.
function tapeState(page) {
    return page.evaluate(() => {
        const sel = document.getElementById("ptr");
        const state = document.getElementById("ptr-state");
        const dl = document.getElementById("ptr-download");
        const del = document.getElementById("ptr-delete");
        return {
            options: sel ? Array.from(sel.options).map((o) => o.value) : [],
            value: sel ? sel.value : "",
            state: state ? state.textContent : "",
            downloadDisabled: dl ? dl.disabled : true,
            deleteDisabled: del ? del.disabled : true,
            deleteTitle: del ? del.title : ""
        };
    });
}

async function selectTapeOption(page, value) {
    return page.evaluate((v) => {
        const sel = document.getElementById("ptr");
        if (!sel) return "no ptr select";
        if (!Array.from(sel.options).some((o) => o.value === v)) {
            return "not listed: " + v;
        }
        sel.value = v;
        sel.dispatchEvent(new Event("change", { bubbles: true }));
        return "ok";
    }, value);
}

// --- the suite -------------------------------------------------------------

async function main() {
    const server = await h.ensureServer();
    const browser = await puppeteer.launch({
        args: ["--no-sandbox", "--disable-setuid-sandbox"]
    });
    const tmpFile = path.join(os.tmpdir(), LOCAL_IMAGE + ".zst");
    fs.copyFileSync(path.join(h.ROOT, "media", "rk1.dsk.zst"), tmpFile);
    const tmpTape = path.join(os.tmpdir(), "mytap.ptap");
    fs.writeFileSync(tmpTape, Buffer.alloc(64, 0x55));

    try {
        const page = await openTestPage(browser);

        // Observe the physical RK1 spindle's desired-state transitions during
        // a complete guest boot. A false transition after the first true is a
        // regression: the disk is still assigned and the guest is still using
        // it, so a cache miss must not sound like an eject.
        await page.evaluate(() => {
            const audio = window.yapdpAudio;
            if (!audio || typeof audio.setDriveMotor !== "function") {
                throw new Error("shared audio engine is unavailable");
            }
            window.__rk1MotorEvents = [];
            const setDriveMotor = audio.setDriveMotor;
            audio.setDriveMotor = function (drive, enabled) {
                if (String(drive).toLowerCase() === "rk1") {
                    window.__rk1MotorEvents.push({
                        enabled: !!enabled,
                        stack: enabled ? null : (new Error("RK1 motor stop").stack || "")
                    });
                }
                return setDriveMotor.apply(this, arguments);
            };
        });

        // ---- 1. boot RT-11 from the gallery --------------------------------
        await h.launchDevice(page, "rk1tty");
        const booted = await h.waitStable(page, 3000, 150000);
        const motor = await page.evaluate(() => window.__rk1MotorEvents.slice());
        const firstMotorStart = motor.findIndex((event) => event.enabled);
        const unexpectedStops = firstMotorStart === -1 ? [] :
            motor.slice(firstMotorStart + 1).filter((event) => !event.enabled);
        h.check("RK1 spindle never coasts down during uninterrupted RT-11 boot",
            firstMotorStart !== -1 && unexpectedStops.length === 0,
            JSON.stringify({ motor, unexpectedStops }));
        let st = await machineState(page);
        h.check("RT-11 boots from the gallery as rk1.dsk", booted &&
            (await h.outputContains(page, ".")) &&
            st.mounted.indexOf("rk1.dsk") !== -1,
            JSON.stringify(st));

        // A byte-cache refresh can replace the Uint8Array for the same URL.
        // That is not an eject or a new medium: the spindle must remain on.
        const refreshStart = await page.evaluate(() => window.__rk1MotorEvents.length);
        await page.evaluate(() => {
            const bytes = DataLoader.get("rk1.dsk");
            if (!bytes) throw new Error("RK1 bytes are not resident");
            DataLoader.mount("rk1.dsk", new Uint8Array(bytes),
                DataLoader.sourceOf("rk1.dsk"));
            window.__yapdpSyncDriveMotors();
        });
        const refreshEvents = await page.evaluate((start) =>
            window.__rk1MotorEvents.slice(start), refreshStart);
        h.check("refreshing bytes for the same assigned medium keeps the spindle running",
            refreshEvents.length > 0 && refreshEvents.every((event) => event.enabled),
            JSON.stringify(refreshEvents));

        // ---- 2. Unmount the medium ----------------------------------------
        await gotoStorage(page);
        h.check("Eject of the boot medium is offered",
            (await unmount(page, "rk1.dsk")) === "ok");
        await sleep(1200);
        st = await machineState(page);
        h.check("Unmount takes the medium out of the machine",
            st.mounted.length === 0 && st.libraryOptions.indexOf("rk1.dsk") === -1,
            JSON.stringify(st));

        // ---- 3. REBOOT with the "last medium" preset ----------------------
        let mark = await outputMark(page);
        await reboot(page, "last");
        h.check("REBOOT after Unmount streams the bundled medium again",
            await waitForOutput(page, mark, "RT-11SJ", 60000),
            "output: " + JSON.stringify((await outputSince(page, mark)).slice(-160)));
        st = await machineState(page);
        h.check("the re-streamed image is mounted again",
            st.mounted.indexOf("rk1.dsk") !== -1 &&
            fromServer(st, "rk1.dsk"),
            JSON.stringify(st));
        h.check("the CPU runs instead of halting at address 2",
            st.pc !== "2" && st.runState !== 3, JSON.stringify(st));
        await selectMounted(page, "rk1.dsk");
        h.check("a bundled medium cannot be deleted",
            (await machineState(page)).deleteEnabled === false,
            JSON.stringify(await machineState(page)));

        // ---- 4. REBOOT to '@' and BOOT RK1 by hand ------------------------
        await gotoStorage(page);
        await unmount(page, "rk1.dsk");
        await sleep(800);
        mark = await outputMark(page);
        await reboot(page, "interactive@");
        h.check("REBOOT after Unmount reaches the interactive loader",
            await waitForOutput(page, mark, "@", 30000),
            "output: " + JSON.stringify(await outputSince(page, mark)));
        await h.typeOnKeyboard(page, "BOOT RK1");
        h.check("manual BOOT RK1 after Unmount boots the guest again",
            await waitForOutput(page, mark, "RT-11SJ", 60000),
            "output: " + JSON.stringify((await outputSince(page, mark)).slice(-160)));

        // ---- 5. imported image: no server copy ----------------------------
        // A dropped image lives only in IndexedDB, so after Unmount it cannot
        // be re-streamed. The operator must be told (dialog), not left with a
        // halted CPU.
        await gotoStorage(page);
        const input = await page.$("#drop-file-input");
        if (!input) throw new Error("drop file input is missing on Storage");
        await input.uploadFile(tmpFile);
        // Import puts the image in the LIBRARY, not in a drive: the bytes enter
        // DataLoader only when a Drive Assignment row mounts it.
        h.check("a dropped image appears in the library without being mounted",            await h.waitFor(async () => {
                const s = await machineState(page);
                return s.libraryOptions.indexOf(LOCAL_IMAGE) !== -1 &&
                    s.mounted.indexOf(LOCAL_IMAGE) === -1;
            }, 30000),
            JSON.stringify(await machineState(page)));
        const bound = await bindDrive(page, LOCAL_IMAGE, LOCAL_DRIVE);
        await sleep(500);
        st = await machineState(page);
        h.check("the dropped image binds to a drive",
            bound === "ok" && st.mountMap[LOCAL_DRIVE] === LOCAL_IMAGE,
            bound + " " + JSON.stringify(st.mountMap));

        // Detach is only a binding change: the loaded bytes and library copy
        // remain. Eject is a separate operation that drops only machine bytes.
        h.check("Detach removes the binding without ejecting the loaded image",
            (await detachDrive(page, LOCAL_IMAGE)) === "ok");
        await sleep(500);
        st = await machineState(page);
        h.check("a detached image remains loaded and stored",
            st.mountMap[LOCAL_DRIVE] === undefined &&
                st.mounted.indexOf(LOCAL_IMAGE) !== -1 &&
                st.libraryOptions.indexOf(LOCAL_IMAGE) !== -1,
            JSON.stringify(st));
        h.check("Eject is offered for a loaded unbound image",
            (await unmount(page, LOCAL_IMAGE)) === "ok");
        await sleep(500);
        st = await machineState(page);
        h.check("Eject drops machine bytes but preserves the library copy",
            st.mounted.indexOf(LOCAL_IMAGE) === -1 &&
                st.libraryOptions.indexOf(LOCAL_IMAGE) !== -1 &&
                st.mountMap[LOCAL_DRIVE] === undefined,
            JSON.stringify(st));

        h.check("the dropped image can be mounted again after Eject",
            (await bindDrive(page, LOCAL_IMAGE, LOCAL_DRIVE)) === "ok");
        await sleep(500);
        st = await machineState(page);
        h.check("remount after Eject restores the binding and machine bytes",
            st.mountMap[LOCAL_DRIVE] === LOCAL_IMAGE &&
                st.mounted.indexOf(LOCAL_IMAGE) !== -1,
            JSON.stringify(st));
        h.check("the dropped image can be unmounted",
            (await unmount(page, LOCAL_IMAGE)) === "ok");
        await sleep(1000);

        mark = await outputMark(page);
        await reboot(page, "interactive@");
        await waitForOutput(page, mark, "@", 30000);
        await h.typeOnKeyboard(page, "BOOT " + LOCAL_DRIVE.toUpperCase());
        // Unmount released the drive, so rk4 falls back to its bundled
        // convention image. Booting RK4 mounts the registered rk4.dsk again:
        // the local image left the drive instead of being silently substituted.
        h.check("after Unmount the drive falls back to its bundled image",
            await h.waitFor(async () => {
                const s = await machineState(page);
                return s.mounted.indexOf("rk4.dsk") !== -1 &&
                    fromServer(s, "rk4.dsk") &&
                    s.mounted.indexOf(LOCAL_IMAGE) === -1;
            }, 30000),
            "state: " + JSON.stringify(await machineState(page)));

        // ---- 6. the stored copy survived Unmount --------------------------
        await page.reload({ waitUntil: "load", timeout: 90000 });
        await page.waitForFunction(() => typeof window.switchPage === "function",
            { timeout: 30000 });
        await h.installHooks(page);
        h.check("the imported image is still in the library after Unmount + reload",
            await h.waitFor(async () =>
                (await machineState(page)).libraryOptions.indexOf(LOCAL_IMAGE) !== -1, 30000),
            JSON.stringify(await machineState(page)));

        // ---- 6a. cold interactive boot with no manually mounted drive -----
        // The page reload above discarded DataLoader's bytes and the audio
        // context. Boot the convention image from the interactive ROM prompt;
        // the first disk access must start the spindle after the lazy fetch.
        const coldState = await machineState(page);
        h.check("cold reload has no manually mounted RK1 image",
            coldState.mounted.indexOf("rk1.dsk") === -1,
            JSON.stringify(coldState.mounted));
        await page.evaluate(() => {
            const audio = window.yapdpAudio;
            if (!audio || typeof audio.setDriveMotor !== "function") {
                throw new Error("shared audio engine is unavailable after reload");
            }
            window.__rk1ColdMotorEvents = [];
            const setDriveMotor = audio.setDriveMotor;
            audio.setDriveMotor = function (drive, enabled) {
                if (String(drive).toLowerCase() === "rk1") {
                    window.__rk1ColdMotorEvents.push(!!enabled);
                }
                return setDriveMotor.apply(this, arguments);
            };
        });
        mark = await outputMark(page);
        await reboot(page, "interactive@");
        const beforeDiskCommand = await page.evaluate(() => window.__rk1ColdMotorEvents.slice());
        h.check("interactive reboot alone does not start the spindle",
            beforeDiskCommand.indexOf(true) === -1, JSON.stringify(beforeDiskCommand));
        h.check("cold reload reaches the interactive loader",
            await waitForOutput(page, mark, "@", 30000),
            "output: " + JSON.stringify(await outputSince(page, mark)));
        await h.typeOnKeyboard(page, "BOOT RK1");
        h.check("cold interactive BOOT loads the convention disk",
            await waitForOutput(page, mark, "RT-11SJ", 60000),
            "output: " + JSON.stringify((await outputSince(page, mark)).slice(-160)));
        const coldMotor = await page.evaluate(() => window.__rk1ColdMotorEvents.slice());
        const coldFirstStart = coldMotor.indexOf(true);
        const coldUnexpectedStops = coldFirstStart < 0 ? [] :
            coldMotor.slice(coldFirstStart + 1).filter((enabled) => !enabled);
        h.check("cold interactive disk access starts the spindle",
            coldFirstStart !== -1, JSON.stringify(coldMotor));
        h.check("confirmed spindle stays on through interactive boot I/O",
            coldFirstStart !== -1 && coldUnexpectedStops.length === 0,
            JSON.stringify({ coldMotor, coldUnexpectedStops }));

        // ---- 7. Delete image — the explicit, confirmed erase ---------------
        // Unmount released the drive in step 5, so after the reload the image is
        // not assigned. Bind it again to prove an ASSIGNED image cannot be
        // deleted (the dialog would drop a live binding), then Unmount — which
        // also releases the drive — and erase it.
        await gotoStorage(page);
        h.check("the stored image can be selected",
            (await selectMounted(page, LOCAL_IMAGE)) === "ok");
        h.check("the stored image re-binds to a drive",
            (await bindDrive(page, LOCAL_IMAGE, LOCAL_DRIVE)) === "ok");
        await sleep(500);
        st = await machineState(page);
        h.check("Delete image is withheld while the image is assigned",
            st.deleteEnabled === false && st.mountMap[LOCAL_DRIVE] === LOCAL_IMAGE,
            JSON.stringify(st));
        h.check("Unmount releases the drive",
            (await unmount(page, LOCAL_IMAGE)) === "ok");
        await sleep(1000);
        if ((await machineState(page)).mountMap[LOCAL_DRIVE] !== undefined) {
            throw new Error("Unmount left the binding in place");
        }
        await selectMounted(page, LOCAL_IMAGE);
        st = await machineState(page);
        h.check("Delete image is offered once Unmount released the drive",
            st.deleteEnabled === true, JSON.stringify(st));
        await page.evaluate(() => document.getElementById("mounted-delete").click());
        h.check("Delete asks for confirmation",
            await h.waitFor(async () => (await machineState(page)).deleteDialogShown, 5000),
            JSON.stringify(await machineState(page)));

        // The confirmation is a delayed operator action. If the image is
        // assigned after the dialog opens, confirming must re-check the live
        // binding instead of deleting a medium that is now in a drive.
        h.check("the image can be assigned while confirmation is open",
            (await bindDrive(page, LOCAL_IMAGE, LOCAL_DRIVE)) === "ok");
        await sleep(500);
        // Confirm the already-open dialog after the binding has changed.
        await page.evaluate(() => document.getElementById("imagedelete-confirm").click());
        await sleep(100);
        st = await machineState(page);
        h.check("a stale delete confirmation cannot erase a newly assigned image",
            st.mountMap[LOCAL_DRIVE] === LOCAL_IMAGE &&
                st.libraryOptions.indexOf(LOCAL_IMAGE) !== -1 &&
                st.mounted.indexOf(LOCAL_IMAGE) !== -1 &&
                st.deleteDialogShown === false,
            JSON.stringify(st));

        h.check("the image can be detached after stale confirmation is refused",
            (await unmount(page, LOCAL_IMAGE)) === "ok");
        await sleep(500);
        await selectMounted(page, LOCAL_IMAGE);
        st = await machineState(page);
        h.check("Delete is offered again after the image is detached",
            st.deleteEnabled === true && st.mountMap[LOCAL_DRIVE] === undefined,
            JSON.stringify(st));
        await page.evaluate(() => document.getElementById("mounted-delete").click());
        h.check("a fresh Delete confirmation opens after detach",
            await h.waitFor(async () => (await machineState(page)).deleteDialogShown, 5000),
            JSON.stringify(await machineState(page)));
        // Hold a real provider write-back in flight across the destructive
        // boundary. Delete must pause the guest and wait for it before clearing
        // the overlay and retiring the provider.
        const pendingDeleteFlush = await page.evaluate((url) => {
            const disk = window.__coreMachine && window.__coreMachine.disk;
            const drive = disk && disk.drives[url];
            if (!drive) throw new Error("detached image provider is unavailable");
            const originalWriteBlock = drive.provider.writeBlock;
            if (typeof originalWriteBlock !== "function") {
                throw new Error("detached image provider has no writeBlock");
            }
            window.__releaseDeleteFlush = null;
            drive.provider.writeBlock = function (block, bytes) {
                return new Promise((resolve, reject) => {
                    window.__releaseDeleteFlush = async function () {
                        try { await originalWriteBlock(block, bytes); resolve(); }
                        catch (error) { reject(error); throw error; }
                    };
                });
            };
            drive.cache[0] = new Uint16Array(65536);
            drive.cache[0][0] = 0x5A5A;
            drive.dirty.add(0);
            drive.dirtyVersions.set(0, (drive.dirtyVersions.get(0) || 0) + 1);
            disk.flushDrive(url);
            return { hasDrive: disk.hasDrive(url), dirty: disk.dirtyBlockCount(url),
                pendingFlushes: disk.pendingFlushCount() };
        }, LOCAL_IMAGE);
        h.check("detached image has an in-flight dirty write before deletion",
            pendingDeleteFlush.hasDrive && pendingDeleteFlush.dirty === 1 &&
                pendingDeleteFlush.pendingFlushes === 1,
            JSON.stringify(pendingDeleteFlush));
        await page.evaluate(() => document.getElementById("imagedelete-confirm").click());
        h.check("Delete holds a host pause while the provider write is pending",
            await h.waitFor(async () => page.evaluate(() =>
                !!(window.EmulationControl && window.EmulationControl.isPaused())), 5000),
            "emulation pause was not acquired");
        await page.evaluate(async () => {
            if (typeof window.__releaseDeleteFlush !== "function") {
                throw new Error("pending provider write was not reached");
            }
            const release = window.__releaseDeleteFlush;
            window.__releaseDeleteFlush = null;
            await release();
        });
        h.check("the deleted image leaves the library",
            await h.waitFor(async () => {
                const s = await machineState(page);
                return s.libraryOptions.indexOf(LOCAL_IMAGE) === -1 &&
                    s.mounted.indexOf(LOCAL_IMAGE) === -1;
            }, 15000),
            JSON.stringify(await machineState(page)));

        // A delayed periodic flush after Delete must be harmless: the provider
        // record and its dirty cache must already have been retired.
        const deletedProvider = await page.evaluate(async (url) => {
            const machine = window.__coreMachine;
            const store = window.DiskStore;
            if (!machine || !machine.disk || !store) {
                throw new Error("core machine / DiskStore diagnostics are unavailable");
            }
            const disk = machine.disk;
            const existedBefore = disk.hasDrive(url);
            if (existedBefore) await disk.flushDrive(url);
            return {
                existedBefore,
                existsAfter: disk.hasDrive(url),
                dirtyAfterFlush: disk.dirtyBlockCount(url),
                overlayBlocks: store.changedBlockCount(url),
                dataLoaderHasBytes: DataLoader.has(url)
            };
        }, LOCAL_IMAGE);
        h.check("image deletion retires its DiskService provider record",
            !deletedProvider.existsAfter, JSON.stringify(deletedProvider));
        h.check("a late dirty flush cannot recreate the deleted image overlay",
            deletedProvider.overlayBlocks === 0 &&
                deletedProvider.dirtyAfterFlush === 0 &&
                deletedProvider.dataLoaderHasBytes === false,
            JSON.stringify(deletedProvider));
        h.check("the deleted image loses its drive binding",
            (await machineState(page)).mountMap[LOCAL_DRIVE] === undefined,
            JSON.stringify(await machineState(page)));

        await page.reload({ waitUntil: "load", timeout: 90000 });
        await page.waitForFunction(() => typeof window.switchPage === "function",
            { timeout: 30000 });
        await h.installHooks(page);
        await page.evaluate(() => (window.__yapdpImagesReady &&
            typeof window.__yapdpImagesReady.whenReady === "function")
            ? window.__yapdpImagesReady.whenReady(5000) : null);
        await sleep(1000);
        st = await machineState(page);
        h.check("a deleted image does not come back after a reload",
            st.libraryOptions.indexOf(LOCAL_IMAGE) === -1, JSON.stringify(st));

        // ---- 8. Paper-tape image: Download and Delete ----------------------
        await gotoStorage(page);
        let tape = await tapeState(page);
        h.check("Paper Tapes offers Download tape and Delete tape",
            tape.downloadDisabled === true && tape.deleteDisabled === true,
            JSON.stringify(tape));
        h.check("a shipped tape can be selected in the reader",
            (await selectTapeOption(page, "lander")) === "ok");
        h.check("loading the shipped tape puts it in the reader",
            await h.waitFor(async () => (await tapeState(page)).state !== "No tape", 10000),
            JSON.stringify(await tapeState(page)));
        tape = await tapeState(page);
        h.check("a shipped tape is downloadable but not deletable",
            tape.downloadDisabled === false && tape.deleteDisabled === true &&
                /ships with the emulator/.test(tape.deleteTitle),
            JSON.stringify(tape));

        await page.evaluate(() => {
            window.__capturedDownload = null;
            const proto = HTMLAnchorElement.prototype;
            if (!proto.__yapdpCapture) {
                const orig = proto.click;
                proto.click = function () {
                    if (this.download) window.__capturedDownload = this.download;
                    return orig.apply(this, arguments);
                };
                proto.__yapdpCapture = true;
            }
        });
        await page.evaluate(() => document.getElementById("ptr-download").click());
        h.check("Download tape saves the shipped image as lander.ptap",
            await h.waitFor(async () =>
                (await page.evaluate(() => window.__capturedDownload)) === "lander.ptap", 20000),
            "captured: " + await page.evaluate(() => window.__capturedDownload));

        const tinput = await page.$("#drop-file-input-ptap");
        if (!tinput) throw new Error("paper-tape input is missing on Storage");
        await tinput.uploadFile(tmpTape);
        h.check("a dropped tape appears in the reader list",
            await h.waitFor(async () =>
                (await tapeState(page)).options.indexOf("mytap.ptap") !== -1, 15000),
            JSON.stringify(await tapeState(page)));
        h.check("the imported tape can be selected and loaded",
            (await selectTapeOption(page, "mytap.ptap")) === "ok" &&
                await h.waitFor(async () => (await tapeState(page)).state !== "No tape", 10000),
            JSON.stringify(await tapeState(page)));
        tape = await tapeState(page);
        h.check("an imported tape is deletable", tape.deleteDisabled === false,
            JSON.stringify(tape));
        await page.evaluate(() => document.getElementById("ptr-delete").click());
        h.check("Delete tape asks for confirmation",
            await h.waitFor(async () => (await machineState(page)).deleteDialogShown, 5000),
            JSON.stringify(await machineState(page)));
        await page.evaluate(() => document.getElementById("imagedelete-confirm").click());
        h.check("deleting the loaded tape unloads the reader and drops the option",
            await h.waitFor(async () => {
                const t = await tapeState(page);
                return t.options.indexOf("mytap.ptap") === -1 &&
                    t.value === "" && t.state === "No tape";
            }, 15000),
            JSON.stringify(await tapeState(page)));

        await page.reload({ waitUntil: "load", timeout: 90000 });
        await page.waitForFunction(() => typeof window.switchPage === "function",
            { timeout: 30000 });
        await h.installHooks(page);
        await gotoStorage(page);        tape = await tapeState(page);
        h.check("a deleted tape does not come back after a reload",
            tape.options.indexOf("mytap.ptap") === -1, JSON.stringify(tape));
    } finally {
        await browser.close();
        if (server) server.kill();
        try { fs.unlinkSync(tmpFile); } catch (err) { /* ignore */ }
        try { fs.unlinkSync(tmpTape); } catch (err) { /* ignore */ }
    }

    const failures = h.failureCount();
    console.log(failures === 0
        ? "unmount-reboot: all checks passed"
        : `unmount-reboot: ${failures} check(s) failed`);
    process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
    console.error("unmount-reboot: FAILED —", err && err.message);
    process.exit(1);
});