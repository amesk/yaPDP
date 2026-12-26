/**
 * yaPDP — User configuration (CONFIG page).
 *
 * Single source of truth for the configurable system parameters:
 *   - consoleType:   terminal attached to the operator console (tty0),
 *                    'teletype' (Model 33 ASR), 'vt52' (DECscope), 'ie15'
 *                    (15IE-00-013: VT52 grammar with the KOI-7 N2 Cyrillic
 *                    character generator) or 'vt100' (the 1978 ANSI terminal;
 *                    supersets the VT52). A terminal TYPE, not a charset
 *                    flag: each of the three video terminals is its own
 *                    dialect, so a bench with a 15IE on it says so.
 *   - userTerminals: number of additional user terminals (0-2).
 *                    When a terminal is added, a matching sidebar page is shown.
 *   - userTerminalTypes: per-terminal dialect of the user terminals, in the
 *                    same order as the sidebar pages (TT1, TT2): 'vt52',
 *                    'ie15' or 'vt100'. Kept as an array like vt52Zoom, so
 *                    each terminal keeps its own type between runs.
 *   - printer:       whether an LP11 line printer is present (own page, an
 *                    animated G60 printer without a keyboard).
 *   - vt11:          whether a VT11 vector-graphics display is present (own
 *                    "Display" page, green-phosphor CRT). Off by default.
 *   - printWidth:    printable columns for the console teletype (72/80).
 *                    A Model 33 ASR is at most an 80-column machine; the wider
 *                    100/132 columns exist only on the LP11 line printer.
 *   - printerWidth:  printable columns for the LP11 printer page (72/80/100/132).
 *   - teletypeSpeed: console teletype echo speed, 'authentic' (real Model 33 ASR,
 *                    110 baud = 10 chars/sec) or 'fast' (accelerated dev pace,
 *                    ~33 chars/sec). Applied live, no reboot needed.
 *   - serialBaud:    per-channel DL11 line speed in baud, ordered
 *                    [console TT0, TT1, TT2]. A scalar in a stored config
 *                    means "the same rate on every line" and is normalised to
 *                    three entries. Applied live, no reboot needed.
 *   - upperCaseOnly: force the physical keyboard to send letters in upper case
 *                    (0x41-0x5A), matching the Upper-Case-Only Model 33 ASR.
 *                    Off by default so lower-case passes through (e.g. 2.11 BSD,
 *                    which needs lower-case file names). Applied live, no reboot.
 *   - forceUpperCaseOut: force the PRINTED glyph of the console teletype to
 *                    upper case: a real Model 33 ASR print mechanism has no
 *                    lower-case type, so a loader that writes lower case cannot
 *                    put those letters on the paper. The punched tape keeps the
 *                    raw code (an ASR punch copies the received byte), and
 *                    reading such a tape in LOCAL prints upper case while LINE
 *                    sends the raw lower case to the machine. On by default
 *                    (authentic). Ignored entirely on a VT52 console, which
 *                    does lower case. Applied live, no reboot.
 *   - vt100Phosphor: per-terminal VT100 tube phosphor, ordered
 *                    [console TT0, TTY1, TTY2]: 'p4' (white — the phosphor the
 *                    VT100 was introduced on in 1978), 'p1' (green — the tube
 *                    1980s terminals are known for) or 'p3' (amber — a later
 *                    tube: the VT220 era and the DEC terminals that followed,
 *                    a factory option from the VT300 series on; a VT100 was
 *                    never sold in amber). The VT52 is NOT offered a choice: it
 *                    was never sold in another phosphor, and its dialect pins
 *                    p4. A legacy scalar broadcasts to all three slots.
 *   - keyClick:      per-terminal audible key-click feedback for VT100
 *                    terminals, ordered [console TT0, TTY1, TTY2]. The
 *                    DECscope's keyboard was mechanical and had no such
 *                    setting. A legacy scalar broadcasts to all three slots.
 *   - vt52ReverseVideo: per-terminal historical reverse-video mode of the
 *                    DECscope (black text on white), ordered
 *                    [console TT0, TTY1, TTY2]. A legacy scalar broadcasts to
 *                    all three slots.
 *   - hum:           ambient PDP-11 power-supply hum + fan noise while the
 *                    machine is powered on. Synthesized on a dedicated Web
 *                    Audio context so it never clashes with the teletype/
 *                    printer or VT52 key-click sounds. Applied immediately.
 *   - volume:        global output level, stored as an integer percentage (0-100). Applied immediately.
 *   - mute:          global all-sounds mute. A round magic-wand-style button
 *                    on the Panel page toggles it like a checkbox; every
 *                    sound source (hum, VT52 key click, bell, teletype/LP11,
 *                    paper feed/tear) is gated on this flag at play time.
 *                    Applied immediately, no reboot needed.
 *   - photoBackdrop: whether the PDP-11 machine-room photo is shown behind
 *                    the pages. Applied immediately, no reboot needed.
 *   - crtEffects:    pure-CSS CRT simulation on VT52 terminals: brightness
 *                    flicker, scanline shimmer and a vertical-hold roll band.
 *                    Applied immediately, no reboot needed.
 *   - ie15N2:        per-terminal 15IE-00-013 character set, ordered
 *                    [console TT0, TTY1, TTY2]: false = the historical SO/SI
 *                    register pair, true = KOI-7 N2 (one register, no shift
 *                    codes, 0x60-0x7E in uppercase Cyrillic) as the Soviet
 *                    software expected. A legacy scalar broadcasts to all
 *                    three slots. Applied immediately.
 *   - vt52TextMode:  render VT52 terminals as a plain <textarea> instead of the
 *                    canvas CRT. Loses SGR attributes (bold/underline/blink/
 *                    reverse) but enables native text selection and Windows
 *                    Clipboard (Ctrl+C / Ctrl+V / right-click paste) for fast
 *                    source-code entry. Applied immediately, no reboot needed.
 *   - confirmReboot: whether the REBOOT button asks for confirmation before
 *                    restarting the machine (BEHAVIOUR tab of the CONFIG page).
 *   - panelSticker:  whether the operator's hand-written bootstrap sticky note
 *                    is shown on the Panel page (BEHAVIOUR tab of the CONFIG
 *                    page). Hidden by default; the Help Me! button toggles it
 *                    live and persists the choice here.
 *
 * Persistence uses localStorage under the key "yapdp.config.v1" (the same
 * pattern as Onboarding in onboarding.js). The pure helpers validate/load/
 * save/reset are DOM-free and unit-testable in Node.
 *
 * Must be loaded BEFORE the machine layer (which registers devices
 * conditionally on the config) and before pdp11-app.js (which builds the UI
 * from the config).
 */
