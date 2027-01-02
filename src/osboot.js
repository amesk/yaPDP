/**
 * yaPDP — Guest OS boot scenarios for the quick-boot wizard
 *
 * Machine-readable, hand-curated boot sequences for the guest operating
 * systems and paper tapes listed on the Info page. The Info table is free
 * text, so the wizard cannot reliably parse it — this module is the single
 * source of truth for what the quick-boot button types into the console.
 *
 * Each scenario:
 *   device    — logical key (rk0, rp1, tm0 ...; a mnemonic for paper tapes:
 *               basic, odt11, ed11, lander)
 *   label     — human-readable name
 *   boot      — the first command typed at the @ prompt
 *   paperTape — (paper tapes only) the value of the Storage "#ptr" select,
 *               selected and rewound before booting
 *   page      — (optional) sidebar page to switch to after booting, e.g.
 *               "vt11" for Lunar Lander (Display page); defaults to the
 *               operator console
 *   steps[]   — follow-up inputs; each is { send: "text" } (then Enter),
 *               { ctrlD: true } (^D), or carries a waitFor prompt (sent only
 *               once that text appears on the console)
 *   autoLogin — true when steps include credentials up to a login prompt
 *   hardware  — the machine profile this OS wants, applied by quickboot.js
 *               before booting. Every scenario lists ALL keys explicitly so
 *               the profile is easy to edit, and the console type is ALWAYS
 *               explicit so a boot can never be ambiguous:
 *                 console: "teletype" | "vt52" | "ie15" | "vt100"
 *                                                    (never null)
 *                 printer: true | false | null       (null = keep current)
 *                 vt11:    true | false              (never null — see below)
 *                 forceUpperCaseOut: true for a teletype console — a real
 *                 Model 33 ASR has no lower-case type, so a loader that writes
 *                 lower case cannot put those letters on the paper (see
 *                 Config.forceUpperCaseOut); null for a CRT console, which
 *                 prints both cases (null = leave the user's setting alone).
 *                 ie15N2:  [bool, bool, bool] (optional, Config.ie15N2) —
 *                 per-terminal 15IE KOI-7 N2 character set; only the RAFOS
 *                 scenario needs it, and it is applied live.
 *               false means "the OS does not use this device, turn it off";
 *               null (printer) means "the OS does not care, leave the user's
 *               choice".
 *
 *               BSD 2.11 is the one guest that does NOT detect a teletype: it
 *               prints lower case at a Model 33 ASR, so its scenario keeps a
 *               VT52 console and leaves forceUpperCaseOut untouched.
 *
 * The VT11 vector display is used ONLY by Lunar Lander; every other scenario
 * sets vt11: false so the unused device is removed from the machine.
 *
 * Paper tapes are listed FIRST: they are tiny and load instantly, so on a
 * slow host (e.g. GitVerse Pages, where the big BSD disk images may not
 * finish downloading) the demo still has something bootable right away.
 *
 * Only the boot command is typed for OSes whose procedure is interactive or
 * ambiguous (tape restores, RSTS answer-prompt flows, XXDP), so the wizard
 * never hangs waiting for a prompt it cannot answer.
 *
 * urlFor() mirrors the naming convention in onboarding.js: a tape device
 * resolves to <dev>.tap, every other device to <dev>.dsk.
 *
 * Must be loaded BEFORE quickboot.js.
 */
"use strict";

