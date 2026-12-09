#!/usr/bin/env node
/**
 * boot({device}) — the Storage page's Drive Assignments rows boot the device
 * they name (src/dragdrop.js bootAssignment → window.boot({device})).
 *
 * boot() gained ONE optional parameter. The contract pinned here:
 *
 *   1. boot({ device: "rk1" }) presets the Boot ROM's device cell, so the ROM
 *      boots that medium with no '@' prompt — the same path the 'last' preset
 *      uses, but pointed at the row's choice;
 *   2. the token is normalised like the ROM expects: trimmed, upper-cased, and
 *      a two-letter device gets unit 0 ("tm" → "TM0");
 *   3. anything that is not `^[A-Z]{2}[0-7]?$` is IGNORED — no preset cell, no
 *      change of behaviour;
 *   4. with no opts at all the cell is CLEARED and the ROM shows '@': the
 *      interactive loader is byte-for-byte what it always was (a stale preset
 *      must never survive a reboot into '@').
 *
 * Everything runs against the REAL CPU and core devices through the headless
 * harness (tools/headless-machine.js), like tests/boot-preset.test.js.
 *
 * Run with:  node tests/boot-device-param.test.js
 * Exit code 0 = passed, non-zero = failure.
 */
"use strict";

const assert = require("assert");
const { bootHeadless } = require("../tools/headless-machine.js");

// boot.mac: the device name lives at 0o1000 (two words, little-endian) and the
// unit at 0o1002. CPU.memory is word-addressed.
const DEVICE_CELL = 0o1000 >>> 1;
const UNIT_CELL = DEVICE_CELL + 1;

const word = (a, b) => a.charCodeAt(0) | (b.charCodeAt(0) << 8);
const RK = word("R", "K");
const RL = word("R", "L");
const TM = word("T", "M");

(async function run() {
    // ---- 1. An explicit device boots the medium with no '@' --------------
    let r = await bootHeadless({
        image: "media/rk1.dsk.zst",
        urlName: "rk1.dsk",
        preset: true,             // a preset PROM boots on its own
        waitFor: ".",
        timeoutMs: 120000,
        onSandbox: function (sb) {
            // The page replaces the harness's plain boot() call with the one a
            // Drive Assignment row makes. Keep the original reachable: later
            // probes call it directly with their own opts (the wrapper would
            // otherwise swallow them and always boot RK1).
            const original = sb.boot;
            sb.__bootOriginal = original;
            sb.boot = function () { return original({ device: "rk1" }); };
        }
    });

    assert.strictEqual(r.out.indexOf("@"), -1,
        "an explicit device must boot without the interactive '@' prompt\n" + r.out);
    assert.ok(r.out.indexOf("RT-11SJ") !== -1,
        "RT-11 must boot from the device named by boot({device})\n" + r.out);

    // The guest keeps running after a boot and may reuse low memory, so the
    // preset cell is read in the SAME expression that calls boot(): no CPU
    // tick can happen in between.
    const cellAfterBoot = (code) => Array.from(r.evalIn(
        "(function(){ " + code + " return [CPU.memory[" + DEVICE_CELL + "], " +
        "CPU.memory[" + UNIT_CELL + "]]; })()"));

    let cell = cellAfterBoot('__bootOriginal({ device: "rk1" });');
    assert.strictEqual(cell[0], RK, "the ROM preset cell holds the device name (RK)");
    assert.strictEqual(cell[1], "1".charCodeAt(0), "and its unit (1)");
    console.log("PASS 1: boot({device}) presets the ROM and boots that device");

    // ---- 2. Normalisation: trim, upper-case, default unit 0 ---------------
    cell = cellAfterBoot('__bootOriginal({ device: " rl2 " });');
    assert.strictEqual(cell[0], RL,
        "the device is trimmed and upper-cased (' rl2 ' → RL)");
    assert.strictEqual(cell[1], "2".charCodeAt(0), "and the unit digit is kept");

    cell = cellAfterBoot('__bootOriginal({ device: "tm" });');
    assert.strictEqual(cell[0], TM,
        "a two-letter device is accepted ('tm' → TM)");
    assert.strictEqual(cell[1], "0".charCodeAt(0),
        "and defaults to unit 0 (TM0), like the 'last' path");
    console.log("PASS 2: the device token is normalised (trim, upper case, unit 0)");

    // ---- 3. A malformed device is ignored --------------------------------
    cell = cellAfterBoot('__bootOriginal({ device: "nonsense" });');
    assert.strictEqual(cell[0], 0,
        "a token that is not ^[A-Z]{2}[0-7]?$ sets no preset");
    assert.strictEqual(cell[1], 0,
        "so the ROM has nothing to boot and falls through to '@'");

    cell = cellAfterBoot('__bootOriginal({ device: null });');
    assert.strictEqual(cell[0], 0, "a null device behaves like no device at all");

    // ---- 3b. boot() with NO opts clears the cell (backward compatible) ---
    cell = cellAfterBoot("__bootOriginal();");
    assert.strictEqual(cell[0], 0,
        "boot() with no opts must clear the preset cell, not inherit the last one");
    assert.strictEqual(cell[1], 0, "and the unit word");
    r.halt();
    console.log("PASS 3: an invalid device is ignored and boot() keeps its old contract");

    // ---- 4. boot() with no opts is the interactive loader ----------------
    r = await bootHeadless({
        image: "media/rk1.dsk.zst",
        urlName: "rk1.dsk",
        bootCmd: "BOOT RK1\r",    // typed at the prompt, as the operator does
        waitFor: ".",
        timeoutMs: 120000
    });
    assert.ok(r.out.indexOf("@") !== -1,
        "boot() with no opts must reach the interactive '@' prompt\n" + r.out);
    assert.ok(r.out.indexOf("RT-11SJ") !== -1,
        "and the typed BOOT command still boots the guest\n" + r.out);
    r.halt();
    console.log("PASS 4: boot() without opts is unchanged (interactive '@')");

    console.log("boot-device-param.test.js: all tests passed");
    process.exit(0); // the sandbox keeps interval timers alive — exit explicitly
})().catch(function (e) {
    console.error("boot-device-param.test.js: FAILED\n" + (e && e.message ? e.message : e));
    process.exit(1);
});