"use strict";

var Config = (function () {
    var STORAGE_KEY = "yapdp.config.v1";

    var DEFAULTS = Object.freeze({
        consoleType: "teletype", // 'teletype' | 'vt52' | 'ie15' | 'vt100'
        userTerminals: 0,        // 0 | 1 | 2
        // Per-terminal dialect of the user terminals, in sidebar-page order
        // (TT1, TT2). An array like vt52Zoom, so each terminal remembers its own
        // type between runs; entries beyond userTerminals are simply unused.
        userTerminalTypes: ["vt52", "vt52"],
        // Per-channel emulated DL11 line speed, in baud, ordered
        // [console TT0, TT1, TT2]. A scalar in a stored config means "the same
        // rate on every line" and is normalised to three entries -- see
        // plans/dl11-serial-speed.md.
        serialBaud: [9600, 9600, 9600],
        printer: false,          // boolean
        vt11: false,             // boolean (VT11 graphics display)
        printWidth: 72,          // 72 | 80 (console teletype, Model 33 ASR)
        printerWidth: 132,       // 72 | 80 | 100 | 132 (LP11 printer page)
        teletypeSpeed: "authentic", // 'authentic' | 'fast' (console teletype echo)
        upperCaseOnly: false,    // boolean (physical keyboard upper-case only)
        // boolean (print PDP output upper case; the punch keeps the raw code)
        forceUpperCaseOut: true,
        // Per-terminal VT100 key click, ordered [console TT0, TTY1, TTY2].
        keyClick: [false, false, false],
        // Per-terminal VT100 tube phosphor, ordered [console TT0, TTY1, TTY2]:
        // 'p4' (white), 'p1' (green) or 'p3' (the later VT220-era amber). A
        // scalar in a stored config means "the same tube on every terminal" and
        // is normalised to three entries.
        vt100Phosphor: ["p4", "p4", "p4"],
        // Per-terminal VT52-family reverse video (black text on white),
        // ordered [console TT0, TTY1, TTY2].
        vt52ReverseVideo: [false, false, false],
        // Per-terminal 15IE character set (KOI-7 N2 — no SO/SI shift codes),
        // ordered [console TT0, TTY1, TTY2].
        ie15N2: [false, false, false],
        vt52TextMode: false,     // boolean (VT52 plain <textarea> instead of canvas)
        // Zoomed VT52 tube, PER TERMINAL: [console TT0, TTY1, TTY2]. In zoom mode
        // the cabinet is hidden and the tube grows to the largest 4:3 box the
        // window allows (clearing the corner controls). Kept as an array so the
        // console and each user terminal remember their own state between runs.
        vt52Zoom: [false, false, false],
        crtEffects: true,        // boolean (VT52 pure-CSS CRT flicker/roll simulation)
        hum: true,               // boolean (ambient power-supply hum + fan noise)
        volume: 100,             // integer percentage (global output level, 0-100)
        mute: false,             // boolean (global all-sounds mute)
        photoBackdrop: true,     // boolean (PDP-11 photo behind the pages)
        confirmReboot: true,     // boolean (ask before rebooting the machine)
        panelSticker: false,     // boolean (Help Me! sticker on the Panel page)
        powerOn: false,          // boolean (machine powered on at startup)
        // The emulated Boot ROM socket — what the machine does on its own
        // after power-on: 'none' (no board: the machine waits), 'interactive@'
        // (ODT/BOOT ROM: prints the @ prompt) or 'last' (a ROM that reloads
        // the medium the operator loaded last).
        bootDevice: "none"
    });

    // Normalize the per-terminal zoom flags into exactly three booleans.
    function normalizeVt52Zoom(value) {
        var out = [false, false, false];
        if (!Array.isArray(value)) return out;
        for (var i = 0; i < out.length; i++) out[i] = Boolean(value[i]);
        return out;
    }

    // Terminal dialects a terminal may be built as. 'vt52' is the historical
    // DECscope, 'ie15' the Soviet 15IE-00-013 (VT52 command set, KOI-7 N2
    // character generator — hence its own type, not a DECscope with a switch)
    // and 'vt100' the ANSI terminal (a superset of the VT52).
    var TERMINAL_TYPES = Object.freeze(["vt52", "ie15", "vt100"]);

    // The tubes the phosphor option offers — the only values the config keeps.
    // p4 white is the 1978 tube, p1 green the late-1970s/1980s one, p3 amber
    // the LATER tube (VT220 era and after; a DEC factory option from the VT300
    // series). Amber is deliberately offered on the VT100 anyway: the field is
    // a period palette, not a 1978 catalogue, and the CONFIG hint says so.
    var VT100_PHOSPHORS = Object.freeze(["p4", "p1", "p3"]);

    // The emulated Boot ROM socket. Three legal values, three distinct
    // behaviours after power-on (see DEFAULTS.bootDevice).
    var BOOT_DEVICES = Object.freeze(["none", "interactive@", "last"]);

    /**
     * Normalize the per-terminal dialect array into two legal entries.
     * Anything unrecognised falls back to the DECscope, so configs saved before
     * the VT100 existed keep building VT52 user terminals.
     */
    function normalizeUserTerminalTypes(value) {
        var out = ["vt52", "vt52"];
        if (!Array.isArray(value)) return out;
        for (var i = 0; i < out.length; i++) {
            out[i] = TERMINAL_TYPES.indexOf(value[i]) !== -1 ? value[i] : out[i];
        }
        return out;
    }

    // LP11 line-printer widths (a real LP11 is a 132-column machine).
    var PRINT_WIDTHS = Object.freeze([72, 80, 100, 132]);
    // Model 33 ASR console teletype widths — a teletype is at most 80 columns.
    var PRINT_WIDTHS_TTY = Object.freeze([72, 80]);
    // Console teletype echo speeds. 'authentic' is the real Model 33 ASR at 110 baud
    // (~100 ms/char, 10 chars/sec); 'fast' is the accelerated dev pace (~30 ms).
    var TELETYPE_SPEEDS = Object.freeze(["authentic", "fast"]);

    // DL11 line rates the emulator can pace honestly (10 bits per character).
    var SERIAL_BAUDS = Object.freeze([110, 150, 300, 600, 1200, 2400, 4800, 9600, 19200]);

    /**
     * Normalize the per-channel line-speed list into exactly three legal rates.
     * A scalar (a hand-written config, a pre-array state,
     * Config.set({serialBaud: 110})) means the same rate on every line; a
     * garbage or short array keeps the 9600 default in the affected slot, so a
     * bad entry never silently retunes a running guest to something the pacing
     * cannot honour.
     */
    function normalizeSerialBauds(value) {
        var out = [DEFAULTS.serialBaud[0], DEFAULTS.serialBaud[1], DEFAULTS.serialBaud[2]];
        if (!Array.isArray(value)) {
            var single = isOneOf(Number(value), SERIAL_BAUDS) ? Number(value) : null;
            if (single === null) return out;
            return [single, single, single];
        }
        for (var i = 0; i < out.length; i++) {
            out[i] = isOneOf(Number(value[i]), SERIAL_BAUDS) ? Number(value[i]) : out[i];
        }
        return out;
    }

    /**
     * Normalize the per-terminal phosphor list into exactly three legal tubes.
     * A legacy scalar (an old config, a hand-edited file) means "the same tube
     * on every terminal" and broadcasts to all three slots; garbage or an
     * absent key falls back to P4 white in the affected slot.
     */
    function normalizePhosphors(value) {
        var out = ["p4", "p4", "p4"];
        if (!Array.isArray(value)) {
            return isOneOf(value, VT100_PHOSPHORS) ? [value, value, value] : out;
        }
        for (var i = 0; i < out.length; i++) {
            out[i] = isOneOf(value[i], VT100_PHOSPHORS) ? value[i] : "p4";
        }
        return out;
    }

    /**
     * Normalize the per-terminal key-click flags into exactly three booleans.
     * A legacy scalar broadcasts to all three slots; an absent/garbage value
     * means off everywhere.
     */
    function normalizeKeyClicks(value) {
        if (!Array.isArray(value)) {
            var single = Boolean(value);
            return [single, single, single];
        }
        return [Boolean(value[0]), Boolean(value[1]), Boolean(value[2])];
    }

    // Mirror of normalizeKeyClicks for the DECscope reverse-video flags.
    function normalizeReverseVideoFlags(value) {
        return normalizeKeyClicks(value);
    }

    function getStorage() {
        try {
            return window.localStorage;
        } catch (err) {
            return null;
        }
    }

    function copy(obj) {
        return Object.assign({}, obj);
    }

    function isOneOf(value, allowed) {
        return allowed.indexOf(value) !== -1;
    }

    // User-facing volume is an integer percentage. Missing values preserve
    // the historical full-level output; malformed values fall back to 100.
    function normalizeVolume(value) {
        if (value === undefined || value === null || value === "") return DEFAULTS.volume;
        var n = Number(value);
        return isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : DEFAULTS.volume;
    }

    // Normalize a raw print width value; falls back to the given default.
    // `allowed` restricts the accepted values (defaults to the LP11 list);
    // the teletype passes PRINT_WIDTHS_TTY so 100/132 fall back.
    function normalizePrintWidth(value, fallback, allowed) {
        var n = Number(value);
        var list = allowed || PRINT_WIDTHS;
        return isOneOf(n, list) ? n : fallback;
    }

    /**
     * Pure sanitizer: merge raw values over DEFAULTS, clamping every field to
     * a legal value. Unknown/missing keys fall back to their defaults.
     */
    function validate(raw) {
        var o = (raw && typeof raw === "object") ? raw : {};
        return {
            // Any of the legal terminals; anything else is the teletype.
            consoleType: TERMINAL_TYPES.indexOf(o.consoleType) !== -1
                ? o.consoleType
                : DEFAULTS.consoleType,
            userTerminals: isOneOf(Number(o.userTerminals), [0, 1, 2])
                ? Number(o.userTerminals)
                : DEFAULTS.userTerminals,
            // Per-terminal dialect choices (TT1, TT2); garbage falls back to the
            // DECscope, so a config written before the VT100 existed still builds.
            userTerminalTypes: normalizeUserTerminalTypes(o.userTerminalTypes),
            printer: Boolean(o.printer),
            vt11: Boolean(o.vt11),
            printWidth: normalizePrintWidth(o.printWidth, DEFAULTS.printWidth, PRINT_WIDTHS_TTY),
            printerWidth: normalizePrintWidth(o.printerWidth, DEFAULTS.printerWidth),
            // Absent/garbage falls back to 'authentic' (the real Model 33 ASR speed).
            teletypeSpeed: o.teletypeSpeed === "fast" ? "fast" : DEFAULTS.teletypeSpeed,
            // Per-channel DL11 line speed. Absent/garbage falls back to 9600 on
            // every line — every guest image and every saved state written
            // before the option existed expects the 9600-baud line.
            serialBaud: normalizeSerialBauds(o.serialBaud),
            upperCaseOnly: Boolean(o.upperCaseOnly),
            // Absent key falls back to TRUE (authentic Model 33 ASR: the print
            // mechanism only has upper-case type), so configs saved before the
            // option existed print in upper case too.
            forceUpperCaseOut: typeof o.forceUpperCaseOut === "undefined"
                ? DEFAULTS.forceUpperCaseOut
                : Boolean(o.forceUpperCaseOut),
            // Per-terminal VT100 key click. A legacy scalar is broadcast to all
            // three slots; an array keeps each slot's value.
            keyClick: normalizeKeyClicks(o.keyClick),
            // Per-terminal VT100 phosphor: a legacy scalar broadcasts to all
            // three slots; anything unrecognised is p4 in that slot.
            vt100Phosphor: normalizePhosphors(o.vt100Phosphor),
            // Per-terminal DECscope reverse video; a legacy scalar broadcasts
            // to all three slots.
            vt52ReverseVideo: normalizeReverseVideoFlags(o.vt52ReverseVideo),
            // Per-terminal 15IE-00-013 character set: a legacy scalar
            // broadcasts to all three slots; absent/garbage keeps the
            // historical SO/SI register pair, so old configs keep working.
            ie15N2: normalizeKeyClicks(o.ie15N2),
            // Absent key falls back to the default (keeps the authentic canvas
            // CRT for old configs saved before the option existed).
            vt52TextMode: typeof o.vt52TextMode === "undefined"
                ? DEFAULTS.vt52TextMode
                : Boolean(o.vt52TextMode),
            // Always exactly three booleans (console + two user terminals); a
            // missing/oversized/garbage array falls back to all-off, so configs
            // saved before the option existed keep the cabinet.
            vt52Zoom: normalizeVt52Zoom(o.vt52Zoom),
            // Absent key falls back to the default (keeps the CRT effects on
            // for old configs saved before the option existed).
            crtEffects: typeof o.crtEffects === "undefined"
                ? DEFAULTS.crtEffects
                : Boolean(o.crtEffects),
            // Absent key falls back to the default (keeps the ambient hum on
            // for old configs saved before the "hum" option existed).
            hum: typeof o.hum === "undefined"
                ? DEFAULTS.hum
                : Boolean(o.hum),
            // Absent key means 100%, preserving the former full-volume output.
            volume: normalizeVolume(o.volume),
            // Absent key falls back to false (keeps the sounds on for old
            // configs saved before the "mute" option existed).
            mute: typeof o.mute === "undefined"
                ? DEFAULTS.mute
                : Boolean(o.mute),
            // Absent key falls back to true (keeps the photo on for old configs).
            photoBackdrop: typeof o.photoBackdrop === "undefined"
                ? DEFAULTS.photoBackdrop
                : Boolean(o.photoBackdrop),
            // Absent key falls back to true (keeps the reboot confirmation on
            // for old configs saved before the option existed).
            confirmReboot: typeof o.confirmReboot === "undefined"
                ? DEFAULTS.confirmReboot
                : Boolean(o.confirmReboot),
            // Absent key falls back to false (the sticker is hidden on the
            // very first start, until the operator asks for help).
            panelSticker: typeof o.panelSticker === "undefined"
                ? DEFAULTS.panelSticker
                : Boolean(o.panelSticker),
            // Absent key falls back to false (the machine powers up OFF until
            // the operator turns the POWER LOCK switch or enables this option).
            powerOn: typeof o.powerOn === "undefined"
                ? DEFAULTS.powerOn
                : Boolean(o.powerOn),
            // What the machine does on its own after power-on (the emulated
            // Boot ROM socket). A config saved before this option existed
            // carries the legacy boolean autoBoot: true meant "start the
            // interactive bootstrap", false — "do nothing". Migrated
            // one-for-one, so an upgrade changes no behaviour; 'last' only
            // ever results from an explicit choice.
            bootDevice: isOneOf(o.bootDevice, BOOT_DEVICES)
                ? o.bootDevice
                : (typeof o.bootDevice === "undefined"
                    ? (o.autoBoot ? "interactive@" : "none")
                    : DEFAULTS.bootDevice)
        };
    }

    // Load and validate the stored config; returns a plain object.
    function load(storage) {
        if (!storage) return copy(DEFAULTS);
        try {
            var raw = storage.getItem(STORAGE_KEY);
            if (!raw) return copy(DEFAULTS);
            return validate(JSON.parse(raw));
        } catch (err) {
            return copy(DEFAULTS);
        }
    }

    // Persist a config object (JSON-encoded).
    function save(cfg, storage) {
        if (!storage) return;
        try {
            storage.setItem(STORAGE_KEY, JSON.stringify(cfg));
        } catch (err) { /* ignore quota/availability errors */ }
    }

    // Clear the stored config and return the defaults.
    function reset(storage) {
        if (storage) {
            try {
                storage.removeItem(STORAGE_KEY);
            } catch (err) { /* ignore */ }
        }
        return copy(DEFAULTS);
    }

    // The in-memory config snapshot; initialized once at module load so that
    // the machine layer can read it synchronously while registering devices.
    var current = load(getStorage());

    return {
        DEFAULTS: DEFAULTS,
        PRINT_WIDTHS: PRINT_WIDTHS,
        PRINT_WIDTHS_TTY: PRINT_WIDTHS_TTY,
        TELETYPE_SPEEDS: TELETYPE_SPEEDS,
        SERIAL_BAUDS: SERIAL_BAUDS,
        BOOT_DEVICES: BOOT_DEVICES,
        VT100_PHOSPHORS: VT100_PHOSPHORS,
        getStorage: getStorage,
        validate: validate,
        load: load,
        save: save,
        reset: reset,

        // Current validated configuration (plain object).
        get: function () {
            return current;
        },

        // Merge a partial update into the current config, persist it and
        // refresh the in-memory snapshot. Returns the new validated config.
        set: function (partial) {
            current = validate(Object.assign({}, current, partial || {}));
            save(current, getStorage());
            return current;
        },

        // Restore defaults, persist the cleared state and refresh the snapshot.
        resetAndGet: function () {
            current = reset(getStorage());
            return current;
        }
    };
})();
