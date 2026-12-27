#!/usr/bin/env node
/**
 * OSBoot scenarios + QuickBoot pure-helpers modular tests.
 *
 * Loads the real production modules (src/osboot.js, src/quickboot.js) in an
 * isolated VM context and exercises their DOM-free logic: scenario lookup,
 * media-url resolution, mounted-image filtering, string-to-console-bytes
 * encoding, and the QuickBoot pure helpers (console page, step delay, step
 * bytes).
 *
 * Run with:  node tests/osboot.test.js
 *
 * Exit code 0 = all tests passed, non-zero = failure.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const OSBOOT_PATH = path.join(__dirname, "..", "src", "osboot.js");
const STEPENGINE_PATH = path.join(__dirname, "..", "src", "step-engine.js");
const QUICKBOOT_PATH = path.join(__dirname, "..", "src", "quickboot.js");

// Objects/arrays produced inside the VM context belong to a different realm,
// so JSON round-trip gives plain main-realm values that compare reliably.
function plain(value) {
    return JSON.parse(JSON.stringify(value));
}

function loadModules() {
    const sandbox = { console, window: {}, setTimeout: setTimeout };
    vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(OSBOOT_PATH, "utf8"), sandbox);
    vm.runInContext(fs.readFileSync(STEPENGINE_PATH, "utf8"), sandbox);
    vm.runInContext(fs.readFileSync(QUICKBOOT_PATH, "utf8"), sandbox);
    // `sandbox` is returned so a test can inject the desktop deployment's
    // globals (BundledFs) and check the branch they select.
    return { OSBoot: sandbox.OSBoot, QuickBoot: sandbox.QuickBoot, sandbox: sandbox };
}

function run() {
    const { OSBoot, QuickBoot, sandbox } = loadModules();
    assert.ok(OSBoot, "osboot should expose OSBoot");
    assert.ok(QuickBoot, "quickboot should expose QuickBoot");

    // ---- stringToBytes (ASCII -> console bytes, no terminator) -------
    {
        assert.deepStrictEqual(plain(OSBoot.stringToBytes("ab")), [97, 98]);
        assert.deepStrictEqual(plain(OSBoot.stringToBytes("")), []);
        assert.deepStrictEqual(plain(OSBoot.stringToBytes("boot rk0")),
            [98, 111, 111, 116, 32, 114, 107, 48]);
    }

    // ---- urlFor (tape vs disk) --------------------------------------
    {
        assert.strictEqual(OSBoot.urlFor("tm0"), "tm0.tap");
        assert.strictEqual(OSBoot.urlFor("rk0"), "rk0.dsk");
        assert.strictEqual(OSBoot.urlFor("rp1"), "rp1.dsk");
    }

    // ---- stateImageUrls (the image a restored state will read) -------
    // A state's manifest carries only its device key; the image is derived
    // from the scenario table. A paper-tape scenario reads <paperTape>.ptap
    // and must NEVER resolve to <device>.dsk: "basic.dsk" does not exist, and
    // asking for it logged two 404s on every ?state= restore (2026-11-02).
    {
        assert.deepStrictEqual(plain(QuickBoot.stateImageUrls({ device: "basic" })),
            ["DEC-11-AJPB-PB.ptap"]);
        assert.deepStrictEqual(plain(QuickBoot.stateImageUrls({ device: "lander" })),
            ["lander.ptap"]);
        assert.deepStrictEqual(plain(QuickBoot.stateImageUrls({ device: "rk1" })),
            ["rk1.dsk"]);
        assert.deepStrictEqual(plain(QuickBoot.stateImageUrls({ device: "rk1tty" })),
            ["rk1.dsk"], "a console variant reads its scenario url, not rk1tty.dsk");
        assert.deepStrictEqual(plain(QuickBoot.stateImageUrls({ device: null })), [],
            "a state without a device asks for nothing");
        assert.deepStrictEqual(plain(QuickBoot.stateImageUrls(null)), []);
        for (const dev of ["basic", "odt11", "ed11", "lander"]) {
            const urls = plain(QuickBoot.stateImageUrls({ device: dev }));
            assert.strictEqual(urls.length, 1);
            assert.ok(/\.ptap$/.test(urls[0]),
                dev + " must read its paper tape, got " + JSON.stringify(urls));
        }
    }

    // ---- defaultTabFor (which tab the wizard opens on) ----------------
    // A ready machine is the friendlier first screen, but only when the
    // state manifest really loaded AND has entries: an empty Scenario tab
    // must never be the welcome screen.
    {
        assert.strictEqual(QuickBoot.defaultTabFor(true, [{ file: "a.state.zst" }]),
            "scenario", "a loaded non-empty manifest opens on Scenario");
        assert.strictEqual(QuickBoot.defaultTabFor(true, []), "boot",
            "an empty manifest keeps Boot first");
        assert.strictEqual(QuickBoot.defaultTabFor(false, [{ file: "a.state.zst" }]),
            "boot", "a manifest that has not loaded yet keeps Boot first");
        assert.strictEqual(QuickBoot.defaultTabFor(false, null), "boot",
            "a missing manifest keeps Boot first");
    }

    // ---- Scenario previews: HTTP path in a browser, resource in desktop ---
    // The desktop build ships the previews as bundled resources next to the
    // states they describe (only the states a variant advertises have one, and
    // the embedded frontend is compiled once for both installers), so there the
    // relative path must be read through BundledFs: an <img src> at
    // "states/previews/..." has nothing to fetch in the packaged app. A browser
    // keeps the same relative URL it always used.
    {
        assert.strictEqual(QuickBoot.previewUrl("previews/x-small.png"),
            "states/previews/x-small.png");
        assert.strictEqual(QuickBoot.previewUrl("data:image/png;base64,AA=="),
            "data:image/png;base64,AA==");
        assert.strictEqual(QuickBoot.previewUrl(""), "");

        assert.strictEqual(QuickBoot.previewFromBundle("previews/x-small.png"), false,
            "a browser must fetch the relative preview path, not read a resource");
        assert.strictEqual(QuickBoot.previewFromBundle("data:image/png;base64,AA=="),
            false, "a data URI is self-contained and needs no resource read");

        sandbox.BundledFs = {
            isTauri: function () { return true; },
            readBytes: function () { return Promise.resolve(new Uint8Array([1])); }
        };
        assert.strictEqual(QuickBoot.previewFromBundle("previews/x-small.png"), true,
            "the desktop build must read the preview from the resource dir");
        assert.strictEqual(QuickBoot.previewFromBundle("data:image/png;base64,AA=="),
            false, "a data URI needs no resource read in the desktop build either");
        delete sandbox.BundledFs;
    }

    // ---- scenarioFor -------------------------------------------------
    {
        const rk0 = OSBoot.scenarioFor("rk0");
        assert.ok(rk0, "rk0 scenario should exist");
        assert.strictEqual(rk0.boot, "boot rk0");
        assert.strictEqual(rk0.label, "Unix V5");
        assert.strictEqual(rk0.autoLogin, true);
        assert.deepStrictEqual(plain(rk0.steps),
            [{ send: "unix" }, { send: "root", waitFor: "login:" }]);

        // Unix V5 with the 2dl kernel: a separate logical image on the stock
        // rk0 drive, with two extra DL11 lines and the LP11 printer. The image
        // installs its kernel as /unix, the same name the stock rk0.dsk uses.
        const v5ttys = OSBoot.scenarioFor("unix-v5-ttys");
        assert.ok(v5ttys, "unix-v5-ttys scenario should exist");
        assert.strictEqual(v5ttys.label, "Unix V5 (2 DL11 + LP11)");
        assert.strictEqual(v5ttys.boot, "boot rk0");
        assert.strictEqual(v5ttys.bootDev, "rk0");
        assert.strictEqual(v5ttys.url, "unix-v5-ttys.dsk");
        assert.deepStrictEqual(plain(v5ttys.steps),
            [{ send: "unix" }, { send: "root", waitFor: "login:" }]);
        assert.strictEqual(v5ttys.autoLogin, true);
        assert.strictEqual(v5ttys.hardware.console, "vt52");
        assert.strictEqual(v5ttys.hardware.printer, true);
        assert.strictEqual(v5ttys.hardware.vt11, false);
        assert.strictEqual(v5ttys.hardware.userTerminals, 2,
            "the kernel's 2dl config expects both extra DL11 lines");
        assert.deepStrictEqual(plain(v5ttys.hardware.userTerminalTypes),
            ["vt52", "vt100"]);
        assert.strictEqual(v5ttys.hardware.forceUpperCaseOut, null,
            "a VT52 CRT console prints both cases, so the fold is not applied");

        const rl0 = OSBoot.scenarioFor("rl0");
        assert.deepStrictEqual(plain(rl0.steps),
            [{ send: "rl(0,0)rlunix" }, { send: "", waitFor: "#" },
                { ctrlD: true }, { send: "root", waitFor: "login:", wait: 3000 }],
            "BSD 2.9: Ctrl-D waits for single-user '#'; root waits past getty's input flush");

        const rp1 = OSBoot.scenarioFor("rp1");
        assert.deepStrictEqual(plain(rp1.steps),
            [{ send: "", waitFor: "Press <CR> to boot, or any other key to abort:" },
                { send: "root", waitFor: "login:",
                    waitForAfter: "2.11 BSD UNIX (yapdp.local) (console)",
                    waitTimeoutMs: 150000 }],
            "BSD 2.11 should press Enter at the boot prompt and log in: the image " +
            "declares its own console type (/etc/ttys) and erase key (/.profile), " +
            "so the wizard must not type them");

        assert.strictEqual(OSBoot.scenarioFor("nope"), undefined,
            "unknown device should resolve to undefined");

        // Every scenario declares its hardware profile explicitly, with all
        // keys present (null = leave the user's current setting untouched).
        // The console type is ALWAYS explicit — a null console would let two
        // different consoles share one scenario key, which is exactly the
        // ambiguity the explicit "teletype"/"vt52" values remove.
        OSBoot.BOOT_SCENARIOS.forEach((s) => {
            assert.ok(s.hardware, s.device + " should declare a hardware profile");
            assert.ok("console" in s.hardware, s.device + " hardware.console");
            assert.ok("printer" in s.hardware, s.device + " hardware.printer");
            assert.ok("vt11" in s.hardware, s.device + " hardware.vt11");
            assert.ok("forceUpperCaseOut" in s.hardware,
                s.device + " hardware.forceUpperCaseOut");
            assert.ok(s.hardware.console === "teletype" ||
                      s.hardware.console === "vt52" ||
                      s.hardware.console === "ie15" ||
                      s.hardware.console === "vt100",
                s.device + " must declare an explicit console type, got " +
                JSON.stringify(s.hardware.console));
            // A teletype console forces the printed glyph upper case (a real
            // Model 33 ASR has no lower-case type); a VT52 prints both cases,
            // so the flag is left untouched there.
            assert.strictEqual(s.hardware.forceUpperCaseOut,
                s.hardware.console === "teletype" ? true : null,
                s.device + " force-upper must follow its console type");
        });
        assert.strictEqual(OSBoot.scenarioFor("rk0").hardware.console, "teletype",
            "Unix V5 should force a teletype console");
        assert.strictEqual(OSBoot.scenarioFor("rk1").hardware.printer, true,
            "RT-11 should enable the LP11 printer");
        const rk1v = OSBoot.scenarioFor("rk1vt52");
        assert.ok(rk1v, "rk1vt52 (VT52 console) scenario should exist");
        assert.strictEqual(rk1v.boot, "BOOT RK1", "variant should boot the same rk1 device (uppercase, RT-11 is upper-case only)");
        assert.strictEqual(rk1v.url, "rk1.dsk", "variant should reuse the rk1.dsk image");
        assert.strictEqual(rk1v.hardware.console, "vt52",
            "RT-11 VT52 variant should use a VT52 console");
        assert.strictEqual(rk1v.hardware.vt11, false);
        // BSD 2.11 is 1980-81, so it runs on a VT100 (1978). It is the ONE
        // guest that does not detect a teletype console (its loader prints lower
        // case), which is why it never ran on one — not a reason to give it a
        // VT52 now that the VT100 exists.
        assert.strictEqual(OSBoot.scenarioFor("rp1").hardware.console, "vt100",
            "BSD 2.11 should use a VT100 console");
        assert.strictEqual(OSBoot.scenarioFor("rp1").hardware.forceUpperCaseOut, null,
            "BSD 2.11 must not force upper-case output");
        // ULTRIX-11's stock /etc/ttys opens getty on two extra DL11s; without
        // those cards the kernel takes a Unibus timeout and panics. The profile
        // uses the Config field names, one entry per terminal.
        const rp0 = OSBoot.scenarioFor("rp0");
        assert.strictEqual(rp0.hardware.userTerminals, 2,
            "ULTRIX-11 needs both extra DL11 terminals for its getty lines");
        assert.deepStrictEqual(plain(rp0.hardware.userTerminalTypes),
            ["vt100", "vt100"],
            "the two extra terminals should be specified per terminal");
        assert.deepStrictEqual(plain(rp0.steps),
            [{ send: "", waitFor: "#" }, { wait: 1500 }, { ctrlD: true },
                { send: "root", waitFor: "login:" }],
            "ULTRIX-11 must wait for the single-user prompt before Ctrl-D");
        assert.strictEqual(OSBoot.scenarioFor("rk3").hardware.console, "teletype",
            "XXDP should declare a teletype console explicitly");
        assert.strictEqual(OSBoot.scenarioFor("rk3").hardware.printer, null,
            "XXDP should not force a printer");
        assert.strictEqual(OSBoot.scenarioFor("rk3").hardware.vt11, false,
            "non-Lunar-Lander scenarios should turn the VT11 off");
        assert.strictEqual(OSBoot.scenarioFor("rk3").hardware.forceUpperCaseOut, true,
            "XXDP on a teletype console should force upper-case output");
        assert.strictEqual(OSBoot.scenarioFor("rl0").hardware.forceUpperCaseOut, true,
            "BSD 2.9 on a teletype console should force upper-case output");

        // RAFOS+ (SJ): Soviet monitor/OS on the 15IE-00-013 console with the
        // KOI-7 N2 character set. It boots the free RK05 drive rk5 and mounts
        // rafos.dsk through an explicit url/bootDev pair; no typed steps.
        const rafos = OSBoot.scenarioFor("rafos");
        assert.ok(rafos, "rafos (RAFOS+) scenario should exist");
        assert.strictEqual(rafos.label, "RAFOS+");
        assert.strictEqual(rafos.bootDev, "rk5",
            "RAFOS should boot the free RK05 drive rk5");
        assert.strictEqual(rafos.url, "rafos.dsk",
            "RAFOS should mount rafos.dsk");
        assert.strictEqual(rafos.boot, "BOOT RK5");
        assert.deepStrictEqual(plain(rafos.steps), [],
            "RAFOS boots only to its own prompt");
        assert.strictEqual(rafos.autoLogin, false);
        assert.strictEqual(rafos.hardware.console, "ie15",
            "RAFOS needs the 15IE-00-013 Cyrillic console");
        assert.strictEqual(rafos.hardware.printer, false);
        assert.strictEqual(rafos.hardware.vt11, false);
        assert.strictEqual(rafos.hardware.forceUpperCaseOut, null,
            "a CRT console prints both cases");
        assert.deepStrictEqual(plain(rafos.hardware.ie15N2),
            [true, true, true],
            "RAFOS expects KOI-7 N2, not the SO/SI register pair");

        // Paper tapes: boot via "BOOT PR" (upper-case only, like the real ASR-33)
        // and select the tape in "#ptr".
        assert.strictEqual(OSBoot.scenarioFor("basic").boot, "BOOT PR");
        assert.strictEqual(OSBoot.scenarioFor("basic").paperTape, "DEC-11-AJPB-PB");
        assert.deepStrictEqual(plain(OSBoot.scenarioFor("basic").steps),
            [{ send: "", waitFor: "*O " }],
            "BASIC-11 should send Enter once it prints '*O '");
        assert.strictEqual(OSBoot.scenarioFor("lander").paperTape, "lander");
        assert.strictEqual(OSBoot.scenarioFor("lander").page, "vt11",
            "Lunar Lander should switch to the VT11 Display page");
        assert.strictEqual(OSBoot.scenarioFor("lander").hardware.vt11, true,
            "Lunar Lander should enable the VT11 display");
    }

    // ---- filterMounted (desktop builds) ------------------------------
    // Paper tapes stay available (they are not mounted in DataLoader); only
    // disk/tape images are filtered by what is mounted.
    {
        const mounted = OSBoot.filterMounted(["rk0.dsk", "rp1.dsk"]);
        assert.deepStrictEqual(plain(mounted.map((s) => s.device).sort()),
            ["basic", "ed11", "lander", "odt11", "rk0", "rp1"],
            "mounted images + all paper tapes should survive the filter");

        // All three RT-11 variants share the same rk1.dsk image (teletype,
        // VT100 and VT52 consoles).
        const rt = OSBoot.filterMounted(["rk1.dsk"]);
        assert.deepStrictEqual(plain(rt.map((s) => s.device).sort()),
            ["basic", "ed11", "lander", "odt11", "rk1", "rk1tty", "rk1vt52"],
            "RT-11 teletype, VT100 and VT52 variants should share rk1.dsk");
    }

    // ---- filterAvailable (build manifest + mounted, union) -----------
    // The wizard shows a scenario when its image is in the build manifest
    // (browser deployments) OR mounted in DataLoader (desktop bundle,
    // drag-and-drop imports). Union semantics: either source suffices.
    {
        // Manifest only: rk0 (Unix V5) and rp1 (BSD 2.11) shipped, others not.
        const manifestOnly = OSBoot.filterAvailable(["rk0.dsk", "rp1.dsk"], []);
        assert.deepStrictEqual(plain(manifestOnly.map((s) => s.device).sort()),
            ["basic", "ed11", "lander", "odt11", "rk0", "rp1"],
            "manifest images + all paper tapes should survive the filter");

        // Union: manifest ships rk0, a drag-and-drop import mounts rp1 —
        // both stay; an image in neither (rk2) is dropped.
        const union = OSBoot.filterAvailable(["rk0.dsk"], ["rp1.dsk"]);
        assert.deepStrictEqual(plain(union.map((s) => s.device).sort()),
            ["basic", "ed11", "lander", "odt11", "rk0", "rp1"],
            "manifest and mounted lists should union (either source suffices)");

        // Both lists empty: only paper tapes remain — the pure function's
        // contract; the "show everything when availability is unknown"
        // fallback lives in quickboot.js (currentScenarios), not here.
        const none = OSBoot.filterAvailable([], []);
        assert.deepStrictEqual(plain(none.map((s) => s.device).sort()),
            ["basic", "ed11", "lander", "odt11"],
            "empty manifest + empty mounted should keep only paper tapes");

        // A manifest with the shared rk1.dsk keeps all three RT-11 variants.
        const shared = OSBoot.filterAvailable(["rk1.dsk"], []);
        assert.deepStrictEqual(plain(shared.map((s) => s.device).sort()),
            ["basic", "ed11", "lander", "odt11", "rk1", "rk1tty", "rk1vt52"],
            "manifest should keep al three RT-11 variants for the shared rk1.dsk");

        // RAFOS ships as its own rafos.dsk image on the rk5 drive.
        const rafos = OSBoot.filterAvailable(["rafos.dsk"], []);
        assert.deepStrictEqual(plain(rafos.map((s) => s.device).sort()),
            ["basic", "ed11", "lander", "odt11", "rafos"],
            "rafos.dsk should expose only the RAFOS scenario");

        // The Unix V5 2dl image is a separate logical image on the rk0 drive.
        const v5ttys = OSBoot.filterAvailable(["unix-v5-ttys.dsk"], []);
        assert.deepStrictEqual(plain(v5ttys.map((s) => s.device).sort()),
            ["basic", "ed11", "lander", "odt11", "unix-v5-ttys"],
            "unix-v5-ttys.dsk should expose only the unix-v5-ttys scenario");

        // filterMounted stays a special case of filterAvailable.
        assert.deepStrictEqual(
            plain(OSBoot.filterMounted(["rk0.dsk"]).map((s) => s.device)),
            plain(OSBoot.filterAvailable(null, ["rk0.dsk"]).map((s) => s.device)),
            "filterMounted should behave exactly like filterAvailable(null, images)");
    }

    // ---- scenario integrity ------------------------------------------
    {
        OSBoot.BOOT_SCENARIOS.forEach((s) => {
            if (s.paperTape) {
                // Paper tapes all boot through the "BOOT PR" loader command.
                assert.strictEqual(s.boot, "BOOT PR",
                    s.device + " paper tape should boot via 'BOOT PR'");
            } else {
                const dev = s.bootDev || s.device;
                // DEC systems are upper-case-only (like the real ASR-33);
                // case-sensitive *nix guests (Unix V5, BSD 2.9/2.11,
                // ULTRIX-11) must keep their lowercase boot command.
                const want = (s.upperCase ? "BOOT " + dev.toUpperCase()
                                          : "boot " + dev);
                assert.strictEqual(s.boot, want,
                    s.device + " boot command should target " + dev +
                    (s.upperCase ? " in upper case" : " in lower case"));
                const media = s.url || OSBoot.urlFor(s.device);
                assert.ok(/\.(dsk|tap)$/.test(media),
                    media + " should be a media file name");
            }
        });
    }

    // ---- QuickBoot pure helpers -------------------------------------
    {
        assert.strictEqual(QuickBoot.consolePageFor({ consoleType: "vt52" }), "vt52-console");
        assert.strictEqual(QuickBoot.consolePageFor({ consoleType: "teletype" }), "teletype");
        assert.strictEqual(QuickBoot.consolePageFor(null), "teletype");
        assert.strictEqual(QuickBoot.consolePageFor(undefined), "teletype");

        assert.strictEqual(QuickBoot.stepDelayMs("authentic"), 1600);
        assert.strictEqual(QuickBoot.stepDelayMs("fast"), 800);
        assert.strictEqual(QuickBoot.stepDelayMs(undefined), 800);

        assert.deepStrictEqual(plain(QuickBoot.stepBytes({ send: "unix" })),
            [117, 110, 105, 120, 13], "text step should append Enter");
        assert.deepStrictEqual(plain(QuickBoot.stepBytes({ ctrlD: true })),
            [4], "ctrlD step should be ^D");
        assert.deepStrictEqual(plain(QuickBoot.stepBytes({})),
            [13], "empty step should just send Enter");

        // Prompt-waiting detection on the accumulated console output.
        assert.strictEqual(QuickBoot.bufferContains("login: ", "login:"), true,
            "console output containing the prompt should match");
        assert.strictEqual(QuickBoot.bufferContains("hello", "login:"), false,
            "console output without the prompt should not match");
        assert.strictEqual(QuickBoot.bufferContains("login:", ""), false,
            "an empty needle should never match");

        // Hardware profile merging / dirty detection / requirements text.
        const base = { consoleType: "vt52", printer: false, vt11: false, teletypeSpeed: "fast" };
        assert.deepStrictEqual(plain(QuickBoot.mergeHardware(base,
            { console: "teletype", printer: true, vt11: true })),
            { consoleType: "teletype", printer: true, vt11: true, teletypeSpeed: "fast" },
            "mergeHardware should override only non-null profile keys");
        assert.deepStrictEqual(plain(QuickBoot.mergeHardware(base,
            { console: null, printer: null, vt11: null })),
            base, "null profile keys should leave the config unchanged");

        // userTerminals/userTerminalTypes use the Config names verbatim: a
        // scenario that needs the extra DL11 cards declares the count and the
        // dialect of each terminal.
        const withTerminals = { consoleType: "vt52", userTerminals: 0,
            userTerminalTypes: ["vt52", "vt52"], printer: false, vt11: false };
        assert.deepStrictEqual(plain(QuickBoot.mergeHardware(withTerminals,
            { console: "vt100", userTerminals: 2,
              userTerminalTypes: ["vt100", "vt100"] })),
            { consoleType: "vt100", userTerminals: 2,
              userTerminalTypes: ["vt100", "vt100"], printer: false, vt11: false },
            "mergeHardware should carry the terminal count and dialects");
        assert.deepStrictEqual(plain(QuickBoot.mergeHardware(withTerminals,
            { userTerminals: null, userTerminalTypes: null })),
            withTerminals,
            "null terminal keys should leave the config unchanged");
        assert.strictEqual(
            QuickBoot.hardwareDirty(withTerminals, { userTerminals: 2 }), true,
            "a differing terminal count should be dirty");
        assert.strictEqual(
            QuickBoot.hardwareDirty(withTerminals,
                { userTerminals: 0, userTerminalTypes: ["vt52", "vt52"] }), false,
            "matching user terminals should not be dirty");
        assert.strictEqual(
            QuickBoot.hardwareDirty(withTerminals,
                { userTerminals: 2, userTerminalTypes: ["vt52", "vt52"] }), true,
            "a differing terminal dialect should be dirty");

        // ie15N2 is the per-terminal 15IE KOI-7 N2 flag (Config.ie15N2). It
        // mirrors the Config field name and is a LIVE option: merged into the
        // config, reported by liveProfile(), never dirty for the layout.
        const ie15 = { consoleType: "ie15", printer: false, vt11: false,
            ie15N2: [false, false, false] };
        assert.deepStrictEqual(plain(QuickBoot.mergeHardware(ie15,
            { console: "ie15", printer: false, vt11: false,
              forceUpperCaseOut: null, ie15N2: [true, true, true] })),
            { consoleType: "ie15", printer: false, vt11: false,
              ie15N2: [true, true, true] },
            "mergeHardware should carry the 15IE N2 triple");
        assert.strictEqual(QuickBoot.hardwareDirty(ie15,
            { console: "ie15", printer: false, vt11: false,
              ie15N2: [true, true, true] }), false,
            "a differing ie15N2 alone must not be dirty (live option)");
        assert.deepStrictEqual(plain(QuickBoot.liveProfile(ie15,
            { console: "ie15", printer: false, vt11: false,
              ie15N2: [true, true, true] })),
            { changed: true, ie15N2: [true, true, true] },
            "liveProfile should report the N2 change without a layout reload");
        assert.deepStrictEqual(plain(QuickBoot.liveProfile(ie15,
            { console: "ie15", ie15N2: [false, false, false] })),
            { changed: false, ie15N2: [false, false, false] },
            "matching N2 flags should report no change");

        // forceUpperCaseOut is a LIVE option: it is merged into the config but
        // must never mark the layout as dirty (a reload would be pointless —
        // the console printer reads the flag per printed character).
        assert.deepStrictEqual(plain(QuickBoot.mergeHardware(base,
            { console: "teletype", printer: true, vt11: true, forceUpperCaseOut: true })),
            { consoleType: "teletype", printer: true, vt11: true,
              forceUpperCaseOut: true, teletypeSpeed: "fast" },
            "mergeHardware should carry the force-upper flag");
        assert.deepStrictEqual(plain(QuickBoot.liveProfile(base,
            { console: "teletype", printer: true, vt11: true, forceUpperCaseOut: true })),
            { changed: true, forceUpperCaseOut: true },
            "liveProfile should report the flag change without a layout reload");
        assert.deepStrictEqual(plain(QuickBoot.liveProfile(
            { forceUpperCaseOut: true },
            { console: "vt52", forceUpperCaseOut: null })),
            { changed: false, forceUpperCaseOut: true },
            "a null profile flag must keep the user's value");

        assert.strictEqual(
            QuickBoot.hardwareDirty(base, { console: "teletype", printer: true, vt11: true }), true,
            "differing console/printer/vt11 should be dirty");
        assert.strictEqual(
            QuickBoot.hardwareDirty(base, { console: "vt52", printer: false, vt11: false }), false,
            "matching profile should not be dirty");
        assert.strictEqual(
            QuickBoot.hardwareDirty(base, { console: "vt52", printer: null, vt11: null }), false,
            "null keys should never count as dirty");
        assert.strictEqual(
            QuickBoot.hardwareDirty(base, { console: "vt52", printer: false, vt11: true }), true,
            "a differing vt11 alone should be dirty");
        assert.strictEqual(
            QuickBoot.hardwareDirty(
                { consoleType: "vt52", printer: true, vt11: false, forceUpperCaseOut: false },
                { console: "vt52", printer: true, vt11: false, forceUpperCaseOut: true }),
            false, "a differing force-upper flag alone must not be dirty");

        assert.strictEqual(QuickBoot.requirementText(
            { console: "teletype", printer: true, vt11: true }),
            "teletype console · LP11 printer · VT11 display");
        assert.strictEqual(QuickBoot.requirementText(
            { console: "vt52", printer: false, vt11: false }),
            "VT52 console · no printer",
            "a disabled VT11 should not add a badge");
        assert.strictEqual(QuickBoot.requirementText(
            { console: "ie15", printer: false, vt11: false,
              ie15N2: [true, true, true] }),
            "15IE-00-013 console (KOI-7 N2) · no printer",
            "the 15IE console should mention KOI-7 N2 when it is enabled");
        assert.strictEqual(QuickBoot.requirementText(
            { console: "ie15", printer: false, vt11: false,
              ie15N2: [false, false, false] }),
            "15IE-00-013 console · no printer",
            "without N2 the 15IE badge stays plain");
        // The description ALWAYS states the console type and the printer
        // state; null profile keys keep the user's current setting, and
        // without a config the fallback is a teletype console, no printer.
        assert.strictEqual(QuickBoot.requirementText(
            { console: null, printer: null, vt11: null }),
            "teletype console · no printer",
            "the description should always state the terminal and the printer");
        assert.strictEqual(QuickBoot.requirementText(
            { console: null, printer: null, vt11: null }, base),
            "VT52 console · no printer",
            "a null console should keep the user's VT52 console");
        assert.strictEqual(QuickBoot.requirementText(
            { console: null, printer: null, vt11: null },
            { consoleType: "teletype", printer: true }),
            "teletype console · LP11 printer",
            "a null printer should keep the user's enabled printer");
    }

    // ---- QuickBoot abortAutoload -------------------------------------
    // A failed image load (imgerror.js) calls window.__autoloadAbort(), which
    // must stop the typing chain: any already-scheduled step timer is
    // invalidated and nothing more is sent to the console. A capture setTimeout
    // is used so no real timers run.
    {
        const pendingTimers = [];
        const sent = [];
        const sandbox = {
            console,
            window: {
                dlReceiveQueue: (unit, bytes) => sent.push(bytes)
            },
            setTimeout: (fn, ms) => {
                pendingTimers.push({ fn, ms });
                return pendingTimers.length;
            },
            Date
        };
        vm.createContext(sandbox);
        vm.runInContext(fs.readFileSync(OSBOOT_PATH, "utf8"), sandbox);
        vm.runInContext(fs.readFileSync(STEPENGINE_PATH, "utf8"), sandbox);
        vm.runInContext(fs.readFileSync(QUICKBOOT_PATH, "utf8"), sandbox);

        // A real launch schedules the first step timer: rk0's first step is
        // the kernel name ("unix") — the boot command is no longer typed, the
        // ROM boots the disk from its preset cell.
        sandbox.QuickBoot.launch("rk0", true);
        assert.ok(pendingTimers.length >= 1,
            "launch should schedule the first step timer");

        // Simulate the image-load failure the way imgerror.js does.
        assert.strictEqual(typeof sandbox.window.__autoloadAbort, "function",
            "quickboot should publish window.__autoloadAbort for imgerror.js");
        sandbox.window.__autoloadAbort();

        // Drain every pending timer: after the abort none may send bytes.
        while (pendingTimers.length) pendingTimers.shift().fn();
        assert.deepStrictEqual(plain(sent), [],
            "abort should stop all pending step timers from sending bytes");
    }

    console.log("osboot tests passed");
}

run();