var OSBoot = (function () {
    var BOOT_SCENARIOS = [
        // ---- Paper tapes (loaded through the Storage "#ptr" select) ----
        // All four are interactive teletype programs; the tape itself is the
        // program, so the only follow-up is acknowledging the program's own
        // prompt (BASIC-11 prints "*O " after loading and waits for Enter).
        { device: "basic", label: "BASIC-11 V007A", boot: "BOOT PR",
            paperTape: "DEC-11-AJPB-PB",
            steps: [{ send: "", waitFor: "*O " }], autoLogin: false,
            upperCase: true,
            hardware: { console: "teletype", printer: null, vt11: false,
                forceUpperCaseOut: true } },
        { device: "odt11", label: "ODT-11X-V004A", boot: "BOOT PR",
            paperTape: "DEC-11-O2PA-PB", steps: [], autoLogin: false,
            upperCase: true,
            hardware: { console: "teletype", printer: null, vt11: false,
                forceUpperCaseOut: true } },
        { device: "ed11", label: "ED-11-V004B", boot: "BOOT PR",
            paperTape: "ED-11-V004B-8K", steps: [], autoLogin: false,
            upperCase: true,
            hardware: { console: "teletype", printer: null, vt11: false,
                forceUpperCaseOut: true } },
        // Lunar Lander draws the lander on the VT11 vector display, so the
        // wizard enables it and switches to the Display page after booting.
        { device: "lander", label: "Lunar Lander", boot: "BOOT PR",
            paperTape: "lander", page: "vt11", steps: [], autoLogin: false,
            upperCase: true,
            hardware: { console: "teletype", printer: null, vt11: true,
                forceUpperCaseOut: true } },

        // ---- Disk / tape images ---------------------------------------
        // Unix V5 — historically a Model 33 ASR teletype console.
        { device: "rk0", label: "Unix V5", boot: "boot rk0",
            steps: [{ send: "unix" }, { send: "root", waitFor: "login:" }],
            autoLogin: true,
            hardware: { console: "teletype", printer: null, vt11: false,
                forceUpperCaseOut: true } },
        // Unix V5 with the 2dl kernel (two extra DL11 lines and the LP11 line
        // printer; this image installs that kernel as /unix). The image's
        // /etc/ttys enables getty on tty9/ttya, so the two user terminal cards
        // must be present or the kernel traps on the missing CSR. The image
        // mounts on rk0 like the stock rk0.dsk. The console runs on a VT52
        // (CRT: both cases, so forceUpperCaseOut is not applied); the two
        // extra lines are driven by a VT52 and a VT100 terminal.
        { device: "unix-v5-ttys", label: "Unix V5 (2 DL11 + LP11)",
            boot: "boot rk0", bootDev: "rk0", url: "unix-v5-ttys.dsk",
            steps: [{ send: "unix" }, { send: "root", waitFor: "login:" }],
            autoLogin: true,
            hardware: { console: "vt52", printer: true, vt11: false,
                userTerminals: 2, userTerminalTypes: ["vt52", "vt100"],
                forceUpperCaseOut: null } },
        // RT-11 — teletype console and an LP11 line printer.
        // RT-11 v4.0 — an ANSI console. RT-11 V4.00 shipped in 1980, two years
        // after the VT100, and the pair was the standard office combination by
        // then; the loader and its utilities use cursor addressing the VT100
        // provides and a DECscope cannot. forceUpperCaseOut is not applied: the
        // VT100 prints both cases.
        { device: "rk1", label: "RT-11 v4.0", boot: "BOOT RK1",
            steps: [], autoLogin: false,
            upperCase: true,
            hardware: { console: "vt100", printer: true, vt11: false,
                forceUpperCaseOut: null } },
        // RT-11 variant with a VT52 terminal as the operator console — same
        // rk1.dsk image, different console profile (url/bootDev reuse the
        // underlying device so mounting and the boot command stay correct).
        // A VT52 prints both cases, so forceUpperCaseOut is not applied.
        { device: "rk1vt52", label: "RT-11 v4.0 (VT52 console)", boot: "BOOT RK1",
            bootDev: "rk1", url: "rk1.dsk", steps: [], autoLogin: false,
            upperCase: true,
            hardware: { console: "vt52", printer: true, vt11: false,
                forceUpperCaseOut: null } },
        // RT-11 with the Model 33 ASR teletype console — the combination RT-11
        // v4.0 was also shipped with in 1980, and the one the ASR mechanics are
        // exercised on end-to-end (tests/e2e-teletype.js). Same rk1.dsk image
        // and boot command as the other two variants (url/bootDev reuse the
        // underlying device). A teletype has no lower-case type, so the output
        // is forced to upper case.
        { device: "rk1tty", label: "RT-11 v4.0 (teletype console)", boot: "BOOT RK1",
            bootDev: "rk1", url: "rk1.dsk", steps: [], autoLogin: false,
            upperCase: true,
            hardware: { console: "teletype", printer: true, vt11: false,
                forceUpperCaseOut: true } },
        // RSTS — LP11 line printer; historically a Model 33 ASR teletype
        // console. At the "Option:" prompt "START" begins timesharing (an
        // empty CR is rejected; the historic ^J answer starts it, but the
        // wizard sends CR, so START is the reliable answer).
        { device: "rk2", label: "RSTS V06C-03", boot: "BOOT RK2",
            steps: [{ send: "START", waitFor: "Option:" }], autoLogin: false,
            upperCase: true,
            hardware: { console: "teletype", printer: true, vt11: false,
                forceUpperCaseOut: true } },
        // XXDP — diagnostics, no special requirements.
        { device: "rk3", label: "XXDP (diagnostics)", boot: "BOOT RK3",
            steps: [], autoLogin: false,
            upperCase: true,
            hardware: { console: "teletype", printer: null, vt11: false,
                forceUpperCaseOut: true } },
        // RT-11 3B Distribution — teletype console and an LP11 line printer.
        { device: "rk4", label: "RT-11 3B Distribution", boot: "BOOT RK4",
            steps: [], autoLogin: false,
            upperCase: true,
            hardware: { console: "teletype", printer: true, vt11: false,
                forceUpperCaseOut: true } },
        // RAFOS+ (SJ) — Soviet monitor/OS with games on RK05, run on the
        // 15IE-00-013 console with KOI-7 N2 (the character set Soviet software
        // expected: one register, no SO/SI shift codes). rk5 is the free RK05
        // drive (rk0-rk4 host other scenarios); the scenario key stays "rafos"
        // while bootDev/url name the drive and its image. No typed steps: boot
        // only up to the RAFOS prompt.
        { device: "rafos", label: "RAFOS+", boot: "BOOT RK5",
            bootDev: "rk5", url: "rafos.dsk", steps: [], autoLogin: false,
            upperCase: true,
            hardware: { console: "ie15", printer: false, vt11: false,
                forceUpperCaseOut: null, ie15N2: [true, true, true] } },
        // RSTS 4B-17 rollin tape — historically a teletype console; LP11
        // printer. The restore procedure is manual.
        { device: "tm0", label: "RSTS 4B-17 (tape)", boot: "BOOT TM0",
            steps: [], autoLogin: false,
            upperCase: true,
            hardware: { console: "teletype", printer: true, vt11: false,
                forceUpperCaseOut: true } },
        // BSD 2.9 — historically a teletype console. The kernel boots into
        // single-user ("#" prompt) before init; Ctrl-D must be sent AFTER
        // the "#" appears, otherwise it is lost in the bootloader/kernel.
        // getty flushes console input received before it finished opening
        // the console, so "root" waits 3s after "login:" appears.
        { device: "rl0", label: "BSD 2.9", boot: "boot rl0",
            steps: [{ send: "rl(0,0)rlunix" }, { send: "", waitFor: "#" },
                { ctrlD: true }, { send: "root", waitFor: "login:", wait: 3000 }],
            autoLogin: true,
            hardware: { console: "teletype", printer: true, vt11: false,
                forceUpperCaseOut: true } },
        // RSX-11M — LP11 line printer; historically a teletype console. The
        // disk image autostarts: MCR runs the system startup on its own and
        // stops at the date/time prompt, so no typed steps are needed.
        { device: "rl1", label: "RSX-11M v3.2", boot: "BOOT RL1",
            steps: [], autoLogin: false,
            upperCase: true,
            hardware: { console: "teletype", printer: true, vt11: false,
                forceUpperCaseOut: true } },
        // RSTS/E v7.0 — LP11 line printer. Same "Option:" flow as rk2.
        { device: "rl2", label: "RSTS/E v7.0", boot: "BOOT RL2",
            steps: [{ send: "START", waitFor: "Option:" }], autoLogin: false,
            upperCase: true,
            hardware: { console: "teletype", printer: true, vt11: false,
                forceUpperCaseOut: true } },
        // XXDP (extended) — diagnostics, no special requirements.
        { device: "rl3", label: "XXDP (extended)", boot: "BOOT RL3",
            steps: [], autoLogin: false,
            upperCase: true,
            hardware: { console: "teletype", printer: null, vt11: false,
                forceUpperCaseOut: true } },
        // ULTRIX-11 V3.1 — 1984, so a VT100 (1978); six years separate them and
        // a teletype console would be the anachronism. The kernel boots into
        // single-user ("#") on its own. A CRT prints both cases, so force-upper
        // (a Model 33 property) is left alone.
        //
        // userTerminals/userTerminalTypes mirror the Config fields of the same
        // names: the stock image's /etc/ttys starts getty on two extra DL11s
        // (0o176500 vector 0o310 and 0o176510 vector 0o320). With those cards
        // absent the kernel takes a Unibus-timeout trap (vector 4) on the CSR
        // read and dies with "trap type 0 / panic: trap" — see known-issues.md.
        { device: "rp0", label: "ULTRIX-11 V3.1", boot: "boot rp0",
            // Boot to the single-user "#" first: a Ctrl-D typed while the
            // kernel is still starting is flushed by the tty open, so the
            // shell would read "root" as a command instead of exiting. The
            // delay is a separate step because runSteps() treats a step with
            // `wait` as a pure delay (it never waits for `waitFor`).
            steps: [
                { send: "", waitFor: "#" },
                { wait: 1500 },
                { ctrlD: true },
                { send: "root", waitFor: "login:" }
            ],
            autoLogin: true,
            hardware: { console: "vt100", printer: null, vt11: false,
                userTerminals: 2, userTerminalTypes: ["vt100", "vt100"],
                forceUpperCaseOut: null } },
        // BSD 2.11 — 1980-81, so it runs on a VT100 (1978), not a DECscope. It
        // is the ONE guest that does not detect a teletype console (its loader
        // prints lower case), which is why it never ran on one; that is not a
        // reason to give it a VT52 now that the VT100 exists.
        //
        // The scenario used to type "stty erase ^H" and "TERM=vt100" after the
        // login, because the shipped image carried TERM=vt52 (so nroff never
        // emitted underline: the VT52 termcap has no us/ul) and a DEL erase key
        // while the keyboard sends ^H. The image answers both questions itself
        // now: /etc/ttys declares the console vt100, which is what gives login
        // the right TERM, and /.profile sets the erase character. So the wizard
        // only drives the boot and logs in, like every other scenario — a guest
        // brought from elsewhere is still the operator's two commands to teach,
        // not the quick boot's silent ones.
        //
        // The loader prints a lot before "login:" and waits at a "Press <CR> to
        // boot, or any other key to abort:" countdown; an Enter sent as soon as
        // that prompt appears skips the countdown and starts the kernel, then the
        // login waits for the prompt instead of firing on a fixed timer.
        { device: "rp1", label: "BSD 2.11", boot: "boot rp1",
            steps: [{ send: "", waitFor: "Press <CR> to boot, or any other key to abort:" },
                { send: "root", waitFor: "login:",
                    waitForAfter: "2.11 BSD UNIX (yapdp.local) (console)",
                    waitTimeoutMs: 150000 }],
            autoLogin: true,
            hardware: { console: "vt100", printer: true, vt11: false,
                forceUpperCaseOut: null } },
        // RSTS/E v9.6 — 1982, so a VT100 (1978) and not a teletype; LP11 line
        // printer. A CRT prints both cases, so the force-upper flag, which
        // exists because a Model 33 has no lower-case type, is left alone.
        { device: "rp2", label: "RSTS/E v9.6", boot: "BOOT RP2",
            steps: [], autoLogin: false,
            upperCase: true,
            hardware: { console: "vt100", printer: true, vt11: false,
                forceUpperCaseOut: null } },
        // RSX-11M v4.6 — 1979, so a VT100 (1978) rather than a DECscope; LP11
        // line printer. The disk image autostarts (MCR runs the startup and
        // stops at the date/time prompt), so no typed steps are needed.
        { device: "rp3", label: "RSX-11M v4.6", boot: "BOOT RP3",
            steps: [], autoLogin: false,
            upperCase: true,
            hardware: { console: "vt100", printer: true, vt11: false,
                forceUpperCaseOut: null } },
        // RSTS/E v10.1 — 1984, so a VT100 (1978) and not a teletype; LP11 line
        // printer. As with v9.6, the force-upper flag belongs to a Model 33 and
        // is left alone on a CRT.
        { device: "rp4", label: "RSTS/E v10.1", boot: "BOOT RP4",
            steps: [], autoLogin: false,
            upperCase: true,
            hardware: { console: "vt100", printer: true, vt11: false,
                forceUpperCaseOut: null } }
    ];

    // Logical media URL for a device (tape vs disk), matching onboarding.js.
    function urlFor(device) {
        return /^tm/i.test(device) ? device + ".tap" : device + ".dsk";
    }

    // Convert a plain ASCII string to console bytes (no terminator; callers
    // append the Enter code). Pure and DOM-free — unit-testable in Node.
    function stringToBytes(text) {
        var bytes = [];
        for (var i = 0; i < text.length; i++) {
            bytes.push(text.charCodeAt(i) & 0x7F);
        }
        return bytes;
    }

    // Look up a scenario by device key, or undefined if unknown.
    function scenarioFor(device) {
        for (var i = 0; i < BOOT_SCENARIOS.length; i++) {
            if (BOOT_SCENARIOS[i].device === device) return BOOT_SCENARIOS[i];
        }
        return undefined;
    }

    // Keep only scenarios whose image can actually boot in this build.
    // Paper tapes always stay: they are tiny and load instantly, so even a
    // minimal deployment keeps the demo bootable. Disk/tape scenarios need
    // their image in the build manifest (browser deployments; generated by
    // tools/gen-media-manifest.js) OR mounted in DataLoader (desktop bundle,
    // drag-and-drop imports). Union semantics — either source suffices, so
    // a user-mounted image makes its OS bootable even when the build does
    // not ship it. Pure — unit-testable in Node.
    function filterAvailable(manifest, mounted) {
        var have = {};
        (manifest || []).forEach(function (u) { have[u] = true; });
        (mounted || []).forEach(function (u) { have[u] = true; });
        return BOOT_SCENARIOS.filter(function (s) {
            // Paper tapes are selected via the "#ptr" select, not mounted in
            // DataLoader, so they always stay available.
            if (s.paperTape) return true;
            // A MountMap override (user bound a drive to a dropped image) wins
            // over the naming convention: the scenario targets the drive
            // (bootDev), not a specific file, so its image is "available" when
            // the bound url is mounted.
            var drive = s.bootDev || s.device;
            var override;
            if (typeof MountMap !== "undefined" && MountMap &&
                typeof MountMap.get === "function") {
                override = MountMap.get(drive);
            }
            return have[override || s.url || urlFor(s.device)];
        });
    }

    // Keep only scenarios whose image is mounted in DataLoader (used by the
    // desktop builds where images are pre-bundled; in the browser HTTP mode
    // the list is typically empty, so the wizard shows everything instead).
    function filterMounted(images) {
        return filterAvailable(null, images);
    }

    return {
        BOOT_SCENARIOS: BOOT_SCENARIOS,
        urlFor: urlFor,
        stringToBytes: stringToBytes,
        scenarioFor: scenarioFor,
        filterMounted: filterMounted,
        filterAvailable: filterAvailable
    };
})();
