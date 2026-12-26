#!/usr/bin/env node
/**
 * Config module modular tests.
 *
 * Loads the real production module (src/config.js) in an isolated VM context
 * and exercises its DOM-free helpers: validate() normalization, load()/save()
 * round-trip, reset() and the in-memory snapshot used by the machine layer.
 *
 * The config covers the CONFIG page settings:
 *   consoleType (teletype/vt52/ie15/vt100), userTerminals (0-2), printer (bool),
 *   vt11 (bool, VT11 graphics display), printWidth (72/80, Model 33 ASR
 *   teletype), printerWidth (72/80/100/132, LP11),
 *   teletypeSpeed (authentic/fast),
 *   upperCaseOnly (bool, physical-keyboard upper-case normalisation),
 *   keyClick (3-slot array, per-terminal VT100 key click),
 *   vt52ReverseVideo (3-slot array, per-terminal DECscope reverse video),
 *   vt100Phosphor (3-slot array, per-terminal VT100 tube phosphor),
 *   crtEffects (bool, pure-CSS CRT flicker/roll simulation),
 *   hum (bool, ambient power-supply hum), mute (bool, global all-sounds
 *   mute), photoBackdrop (bool),
 *   confirmReboot (bool, reboot confirmation dialog),
 *   panelSticker (bool, Help Me! sticky note on the Panel page),
 *   powerOn (bool, machine powered on at startup), bootDevice (string, the
 *   emulated Boot ROM socket: none / interactive@ / last).
 *
 * Run with:  node tests/config.test.js
 *
 * Exit code 0 = all tests passed, non-zero = failure.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const SOURCE_PATH = path.join(__dirname, "..", "src", "config.js");

function loadModule() {
    const code = fs.readFileSync(SOURCE_PATH, "utf8");
    const sandbox = { console };
    vm.createContext(sandbox);
    vm.runInContext(code, sandbox);
    // `var Config = ...` at top level becomes a property of the sandbox.
    return sandbox.Config;
}

// Objects/arrays produced inside the VM context belong to a different realm,
// so deepStrictEqual on them fails on prototype identity. JSON round-trip
// gives plain main-realm values that compare reliably.
function plain(value) {
    return JSON.parse(JSON.stringify(value));
}

// Minimal localStorage-like mock backed by a Map.
function makeStorage(init) {
    const map = new Map(Object.entries(init || {}));
    return {
        getItem: (k) => (map.has(k) ? map.get(k) : null),
        setItem: (k, v) => map.set(k, String(v)),
        removeItem: (k) => map.delete(k),
    };
}

function run() {
    const C = loadModule();
    assert.ok(C, "module should expose Config");

    // ---- DEFAULTS ---------------------------------------------------
    {
        assert.deepStrictEqual(plain(C.DEFAULTS), {
            consoleType: "teletype",
            userTerminals: 0,
            // The VT100's tube, per terminal [console TT0, TTY1, TTY2]; the
            // VT52 is not offered a choice (see the dialect's powerOnState,
            // which pins p4).
            vt100Phosphor: ["p4", "p4", "p4"],
            // Per-terminal dialect of the user terminals, in sidebar-page order.
            userTerminalTypes: ["vt52", "vt52"],
            printer: false,
            vt11: false,
            printWidth: 72,
            printerWidth: 132,
            teletypeSpeed: "authentic",
            // Per-channel DL11 line speed: console, TT1, TT2, all 9600 by
            // default (what every bootable image expects).
            serialBaud: [9600, 9600, 9600],
            upperCaseOnly: false,
            forceUpperCaseOut: true,
            keyClick: [false, false, false],
            vt52ReverseVideo: [false, false, false],
            // Per-terminal 15IE-00-013 character set: false = the historical
            // SO/SI pair.
            ie15N2: [false, false, false],
            vt52TextMode: false,
            vt52Zoom: [false, false, false],
            crtEffects: true,
            hum: true,
            volume: 100,
            mute: false,
            photoBackdrop: true,
            confirmReboot: true,
            panelSticker: false,
            powerOn: false,
            bootDevice: "none",
        }, "defaults should match the documented values");
    }

    // ---- validate: normalization of every field --------------------
    {
        // Empty/invalid input falls back to defaults.
        assert.deepStrictEqual(plain(C.validate(null)), plain(C.DEFAULTS),
            "null -> defaults");
        assert.deepStrictEqual(plain(C.validate({})), plain(C.DEFAULTS),
            "{} -> defaults");

        // consoleType: teletype, vt52 (DECscope), ie15 (15IE-00-013) or vt100.
        assert.strictEqual(C.validate({ consoleType: "vt52" }).consoleType, "vt52");
        assert.strictEqual(C.validate({ consoleType: "ie15" }).consoleType, "ie15");
        assert.strictEqual(C.validate({ consoleType: "vt100" }).consoleType, "vt100");
        assert.strictEqual(C.validate({ consoleType: "garbage" }).consoleType, "teletype");
        // userTerminalTypes accepts the same three video dialects; anything
        // else per slot falls back to the DECscope.
        assert.deepStrictEqual(
            plain(C.validate({ userTerminalTypes: ["ie15", "garbage"] }).userTerminalTypes),
            ["ie15", "vt52"],
            "ie15 user terminal survives, garbage falls back to vt52");

        // userTerminals clamped to 0..2.
        assert.strictEqual(C.validate({ userTerminals: 2 }).userTerminals, 2);
        assert.strictEqual(C.validate({ userTerminals: 5 }).userTerminals, 0);
        assert.strictEqual(C.validate({ userTerminals: -1 }).userTerminals, 0);

        // Teletype printWidth restricted to the Model 33 ASR widths (72/80);
        // the wider 100/132 values are LP11-only and must fall back to 72.
        assert.strictEqual(C.validate({ printWidth: 72 }).printWidth, 72);
        assert.strictEqual(C.validate({ printWidth: 80 }).printWidth, 80);
        assert.strictEqual(C.validate({ printWidth: 100 }).printWidth, 72);
        assert.strictEqual(C.validate({ printWidth: 132 }).printWidth, 72);
        assert.strictEqual(C.validate({ printWidth: 55 }).printWidth, 72);
        // Printer width keeps the full LP11 list (72/80/100/132).
        assert.strictEqual(C.validate({ printerWidth: 80 }).printerWidth, 80);
        assert.strictEqual(C.validate({ printerWidth: 100 }).printerWidth, 100);
        assert.strictEqual(C.validate({ printerWidth: 132 }).printerWidth, 132);
        assert.strictEqual(C.validate({ printerWidth: 999 }).printerWidth, C.DEFAULTS.printerWidth);
        // Exported width lists.
        assert.deepStrictEqual(plain(C.PRINT_WIDTHS), [72, 80, 100, 132], "LP11 width list");
        assert.deepStrictEqual(plain(C.PRINT_WIDTHS_TTY), [72, 80], "teletype width list");

        // teletypeSpeed only authentic|fast; absent/garbage -> authentic.
        assert.strictEqual(C.validate({}).teletypeSpeed, "authentic");
        assert.strictEqual(C.validate({ teletypeSpeed: "fast" }).teletypeSpeed, "fast");
        assert.strictEqual(C.validate({ teletypeSpeed: "authentic" }).teletypeSpeed, "authentic");
        assert.strictEqual(C.validate({ teletypeSpeed: "garbage" }).teletypeSpeed, "authentic");
        assert.deepStrictEqual(plain(C.TELETYPE_SPEEDS), ["authentic", "fast"], "teletype speed list");

        // serialBaud: per-channel DL11 line speed, ordered
        // [console TT0, TT1, TT2]. Absent/garbage -> 9600 on every line.
        assert.deepStrictEqual(plain(C.validate({}).serialBaud), [9600, 9600, 9600],
            "serial speed default is 9600 everywhere");
        assert.deepStrictEqual(plain(C.validate({ serialBaud: [110, 9600, 300] }).serialBaud),
            [110, 9600, 300], "a per-channel array survives validation");
        // A scalar means "the same rate on every line" (old configs, tooling).
        assert.deepStrictEqual(plain(C.validate({ serialBaud: 110 }).serialBaud),
            [110, 110, 110], "scalar serialBaud fills every channel");
        // Every offered rate is accepted in every slot.
        const rates = plain(C.SERIAL_BAUDS);
        assert.deepStrictEqual(rates, [110, 150, 300, 600, 1200, 2400, 4800, 9600, 19200],
            "offered DL11 rate list");
        for (const baud of rates) {
            assert.deepStrictEqual(plain(C.validate({ serialBaud: [baud, baud, baud] }).serialBaud),
                [baud, baud, baud], `rate ${baud} accepted on every channel`);
        }
        // Garbage in a slot falls back to 9600 in THAT slot only.
        assert.deepStrictEqual(plain(C.validate({ serialBaud: [7777, "fast", 300] }).serialBaud),
            [9600, 9600, 300], "garbage slots keep the 9600 default");
        // A short array keeps the defaults in the missing slots.
        assert.deepStrictEqual(plain(C.validate({ serialBaud: [110] }).serialBaud),
            [110, 9600, 9600], "short array keeps defaults in the missing slots");

        // booleans coerced.
        assert.strictEqual(C.validate({ printer: 1 }).printer, true);
        assert.strictEqual(C.validate({ printer: 0 }).printer, false);
        // vt11 (VT11 graphics display) absent/garbage -> false.
        assert.strictEqual(C.validate({}).vt11, false);
        assert.strictEqual(C.validate({ vt11: 1 }).vt11, true);
        assert.strictEqual(C.validate({ vt11: "yes" }).vt11, true);
        assert.strictEqual(C.validate({ vt11: 0 }).vt11, false);
        // keyClick: per-terminal array [console, TT1, TT2]; a legacy scalar
        // broadcasts to all three slots.
        assert.deepStrictEqual(plain(C.validate({}).keyClick), [false, false, false]);
        assert.deepStrictEqual(plain(C.validate({ keyClick: 1 }).keyClick), [true, true, true]);
        assert.deepStrictEqual(plain(C.validate({ keyClick: 0 }).keyClick), [false, false, false]);
        assert.deepStrictEqual(plain(C.validate({ keyClick: [true, false, true] }).keyClick),
            [true, false, true], "a per-terminal key click array survives validation");
        assert.deepStrictEqual(plain(C.validate({ keyClick: [1, 0, "yes"] }).keyClick),
            [true, false, true], "slot values are coerced to booleans");
        // upperCaseOnly (physical keyboard upper-case normalisation) coerced.
        assert.strictEqual(C.validate({}).upperCaseOnly, false);
        assert.strictEqual(C.validate({ upperCaseOnly: 1 }).upperCaseOnly, true);
        assert.strictEqual(C.validate({ upperCaseOnly: 0 }).upperCaseOnly, false);
        // forceUpperCaseOut (printed glyph folded to upper case; the punch keeps
        // the raw code) is ON by default: absent -> true (authentic Model 33
        // ASR), and an explicit value is coerced to boolean.
        assert.strictEqual(C.validate({}).forceUpperCaseOut, true);
        assert.strictEqual(C.validate({ forceUpperCaseOut: 1 }).forceUpperCaseOut, true);
        assert.strictEqual(C.validate({ forceUpperCaseOut: 0 }).forceUpperCaseOut, false);
        assert.strictEqual(C.validate({ forceUpperCaseOut: "yes" }).forceUpperCaseOut, true);
        // vt52ReverseVideo: per-terminal array; a legacy scalar broadcasts.
        assert.deepStrictEqual(plain(C.validate({}).vt52ReverseVideo), [false, false, false]);
        assert.deepStrictEqual(plain(C.validate({ vt52ReverseVideo: 1 }).vt52ReverseVideo),
            [true, true, true]);
        assert.deepStrictEqual(plain(C.validate({ vt52ReverseVideo: 0 }).vt52ReverseVideo),
            [false, false, false]);
        assert.deepStrictEqual(plain(C.validate({ vt52ReverseVideo: [true, false, true] }).vt52ReverseVideo),
            [true, false, true], "a per-terminal reverse video array survives validation");
        // ie15N2: per-terminal array; a legacy scalar broadcasts.
        assert.deepStrictEqual(plain(C.validate({}).ie15N2), [false, false, false]);
        assert.deepStrictEqual(plain(C.validate({ ie15N2: 1 }).ie15N2), [true, true, true]);
        assert.deepStrictEqual(plain(C.validate({ ie15N2: 0 }).ie15N2), [false, false, false]);
        assert.deepStrictEqual(plain(C.validate({ ie15N2: [true, false, true] }).ie15N2),
            [true, false, true], "a per-terminal 15IE N2 array survives validation");

        // vt52TextMode: absent -> default (false, keeps the authentic canvas
        // CRT for old configs saved before the option existed), otherwise bool.
        assert.strictEqual(C.validate({}).vt52TextMode, false);
        assert.strictEqual(C.validate({ vt52TextMode: 1 }).vt52TextMode, true);
        assert.strictEqual(C.validate({ vt52TextMode: "yes" }).vt52TextMode, true);
        assert.strictEqual(C.validate({ vt52TextMode: 0 }).vt52TextMode, false);

        // crtEffects: absent -> default (true, keeps the CRT effects on for
        // old configs saved before the option existed), otherwise boolean.
        assert.strictEqual(C.validate({}).crtEffects, true);
        assert.strictEqual(C.validate({ crtEffects: 1 }).crtEffects, true);
        assert.strictEqual(C.validate({ crtEffects: 0 }).crtEffects, false);

        // hum: absent -> default (true, keeps the ambient hum on for old
        // configs), otherwise coerced to boolean.
        assert.strictEqual(C.validate({}).hum, true);
        assert.strictEqual(C.validate({ hum: 1 }).hum, true);
        assert.strictEqual(C.validate({ hum: 0 }).hum, false);

        // volume: absent -> 100% (old configs retain their former full level);
        // values are rounded to integer percentages and clamped to 0..100.
        assert.strictEqual(C.validate({}).volume, 100);
        assert.strictEqual(C.validate({ volume: 0 }).volume, 0);
        assert.strictEqual(C.validate({ volume: 47 }).volume, 47);
        assert.strictEqual(C.validate({ volume: 47.6 }).volume, 48);
        assert.strictEqual(C.validate({ volume: -5 }).volume, 0);
        assert.strictEqual(C.validate({ volume: 150 }).volume, 100);
        assert.strictEqual(C.validate({ volume: "invalid" }).volume, 100);

        // mute: absent -> false (keeps the sounds on for old configs),
        // otherwise coerced to boolean.
        assert.strictEqual(C.validate({}).mute, false);
        assert.strictEqual(C.validate({ mute: 1 }).mute, true);
        assert.strictEqual(C.validate({ mute: 0 }).mute, false);

        // photoBackdrop: absent -> true (keeps the photo for old configs),
        // otherwise coerced to boolean.
        assert.strictEqual(C.validate({}).photoBackdrop, true);
        assert.strictEqual(C.validate({ photoBackdrop: 1 }).photoBackdrop, true);
        assert.strictEqual(C.validate({ photoBackdrop: 0 }).photoBackdrop, false);

        // confirmReboot: absent -> true (keeps the confirmation on for old
        // configs), otherwise coerced to boolean.
        assert.strictEqual(C.validate({}).confirmReboot, true);
        assert.strictEqual(C.validate({ confirmReboot: 1 }).confirmReboot, true);
        assert.strictEqual(C.validate({ confirmReboot: 0 }).confirmReboot, false);

        // panelSticker: absent -> false (the sticker stays hidden on the very
        // first start), otherwise coerced to boolean.
        assert.strictEqual(C.validate({}).panelSticker, false);
        assert.strictEqual(C.validate({ panelSticker: 1 }).panelSticker, true);
        assert.strictEqual(C.validate({ panelSticker: 0 }).panelSticker, false);

        // powerOn: absent -> false (the machine powers up off), otherwise
        // coerced to boolean.
        assert.strictEqual(C.validate({}).powerOn, false);
        assert.strictEqual(C.validate({ powerOn: 1 }).powerOn, true);
        assert.strictEqual(C.validate({ powerOn: 0 }).powerOn, false);

        // bootDevice: exactly one of the three legal values; absent or garbage
        // -> "none". Exported list agrees with the accepted values.
        assert.strictEqual(C.validate({}).bootDevice, "none");
        assert.strictEqual(C.validate({ bootDevice: "none" }).bootDevice, "none");
        assert.strictEqual(C.validate({ bootDevice: "interactive@" }).bootDevice, "interactive@");
        assert.strictEqual(C.validate({ bootDevice: "last" }).bootDevice, "last");
        assert.strictEqual(C.validate({ bootDevice: "garbage" }).bootDevice, "none");
        assert.deepStrictEqual(plain(C.BOOT_DEVICES), ["none", "interactive@", "last"],
            "boot device list");

        // Legacy migration: a config saved before bootDevice carried the
        // boolean autoBoot — true meant "start the interactive bootstrap",
        // false "do nothing". Migrated one-for-one, with the same truthiness
        // the old option used.
        assert.strictEqual(C.validate({ autoBoot: true }).bootDevice, "interactive@");
        assert.strictEqual(C.validate({ autoBoot: false }).bootDevice, "none");
        assert.strictEqual(C.validate({ autoBoot: 1 }).bootDevice, "interactive@");
        assert.strictEqual(C.validate({ autoBoot: 0 }).bootDevice, "none");
        assert.strictEqual(C.validate({}).bootDevice, "none");
        // An explicit bootDevice wins over the legacy key.
        assert.strictEqual(C.validate({ autoBoot: true, bootDevice: "last" }).bootDevice, "last");
        // A legacy key is not emitted in the validated shape any more.
        assert.strictEqual(C.validate({ autoBoot: true }).autoBoot, undefined);

        // vt100Phosphor: the three tubes the project draws — p4 white (1978),
        // p1 green (the 1980s tube) and p3 amber (the LATER VT220-era tube),
        // per terminal [console TT0, TTY1, TTY2]. A legacy scalar broadcasts to
        // all three slots; anything else falls back to p4 in that slot.
        assert.deepStrictEqual(plain(C.VT100_PHOSPHORS), ["p4", "p1", "p3"],
            "offered phosphor list");
        assert.deepStrictEqual(plain(C.validate({}).vt100Phosphor), ["p4", "p4", "p4"]);
        assert.deepStrictEqual(plain(C.validate({ vt100Phosphor: "p1" }).vt100Phosphor),
            ["p1", "p1", "p1"], "legacy scalar broadcasts to all three slots");
        assert.deepStrictEqual(plain(C.validate({ vt100Phosphor: "p3" }).vt100Phosphor),
            ["p3", "p3", "p3"]);
        assert.deepStrictEqual(plain(C.validate({ vt100Phosphor: "amber" }).vt100Phosphor),
            ["p4", "p4", "p4"]);
        assert.deepStrictEqual(plain(C.validate({ vt100Phosphor: "P3" }).vt100Phosphor),
            ["p4", "p4", "p4"]);
        assert.deepStrictEqual(plain(C.validate({ vt100Phosphor: ["p1", "p3", "p4"] }).vt100Phosphor),
            ["p1", "p3", "p4"], "per-slot phosphors survive validation");
        assert.deepStrictEqual(plain(C.validate({ vt100Phosphor: ["amber", "p3", null] }).vt100Phosphor),
            ["p4", "p3", "p4"], "garbage falls back to p4 in that slot only");
        assert.deepStrictEqual(plain(C.validate({ vt100Phosphor: ["p1"] }).vt100Phosphor),
            ["p1", "p4", "p4"], "a short array keeps p4 in the missing slots");
    }

    // ---- load / save round-trip ------------------------------------
    {
        const s = makeStorage();
        const cfg = {
            consoleType: "vt52",
            userTerminals: 2,
            userTerminalTypes: ["vt100", "vt52"],
            printer: true,
            vt11: true,
            printWidth: 80,
            printerWidth: 80,
            teletypeSpeed: "fast",
            serialBaud: [110, 9600, 300],
            upperCaseOnly: true,
            forceUpperCaseOut: true,
            keyClick: [true, false, true],
            vt100Phosphor: ["p1", "p4", "p3"],
            vt52ReverseVideo: [true, false, true],
            ie15N2: [true, false, true],
            vt52TextMode: true,
            vt52Zoom: [true, false, true],
            crtEffects: false,
            hum: true,
            volume: 63,
            mute: true,
            photoBackdrop: false,
            confirmReboot: false,
            panelSticker: true,
            powerOn: true,
            bootDevice: "interactive@",
        };
        C.save(cfg, s);
        assert.deepStrictEqual(plain(C.load(s)), cfg,
            "load should restore a saved config");

        // The amber tube is a legal value too: it must survive the round-trip
        // instead of being normalised back to p4 by load().
        const s3 = makeStorage();
        C.save(Object.assign({}, cfg, { vt100Phosphor: ["p3", "p4", "p1"] }), s3);
        assert.deepStrictEqual(plain(C.load(s3).vt100Phosphor), ["p3", "p4", "p1"],
            "amber (p3) and per-slot choices must survive save/load");

        // Legacy scalar config (the pre-array yapdp.config.v1 shape): load()
        // migrates each scalar to a three-slot broadcast, so an existing saved
        // state keeps working unchanged.
        const legacy = makeStorage({
            "yapdp.config.v1": JSON.stringify({
                consoleType: "vt100",
                keyClick: true,
                vt100Phosphor: "p3",
                vt52ReverseVideo: true,
                ie15N2: true,
            })
        });
        const migrated = C.load(legacy);
        assert.deepStrictEqual(plain(migrated.vt100Phosphor), ["p3", "p3", "p3"],
            "legacy scalar phosphor broadcasts to all slots");
        assert.deepStrictEqual(plain(migrated.keyClick), [true, true, true],
            "legacy scalar keyClick broadcasts to all slots");
        assert.deepStrictEqual(plain(migrated.vt52ReverseVideo), [true, true, true],
            "legacy scalar reverse video broadcasts to all slots");
        assert.deepStrictEqual(plain(migrated.ie15N2), [true, true, true],
            "legacy scalar ie15N2 broadcasts to all slots");
        assert.strictEqual(migrated.volume, 100,
            "configs saved before volume existed retain full output level");

        // Empty storage -> defaults.
        assert.deepStrictEqual(plain(C.load(makeStorage())), plain(C.DEFAULTS),
            "empty storage -> defaults");

        // Corrupt JSON -> defaults (no throw).
        const corrupt = makeStorage({ "yapdp.config.v1": "{not json" });
        assert.deepStrictEqual(plain(C.load(corrupt)), plain(C.DEFAULTS),
            "corrupt storage -> defaults");
    }

    // ---- reset ------------------------------------------------------
    {
        const s = makeStorage();
        C.save({
            consoleType: "vt52",
            userTerminals: 1,
            printer: true,
            vt11: true,
            printWidth: 80,
            printerWidth: 100,
            teletypeSpeed: "fast",
            keyClick: true,
            vt52ReverseVideo: true,
            vt52TextMode: true,
            crtEffects: true,
            hum: false,
            volume: 25,
            mute: true,
            photoBackdrop: true,
        }, s);
        const resetCfg = C.reset(s);
        assert.deepStrictEqual(plain(resetCfg), plain(C.DEFAULTS),
            "reset returns defaults");
        assert.strictEqual(s.getItem("yapdp.config.v1"), null,
            "reset clears the stored key");
        assert.deepStrictEqual(plain(C.load(s)), plain(C.DEFAULTS),
            "after reset, load yields defaults");
    }

    // ---- in-memory snapshot (used by the machine at load time) -------
    {
        // In a fresh sandbox with no window/localStorage, get() must equal
        // DEFAULTS and the snapshot object must be stable across calls.
        const C2 = loadModule();
        assert.deepStrictEqual(plain(C2.get()), plain(C2.DEFAULTS),
            "snapshot defaults when storage unavailable");
        assert.strictEqual(C2.get(), C2.get(), "snapshot reference is stable");

        const next = C2.set({ consoleType: "vt52", keyClick: true });
        assert.strictEqual(next.consoleType, "vt52", "set returns merged config");
        assert.deepStrictEqual(plain(C2.get().keyClick), [true, true, true],
            "a legacy scalar set broadcasts to all slots");
        C2.set({ keyClick: [false, true, false] });
        assert.deepStrictEqual(plain(C2.get().keyClick), [false, true, false],
            "a per-slot array refreshes the snapshot");
    }

    console.log("\nAll Config tests passed.");
}

run();
