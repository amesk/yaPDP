# Changelog

All notable changes to **yaPDP — Yet Another PDP-11/70 web emulator** are
documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **One shared audio engine for the whole machine.** Every sound yaPDP makes — the
  power-supply hum, the Model 33 ASR key clicks and punch, the LP11 whirr, the
  front-panel switch clicks, the VT52/VT100 bell and the per-drive spindle motors
  — now runs through a single `AudioContext` with named buses (ambience centered,
  peripherals left, drives right) and a master gain/compressor stage, so the
  sounds can overlap and mix instead of cutting each other off. The recorded
  samples (paper tear, POWER LOCK, ASR punch) play from cached buffers instead of
  separate `HTMLAudioElement` players. (`src/audio/audio-engine.js`,
  `src/audio/audio-drive.js`, `src/audio/audio-bootstrap.js`, `src/hum.js`,
  `src/g60printer.js`, `src/pdp11-app.js`, `src/devices/lp11.js`,
  `tests/audio-engine.test.js`, `tests/audio-routing.test.js`,
  `docs/AUDIO-ENGINE.md`)

- **A global output volume in CONFIG.** The Look & sound tab now has an **Output
  volume** slider (0–100%) next to **Machine hum**; it scales every sound at the
  master gain, applies immediately, is stored with the rest of the configuration
  and is independent of mute. (`pdp11.html`, `src/config.js`, `src/pdp11-app.js`,
  `css/pdp11.css`, `docs/manual/config.md`, `docs/manual/ru/config.md`)

- **Disk drives now sound like disks.** A confirmed RK/RP/RL/RA medium starts
  its per-drive spindle loop on the first guest read or write, not merely when
  assigned or mounted; the loop spins up in about 1.6 s and coasts down in about
  3.8 s on unmount. Reads and writes add a procedural head/medium contact burst,
  and a real track change adds a family-profile actuator sweep. QuickBoot stops
  all old spindles and clears their access latches, while an ordinary CPU RESET
  preserves rotation. Spin-up remains audible only — it does not delay the first
  transfer or change controller timing. (`src/devices/drive-mechanics.js`,
  `src/audio/audio-drive.js`, `src/devices/disk-service.js`,
  `src/devices/rk11.js`, `src/devices/rp11.js`, `src/devices/rl11.js`,
  `src/devices/uda50.js`, `tests/drive-mechanics.test.js`,
  `docs/PHYSICAL-DRIVE-SYNTHESIS.md`)

- **The page going to the background fades the sound out, not the machine.** A
  hidden tab attenuates the master output (60 ms time constant) while the
  `AudioContext` and continuous sources keep running, and returns to the current
  mute/volume setting when the tab is visible again — no gesture and no restart
  needed. (`src/audio/audio-engine.js`, `docs/AUDIO-ENGINE.md`)

### Fixed
- **QuickBoot waits for the right prompt in the right boot phase.** A prompt
  that appears before a guest reaches its system banner cannot trigger a later
  login step; BSD 2.11 now waits up to 150 seconds for its post-banner getty prompt, rather than
  falling back to sending credentials after the generic 45-second budget.
  (`src/step-engine.js`, `src/osboot.js`, `tests/quickboot-wait.test.js`,
  `tests/osboot.test.js`)


- **Operator BREAK follows machine time.** The 150 ms BREAK interval is
  delivered through the shared device-deadline queue, repeated signals restart
  the interval, and host pause freezes its remaining time; RESET cancels it.
  (\`src/devices/dl11.js\`, \`tests/dl11-break.test.js\`)

- **Guest RESET timing now freezes during host pause.** The remaining 60 ms
  reset interval is preserved across pause/resume, and the guest returns to RUN
  only from the CPU scheduler's controlled execution context.
  (`src/pdp11.js`, `tests/cpu-reset-pause.test.js`)

- **Asynchronous disk I/O completions now wake a waiting guest.** Pending
  `DiskService` callbacks are dispatched by the CPU scheduler while the
  processor is in `WAIT`, allowing controller completion and interrupt
  handling to resume the guest without executing machine mutations from an
  asynchronous provider callback. (`src/pdp11.js`,
  `tests/disk-callback-wait.test.js`)

## [0.5.0] - 2026-12-25

### Added

- **Drives only offer BOOT for media that can actually boot.** A `"bootable"`
  flag beside `"format"` in `media/media-metadata.json` decides whether a Drive
  Assignments row keeps its **Boot** button: an image with the flag missing or
  `false` shows **Boot** disabled with the hint "This medium is not bootable.",
  and every bundled image is marked `"bootable": true`. The flag is carried into
  `media/manifest.json` by `tools/gen-media-manifest.js` and read by the Drive
  Assignments panel. (`media/media-metadata.json`,
  `tools/gen-media-manifest.js`, `media/manifest.json`, `src/dragdrop.js`,
  `tests/media-manifest.test.js`, `tests/storage-media-assign.test.js`)

- **A kiosk launch can drop its floating buttons.** `?fullscreen-button=off` and
  `?screenshot-button=off` remove the floating fullscreen toggle and the camera
  toggle for that page load — the switches for a host that already owns the
  window chrome, or cannot save files, where a click would only offer an action
  already taken or produce a download the kiosk drops. Both toggles are hidden
  from the first frame and carry no listeners, and nothing is persisted: a plain
  load keeps both buttons. The parameter is not consumed, so a reload (and the
  service-mode round trip) keeps it.
  (`src/fullscreen.js`, `src/screenshot.js`, `pdp11.html`, `css/pdp11.css`,
  `tests/fullscreen.test.js`, `tests/screenshot.test.js`,
  `docs/manual/machine-state.md`, `docs/ARCHITECTURE.md`)

- **A self-contained state can go back to a published base.** `npm run state:strip`
  turns a state that embeds whole disk images into the ordinary form: the image
  bytes are dropped and the state references the published version from
  `media/manifest.json` (`imageVersions` + `imageSources`) while keeping its
  block overlay. The tool writes a file only after mounting that base and
  applying the overlay reproduces the embedded image byte-for-byte, so a smaller
  state can never quietly restore a different disk.
  (`tools/state-strip-embedded.js`, `package.json`, `docs/STATE-FORMAT.md`,
  `docs/BUILDING.md`)

- **Manifest fields can be edited without re-packing a state.** `node
  tools/state-manifest.js edit` changes a field by path (`--set
  steps[0].send "cat /etc/motd"`, `--replace vt52[1].state.hardcopy mail
  "cat /etc/motd"`) and copies the blob region verbatim, so RAM, the disk
  overlay and embedded disk images keep their exact bytes and nothing is
  re-hashed; the payload is verified before the file is written. `replace`
  re-packs the whole container and re-hashes every blob — the right tool for
  swapping a manifest, the wrong one for changing one field.
  (`tools/state-manifest.js`, `tests/state-manifest.test.js`,
  `docs/STATE-FORMAT.md`, `docs/BUILDING.md`)

- **The idle hand-off announces itself.** With `?idle-timeout=` set, the page
  warns "Inactivity detected, activating idle mode..." five seconds before the
  hand-off; any activity withdraws the warning and restarts the idle window.
  (`src/idle-manager.js`, `src/toasts.js`, `tests/idle-manager.test.js`,
  `tests/toasts.test.js`)

- **Amber phosphor for the VT100 tube.** The CONFIG → Look & sound phosphor pick
  is a row of three buttons — P4 white, P1 green, P3 amber — and the amber tube
  lights the glyphs and the glass around them in amber; the hint under the row
  says amber is a later tube (the VT220 era and after), never a VT100 factory
  option. (`src/config.js`, `src/terminal-core.js`, `src/pdp11-app.js`,
  `css/pdp11.css`, `pdp11.html`)

- **Each Drive Assignment row can boot the device it names.** A **Boot** button
  beside **Mount** and **Unmount** restarts the machine from the device selected
  in that row, passing the device as the boot argument on the same path the panel
  uses, powers the machine on first when the panel key is off (an already powered
  machine keeps its key position), and jumps to the console so the boot is
  visible instead of leaving the operator on the Storage page.
  (`src/dragdrop.js`, `src/pdp11.js`, `pdp11.html`,
  `tests/boot-device-param.test.js`, `tests/storage-library.test.js`)

- **A pristine bundled disk can be assigned before it was ever booted.** Each
  Drive Assignment row's Image list now has a **Shipped** group built from
  `media/manifest.json` (rk0.dsk, rl0.dsk, rp0.dsk and the rest of the media the
  build ships), alongside the **Library** group of images the operator already
  holds. Assigning a shipped image binds the drive and the disk provider streams
  the bytes on the first read, so `rk1.dsk` no longer has to be booted through
  the wizard or the loader before it can be mounted; the Image Library itself is
  unchanged. (`src/dragdrop.js`, `tests/storage-library.test.js`)
- **The Soviet 15IE-00-013 video terminal joins the console list.** CONFIG →
  Equipment offers "15IE-00-013 (Elektronika, TT0:)" for the console terminal and
  "15IE-00-013" for TT1/TT2 — the VT52-compatible "Elektronika"/DVK tube whose
  character generator carries KOI-7 N2: SO switches the screen to Cyrillic, SI
  back to Latin, and 0x7F paints a filled cell while Cyrillic is selected; `ESC F`
  and `ESC G` are dropped as no-ops, so the tube never enters DEC Special
  Graphics. The type is also reachable from a URL (`consoleType` /
  `userTerminalTypes = "ie15"`). Teletype, VT52 and VT100 remain the defaults and
  behave as before. The cabinet is drawn on the DECscope's page proportions with
  an exactly 4:3 Screen marker centred on the glass, a 15IE rig always shows that
  own artwork, the maximised terminal wears the dark VT11 cabinet, and a saved
  terminal restores in the register it was saved in. (`assets/15ie-00-013.svg`,
  `css/pdp11.css`, `src/dialect/ie15.js`, `src/terminal-core.js`,
  `tests/ie15.test.js`, `tests/ie15-svg-backdrop.test.js`)

- **Each video terminal renders in its own display font, recreated from its
  historical character generator.** The DECscope VT52, the DEC VT100 and the
  15IE-00-013 no longer share a single face: each dialect draws its canvas and
  its text mode with the original DEC and Elektronika glyphs and cell grids —
  `DEC-VT52`, `DEC VT100` and `Elektronika 15IE-00-013` — with the VT100 face
  scoped to `[data-dialect="vt100"]` text mode; non-ASCII glyphs are placed
  cell by cell in canvas mode and the
  plain-text field uses the terminal's own cell width, so Cyrillic rows line up
  with the Latin ones. (`assets/fonts/DEC-VT52.woff2`,
  `assets/fonts/DEC-VT100.woff2`,
  `assets/fonts/Elektronika-15IE-00-013.woff2`, `css/pdp11.css`,
  `src/pdp11-app.js`, `src/dialect/ie15.js`, `tests/terminal-fonts.test.js`,
  `tests/ie15-font.test.js`)

- **The 15IE-00-013 keyboard switches layout by itself, and its cabinet carries
  working RUS and LAT keys.** A Cyrillic letter moves the local layout to RUS,
  folds the letter to upper case and sends its KOI-7 N2 code; Latin moves it to
  LAT and sends plain ASCII, and the guest hears SO (0x0E) / SI (0x0F) only when
  the layout actually changes. The two keys drawn on the front panel are click
  targets for the same switch — RUS turns the Cyrillic layout on (`kbdCyrillic`),
  LAT returns to Latin — and the cabinet's RUS_LAMP / LAT_LAMP indicators show
  which layout the keys will emit, exactly one lamp lit through a `data-kbd`
  attribute on the terminal rig. Both zones are invisible until hovered, when
  they light up and show a pointer cursor, and a click returns focus to the
  terminal so the next keystroke still lands; while the screen is zoomed — where
  the cabinet is hidden — a floating RUS/LAT pair keeps both layouts reachable.
  The keys move the local layout only: the tube's character-generator register
  (`cyrillic`) is switched solely by SO/SI received from the guest, so a system
  that never sends them keeps drawing Latin whatever the keys say.
  (`assets/15ie-00-013.svg`, `css/pdp11.css`, `src/dialect/ie15.js`,
  `src/pdp11-app.js`, `src/mobile-input.js`, `tests/ie15-rus-lat-regions.test.js`,
  `tests/keyboard-layout.test.js`, `tests/ie15-auto-layout.test.js`,
  `tests/mobile-input-encode.test.js`, `tests/ie15-zoom-layout-keys.test.js`,
  `docs/FEATURES.md`)

- **RAFOS+ on an RK05 pack, with Russian diagnostics.** `goodies/rafos.dsk` is
  the Soviet RT-11 clone regenerated with `$KIR=1`: its system messages are
  Russian and the rest is the distribution's own files, and the pack boots from
  RK0. The diagnostics are stored in KOI-7 and the system sends no SO/SI, so a
  15IE console in its LAT register prints them as Latin
  (`?KMON-F-newernaq komanda`); the Cyrillic text appears once the guest selects
  the KOI-7 register with SO (0x0E). (`goodies/rafos.dsk`, `goodies/rafos.md`)

- **The 15IE tube can run KOI-7 N2 with no shift codes.** CONFIG → Equipment
  gains a **15IE-00-013 character set** switch (`ie15N2`, off by default) that
  hands the terminal the single-register table the Soviet software (RAFOS, the
  Elektronika games) expected: 0x60-0x7E draw uppercase Cyrillic, 0x40-0x5F
  stay Latin, 0x24 prints `¤`, 0x5E prints `¬` and 0x7F is DEL. SO/SI neither
  move the register nor travel in either direction, and the switch dims unless
  the console is a 15IE. Applied immediately. (`src/dialect/ie15.js`,
  `src/config.js`, `src/pdp11-app.js`, `pdp11.html`, `tests/ie15-n2.test.js`,
  `tests/config.test.js`, `docs/manual/config.md`, `docs/FEATURES.md`)

- **Each DL11 line can run at its own speed.** The Equipment page sets the
  console, TTY1 and TTY2 clocks independently — 110, 150, 300, 600, 1200, 2400,
  4800, 9600 (default) or 19200 baud — and a new rate takes effect on the running
  line without a reboot: the character time in both directions and any
  transmission or feed already in flight follow it. The rate is kept in the state
  and the snapshot, and a state written without it restores at 9600.
  (`src/devices/dl11.js`, `src/config.js`, `pdp11.html`, `tests/dl11-baud.test.js`,
  `tests/config.test.js`, `docs/STATE-FORMAT.md`, `docs/manual/user-terminals.md`,
  `docs/FEATURES.md`)

- **The storage picker knows what each shipped image is.** A new registry,
  `media/media-metadata.json`, describes every one of the 25 shipped images by
  drive format (`RK05`, `RL01/RL02`, `RP04/RP06`, `RA81`, `TM11`, `PTR11`),
  category (`UNIX`, `RT-11`, `RSX`, `RSTS`, `XXDP`, `Paper tapes`) and a
  human-readable description, and `tools/gen-media-manifest.js` carries it into
  `media/manifest.json` under `media-metadata` and into the desktop manifests.
  Drive Assignment labels a shipped image "description · format" and groups the
  list by category (UNIX, RT-11, RSX, RSTS, XXDP, Paper tapes, then Other),
  while an imported file or an image without a record shows its bare name. An
  image whose format is known and whose drive is not yet chosen takes the first
  free drive of that type by itself. The page reads the inventory and its
  metadata from the manifest document (`QuickBoot.mediaManifest()`).
  (`media/media-metadata.json`, `tools/gen-media-manifest.js`,
  `tools/desktop-manifests.js`, `media/manifest.json`, `src/dragdrop.js`,
  `src/quickboot.js`, `tests/media-manifest.test.js`,
  `tests/desktop-manifests.test.js`, `tests/storage-media-assign.test.js`)

- **Storage → Images can create a new empty disk image.** Pick a drive type —
  RK05, RL01, RL02, RP04, RP06, RA81 — and a flat zero-filled disk sized exactly
  to its geometry is written; the new image lands in the Image Library and is
  available to mount on the Drive Assignments tab. Creation waits for the
  shipped-media inventory so a local image never shadows a shipped name.

- **QuickBoot lists RAFOS as a ready-to-boot scenario.** The `rafos` scenario
  boots `rafos.dsk` on the free RK05 drive `rk5` (`BOOT RK5`) straight to the
  RAFOS prompt, opens the machine with a 15IE-00-013 console and switches the
  KOI-7 N2 character set (`ie15N2`) on by default for all three terminal slots,
  since RAFOS writes Cyrillic with no SO/SI shift codes. No typed steps and no
  auto-login. (`src/osboot.js`, `tests/osboot.test.js`,
  `tests/quickboot-console.test.js`)

- **The RAFOS pack carries the original Tetris and seven Elektronika games.**
  `media/rafos.dsk.zst` (built from `goodies/rafos.dsk`) includes Alexey
  Pazhitnov's Russian `TETRIS.SAV` together with `KLOP.SAV`, `STALK.SAV`,
  `TROPA.SAV`, `MARS.SAV`, `TIMUR.SAV`, `KOSMD.SAV` and `SPCINV.SAV`, copied
  from `goodies/rt11_symbol_games.dsk`. (`media/rafos.dsk.zst`,
  `goodies/rafos.dsk`, `goodies/rafos.md`)

- **RAFOS+ is one click away as a saved machine.** `states/rafos-ready.state.zst`
  restores RAFOS+ at its prompt on the 15IE-00-013 console with KOI-7 N2
  selected; the Scenario tab of the quick-boot picker offers it under the
  **RAFOS+** label with a preview thumbnail, and the guest-OS carousel shows the
  matching RAFOS screenshot. (`states/rafos-ready.state.zst`,
  `tools/state-annotations.json`, `states/manifest.json`, `states/previews/`,
  `tools/screenshots-os.js`)

- **RAFOS+ Tetris is a saved machine too.** `states/rafos-tetris.state.zst`
  restores the Elektronika TETRIS under RAFOS+ on the 15IE-00-013 console at its
  level-selection screen, where the player picks a level from 0 to 9 before the
  game starts, with KOI-7 N2 selected; the Scenario tab of the quick-boot
  picker offers it under the **RAFOS+ Tetris** label (`rafos` device) with a
  preview thumbnail, and the games gallery on the landing page carries a
  matching card with its screenshot. (`states/rafos-tetris.state.zst`,
  `tools/state-annotations.json`, `states/manifest.json`, `states/previews/`,
  `landing/src/data.ts`, `landing/index.html`,
  `assets/images/games/rafos-tetris.png`,
  `landing/public/assets/images/games/rafos-tetris.png`)

- **A paper-tape image can be saved as a file, and an imported one erased.**
  The Paper Tapes tab gains two actions for the tape selected in the reader
  list: **Download tape** saves its whole image as a `.ptap` named after the
  tape — shipped and imported tapes alike, the pristine image rather than the
  reader position — and **Delete tape** erases an operator-imported tape from
  IndexedDB after a confirmation whose **Export first** button saves the file
  first. Shipped tapes stay downloadable and never deletable: **Delete tape**
  remains disabled for them. Erasing the tape the reader is holding ejects it,
  and the clear-all action does the same for every removed tape.
  (`pdp11.html`, `src/dragdrop.js`, `src/browser-machine.js`,
  `src/devices/disk-service.js`, `tests/storage-library.test.js`,
  `docs/manual/storage.md`, `docs/manual/ru/storage.md`,
  `docs/manual/controls.md`, `docs/manual/ru/controls.md`, `docs/FEATURES.md`)

- **A fresh start boots the newest published version of a disk image.** When
  the machine mounts a logical image with no saved state pinning its identity,
  the registry resolves its highest registered version and reads that version's
  locator instead of the unversioned payload; a missing locator or SHA-256
  mismatch is an error, never a silent fallback to version 1. Saved states stay
  pinned to the exact version and SHA-256 they were captured on
  (`imageVersions`, with `imageFingerprints` translated through the registry),
  so restoring an older state keeps mounting the older disk; a legacy state
  with neither pins version 1, and the desktop bundle carries the non-v1
  payloads and mounts the newest version under the logical name.
  (`src/media-registry.js`, `src/browser-machine.js`, `src/snapshots.js`,
  `src/tauri-bundled.js`, `tools/desktop-manifests.js`, `tools/build-desktop.js`,
  `media/manifest.json`, `src-tauri/tauri.conf.json`,
  `src-tauri/tauri.conf.full.json`, `src-tauri/tauri.conf.minimal.json`,
  `tests/desktop-manifests.test.js`, `tests/legacy-state-version.test.js`,
  `docs/image-registry.md`)

- **Unix V5 with two user terminals and an LP11 has its own image.**
  `media/unix-v5-ttys.dsk.zst` is a separate RK05 carrying Unix V5 with the
  rebuilt `unix` kernel (paper-tape punch, two DL11 user terminals, LP11 line
  printer), registered in `media/manifest.json` and
  `media/media-metadata.json`; the new QuickBoot scenario `unix-v5-ttys`
  ("Unix V5 (2 DL11 + LP11)") boots `unix` on rk0 with a VT52 console, a VT52
  and a VT100 user terminal and the LP11. (`media/unix-v5-ttys.dsk.zst`,
  `media/manifest.json`, `media/media-metadata.json`, `src/osboot.js`,
  `src/tauri-bundled.js`, `tools/headless-machine.js`,
  `tests/unix-v5-ttys-boot.test.js`)

- **Unix V5 with two user terminals and an LP11 starts instantly from a
  ready-state.** `states/unix-v5-ttys-ready.state.zst` resumes the machine
  logged in as root with the VT52 console, TTY1 on a VT52, TTY2 on a VT100 and
  the LP11 line printer; the snapshot is pinned by SHA-256 to version 1 of
  `media/unix-v5-ttys.dsk.zst`, so it is only ever restored onto the image it was
  captured from, and it is registered in `states/manifest.json` with `-full` and
  `-small` previews and its OS card art.
  (`states/unix-v5-ttys-ready.state.zst`, `states/manifest.json`,
  `states/previews/unix-v5-ttys-ready-full.png`,
  `states/previews/unix-v5-ttys-ready-small.png`, `tools/export-state.js`,
  `tools/restore-state.js`, `tools/screenshots-os.js`,
  `tools/state-annotations.json`, `assets/images/os/unix-v5-ttys.png`,
  `landing/public/assets/images/os/unix-v5-ttys.png`)

### Changed

- **CONFIG → Equipment has five device tabs: Console, TTY1, TTY2, Printer and
  Vector display.** Console, TTY1 and TTY2 open with the terminal-type dropdown
  on top and the form for the chosen type below it, and a parameter that does
  not belong to the selected terminal type is hidden instead of greyed out (the
  printer width keeps its dimmed look). VT100 key click, VT100 phosphor and
  VT52/15IE reverse video belong to each terminal slot: one group of fields per
  tab, shown only when that slot holds a terminal that supports it (key click and
  phosphor for a VT100, reverse video for a VT52 or 15IE, the 15IE-00-013 KOI-7
  N2 switch for a 15IE), while CONFIG → Look & sound keeps the CRT effects,
  machine hum and photo backdrop. The four options are stored per slot
  (`[console, TTY1, TTY2]`); a saved config or snapshot carrying a single value
  for one of them applies that value to every slot and keeps working. All control
  ids, the single Reset/Apply bar below the tabs and the Apply semantics (type
  switches reload, line speeds and widths apply live) are unchanged.
  (`pdp11.html`, `src/pdp11-app.js`, `src/config.js`, `css/pdp11.css`,
  `docs/manual/config.md`, `docs/manual/ru/config.md`,
  `assets/images/manual/config-equipment.png`, `tests/config.test.js`,
  `tests/config-equipment-tabs.test.js`, `tests/snapshot-config.test.js`,
  `tests/force-upper-out.test.js`)

- **An assignment row names the operator's own media "Imported/Changed".** The
  Image list groups them under that label — the group holds both imported files
  and images changed locally — while shipped media keep their guest-OS groups.
  (`src/dragdrop.js`, `tests/storage-library.test.js`)

- **The DL11 transmitter has a holding register.** A character written while the
  previous one is still on the line replaces the waiting character instead of
  restarting the line — the last write wins — and DONE plus the transmit
  interrupt wait until both characters have gone out.
  (`src/devices/dl11.js`, `tests/dl11-tx-timing.test.js`)

- **Every DL11 line is timed at its configured rate — interrupts included.** A
  character occupies one character time (10 bits at the line's baud rate,
  ≈1.04 ms at the 9600 default) in both directions,
  and XCSR/RCSR DONE with the matching interrupt is delivered by the CPU cycle
  at that deadline instead of awaiting a CSR read or a host timer, so the
  operator console and every VT52/VT100 terminal run at the rate their cable
  would give and pasted input follows it. A WAITing guest wakes at the next line
  deadline rather than its fixed idle tick and keeps the rate through long
  non-yielding instruction batches. Emulation pause freezes the pending line
  time and resume continues it, and a restored snapshot re-arms whichever
  transmission or feed was still in flight.
  (`src/devices/dl11.js`, `src/core/deadline-queue.js`, `src/pdp11.js`,
  `src/browser-machine.js`, `tools/headless-machine.js`,
  `tests/dl11-tx-timing.test.js`)

- **The original Tetris runs at its historical tempo.** The Pascal port now
  lets the serial line time the game instead of stacking its own delay on top,
  so a piece moves every ~1.5 s — the pace of the machine the program was
  written for.

- **The quick-boot picker opens on the Scenario tab when the build ships
  ready-made machines.** The magic-wand dialog makes Scenario the first and
  active tab — a saved machine, one click — whenever the bundled state manifest
  has loaded and is non-empty; a build without saved states keeps Boot first and
  active, so the dialog never opens on an empty list. The intro copy, the button
  tooltip, the first-run hint and the manual (EN/RU) with its screenshot name the
  tab the dialog will actually show.
  (`src/quickboot.js`, `pdp11.html`, `src/onboarding.js`, `docs/FEATURES.md`,
  `docs/manual/`, `tests/osboot.test.js`, `tests/e2e-quickboot-scenario.js`)

- **A magic-wand boot starts the guest on the device it names.** Choosing a disk
  or tape scenario boots that device through the ROM's own autoload, so the guest
  comes up at once instead of after a typed boot command and the pause that
  followed it; paper tapes and every later step of a scenario — waits, logins,
  Ctrl-D — run as before. When the drive a scenario boots is assigned to another
  disk or tape, the wizard asks **Replace the drive assignment?** (**Cancel** /
  **Replace and boot**) and binds the scenario's image only on confirmation, so
  the guest that comes up is the one the wizard promised.
  (`src/quickboot.js`, `src/browser-machine.js`, `tests/quickboot-console.test.js`,
  `tests/e2e-quickboot-drive-swap.js`)

- **The Storage page is three tabs: Images, Drive Assignments and Paper Tapes.**
  The Images tab opens with the Image Library — upload, image selection, delete,
  changed-block statistics, download, reset image, reset all — and the Drive
  Assignments tab carries three compact rows, each pairing an image selector
  with a device selector (rk0-rk7, rl0-rl3, rp0-rp4, ra0-ra3, tm0-tm2) and
  **Mount** / **Unmount** / **Boot** buttons; a bound row locks its selectors,
  **Unmount** releases the drive (drops the binding and takes the medium out,
  leaving the image in the library), **Eject** takes a loaded but unbound medium
  out without touching any binding, and an image already bound in another row
  cannot be selected. The Paper Tapes tab is the paper-tape bench, so importing
  an image, binding a drive and loading a tape each read as their own task. The
  library is built from the persisted catalogue rather than the mounted set, so
  an image stays listed after **Unmount** and after a reload, and binding another
  image to a drive drops the live drive cache so a boot reads the image the row
  names. (`pdp11.html`, `css/pdp11.css`, `src/dragdrop.js`,
  `tests/storage-library.test.js`, `tests/storage-label-width.test.js`,
  `tests/storage-mounted-refresh.test.js`, `tests/e2e-unmount-reboot.js`,
  `tests/e2e-core-param-smoke.js`)

- **An imported image lands in the library, not on a drive.** Uploading a disk
  image adds it to the Image Library without mounting it: the image enters the
  machine only when a Drive Assignment row is pointed at it and mounted, so an
  import cannot quietly become the medium the next boot reads.
  (`src/dragdrop.js`, `tests/storage-library.test.js`)

- **A drive-named image cannot silently answer for another drive.** A
  controller resolves `<prefix><unit>.<ext>` by the historical template even
  with an empty mount table, so `rk0.dsk` is what RK0 reads whether or not a
  binding exists. Mounting such an image on a different drive now reports the
  clash in the assignment row and leaves the decision to **Assign anyway**, so
  one cartridge never ends up behind two devices with a shared cache and a
  shared write-back set; on the drive it is named after it mounts normally, and a
  forced assignment is persisted in the mount table so a reload or reboot does
  not ask again. (`src/dragdrop.js`, `tests/storage-library.test.js`,
  `docs/manual/`)

- **The Storage page restores the tab it was left on.** The active tab is kept
  in sessionStorage, so a reload comes back to Drive Assignments or Paper Tapes
  instead of resetting to Images. (`src/pdp11-app.js`)

- **A file dropped anywhere on the Storage page is imported and brought into
  view.** A disk or tape image (`.dsk`, `.tap`) dropped outside the Images tab
  imports into the Image Library exactly like one on the drop zone, and the page
  switches to Images so the new row is visible; a punched tape (`.ptap`)
  dropped the same way imports into the reader list and the page opens Paper
  Tapes, where the new tape is listed. (`src/dragdrop.js`, `pdp11.html`,
  `docs/manual/`, `docs/FEATURES.md`, `tests/storage-library.test.js`)

- **CONFIG trades its wall of inline notes for collapsible info triggers.**
  Long parameter notes live behind a small `(i)` button (hover or keyboard
  focus on desktop, a tap on touch opens the note inline), while the short
  warnings about a reload or restart stay visible. CONFIG fields drop their
  per-row divider, TTY1 and TTY2 name their left column "Terminal type", and
  Restore defaults, Apply and their shared `(i)` share one centered actions
  row; the LP11 and VT11 notes both state that installing them reloads the
  page on Apply. (`pdp11.html`, `css/pdp11.css`, `src/pdp11-app.js`,
  `tests/config-hints.test.js`, `assets/images/manual/`,
  `landing/public/assets/images/manual/`)

### Fixed

- **The LP11 Print preview matches the Printer page's sheet geometry.** The
  printed sheet is built from the character cell — tractor strips, print-area
  padding and glyphs scale with it — the glyph run is centred between equal
  paddings instead of leaving the leftover width on the right margin, and the
  sheet itself is centred on the paper. A paper taller than the fanfold's own
  aspect (A4 landscape) therefore no longer widens the pad between the
  perforation and the text. (`src/lp11paper.js`, `tests/lp11-print.test.js`,
  `tests/lp11-print-symmetry.test.js`)

- **A full 132-column LP11 line is centred on the fanfold.** The placeholder cell
  that keeps an empty printed row one character tall no longer takes a column, so
  a line starts at the print area's left edge instead of one 7px cell into it and
  ends on the 132nd column. The sheet's tractor strips keep the same width on
  both sides instead of the right one being clipped by the overflowing table, and
  a restored sheet follows the same grid as the paper that printed it.
  (`src/g60printer.js`, `css/g60printer.css`, `tests/lp11-print-symmetry.test.js`)

- **Every Scenario card in the full desktop installer shows its preview.** The
  Scenario previews ship as bundled resources next to the states and are read
  through `BundledFs`, because the embedded frontend is compiled once for both
  installers while the preview set differs per variant — the full build's
  cards outside the minimal set painted a broken image.
  (`tools/build-desktop.js`, `src/quickboot.js`, `tests/desktop-bundle.test.js`,
  `tests/osboot.test.js`)

- **The landing page manual shows the Drive Assignments tab again.** The
  Storage section carries the `assets/images/manual/storage-assign.png`
  screenshot with its English/Russian caption.
  (`landing/src/components/UserManual.tsx`)

- **An echoed terminal device-attributes reply no longer answers itself.** The
  VT52/VT100 parser answered every `CSI … c`, including the device-attributes
  reply `CSI ? 1 ; 4 c` the terminal itself sends; on a guest that echoes
  input (Unix V5 has ECHO on) each echoed reply triggered another reply, and
  the endless loop wedged escape bytes into the guest's screen output (e.g.
  `Keys` rendered as `eys`). Only the request form without the `?` private
  prefix is answered now; an echoed reply is consumed silently.
  (`src/vt52.js`, `tests/vt52.test.js`)

- **Copying a paper tape from the guest no longer adds a NUL byte at the
  start.** The PTR11 raised its interrupt as soon as the guest enabled the
  interrupt-enable bit while the reader was still busy, so the Unix V5 `pc`
  driver took its reset-value data register as the first byte: `cat /dev/pc >
  file` produced a file one byte longer than the tape, and Research Unix V5's
  C compiler (NUL ends its input) saw an empty source, leaving `un: _main` at
  link. The reader and punch request an interrupt only when DONE or ERR is
  already set; a transfer in progress raises it on completion.
  (`src/devices/ptr11.js`, `tests/core.test.js`)

- **A guest reading the paper tape reaches end-of-tape in the browser.** The
  browser image provider exposed the tape size as a method while the disk
  service reads `provider.length` as a number, so the PC11 never raised `ERR`:
  `cat /dev/pc` printed the source and then looped over an endless zero stream
  without returning to the shell, and the Storage indicator stayed at
  "Partially read". The provider now exposes the size as a numeric getter.
  (`src/browser-machine.js`, `tests/core.test.js`)

- **A launch with images kept in the Storage library is not frozen by their
  digests.** An image persisted by an import is re-mounted with the platform
  SHA-256 instead of a main-thread JavaScript digest, so a stored disk no longer
  blocks the machine for seconds before the first console byte; the image
  identity is unchanged (SHA-256 over the decompressed bytes), so overlays and
  snapshot checks still agree on it. (`src/dragdrop.js`)

- **Reset and Download reach images the machine auto-loaded.** An image the guest
  wrote to without the operator importing it (a bundled disk such as `rp2.dsk`)
  stays in the Image Library because it carries saved guest writes, so **Reset
  image** and **Download** can still reach it. **Reset image** also drops the
  live drive cache, so a running guest re-reads the pristine image instead of
  flushing the discarded blocks straight back on the next tick.
  (`src/dragdrop.js`, `tests/storage-library.test.js`)

- **Console input is held by the return frames actually on the stack, not by the
  values left in their slots.** A frame is identified by the stack position of
  its saved PC and the interrupt vector that created it; only a live hardware
  frame of a device's own vector holds that device's next typed character. A
  frame is retired only by its own RTI/RTT or by its saved PC leaving memory: a
  stack-pointer move retires nothing, because the guest may have switched to
  another kernel stack while the frame on the old one is still open, and how the
  two stacks sit relative to each other never enters the decision. A character
  typed while the first handler is suspended waits for that handler and arrives
  in order, and a handler that hands control to a frame on another stack keeps
  its level until its own RTI. A saved PC rewritten by a handler, a reused stack
  slot, an abandoned boot-ROM PIR frame (Unix V5 and 2.11BSD keep taking input
  after `@boot rk0` and `boot rp1`) or a second kernel stack cannot wedge the
  teletype, and two typed characters cannot arrive swapped (`T.IMG` read as
  `TI.MG`). A new frame written into a slot that still held the abandoned
  record of an earlier frame retires that record at push time — one physical
  slot keeps one record — so a guest that drops a frame (a DL11 receive frame,
  say) and later reuses the same slot for a frame of the same vector gets no
  phantom hold, and that device's input unlocks after the RTI of the new frame
  instead of staying blocked. An EMT/TRAP/BPT/IOT, trace or MMU trap inside a
  handler releases nothing when it returns, an RTI/RTT that cannot read its
  frame keeps it open. The frame book is capped, evicting the
  oldest records of any marker, so a guest that abandons hardware frames cannot
  grow it for the rest of the session.
  (`src/pdp11.js`, `src/core/bus.js`, `src/devices/dl11.js`,
  `tests/interrupt-frames.test.js`, `tests/interrupt-cycle.test.js`)

- **A `?state=` restore can no longer hang behind the "Restoring…" toast.** The
  disk-overlay and snapshot stores now bound their IndexedDB open: a database
  name still held by an abandoned document (or a delete left pending by one)
  left the open request unanswered forever, and the restore waited on it with
  no dialog and no timeout. Both stores fall back to memory-only for the session
  when the open is blocked or takes too long, so the guest always comes up.
  (`src/diskstore.js`, `src/snapshots.js`)

- **The `?state=` deep-link e2e clears storage through the emulator's own store
  seams** instead of `indexedDB.deleteDatabase()`, a request that stays `blocked`
  while the page holds those databases and wedges the document that follows —
  the intermittent CI failure in the E2E job.
  (`tests/e2e-state-deeplink.js`)

- **Editing a manifest keeps a self-contained state self-contained.**
  `node tools/state-manifest.js replace` re-packed the container with the RAM
  alone, so a state exported with "self-contained" lost its embedded disk image
  while the manifest kept naming it; the file still looked valid and every
  restore refused it over a fingerprint mismatch ("the disk is not the disk
  loaded now"). The edit now carries the embedded blobs through and refuses a
  manifest that names an image the container does not hold.
  (`tools/state-manifest.js`, `tests/state-manifest.test.js`)

- **The snapshot list survives a state with steps but no description.** The
  manager builds each row from a projection that carries `hasSteps` but not the
  `steps` array, and the row builder counted `it.steps.length`: a shareable
  state with hand-off steps and an empty description (`unix-v5-lp.state.zst`)
  threw inside the rebuild, so the list stopped mid-way and Load, Export,
  Rename, Share and Delete stayed disabled. The row now counts a projected
  `stepsCount`, and a failed listing leaves the controls as they were instead
  of surfacing as an unhandled rejection. (`src/snapshots.js`,
  `tests/snapshot-ui-selection.test.js`)

- **The idle hand-off waits the configured time.** `?idle-timeout=` is read as
  seconds, so a page hands over to `?idle-redirect=` after that much real
  inactivity instead of firing before the operator touches the machine.
  (`src/idle-manager.js`, `tests/idle-manager.test.js`)

- **ULTRIX-11 reaches multi-user.** The quick-boot scenario declares the two
  extra DL11 terminals (`userTerminals: 2` with `userTerminalTypes:
  ["vt100", "vt100"]`) and QuickBoot applies them as part of the hardware
  profile, so the image's `getty` lines find their cards instead of trapping the
  kernel (`trap type 0`, `panic: trap`). (`src/osboot.js`, `src/quickboot.js`,
  `tests/osboot.test.js`, `tests/e2e-osboot.js`)

- **The tube and the glass around it are one colour.** The surround, the
  inlined glass plate and the plain-text field follow the phosphor picked in
  CONFIG instead of the terminal type, so P4 reads white, P1 green and P3 amber
  — with no edge where the canvas meets the SVG backdrop, and without the hard
  2px rectangle the old halo filter drew around the picture. There is no glyph
  halo at all, in either rendering mode: a shadow around a thin glyph reads as
  a second contour of the letter, so the tube shows the phosphor in colour only.
  (`css/pdp11.css`, `src/terminal-core.js`)

- **LP11 composed characters print as paper, not as dark cells.** A driver
  builds a character its printer's type train lacks from two strikes in one
  column (Unix V5's `lpcanon()` prints `(` + BS + `-` for a `{`, backing the
  carriage up so the pair shares the column); the printer painted such a column
  as a solid dark cell and the paper copy kept only the modifier. The sheet now
  shows the two strikes over each other, and the composed character (`{`, `}`,
  `|`, `~`, `` ` ``) is what **Save .txt**, the **Print** document and the
  paper in a saved state carry, so a listing keeps its column alignment.
  (`src/lp11paper.js`, `src/g60printer.js`, `css/g60printer.css`,
  `tests/lp11-compose.test.js`)

- **An explicit device boot is the medium `bootDevice: "last"` replays next.**
  A boot from a Drive Assignments row (or any `boot({device})`) records its
  device with `LastBoot.remember()` after the ROM boot-mailbox promotion, so a
  manual `BOOT` typed at the `@` prompt no longer wins the "last" slot and the
  next start with `bootDevice: "last"` boots the device the row named; a
  scenario variant key (`rk1vt52`, `rk1tty`) resolves to its underlying device
  before it is remembered. (`src/pdp11.js`, `tests/boot-explicit-last.test.js`)

- **A CRT-console scenario starts with the console at normal size.** A saved
  console zoom left in the browser is no longer carried into a quick-boot
  scenario: a scenario whose console is a video terminal starts with
  `vt52Zoom` reset to `[false, false, false]`, so the cabinet is shown unzoomed
  instead of maximised. (`src/quickboot.js`)

### Removed

- **The legacy emulation stack is gone; the core machine layer is the only one
  left.** `src/iopage.js` — the single-file machine of some 5600 lines — is
  deleted, and with it the `?core=0` URL parameter: `pdp11.html` no longer
  branches on `window.__coreMode` and always loads the core stack (`src/core/`,
  `src/devices/`, `src/browser-machine.js`), the one the emulator already booted
  by default. An old `?core=0` link now boots the core machine instead of
  choosing a stack, and the documentation (ROADMAP item "Retire the legacy stack
  (?core=0)" closed) names a single machine layer.
  (`src/iopage.js`, `pdp11.html`, `docs/ARCHITECTURE.md`, `docs/machine-layer.md`,
  `docs/ROADMAP.md`, `docs/known-issues.md`, `README.md`)

- **One Node harness and one boot-test lane.** `tools/headless-boot.js` and
  `tools/legacy-tape-boot.js` are removed — headless work goes through
  `tools/headless-machine.js` only — and the stack-parity gate `e2e:os:legacy`
  leaves `tools/validate.js` and `package.json` together with the `--legacy` /
  `E2E_LEGACY` mode of `tests/e2e-osboot.js`. The tests that used to pin the
  legacy stack (DL11 transmit and receive, LP11, interrupt cycle, data loader,
  boot preset, disk path, disk store, static parity guards) run against the core
  stack, and `tests/e2e-diskstore.js` verifies the IndexedDB write-back on it.
  (`tools/headless-boot.js`, `tools/legacy-tape-boot.js`, `tools/validate.js`,
  `package.json`, `tests/e2e-osboot.js`, `tests/e2e-diskstore.js`)

## [0.4.0] - 2026-10-30

### Added

- **The Share dialog says it is working**: preparing a shareable state turns
  the Share item into "Preparing…" behind the spinner after 300 ms, the status
  line names the stage and the screenshot menu reports its own capture; a
  state that is ready sooner shows no indicator. (`src/snapshots.js`,
  `src/screenshot.js`, `css/pdp11.css`)

- **Service mode for museum exhibits.** A hidden maintenance screen
  (`?maintenance=1`, five clicks within two seconds on the version marker, or
  `--maintenance` on the desktop app) returns the emulator to the state it was
  delivered in: a confirmed **System Reset** stops the machine and wipes the
  persisted configuration, imported images, saved states and disk write-back
  overlays while the Share GitHub token survives, and **Close** returns to the
  exhibit with its URL parameters intact; every storage key in `src/` is covered
  by a drift test. (`src/maintenance.js`, `css/maintenance.css`,
  `src/snapshots.js`, `src/dragdrop.js`, `src-tauri/src/lib.rs`,
  `tests/maintenance-reset.test.js`)

- **The machine says why it stopped.** A guest `HALT`, the runaway-trap guard or
  a stop at 0/2/4 raises an operator toast carrying the address and the way out
  instead of a line in the developer console; the Panel icon keeps the reason in
  its tooltip and repeats the notice, a panel `STEP` stop stays silent, and the
  same event reaches the headless stack, so an XXDP diagnostic that HALTs fails
  with its PC rather than a 90-second hang. (`src/pdp11.js`,
  `src/halt-notice.js`, `src/panel-led.js`, `tests/halt-notice.test.js`)

- **Toasts for user-facing failures.** A bundled image that failed to load, a
  state that did not apply, an overlay that could not be restored or a failed
  fullscreen toggle now reach a toast instead of the console, with key-based
  deduplication; the queue rests between the bottom round buttons on every
  layout. (`src/toasts.js`, `src/pdp11-app.js`, `css/pdp11.css`,
  `tests/toasts.test.js`)

- **Scenario tab in the Quick Boot wizard.** Pre-built states from `states/`
  restore instantly the way a `?state=` link does, with a thumbnail that opens
  the shared lightbox; `tools/gen-state-manifest.js` derives
  `states/manifest.json` from the actual files and keeps previews as files under
  `states/previews/`, inside the startup budget. (`src/quickboot.js`,
  `src/lightbox.js`, `tools/gen-state-manifest.js`)

- **Self-describing machine states.** Every `states/*.state.zst` carries its
  name, one-line description and preview inside the container, so a Scenario
  card and the restore toast name the guest and a state opened from somebody
  else's `?state=` link describes itself too;
  `node tools/states-annotate.js --write` keeps re-exported states annotated.
  (`src/snapshots.js`, `tools/states-annotate.js`, `states/`)

- **Sharing a state in any form.** The Share dialog offers a `.state.zst`
  download, a text envelope on the clipboard or in a text file, a GitHub Gist
  helper and the system share sheet, which hands over the real file and falls
  back to the envelope text when the sheet refuses it; `Import` and `Export`
  became split-buttons carrying the clipboard, URL and text-file paths, and
  prompt for the whole file instead of a truncated one. (`src/snapshots.js`,
  `src/state-envelope.js`, `docs/STATE-FORMAT.md`)

- **Snapshot steps and guided restore.** A saved state can execute console steps
  before the operator takes control, and the Machine-state dialog's **Load**
  button offers **Load as shared state** beside the plain restore for states
  that carry a guide. (`src/step-engine.js`, `src/snapshots.js`)

- **Versioned state manifest and a newer-state warning.** States carry
  `schemaVersion` as SemVer plus the build that wrote them and a catalogue with
  SHA-256 integrity checks, `tools/convert-state-format.js` migrates the older
  layouts (legacy FNV-1a fingerprints included), a state from a newer MAJOR is
  refused with a reason, and a snapshot written by a newer yaPDP asks **Update
  to Latest / Open Anyway / Cancel**. (`src/state-format.js`,
  `src/state-frame.js`, `src/snapshots.js`, `tools/convert-state-format.js`,
  `tests/state-format.test.js`)

- **Games gallery.** A Games carousel beside Instant Run opens the emulator on a
  saved state with the guest already running — Lunar Lander, Space Invaders,
  Dungeon, Adventure and Time52, each described in the reader's language; the
  classic landing page mirrors both galleries in English.
  (`landing/src/components/GamesCarousel.tsx`, `landing/src/data.ts`,
   `index.html`)

- **One-click launch from gallery lightboxes.** An enlarged guest-OS, Instant Run
  or game screenshot offers its Run/Teleport/Play action in the React landing
  and in `index.html`; an image without a launch target stays view-only.
  (`landing/src/components/Lightbox.tsx`, `landing/src/components/OSCarousel.tsx`,
  `index.html`)

- **Delete image on the Storage page.** An imported image can be erased with its
  guest writes behind a confirmation that offers **Export first**, while Unmount
  only takes the medium out of the machine and bundled media is never offered
  for deletion. (`src/dragdrop.js`, `pdp11.html`, `tests/e2e-unmount-reboot.js`)

- **Drive bindings travel with a state.** A drive remapped on the Storage page
  survives saving, export, import and `?state=` teleporting and restores on a
  browser that never made the binding. (`src/mountmap.js`, `src/state-format.js`,
  `docs/STATE-FORMAT.md`, `tests/state-mountmap.test.js`)

- **User manual: new chapters and reference tables.** About yaPDP, Historical
  Fidelity and Limitations, a glossary rendered as `<dl>`, the keyboard-shortcut
  table, the every-CONFIG-option table, troubleshooting for six common failures
  and iframe embedding recipes; the landing page's guide carries the same
  topics and documents Share end to end, and a test holds its topic count to the
  manual's. (`docs/manual/`, `landing/src/components/UserManual.tsx`,
  `tests/landing-manual-coverage.test.js`)

### Changed

- **The desktop app keeps its content next to the executable.** Machine states
  and both variant manifests install into the resource directory like the disk
  and tape images, so the executable no longer carries them, the Full installer
  offers every Scenario card and every image it ships, and the Minimal build
  reads only the inventory it ships. (`tools/build-desktop.js`,
  `tools/desktop-manifests.js`, `src-tauri/src/lib.rs`, `src/tauri-bundled.js`)

- **A machine state carries the whole configuration, except the sound.** A
  restore applies console, user terminals, LP11, VT11, widths, teletype speed,
  zoom, glow, phosphor and backdrop, a page reload happens only when the device
  set differs, a teleport asks nothing and offers the viewer's own
  configuration later from the **Reboot** / **Bootstrap now!** dialog, and the
  two sound settings belong to the person at the keyboard. (`src/viewer-config.js`,
  `src/config-apply.js`, `src/snapshots.js`, `src/pdp11-panel.js`)

- **Auto-boot becomes a three-way Boot device.** CONFIG's Behaviour tab and both
  confirmation dialogs choose between `none`, `interactive@` and `last`; the
  Boot ROM records the device it booted in an I/O mailbox so `last` needs no
  typed command, and an old boolean `autoBoot` migrates one-for-one. The select
  is present in every **Reboot** / **Bootstrap now!** dialog, including the one
  opened by the configuration-rollback offer. (`src/config.js`,
  `src/last-boot.js`, `src/boot-mailbox.js`, `macro-asm/boot.mac`,
  `src/pdp11-panel.js`)

- **Panel and Storage controls moved.** STATE sits beside the magic wand, the
  Screenshot button is offered on the machine pages only, and the four Storage
  lists share one fixed footprint that keeps each button on its row while a
  long image name is shortened in the middle and readable as a tooltip.
  (`src/pdp11-panel.js`, `css/pdp11.css`, `src/dragdrop.js`)

- **The "state was not restored" dialog explains itself.** It says the machine
  was left untouched, names each disk as CONFIG does, shows an eight-digit
  identity with the full digests behind **Technical details**, and offers
  **Keep it** / **Delete this state** on one wrapping row. (`src/snapshots.js`,
  `css/pdp11.css`)

- **Mounted images say why an image has no Export entry.** Pristine bundled
  media is marked "· nothing to export" where it is mounted, so the rule reads
  as a rule instead of a missing feature. (`src/dragdrop.js`, `pdp11.html`)

- **The LP11 sheet looks like the paper it emulates.** The green-bar tile and
  the black feed holes run to the fold, 22 holes on the machine's 11-inch sheet
  keep the perforation continuous, the sheet prints landscape with the machine's
  own character cell (6 LPI at 10 pitch) and 66 lines to a sheet, the Print
  preview agrees with the Printer page at any column count, double-struck text
  prints bold and an underscore strike underlined. (`src/lp11paper.js`,
  `css/g60printer.css`, `tests/lp11-print.test.js`)

- **Lunar Lander moves to Games and opens mid-descent**, with the light-pen
  how-to as its caption. (`landing/src/data.ts`, `index.html`,
  `states/lunar-lander.state.zst`)

- **Panel actions confirm themselves.** Pause/Resume reports "Emulation paused"
  or "Emulation resumed" and Reboot reports "Rebooting…" once the action is
  confirmed. (`src/pdp11-panel.js`)

- **Landing carousels loop.** The guest-OS, Instant Run and Games galleries carry
  on past the first and last card in both directions, by arrow or by swipe.
  (`landing/src/hooks/useWheelScroll.ts`, `landing/src/hooks/wheelMath.js`,
  `landing/src/components/OSCarousel.tsx`, `landing/src/components/InstantRun.tsx`)

- **The printed manual reads like a book.** Running header and footer (product,
  document, edition, page number, translated in the Russian edition), a
  two-column subject index and the same dotted leaders in the table of contents,
  internal links that resolve after the pdf-lib merge, black-on-paper glossary
  terms and floating-button captions, and no link underlines in the PDF text
  layer. (`tools/build-manual.js`, `tools/build-manual-pdf.js`,
  `tools/manual-template-head.html`)

- **Landing lightboxes show a clean caption and keep the launch action on
  screen** on short viewports and at high display scaling.
  (`index.html`, `landing/src/components/Lightbox.tsx`)

- **The documented download sizes are the 0.4.0 ones** — Minimal 33.9 MB NSIS /
  35.0 MB MSI, Full 119.7 MB / 120.5 MB, portable `yapdp.exe` ≈37 MB — measured
  on the Windows build and carried consistently through `docs/BUILDING.md`,
  `docs/RELEASING.md`, the manual (EN and RU), `README.md`, the classic landing
  page and the React landing data. (`docs/BUILDING.md`, `docs/RELEASING.md`,
  `docs/manual/desktop.md`, `docs/manual/ru/desktop.md`, `README.md`,
  `index.html`, `landing/src/data.ts`, `landing/src/components/UserManual.tsx`)

### Fixed

- **The RSTS V06C-03 scenario card carries a preview.** The browser exporter
  re-arms the console render counters after the profile reload and waits for
  the teletype to stop printing before the shot, so the picture and the
  restored machine show the same moment. (`tools/export-state-browser.js`,
  `states/rk2-ready.state.zst`, `states/previews/`, `states/manifest.json`)

- **One share build serves every action of the split button**: a second click
  joins the build in flight, every button returns once it finishes and a
  failed preparation is reported in the dialog. (`src/snapshots.js`,
  `tests/share-busy.test.js`)

- **Packing a state reuses the image digests recorded at mount time**: the
  state export, the device export and the share dialog hand them to `pack()`,
  which hashes only the blobs it was not handed a digest for.
  (`src/state-format.js`, `src/snapshots.js`,
  `tests/state-pack-digests.test.js`)

- **Sharing a state reaches the messenger in one tap**: the share sheet is
  handed the state as a `.txt` attachment first, then the `.state.zst`
  container, the share text and finally the clipboard, a self-contained guest
  included, and a channel the platform refused is remembered for the session.
  (`src/snapshots.js`, `tests/share-payload.test.js`, `tests/e2e-share.js`)

- **Powering on with the Boot device set to None rests the CPU halted**
  instead of executing zeroed memory, and the dead end is reported as a
  warning naming the missing boot device. (`src/pdp11-app.js`,
  `src/halt-notice.js`, `tests/halt-notice.test.js`,
  `tests/e2e-poweron-no-boot.js`)

- **The command strips' "More…" menu opens above the floating controls**: a
  fixed overlay placed from the button's own rect, clear of the round State /
  Quick Boot / Pause / Reboot buttons and clamped into the viewport.
  (`src/action-overflow.js`, `css/pdp11.css`, `tests/action-overflow.test.js`,
  `tests/mobile-css.test.js`)

- **The Pause / Resume control is visible on a phone**: Pause keeps its own,
  leftmost inset below 768 px, where the narrow-screen layout used to give it
  and Reboot the same one. (`css/pdp11.css`,
  `tests/console-button-layout.test.js`)

- **The Share dialog's buttons stay flush on a phone**: Cancel and Create
  Shareable State share the dialog's action row, whose gap spaces the wrapped
  lines evenly. (`src/snapshots.js`, `tests/mobile-css.test.js`)

- **The machine no longer switches itself on when a page loads.** Power at
  startup comes only from the `powerOn` configuration option, so a factory state
  is a machine at the POWER OFF detent instead of a CPU executing zeroed memory
  and raising "halted at 000002" on every reload. (`src/pdp11-panel.js`)

- **Unmount keeps the operator's image, and the disk boots again.** Unmount only
  takes the medium out of the machine — the stored copy and the drive binding
  stay — the disk provider streams `media/<url>.zst` again once the bytes leave
  the mount table, and an image that is genuinely unreachable raises the "Image
  load interrupted" dialog instead of a halted CPU. (`src/dragdrop.js`,
  `src/browser-machine.js`, `tests/e2e-unmount-reboot.js`)

- **The Storage page lists the disks the machine is actually running from**,
  rebuilt when the page opens and when a restore finishes, with a counter that
  matches the list. (`src/dragdrop.js`, `src/snapshots.js`,
  `tests/storage-mounted-refresh.test.js`)

- **The PTR11 reader behaves like the hardware.** A reset clears the registers
  and leaves the tape loaded with its position, REWIND returns to the first
  frame, `eject()` is the one path that empties the reader, and a raw
  `lander.ptap` boots under `bootDevice: 'last'` because a paper tape tries the
  raw file before `.zst`; the legacy `?core=0` stack no longer crashes on a
  `.ptap.zst` fallback. (`src/devices/ptr11.js`, `src/iopage.js`,
  `src/browser-machine.js`)

- **A restored state no longer types the previous state's commands.** Steps, the
  description, the button label and the screenshot come only from the state
  being loaded, so a URL restore cannot inherit session metadata, and the paper
  is cleared when the restored state carries none. (`src/snapshots.js`,
  `src/quickboot.js`)

- **`?state=` links no longer reload-loop or mount their images twice**, and the
  "Restoring the machine state…" toast is raised before the state is fetched,
  with the state's description kept in the balloon until OK.
  (`src/snapshots.js`, `src/quickboot.js`, `tests/e2e-state-deeplink.js`)

- **A snapshot keeps the disk's write-back overlay across export and import**,
  so a state exported to a file and imported back no longer comes up with a
  corrupted file system, and every reader accepts the frame the writer used —
  zstd, gzip or bare. (`src/snapshots.js`, `src/diskstore.js`,
  `src/state-frame.js`, `tools/state-io.js`)

- **A restored VT11 display keeps running.** The display processor restarts with
  its blink timer and light-pen tracking whenever the saved status says it was
  running, the pointer stays visible over the tube, and a hover reads exactly
  where the pointer is because the canvas border is out of the mapping.
  (`src/vt11.js`, `tests/vt11.test.js`)

- **A restored state brings the front panel back with the machine.** The POWER
  LOCK position, both rotary switches and three toggles restore with the CPU, a
  state written before that block restores powered on, and a Quick Boot powers
  the machine on instead of booting it behind a dead panel.
  (`src/state-format.js`, `src/pdp11-panel.js`, `tests/panel-state.test.js`)

- **The LP11 job copy keeps every glyph and every page break.** A TAB only moves
  the carriage, an overstrike only adds ink, a form feed ends its sheet in the
  printed document and as the `\f` sentinel of **Save .txt**, a job that fills
  66 lines still gets its perforation, and a job ejected early prints as a whole
  sheet. (`src/lp11paper.js`, `src/devices/lp11.js`, `src/g60printer.js`)

- **A restored printer page comes back on the paper's character grid**, so a
  printed picture keeps the proportions it was printed with.
  (`src/g60printer.js`)

- **Sharing and importing states work in every path.** The file picker imports
  again (text envelopes included), a screenshot pastes into the Share dialog
  from the native clipboard, the snapshot name is escaped before it reaches the
  modal markup, and a plain export no longer fails on an image whose bytes are
  not loaded. (`src/snapshots.js`, `src/pdp11-app.js`,
  `tests/snapshot-escape.test.js`)

- **The preparing balloon fits a phone in both orientations** — it spans the
  window, never wraps, is height-capped and scrolls, and the screenshot is
  capped to the viewport. (`css/pdp11.css`,
  `tests/preparing-toast-layout.test.js`)

- **Screenshots are saved on a black background**, matching the dark colour
  scheme instead of framing the emulator on white. (`src/screenshot.js`)

- **A gallery deep link no longer traps a first-time visitor behind the first-run
  hint.** The hint stands down on a deep link, and any dialog the system raises
  on its own hands the machine back to the operator before it appears.
  (`src/onboarding.js`, `src/quickboot.js`, `tests/overlay-during-autoload.test.js`)

- **The Quick Boot input gate keeps operator input out of an autoload without
  locking the machine.** Events are exempted only for visible modals, focus left
  on a hidden chooser cannot leak keystrokes, host controls stay operable, and
  scheduled steps suspend during a pause and resume with their remaining delay.
  (`src/quickboot.js`, `src/step-engine.js`, `tests/quickboot-input-gate.test.js`)

- **The Machine-state dialog keeps its selection and its Export menu.** A
  refresh keeps the chosen snapshot or selects the one just saved or imported,
  and the Export arrow is enabled from the start. (`src/snapshots.js`,
  `tests/snapshot-ui-selection.test.js`)

- **The landing guide's contents and search list only chapters it renders**,
  so About yaPDP, Glossary and Historical Fidelity scroll to their chapter.
  (`landing/src/components/UserManual.tsx`,
  `tests/landing-manual-coverage.test.js`)

- **Desktop: the fullscreen toggle no longer reports a failure** that did not
  happen, and the stale icon refresh is gone. (`src/fullscreen.js`,
  `tests/fullscreen.test.js`)

- **Desktop: the Minimal build no longer reports images it does not ship.**
  The startup mount reads the staged manifest of the selected variant instead of
  the Full inventory. (`src/tauri-bundled.js`,
  `tests/desktop-manifests.test.js`)

## [0.3.0] - 2026-09-30

### Added

- **Image downloads show their progress.** While a disk or tape image streams
  over the network — quick-boot autoload, a manual `BOOT`, or a mount — a thin
  gold strip at the bottom of the window reports "Loading N%". It reads the
  transfer as it arrives, falls back to an indeterminate sweep when the host
  content-encodes the `.zst` (GitHub Pages serves it as gzip) or sends no
  Content-Length, and stays out of the way: `pointer-events:none`, hidden for
  sub-150ms loads, respecting `prefers-reduced-motion` and the phone's safe
  area. (`src/media-progress.js`, `src/browser-machine.js`, `src/iopage.js`,
  `css/pdp11.css`; pinned by `tests/media-progress.test.js`)

- **A `?boot=` link now checks that the build actually ships the image.** A
  deep link naming a real scenario whose image this deployment does not carry no
  longer starts a boot that is bound to fail on the mount (the image-load error,
  long after the link looked fine): the emulator waits for the build manifest —
  the same list the quick-boot wizard's own list is filtered through — and,
  when the image is missing, explains it in the same dialog as an unknown key.
  The wait is bounded: a manifest that never resolves (an ad-hoc host, `file://`,
  a failed fetch) proves nothing and the boot proceeds, exactly as before. A
  mounted image still makes its scenario bootable without a manifest, and paper
  tapes stay available in every build. (`src/quickboot.js`; pinned by
  `tests/os-gallery-run.test.js` and `tests/e2e-quickboot-deeplink.js`)

- **Every guest OS in the landing galleries boots in one click.** Each tile on
  the classic landing page and in the SPA landing carries a RUN button that
  opens the emulator with `pdp11.html?boot=<device>` and starts that operating
  system through the quick-boot path: the scenario's own boot command, its typed
  steps and its machine profile — console type, LP11 printer, VT11 display — are
  applied, so the guest comes up on the hardware it expects. A key that names no
  scenario — or a link that arrived without one — boots nothing and shows a
  dialog in the style of the image-load error, naming the key and offering the
  quick-boot list, so a stale link explains itself. (`src/quickboot.js`,
  `index.html`,
  `landing/src/App.tsx`, `landing/src/data.ts`,
  `landing/src/components/OSCarousel.tsx`,
  `landing/src/components/LiveEmulatorModal.tsx`; pinned by
  `tests/os-gallery-run.test.js` and `tests/e2e-quickboot-deeplink.js`)

- **The headless console tool can save a guest's disk back to a file.**
  `headless-term` gains `:save-disk <file>`: it drains the write-back overlay
  (a guest's changed blocks sit in the disk service's cache until a flush) and
  writes the whole image, so work done inside a guest — a rebuilt kernel, an
  edited `/.profile` — survives the run instead of dying with the process.
  (`tools/headless-term.js`; pinned by `tests/headless-term.test.js`)

- **Disks and tapes can be mounted onto a chosen drive.** The Storage page
  lists every mounted image with its binding ("image -> DRIVE") and gains an
  "Assign to drive" control: pick a mounted image, pick a drive
  (rk0-rk7, rl0-rl3, rp0-rp4, ra0-ra3, tm0-tm2), press Bind — the drive then
  reads that image and the guest boots it from there. Choosing "-- not bound --"
  detaches the image and returns the drive to the file-name convention. An image
  whose size does not fit the chosen controller (e.g. an RP06 image on an
  RK05-only RK11) is refused, with the mismatch explained, unless the operator
  takes the explicit "Assign anyway" path. Controllers ask a drive -> image-url
  table for their image instead of building the name from the unit number, and
  bindings are remembered between sessions. (`src/mountmap.js`,
  `src/drive-geometry.js`, `src/dragdrop.js`, `src/devices/rk11.js`,
  `src/devices/rl11.js`, `src/devices/rp11.js`, `src/devices/uda50.js`,
  `src/devices/tm11.js`, `src/iopage.js`, `src/browser-machine.js`,
  `src/osboot.js`, `css/pdp11.css`, `pdp11.html`)

- **On a phone the operator command rows keep their frequent actions at one tap
  and fold the rest into a "More…" menu.** Every command strip the touch layout
  docks is measured, and only a row that really cannot fit the screen folds its
  rare commands: the Model 33 keeps Tear tape / Tear paper and folds Save tape /
  Load tape / Remove tape; the LP11 console keeps ON LINE and folds TOP OF FORM /
  PAPER FEED; the printer keeps Print and folds Save .txt / Tear paper; the front
  panel keeps Bootstrap now! and folds Help Me!. A desktop and a wide tablet are
  untouched. This replaces the sideways-scrolling strip, whose commands past the
  edge had no affordance. (`src/action-overflow.js`, `src/touchzoom.js`,
  `src/pdp11-app.js`, `css/pdp11.css`, `pdp11.html`)

- A **Force PDP Output Uppercase** CONFIG option (Equipment tab, on by default)
  prints the console teletype's output in upper case: a real Model 33 ASR has no
  lower-case type, so a loader that writes lower case cannot put those letters on
  the paper. The punched tape keeps the raw code — reading such a tape in LOCAL
  prints upper case while LINE delivers the original lower case to the machine —
  and a VT52 console, which prints both cases, is unaffected. Applied
  immediately. (`src/config.js`, `src/g60printer.js`, `src/pdp11-app.js`,
  `pdp11.html`)

- A floating **VT52 zoom** button hides the cabinet and grows the tube to the
  largest 4:3 box the window allows, clearing the corner controls. The state is
  per terminal (console TT0, TTY 1, TTY 2) and persisted between sessions; the
  button is hidden where no VT52 terminal is shown, and its icon mirrors the
  current state. (`src/vt52zoom.js`, `src/config.js`, `css/pdp11.css`,
  `pdp11.html`)

- **A phosphor choice for the VT100's tube: P4 white or P1 green.** The white
  phosphor is the one the VT100 was introduced on in 1978 and the only tube the
  DECscope ever shipped with; green is what late-1970s and 1980s terminals are
  known for, and the project's green is muted rather than the bright shade of
  period film. The option belongs to the VT100 alone — the VT52 pins P4 through
  its dialect's power-on state, because it was never sold in another phosphor —
  which is exactly what the dialect seam is for: the engine stores the palette
  and the dialect decides whether it may change. The choice is applied and saved
  the moment the radio moves, so it needs neither Apply nor a reload.
  (`src/config.js`, `src/terminal-core.js`, `src/vt52.js`, `src/dialect/vt100.js`,
  `src/pdp11-app.js`, `css/pdp11.css`, `pdp11.html`)

- **Double click on a terminal screen toggles zoom**, the same action as the
  floating button. Counted from two `click`s inside 400 ms rather than taken from
  `dblclick`: the tube is a canvas with `user-select: none` and Chrome does not
  raise a `dblclick` over it (measured — both clicks arrive, the composite event
  never does). The gesture names its own terminal, so a double click on TT1 does
  not zoom the console. (`src/pdp11-app.js`, `src/vt52zoom.js`)

- **The emulator now works on phones and tablets.** A touch device has no
  physical keyboard, so the VT52/VT100 terminals gain an on-screen one: tapping a
  tube focuses an invisible textarea that raises the system keyboard, and the
  typed bytes reach the machine through the same paths as a physical keyboard.
  The Model 33 ASR keeps its own drawn keycaps — the printed ones plus
  CTRL/SHIFT/REPT/BREAK/HERE IS on the punch keyboard — and never raises the
  system keyboard: a phone's keyboard cannot latch SHIFT or CTRL. Typing is
  delivered keystroke by keystroke,
  including while an Android keyboard composes the word it is about to commit. A
  **special-key bar** covers what an
  on-screen keyboard will not give up: CR (its Enter arrives as an IME action, if
  at all), ESC, TAB, BS, RUBOUT and the control codes ^C/^D/^Z/^S/^Q, with a
  latching CTRL that sends the next character as its control code (Ctrl+C =
  0x03, exactly the hardware arithmetic). The bar docks under the navigation bar,
  shows on the VT52/VT100 pages only — the terminals with no keys of their own —
  and types into the terminal whose page is on screen, canvas or text mode.
  **Two fingers zoom and pan the machine pages** (the front panel,
  the Model 33 rig, the VT52/VT100 cabinets, the LP11 and the VT11), which is the
  emulator's own gesture and therefore also works where the browser has no page
  zoom at all — a home-screen app or a desktop WebView. The zoom is anchored
  BETWEEN THE FINGERS (the detail under them stays under them, so pinching and
  dragging happen in one movement) rather than growing out of the page's corner;
  where the browser does
  zoom the page (a tab, the landing page's iframe) the module sees the visual
  viewport move and steps aside, leaving that behaviour alone. The view returns
  to 1:1 when the operator leaves the page. The operator CONTROLS of those pages
  — the Model 33's button row, the printer's console and Print/Save row, the
  front panel's action buttons — are not part of the picture: they are moved into
  a layer that carries the inverse of the zoom, so they keep their own size and
  place while the machine grows behind them. On a touch device they dock as the
  FIRST row, at the very top, with the round floating buttons (Reboot/State left,
  Quick Boot right) moved below them — the machine's own controls read first, the
  application's chrome second — and a page whose machine has no controls of its
  own keeps the round buttons at the top rather than leaving an empty strip. The
  page declares a **mobile
  viewport** (`width=device-width`, with pinch-zoom left enabled): without it a
  phone laid the emulator out at the browser's ~980 px desktop fallback, where
  the media block below never matched and the page could not be zoomed. The
  layout is driven by the POINTER, not by the width: the bar belongs to a coarse
  pointer, so it is there in landscape too (844 px wide, where the width-based
  block no longer applies) and everything anchored to the bottom edge is lifted
  by the MEASURED stack height at every width. The navigation bar, the
  special-key bar and the window height are measured rather than assumed, because
  a phone's `100vh` and the visual viewport a fixed element anchors to are not the
  same edge, and the measurement counts only what sits in the bottom half — in
  landscape the navigation is a rail down the left edge, which is not a bottom
  bar. Below 768 px the navigation sidebar becomes a compact bar along the bottom
  edge and the CONFIG/Storage tabs wrap instead of running off the screen. The
  emulator's state and timing loops are untouched.
  (`src/mobile-input.js`, `src/mobile-keys.js`, `src/touchzoom.js`,
  `src/pdp11-app.js`, `css/pdp11.css`, `pdp11.html`,
  `tests/e2e-mobile-input.js` — `npm run e2e:mobile`, in `validate`)

- **The user manual is generated from one Markdown source.**
  `npm run manual:build` writes both pages plus `landing/src/data/manualData.ts`
  in one run, and `npm run manual:check` fails when a committed page drifts from
  the Markdown. (`tools/build-manual.js`, `tools/manual-template-head.html`,
  `manual.html`, `tests/manual-generation.test.js`)

- **An end-to-end suite for the VT100 terminal itself** (`tests/e2e-vt100.js`,
  `npm run e2e:vt100`). The guest-boot suite already boots RT-11 on a VT100
  console, but it watches the GENERATED output — it would pass just as happily if
  the VT100 never drew a cabinet, or drew the DECscope's. This one asserts the
  terminal the way an operator sees it, on a machine holding a VT100 console plus
  a DECscope on tty1 and a VT100 on tty2, so every check compares the two
  dialects rather than trusting one: the rig's dialect and artwork, the canvas
  filling the tube, the phosphor reaching the VT100 and NOT the DECscope, reverse
  video flipping the DECscope and NOT the VT100, the key click belonging to the
  VT100 alone, zoom by button and by double click (including the marker-offset
  regression), and the terminal types surviving validation and driving what the
  machine actually builds. It runs in `validate` next to the other e2e suites.

- **A startup loading gate holds the first frame.** The overlay is inline in
  `pdp11.html`, so the very first painted frame already covers the page, and it
  is lifted only when the Model 33 artwork markers, the terminal artwork markers,
  the first-screen webfonts and `media/manifest.json` are ready: before this the
  CSS fallback artwork painted first and the real art, the fonts and the manifest
  replaced it piece by piece, so a slow link showed two different machines in a
  row. Sounds, the machine-room photo, alternative panels and the disk/tape
  images keep loading behind the gate — none of them is needed for the first
  screen. Every source is best-effort (a failure resolves its slot instead of
  hanging) and a 15 s ceiling lifts the gate regardless. (`src/loading-gate.js`,
  `pdp11.html`, `src/pdp11-app.js`, `css/g60printer.css`)

- **Batch YouTube publishing for the demo videos.** The assembled clips can now
  be published to the project's playlist with one command —
  `npm run youtube:publish` (alias `npm run youtube-public`) — each with a
  generated description (clip summary + chapter timestamps + project links +
  hashtags), its `.srt` attached as captions and an entry in the configured
  playlist. The default set is the `featured` whitelist in the new
  [`tools/youtube-meta.json`](tools/youtube-meta.json); `--all` publishes every
  clip, `--reel` adds the full reel, and clip names/directories (`npm run
  youtube:publish -- video/`) select a subset. Publishing is idempotent
  (`video/youtube-state.json` records video ids and sidecar progress) and
  quota-aware: the Data API grants 10 000 units/day while one upload with
  captions and a playlist entry costs 2 050, so a run plans a batch (`--limit`,
  `--budget`) and `--resume` finishes the rest after the quota resets, with
  `--dry-run` printing the plan without calling the API. The assembler now also
  writes `video/youtube-manifest.json` (per-clip title/description/tags plus the
  sidecar paths), keeping the publish metadata single-sourced in
  [`tools/assemble-video.js`](tools/assemble-video.js). Authorisation is a
  one-time `npm run youtube:auth` (OAuth loopback flow, refresh token in the
  gitignored `.youtube-token.json`); `--whoami` and `--list-playlists` verify
  the channel and find the playlist id. Logic lives in
  [`tools/youtube-util.js`](tools/youtube-util.js) /
  [`tools/youtube-publish.js`](tools/youtube-publish.js), the setup and the
  quota rules are documented in [`docs/YOUTUBE.md`](docs/YOUTUBE.md), and the
  behaviour is pinned by `tests/youtube-util.test.js` +
  `tests/youtube-publish.test.js`.

- **Demo-reel voice-over narration on the title cards.** `tools/assemble-video.js`
  now speaks the intro, every clip's title card and the outro with a generated
  English narration (`tools/voicer.js`, Kokoro-82M or Windows SAPI);
  the WAVs are cached in `video/voice/` (rebuilt with `--voice-regen`, and the
  light reverb / pseudo-stereo added to the dry mono voice can be disabled with
  `--no-voice-reverb`). The intro card waits a beat (~3 s, until its title
  has fully faded in) before the voice starts. A card whose narration is
  longer than its default duration is stretched — freezing the last fully
  visible frame (just before the card's fade-out), so the speech never runs
  on an already-blackened screen — until the narration (plus its reverb tail)
  fits entirely, and the background music is ducked while it plays. The pure
  timing helpers live in `tools/reel-voice-util.js` with unit tests in
  `tests/reel-voice.test.js`.

### Changed

- **The quick-boot autoload hands the machine back on request.** While the
  wizard types its boot sequence the toast says "Autoloading in progress…" and
  carries a "Take control!" button. Until the sequence finishes the WHOLE
  interface is locked — the teletype and the VT52/VT100 terminals ignore the
  keyboard, the front-panel switches do not move and pointer clicks do not reach
  the page — so the only way out is the "Take control!" button. The lock keeps a
  stray keystroke from racing the wizard's bytes into the console. The toast
  carries the same
  spinner as the startup loading gate, so a thick image crawling over the
  network never reads as a hung machine. It wears the gate's status palette (a
  dark panel with a gold accent) instead of an error red, which stays reserved
  for the image-load dialog. (`src/quickboot.js`, `css/pdp11.css`; pinned by
  `tests/quickboot-input-gate.test.js`, `tests/mobile-css.test.js` and
  `tests/e2e-quickboot-take-control.js`, which clicks the real button in a real
  browser)

- **The front panel is monochrome red, the way a real 11/70 panel is.** All 64
  lamps — 22 address, 16 data, 26 status — share one lit red (`--ledColor`: a
  bright core, `#ff3a00`, deepening to a dark rim, `#8f0f00` — that ramp is what
  gives a lamp its volume — with no blue anywhere) and one dim unlit lens
  (`--ledOffColor`, `#0e0500`), and every lamp rule reads those two variables, so
  the panel has a single source of colour. The lens is also shaded as a dome (a
  lit top-left edge, a shaded bottom-right one, plus a tight halo while lit), so
  a lamp reads as a dome rather than a flat disc without a second hue creeping
  in. A lamp is switched by the `.lit` class instead of being hidden, so an
  unlit lens stays visible exactly as on the machine, and a lamp the machine has
  lit is lit on screen from the first frame. (`css/pdp11.css`, `src/pdp11.js`;
  pinned by `tests/panel-lamp-css.test.js` — the 64-lamp count and the
  one-source-of-colour rule — and by `tests/e2e-panel-lamps.js`, which holds all
  64 lamps against the panel's own mask on the running machine, under LAMP TEST
  and with the machine powered off)

- **The BSD 2.11 image ships a leaner, networkless kernel.** Its console runs
  `2.11 BSD UNIX #1` built from the `YAPDP` configuration — `INET`, `NETHER` and
  `NSL` off — so no network devices attach and no network daemons start: the
  boot says `Assuming non-networking system`, `ps` shows no
  `inetd`/`rwhod`/`syslogd`, the kernel is 8.9 KB smaller (`/unix` 153723 ->
  144782 bytes), 119 KB more memory is free and the console reaches `login:` in
  about 80 s instead of ~160 s. The machine is `yapdp.local`. The console's terminal
  type is declared in `/etc/ttys` (`vt100`) — the system-level place where 2.11
  BSD sets `TERM`, which is what makes a full-screen program scroll the way a
  VT100 does — and `/.profile` keeps the image's own `stty dec` (the DEC CRT
  modes, so a typed Backspace erases on screen instead of echoing `^H`) plus the
  `^H` erase character the operator keyboard sends, the search path (now
  including `/usr/games`) and the home directory; the image's own profile is kept
  beside
  it as `/.profile.orig`. The image answering for itself also retires the two
  commands the BSD 2.11 Quick Boot profile used to type after the login
  (`stty erase` and `TERM=vt100`): the wizard starts the kernel and logs in, and
  a guest brought from elsewhere is taught by the operator, not silently.
  (`media/rp1.dsk.zst`, `docs/ExampleBoots.md`, `src/osboot.js`)

- **The operator's hand-written "Help Me!" sticky note no longer costs the front
  panel any size.** The note is taped beside the cabinet, and because the
  cabinet is centred it reserved its own width on BOTH sides — so on a narrow
  window, or at a high UI zoom, showing the note shrank the whole panel. When it
  does not fit beside the cabinet it now moves above or below it instead,
  whichever side has more room (the band the machine's own pinned controls
  occupy on a touch device is not counted as free room), where it costs height
  only and never width. The note keeps its tilt and its gap to the cabinet, is
  centred on it, and stays inside the page rather than being clipped.
  (`panelStickerSide()` / `panelFitScale()` in `src/pdp11-app.js`,
  `.panel-sticker.sticker-above` / `.sticker-below` in `css/pdp11.css`; covered
  by `tests/panel-scaling.test.js` and `tests/e2e-mobile-input.js`, which
  measures that the panel keeps the same width with the note shown as with it
  hidden on a phone, and keeps its full size on a wide window)

- **The generated documentation is a build product, not a tracked file.** The
  repository holds the Markdown sources (`docs/manual/*.md`, `docs/manual/ru/*.md`,
  `docs/devlog/*.md`) and the two page templates; `manual.html`, `manual_ru.html`,
  `devlog/` (pages, index and `feed.xml`) and the landing's data modules
  (`landing/src/data/manualData.ts`, `landing/src/data/devlogData.ts`) are built
  from them and covered by `.gitignore`. Every consumer builds them first: the
  Pages deploy runs `npm run docs` before it assembles the site, and `landing/`
  regenerates its data in a `prebuild`/`predev` hook, since it imports the modules
  and cannot compile without them. The published manual, the devlog pages and the
  landing's content are therefore generated from the sources at deploy time, so a
  page can no longer be published stale; the manual and devlog guards generate
  their output in memory and thus test the sources rather than a checked-in copy.
  (`.gitignore`, `package.json`, `landing/package.json`,
  `.github/workflows/pages.yml`, `tests/manual-generation.test.js`,
  `tests/devlog.test.js`, `tools/build-devlog.js`, `docs/BUILDING.md`)

- **The printable manual (`manual.pdf`, `manual_ru.pdf`) is rebuilt on every site
  deploy and attached to every draft release.** It is rendered from the same pages
  the site serves, so the release carries the manual that matches what the reader
  sees — its own cross-references included, the Russian edition's among them.
  (`.github/workflows/release.yml`, `tools/build-manual-pdf.js`,
  `docs/RELEASING.md`)

- **The quick-boot wizard puts the teletype on LINE before it types.** Its steps
  go straight into the machine's console input, but the machine's answers only
  reach the teletype paper on LINE — with the CCU left in OFF or LOCAL a freshly
  booted guest showed nothing at all, which read as a hung machine. The wizard
  also stops a feeding reader tape (START, and AUTO where the guest's own X-ON
  can start it), so its bytes cannot land in the middle of the boot.
  (`src/quickboot.js`)
- **The second user terminal is filled after the first, not around it.** TT2's
  select is disabled while TT1 says None, and clearing TT1 clears TT2 with it.
  The earlier behaviour filled TT1 behind the operator's back when TT2 was
  chosen, which worked but asked them to trust a field they had not touched; a
  slot that cannot be used says the same thing without the surprise. The two
  selects also sit as one pair now, with the hint on its own line beneath them.
  (`pdp11.html`, `css/pdp11.css`, `src/pdp11-app.js`)

- **The Equipment tab is driven by selects, and a terminal's number is derived
  from its type rather than set beside it.** The console terminal and the
  teletype speed became drop-downs like the rest of the form, the speed options
  are named by their rate (10 chars/sec — authentic, 33 — accelerated) with the
  authentic one spelled out in the hint, and the separate user-terminal COUNT is
  gone: TT1 and TT2 each name themselves (`None | VT52 | VT100`) and the number
  of terminals is read off them. A count and a list can disagree, and did — a
  value left in TT2's select while the count said 1 claimed a terminal the
  machine did not have. TT1 must be filled before TT2, so a terminal numbered 2
  with none numbered 1 is now impossible by construction. The CRT-effects copy
  no longer claims VT52: the effect covers every terminal screen.
  (`pdp11.html`, `src/pdp11-app.js`)

- **A rig states its dialect once, and everything follows from it.** The cabinet
  file, the phosphor, the reverse-video switch, the key click and the zoom tube
  numbers each used to work out "which terminal is this" on their own — from a
  getter, a CSS class, a markup attribute or a proxy for one — and eight separate
  bugs this session came out of those copies disagreeing. A rig now carries
  `data-dialect="vt52|vt100"`, stamped by `initVT52Page` from the same table that
  names its initializer and artwork, and the stylesheet, the artwork loader and
  the marker rules all read that instead of a proxy. `data-artwork` disappears
  from the CSS entirely. (`pdp11.html`, `src/pdp11-app.js`, `src/terminal-core.js`,
  `css/pdp11.css`)

- **The key click belongs to the VT100.** It was offered to the DECscope as
  period flavour, but the DECscope's keyboard was mechanical and had no such
  setting — the VT100 is the terminal with a key-click option. The hook now
  receives the unit that was typed on and asks that terminal whether it takes a
  click at all: a DECscope stays silent even with the option on. The CONFIG field
  reads "VT100 key click" and dims when no VT100 is installed, like the phosphor
  field. (`src/config.js`, `src/pdp11-app.js`, `src/terminal-core.js`,
  `src/vt52.js`, `src/dialect/vt100.js`, `pdp11.html`)

- **A terminal's capabilities are now stated by the terminal.** The two dialects
  share one registry, so "reachable through `vt52Get()`" stopped meaning "is a
  VT52" — and the CONFIG switches for phosphor and reverse video leaked onto
  whichever terminal happened to sit on the unit. Each dialect now declares what
  it accepts (`acceptsPhosphor`, `acceptsReverseVideo`) and the host asks instead
  of assuming. The VT100, being a superset of the VT52, must opt OUT explicitly
  of capabilities it lacks — inheritance hands it the base's opt-ins otherwise.

- **Reverse video is the DECscope's switch, and now stays on the DECscope.** The
  flip was a class on `<body>`, so it repainted every tube including the VT100's;
  it now sits on the DECscope rigs only (`.vt52-rig.reverse-video:not([data-artwork])`).
  The VT100 has no such control — only the SGR 7 attribute software sends.
  (`css/pdp11.css`, `src/pdp11-app.js`, `src/vt52.js`, `src/dialect/vt100.js`)

- **A user terminal takes the cabinet its dialect names.** The console page
  hard-coded `data-artwork` in the markup and TT1/TT2 had none, so a VT100 user
  terminal kept the DECscope backdrop whatever it was built as. `initVT52Page`
  now stamps the artwork from the same dialect table that carries the initializer
  and the getter. (`src/pdp11-app.js`)

- **The artwork fetches no longer race**, and each rig takes only the file it
  asked for. Both files were fetched in parallel and the DECscope's response
  filled *every* backdrop, so a VT100 console showed the DECscope cabinet
  whenever `vt52.svg` happened to land second — intermittent, load by load. The
  marker numbers had the same fault, keyed on "has it received its own yet"
  rather than on what the rig named. (`src/terminal-core.js`)

- **Zoom's tube position and the VT100's maximal case.**
  The marker numbers (where the painted glass sits inside the artwork) outranked
  `.vt52-zoomed .vt52-crt` on selector weight — a class plus an attribute beats
  two classes — so a maximised VT100 planted the tube at the marker's offset
  inside a box built for zoom; the rule is scoped to `:not(.vt52-zoomed)`. And
  zoom builds its case in CSS rather than from the artwork, so a maximised VT100
  wore the DECscope's off-white moulding: it now uses the artist's own hull
  colour, flat — the same saturated sand that reads well on a cabinet glared
  across a whole screen, and it was the three-stop gradient and the radial
  highlight that did it, not the colour. (`css/pdp11.css`)

- **The VT100 cabinet artwork is now a real vector drawing.** `assets/vt100.svg`
  replaces the placeholder derived from the DECscope: it is authored from scratch
  (Hull, keyboard layers, Keycaps, DEC logo) at 160 KB instead of carrying an
  800x623 raster underlay, so the stylesheet can reach inside it — the same
  property the DECscope artwork has, and the reason the glass can be recoloured
  at all. Its `Markers`/`Screen` guide layer is hidden exactly as the DECscope's
  is (`display:none` on the layer AND on the rect, because a rect's own
  `display:inline` outranks its parent's `none`), and the glass is the console
  background colour (`#141914`, matching `BG_COLOR` in `src/terminal-core.js`).
  Its Screen marker keeps the DECscope's 112.852x84.639 tube at 4:3.

  The artwork is larger on screen than the DECscope, by choice: both rigs are
  1074x830 CSS px, so the smaller viewBox (255.12x192.49 against 284.23x219.66)
  scales the cabinet up. That was deliberate — the tube reads bigger.

  The tube box cannot be derived at runtime (nothing rewrites `left/top`), so
  `css/pdp11.css` carries the four numbers for whichever artwork a rig names
  through `data-artwork`, measured against the rendered marker rather than
  parsed out of the SVG: the artwork nests its marker inside transformed groups,
  and a transform chain contributes scale as well as offset. Parsing the
  translate alone left the canvas 45x42 px short and 16x11 px off.
  (`assets/vt100.svg`, `css/pdp11.css`)

- **The maximised VT100 is drawn in its own plastic, and the tube lands in its
  frame again.** Two separate faults, both from the artwork arriving after the
  zoom was written for the DECscope. The tube's marker numbers (where the painted
  glass sits inside the artwork) outranked `.vt52-zoomed .vt52-crt` on selector
  weight — a class plus an attribute beats two classes — so a maximised VT100
  planted the tube at the marker's offset inside a box sized for zoom; the rule
  is now scoped to `:not(.vt52-zoomed)`. And zoom builds its case in CSS rather
  than from the artwork, so the VT100 wore the DECscope's off-white moulding:
  it now uses the artist's own hull colour, flat. Flat matters — the same
  saturated sand that reads well on a cabinet glared across a whole screen, and
  it was the three-stop gradient and the radial highlight that did it, not the
  colour, which is kept exactly as drawn. (`css/pdp11.css`)

- **The engine no longer knows which terminal it is driving.** The engine's four
  points of contact with its dialect are now explicit hooks: `attrMask()` (which
  attributes the tube can draw), `cursorIsBlock()` (cursor shape),
  `graphicsChar()` (character-set translation) and `translateKey()` (the bytes a
  keystroke transmits). `src/terminal-core.js` contains no reference to the
  VT52/VT100 mode flag at all — it stores it as the neutral `modes.dialect` and
  hands it to the dialect — so a new terminal is a new dialect file, not a patch
  to the engine. Instances with no registered dialect fall back to plain DEC
  defaults instead of failing. (`src/terminal-core.js`, `src/vt52.js`)

- **The terminal engine is now separate from the VT52 dialect.** The 2 724-line
  `src/vt52.js` split into `src/terminal-core.js` (the dialect-independent engine:
  screen buffer, cursor physics, scroll regions, destructive operations, SGR,
  character output and overstrike handling, the three rendering paths, artwork
  projection) and `src/vt52.js` (the VT52/VT100-compatibility dialect: escape
  grammar, DECMODE, DECSTBM, static keymaps and graphics tables). Behaviour is
  unchanged — the public surface (`vt52Initialize` and friends) is identical, so
  nothing else had to move — and the engine is now reusable by further terminal
  dialects (a native VT100 is the next one). `src/terminal-core.js` must load
  before any dialect that extends it. (`src/terminal-core.js`, `src/vt52.js`,
  `pdp11.html`, `tests/vt52.test.js`, `tests/vt52-svg-backdrop.test.js`)

- **The Model 33 ASR TAPE PUNCH buttons are plungers, not discs.** Each button
  is the Ø28 panel boss the old round cap was — a moulded bulge of the cabinet,
  so it wears the cabinet's own sand and reads as a slightly flattened oval — with
  a light Ø14 plunger rising 20px out of it, perpendicular to the panel, and its
  free end closed by a flat oval cap that can be turned on its own. Each legend is
  printed on the panel beside its own button (above the top row REL/OFF, below the
  bottom row BSP/ON), and a press retracts the plunger alone: the boss and the
  legend hold still. (`css/g60printer.css`, `pdp11.html`, `assets/Model-33-ASR.svg`)

- **The Model 33 ASR CCU switch is a tall cylinder the operator grips by its
  sides.** The knob stands proud of the apron pad with its axis pointing at the
  operator and to the right; the pointer is a moulded lever at its base, its
  root on the footprint ring's rim and its thickness cast towards the viewer.
  The lever still sweeps LINE / OFF / LOCAL, its moulding stays screen-aligned
  while it turns, and the end cap carries no outline, so it never reads bigger
  than the cylinder it caps. (`css/g60printer.css`, `src/pdp11-app.js`,
  `pdp11.html`)

- **The quick-boot profiles state the console type explicitly, and teletype
  scenarios request the new force-upper output.** `src/osboot.js` no longer
  leaves the console to the operator for the RSTS, RSTS/E, RSX-11M and XXDP
  scenarios (each now names `teletype` or `vt52`), and every teletype scenario
  carries the new `forceUpperCaseOut` profile key. BSD 2.11 keeps a VT52 console:
  it is the one guest whose loader does not detect a teletype and prints lower
  case. The flag is applied live by the wizard — it never triggers a reload
  (`QuickBoot.liveProfile()`). (`src/osboot.js`, `src/quickboot.js`)

- **The two slow headless BSD boot checks moved to the e2e suites.**
  `tests/bsd-boot.test.js` → `tests/e2e-bsd-boot.js` and
  `tests/bsd29-boot.test.js` → `tests/e2e-bsd29-boot.js`: they shake out the
  whole emulator core (CPU → bus → MMU map → UDA50/RP11/RL11 → console →
  bootstrap → kernel → init → getty → login), so by the `tests/e2e-*.js`
  convention they no longer run inside `npm test` (which drops from ~4.5 min
  to ~1 min; the other 47 files take ~1.5 s in total). They now run in CI
  next to `e2e-osboot`, and locally via `npm run e2e:bsd` /
  `npm run e2e:bsd29`; `npm run validate` still runs everything.
 The body,
  platen, carriage window and Teletype wordmark come from
  `assets/Model-33-ASR.svg` (a `pointer-events: none` backdrop); the live
  controls — keyboard, punch/reader plates, CCU knob, printed sheet and both
  hanging tapes — anchor to the artwork's marked areas in one coordinate
  system. (`assets/Model-33-ASR.svg`, `src/pdp11-app.js`, `css/g60printer.css`,
  `pdp11.html`)
- The hanging ASR tapes answer each punched/read row with a short damped swing
  (punches pull one way, BSP the other) and are scrolled with the wheel only —
  no painted scrollbar. (`src/punchtape.js`, `src/reader.js`,
  `css/g60printer.css`)
- The TAPE PUNCH buttons use the Model 33 keycap look; the TAPE READER switch
  is the authentic vertical four-detent lever; the CCU switch is the real
  two-step knob. (`src/pdp11-app.js`, `css/g60printer.css`, `pdp11.html`)
- **VT52 DECscope: the cabinet is drawn from SVG artwork.** The body, bezel,
  glass and keyboard come from `assets/vt52.svg`, whose Screen marker is read
  at runtime so the canvas is projected onto the tube — moving the marker in
  Inkscape moves the screen. The artwork is inlined into `.vt52-backdrop`
  (a background image cannot be restyled), which lets the glass swap between
  the dark and the light plate in reverse video, and the decorative badge and
  status row are gone. (`assets/vt52.svg`, `src/vt52.js`, `src/pdp11-app.js`,
  `css/pdp11.css`, `pdp11.html`)

- **The Model 33 artwork is 96% lighter and is fetched once.** `assets/Model-33-ASR.svg`
  went from 2.0 MB to 75 KB, and the teletype rig downloads the file it names
  instead of asking for it twice, so the console page reaches its real look
  sooner on a slow link. (`assets/Model-33-ASR.svg`, `src/pdp11-app.js`,
  `css/g60printer.css`)

- The user-manual and guest-OS screenshots are regenerated for the VT100, the
  retuned Equipment tab and the lighter teletype artwork, written to both the
  repo source and the landing mirror. (`tools/screenshots-manual.js`,
  `tools/screenshots-os.js`)

- **A Cyrillic OS layout no longer types Latin through the physical keyboard.**
  The console teletype and the VT52/VT100 pages used to fall back to the
  deprecated `keyCode` (the US key position) whenever `e.key` was not printable
  ASCII, so a Russian layout silently produced Latin letters — translating the
  letters but leaving the digits and punctuation of the same physical key behind.
  Printable characters now come from `e.key` only: a Cyrillic key types nothing
  (and is not swallowed, so browser shortcuts keep working), while Ctrl+<letter>
  still resolves through `keyCode`, so Ctrl+C sends an interrupt in any layout.
  (`src/pdp11-app.js`; pinned by `tests/keyboard-layout.test.js`)

- **The front-panel RT-11 demo explains its switch work.** The manual bootstrap
  is now narrated with tiled top step banners (`MANUAL BOOTSTRAP` → the 12-word
  toggle → `ENABLE + START`) and spoken phrases, so the long stretch of panel
  switches stays legible to a first-time viewer. (`tools/record-video.js`)

### Fixed

- **In TextMode a single click on a VT52 terminal no longer flips the zoom.**
  The double-click counter was registered on both the tube box and the textarea
  inside it, so one physical click arrived twice (the textarea's handler, then
  the bubble to the box) and every press read as a double click. Zoom now
  toggles on a genuine double click, in text mode as in canvas mode.
  (`src/pdp11-app.js`; pinned by `tests/vt52-zoom.test.js`)

- **A snapshot taken on a different build of a disk is refused, not restored.**
  A snapshot stores memory and registers, not the disk image, so restoring it
  after `media/*.zst` was updated would layer the old memory onto a new disk —
  a corrupted file system in the guest, silently. The emulator now compares the
  images the snapshot was taken on with the ones loaded, refuses the restore
  before touching CPU or RAM, explains it in a dialog (same shell as the
  failed-image error) and offers to delete the snapshot. (`src/snapshots.js`,
  `src/diskstore.js`, `src/iopage.js`, `src/browser-machine.js`; pinned by
  `tests/image-fingerprint-invalidation.test.js`,
  `tests/e2e-snapshot-image-changed.js`)

- **The write-back cache no longer trusts a hand-bumped version that was
  forgotten in practice.** Cached blocks, disk overlays and snapshots are now
  tagged with the FNV-1a/32 fingerprint of the image bytes themselves
  (`src/imagefingerprint.js`, computed by the fetch path), so repacking a
  `.zst` invalidates everything derived from it on its own. The old
  `IMAGE_VERSION` constant was still `"0.1.0"` while `media/rp1.dsk.zst`
  (BSD 2.11) had been repacked three times, so a stale block matched and was
  overlaid onto a different disk. An image whose bytes were never seen
  (`file://`, a desktop bundle) has no fingerprint, and an unknown fingerprint
  never invalidates — those deployments behave exactly as before. (pinned by
  `tests/image-fingerprint.test.js`)

- **A devlog post marked `draft` no longer fails the test suite.** The guard
  demanded a generated page, an index entry and a feed entry for every file in
  `docs/devlog/`, so committing a draft broke `npm test`; the publication
  checks now run over the published set, while the front-matter and image
  checks still cover every file, drafts included. (`tests/devlog.test.js`)

- **A VT100 scrolls with `ESC D` (IND) and `ESC M` (RI), the readings its own
  termcap entry is written against.** The VT100 dialect inherited the DECscope
  meanings of those two letters — cursor-left and delete-line — so a guest that
  scrolls through the termcap `sf`/`sr` capabilities never moved the screen: `vi`
  under 2.11 BSD (whose vt100 entry is `sf=2*\ED:sr=2*\EM`) redrew its bottom
  line instead of scrolling the text above it. ANSI mode now answers IND and RI;
  VT52 compatibility mode (DECANM, `CSI ? 2 h`) keeps the DECscope meanings.
  (`src/dialect/vt100.js`; pinned by `tests/vt100-dialect.test.js`)

- **Leaving the CONFIG page no longer warns about "uncommitted changes" that
  were never made.** The user-terminal dialects kept in the config are compared
  only for the terminals actually installed: a stale entry for an absent
  terminal (e.g. VT100 once picked for TT1, the terminals removed later) no
  longer makes the form look edited.

- **Guest-OS writes made in the refactored machine stack (`?core=1`, the
  default) are saved again.** The disk service kept written blocks in its own
  cache but nothing ever pushed them to the write-back layer, so a file created
  in a guest OS never reached browser storage and the "Persistent disk changes"
  list stayed empty; the writes are now drained to that layer while the machine
  runs and on leaving the page, and the list refreshes itself.

- **The "Export image" control works in the refactored machine stack (`?core=1`,
  the default).** The list of downloadable images was filled by the legacy
  stack only, so the select stayed disabled there; it is now built from the
  images that have something to save — guest writes (saved or still pending in
  the running machine; a detached image keeps its changes) or an image the
  operator mounted themselves — and a Download button saves the selected one —
  the pristine base, fetched on demand when the image is not mounted, with the
  guest's writes applied on top — as a raw disk image. Every entry states its
  state ("N blocks changed", "not mounted, N blocks changed", or "no changes"
  for the operator's own mounted file): pristine bundled media is not offered
  at all, so the list — and "Reset all" — falls back to "--none--". When even
  the base cannot be fetched the export is refused with the usual image-load
  error dialog. (`src/dragdrop.js`; pinned by `tests/export-list.test.js`)

- **Modal dialogs (Machine state, Quick boot, reboot, image-load error and the
  rest) fit a phone screen.** The shared dialog box is capped by the window on
  both axes and scrolls when it overflows, and the action row wraps on a narrow
  screen instead of running off the right edge. One rule covers every dialog,
  because they all reuse the same `.modal-*` classes. (`css/pdp11.css`; pinned by
  `tests/mobile-css.test.js` and measured on a 390x844 viewport by
  `tests/e2e-mobile-input.js`)

- **The Info page fits a phone screen.** `margin: 0 auto` — meant to centre the
  slab on a wide window — cancelled the page column's flex stretch, so the page
  sized itself to its content (the animated panel GIF and the guest-OS tables)
  and stood ~264px wider than a 390px screen; the right edge was clipped with no
  way to scroll. The page is now pinned to the container width, the panel image
  scales down, and the OS / feature tables scroll inside their own box. The
  bottom navigation bar also counts its padding inside its own width instead of
  widening the page by 12px. (`css/pdp11.css`; pinned by
  `tests/mobile-css.test.js` and measured on a 390x844 viewport by
  `tests/e2e-mobile-input.js`)

- **The cursor no longer lags half a second behind the text.** Moving the cursor
  called `render(false)`, which in canvas mode repaints nothing at all — the
  drawn cursor stayed where it was until the next 500 ms blink tick, while the
  character it had moved past was already erased. Which delay you saw depended on
  the tick's phase, so it looked intermittent: one backspace seemed instant and
  the next waited. Cursor movement now repaints the cursor itself (backspace,
  carriage return and tab), through a shared `repaintCursor()`.
  (`src/terminal-core.js`)

- **The CONFIG fields that depend on a terminal's dialect now follow the form,
  and count only the terminals that exist.** Two faults in the same pass:
  the terminal-type selects and the terminal-count select only re-marked the form
  dirty, so switching TT1 between VT52 and VT100 left the phosphor, key-click and
  reverse-video fields stale until a page reload; and the check read every type
  select, so a value left in the select for a terminal that is NOT installed
  (TT2 while the count is 1) claimed a VT100 the machine does not have. The
  reverse-video field also had no id, so it could not be dimmed at all — it now
  dims when no VT52 is installed, mirroring the two VT100 fields.
  (`pdp11-app.js`, `pdp11.html`)

- **The quick-boot "Autoloading in progress" warning fits the screen it is
  shown on.** It is a sentence, not a label, and it was pinned to the middle of
  the window on one un-wrapped line: on a phone both of its ends fell off the
  display. It now wraps inside the window — never wider than the window minus a
  margin — and drops to a smaller size on a narrow screen. (`css/pdp11.css`;
  the wording and the box it is measured with are pinned by
  `tests/mobile-css.test.js` and `tests/e2e-mobile-input.js`)

- **The startup loading gate keeps a gutter on a phone.** The overlay covers the
  whole window and centres its lines, and its hint is measured in `em`: on a
  phone the text ran into both edges of the display. The overlay carries a
  padding now — with `box-sizing: border-box`, so the overlay itself still
  covers exactly the window — and the hint is capped by the window rather than
  by its measure alone. (`pdp11.html`; the rule is pinned by
  `tests/mobile-css.test.js` and measured on a 390x844 viewport by
  `tests/e2e-mobile-input.js`)

- **The landing page shows the emulator's favicon.** `landing/index.html` asked
  for `favicon.ico`, but the landing is a separate Vite project whose static root
  is `landing/public` — and the file lived only in the repository root, so the
  SPA answered a 404 and, away from the assembled site, the tab had no icon. The
  landing now serves and emits the repository's single `favicon.ico` from its
  Vite config (`landing/vite.config.ts`) rather than keeping a second copy that
  could drift from the emulator's.

- **The desktop section of the user manual covers Linux.** The page announced the
  desktop app for Windows x64 only and said nothing about the Linux installers,
  whose size depends on the package format. (`docs/manual/desktop.md`,
  `manual.html`)

- **The console teletype prints to the edge of its paper.** The Model 33 ASR was
  friction-fed, so the two 33px side margin columns the LP11 needs for its
  tractor holes were dead space on the teletype — margins wider than any
  historical photo, and cells that parted from the sheet under scaling so the
  cabinet showed through the gap. The console sheet is now the printed line plus
  its small padding, and the teletype's side margin cells are out of the table
  layout, so the sheet stays whole at any zoom. The carriage is unmoved: its
  offset is keyed to the print origin instead of the sheet's edge. The LP11
  fanfold and its perforated margins are untouched. The narrower sheet also
  keeps the startup still: the CSS default sheet and `--tty-sheet-native` now
  match the real 72-column layout, so the printer block no longer jumps when
  the artwork lands (`src/g60printer.js`, `src/pdp11-app.js`,
  `css/g60printer.css`; the geometry is pinned by `tests/paper-geometry.test.js`,
  the startup stability by `tests/teletype-paper-css.test.js` and
  `tests/e2e-startup-cls.js`).

- Reading past the end of a mounted disk/tape image no longer stops the
  machine: the missing cache block is now created explicitly, so the guest
  gets a completion (zeros — a tape sees its record mark and ends the read
  cleanly) instead of an endlessly repeated fetch. Hit short dragged-in
  `.tap`/`.dsk` files, HTTP 416 range answers and truncated `.zst` images.
  (`src/iopage.js`, `tests/iopage-pastend.test.js`)
- The VT52 fit is recomputed on both zoom transitions instead of waiting for a
  window resize: leaving zoom no longer clips the lower half of the cabinet, and
  entering zoom no longer draws the maximised screen at the old cabinet scale.
  (`src/pdp11-app.js`)
- The VT52 tube is projected onto the artwork's Screen marker: the stylesheet's
  px offsets include the Markers layer's own translate and agree with
  `assets/vt52.svg`, and `tests/vt52-svg-backdrop.test.js` pins all four numbers
  to the artwork, so a re-save in Inkscape cannot leave the canvas drifting off
  the drawn glass. (`assets/vt52.svg`, `css/pdp11.css`,
  `tests/vt52-svg-backdrop.test.js`)
- Manual screenshots are regenerated for the new teletype artwork, written to
  both the repo source and the landing mirror. (`tools/screenshots-manual.js`)
- `headless-term` batch runs keep the whole guest output and execute the first
  scripted command: the first guest line waits for the guest's prompt, and
  pending output is flushed before the tool exits. (`tools/headless-term.js`)
- **The last `Boot>` references are gone: the prompt is `@`.** The monitor has
  printed `@` since the bootstrap was rebuilt, yet the first-run hint, the
  quick-start steps (landing, emulator and manual), the two console screenshot
  captions and every transcript in `docs/ExampleBoots.md` still sent the
  operator looking for `Boot>`. (`src/onboarding.js`, `pdp11.html`,
  `index.html`, `manual.html`, `docs/ExampleBoots.md`, `src/osboot.js`,
  `src/quickboot.js`, `src/pdp11-panel.js`, `tools/screenshots-manual.js`)

- **The Russian user manual's sections link to one another, as the English
  manual's do.** The translation had dropped all 32 in-page cross-references,
  so nothing in the Russian text led to a related topic while the English page
  could jump between its sections; both pages now carry the same 45 internal
  links — the 32 cross-references and the table of contents.

- **The front-panel RT-11 bootstrap demo selects its VT52 console and shows the
  boot again.** The promo-clip capture drives the CONFIG console-type `<select>`
  (#75 replaced the radio group it used to be), so the clip picks the VT52
  operator console, leaves the CONFIG page promptly, and prints the RT-11 boot
  on the captured console. (`tools/record-video.js`)

- **In-clip narration is no longer buried by the music.** The background track
  is now ducked under the spoken phrases mixed into a clip — not only under the
  title cards — in both the reel and the standalone clips.
  (`tools/assemble-video.js`)

### Removed

- The Model 33 "Drawn in the artwork" keyboard-source option. (`src/config.js`,
  `src/pdp11-app.js`, `pdp11.html`)

## [0.2.0] - 2026-09-10

### Added

- Demo-reel narration: the intro, each clip's title card and the outro are
  spoken (Kokoro-82M locally by default, Windows SAPI as fallback); narration
  is cached, cards stretch to fit the speech, and music ducks under it.
  (`tools/voicer.js`, `tools/assemble-video.js`, `tools/reel-voice-util.js`)
- Timed reel events recorded with each clip — chapters, banner titles, spoken
  phrases, bottom subtitles — turned into narration, burned overlays and
  `.chapters.txt`/`.srt` sidecars. (`tools/record-video.js`,
  `tools/assemble-video.js`, `tools/reel-timeline-util.js`)
- Server-side promo-video build (`build-promo-videos` workflow): records every
  guest-OS clip and assembles the reel + per-clip MP4s on CI, uploaded as an
  artifact. (`.github/workflows/videos.yml`)
- Cross-platform drawtext fonts (`tools/reel-font-util.js`): repo-committed
  faces on Linux/macOS instead of Windows-only Consolas/Arial.
- `bootHeadless` readiness by console silence (`stableMs`), for booting an
  unknown guest image without a known prompt. (`tools/headless-machine.js`)

### Removed

- The browser (Web Speech / DirectShow loopback) voice engine — narration is
  Kokoro-82M or Windows SAPI only. (`tools/voicer.js`)

### Fixed

- Desktop builds: bundled images are mounted in parallel and consumers wait
  for the bundle, so images that used to load last (Lunar Lander's paper tape,
  the ra*/rp* disks) are no longer read empty at guest start.
  (`src/tauri-bundled.js`, `src/browser-machine.js`)
- Promo-video CI runs end to end; the verify step no longer reports the
  (present) audio as missing. (`.github/workflows/videos.yml`,
  `tools/assemble-video.js`)
- Lunar Lander no longer hangs in `?core=1` mode; the loader accepts a raw
  `.ptap` when no `.zst` exists; headless-term keeps guest output on timeout,
  resolves `:export` from the CWD and reports `:status` truthfully after a
  rewind. (`src/browser-machine.js`, `tools/headless-term.js`)

## [0.1.0] - 2026-09-04

### Architecture: the machine layer becomes cards on a bus

- **Core machine stack (`?core=1` era ended — it is now the default).** The
  PDP‑11/70 machine is no longer welded to the UI. Following the hardware's
  own Unibus idea (1969), the machine layer is split into core base classes
  (`src/core/`: bus, device, machine) and one module per peripheral
  (`src/devices/`): DL11, KW11, RK11, RL11, RP11, TM11, UDA50 (MSCP),
  PTR11/PTP11, LP11, MMU and CPU registers — 1:1 DOM-free ports of the
  legacy iopage closures. `pdp11.html` boots the core stack by default; the
  monolithic `src/iopage.js` remains reachable with `?core=0` as the
  reference/rollback implementation.
- **Headless machine.** The same cards assemble in pure Node
  (`tools/headless-machine.js`) — RT‑11 boots to its prompt in ~1.6 s with
  no browser. `tools/headless-term.js` is the CLI tool of record
  (`:mount`/`:export`/`:wait`/`:raw`, Ctrl+E SIMH-style command mode);
  `tools/rt11-term.js` (puppeteer era) is deprecated.
- **Shared write-back.** DiskStore moved to `src/diskstore.js`; the browser
  core stack persists guest writes through the same IndexedDB overlay as
  legacy.
- **Tooling seam.** Internal `__yapdpBridge` is always exposed; the legacy
  `window.*` bridge surface is gated behind `?bridge=1`.
- **Stack-parity gate.** `tests/e2e-osboot.js` boots **ten guest OSes**
  (Unix V5, RT‑11 ×2, RSX‑11M 3.2/4.6, RSTS V06C/V7.0/E 9.6/10.1, XXDP,
  BSD 2.9/2.11, BASIC‑11) through the wizard on the core stack;
  `E2E_LEGACY=1` runs the same matrix on `?core=0`. RSTS/E 9.6+10.1 boot
  is a regression anchor for the UDA50 fix below.
- **Docs:** `docs/machine-layer.md` (design deep-dive), ARCHITECTURE
  updated for both stacks, `docs/ROADMAP.md` added, known issues linked to
  GitHub issues.

### Fixed

- **UDA50 debug guard.** `process.env.DEBUG_UDA` was read without a
  `typeof process` guard, crashing the browser CPU loop when RSTS/E 9.6 /
  10.1 autoconfigured the UDA50 (they probe every controller, even when
  booting from RP).
- **Paper-tape re-mount after reset.** `boot()`/device reset forgot the PTR
  tape; the DOM-free card cannot lazily rebuild from the Storage select, so
  the adapter re-applies the selected tape after reset/restore — BASIC‑11
  boots on the core stack again (`@BOOT PR` → `*O` in ~2 s).
- **RSTS/RSX quick-boot scenarios.** RSTS `Option:` answers corrected
  (`START` starts timesharing; the historic `^J` is honoured, blind
  `11,70`/`PDP` dropped); RSX‑11M images autostart, so the blind MCR typing
  was removed.

### Added

- **Automatic NUL lead-in / trailer on the ASR paper tape.** A fresh tape
  (tear-off) now starts with 6 blank NUL rows — the historic lead-in: the
  punch feeds the tape while no data pins fire, so the tape gets a
  mechanically-sound blank stretch (a RUB OUT leader would be all holes and
  tear on loading). Disengaging the punch (machine DC4 or the OFF button)
  punches the matching 6-row NUL trailer before the tape stops. The saved
  `.ptap` includes the leader, byte-exact. (`src/punchtape.js`,
  `src/pdp11-app.js`; e2e updated in `tests/e2e-teletype-tape.js`,
  `tests/reader.test.js`.)

- **Guest-OS boot e2e test (`tests/e2e-osboot.js`, `npm run e2e:os`).** Boots
  four real guest operating systems through the quick-boot wizard in Chromium
  — exactly the user path (magic-wand picker -> scenario click) — and asserts
  each reaches its ready state: Unix V5 and BSD 2.11 to the shell prompt
  (auto-login typed by the wizard's prompt-aware logic), RT-11 to its "."
  monitor prompt once the boot output settles, and DEC BASIC-11 to its "*O "
  prompt. Covers the emulator core, the boot sequences and the wizard's
  login-typing end to end; failures save an artifact screenshot and the
  console tail to `tests/artifacts/`. The suite starts its own dev server if
  :1170 is not serving.

- **BASIC-11 from the ASR paper-tape reader (promo clip `basic-tape`).**
  The demo-reel generator now has a second BASIC-11 clip: it boots BASIC-11
  on the Model 33 ASR teletype, then feeds an integer-valued "heart" program
  from the ASR tape reader in AUTO mode (one byte per DL11 drained signal)
  instead of typing it, so the whole program + RUN come off the tape. The
  drawing is pure integer math — this BASIC-11 V007A build has no integer
  variables and TAB() errors, so the program uses real variables holding exact
  small integers, leading-space loops and no FPP built-ins / fractional STEP
  (verified by `tools/_debug-basic-tape.js`; the FPP suspicion from the sine
  demo turned out to be a TAB() error, not FPP). The clip is registered in the
  reel CLIPS (`tools/assemble-video.js`); the capture feeds the reader with the
  raw console queue so the tape never animates the keys, and the quick-boot
  list scroll is now DOWN-only so the first item (BASIC) is not scrolled on
  camera. Structural coverage: `tests/video-shots.test.js`.

- **Labelled title cards in the standalone demo MP4s.** Every exported
  `<name>.mp4` now shows a title card (the same slide the reel uses, e.g.
  "DEC BASIC-11 · ASR TAPE") right after the product intro, so the viewer
  knows what the demo demonstrates before the clip starts — matching the
  reel's per-clip title cards. The card text uses the intro's subtitle style
  (bold sans-serif, light with a dark outline) and is sized up to read
  clearly as the clip's description, and the card is overlaid with the same
  CRT scanlines as the intro. The card is held ~3x longer than the reel's
  quick title cards (9 s), and the intro card's final-frame hold was raised
  to 8 s so the green "DEC era" line stays readable before the fade-out /
  cross-fade.

- **Crisper promo videos (native capture resolution).** The tab capture was
  silently capped at 800×600 by `chrome.tabCapture`'s default and then
  upscaled to the 1280×800 export — hence blurry, smeared clips. The recorder
  now passes explicit `videoConstraints` (1280×800@30) so the raw WebM is
  captured at the full native resolution, the intermediate VP8 bitrate is
  raised (12 Mbps) and the final H.264 export uses CRF 18 instead of 20.
  Re-record with `npm run record:video` to pick up the sharper capture.

- **Build manifest (`media/manifest.json`) + availability-aware quick-boot
  picker.** A deployment now declares which guest images it ships: the
  manifest is generated from `media/` by `node tools/gen-media-manifest.js`
  (deterministic, committed, drift-guarded by `tests/media-manifest.test.js`).
  The magic-wand picker lists only guest OSes whose image is in the manifest
  and/or mounted in DataLoader (desktop bundle, drag & drop imports) — so the
  **Minimal** desktop build no longer advertises OSes it cannot boot; paper
  tapes always stay (tiny, keep the demo bootable). Deployments without a
  manifest (ad-hoc hosts, `file://`) keep the previous show-everything
  behaviour. The Info page's guest-OS table is annotated the same way: rows
  whose image is not shipped are dimmed with an *image not in this build*
  note. Desktop: `tauri-bundled.js` re-renders the picker once the bundle
  finishes mounting. New e2e coverage: `tests/e2e-quickboot-manifest.js`
  (reduced manifest, absent manifest, drag-drop union, Info annotation,
  full-repo manifest).

- **Working ASR paper-tape reader.** The TAPE READER on the Model 33 ASR
  console now actually reads: **Load tape** opens a file dialog for a
  `.ptap`, `.ptap.zst` or `.txt` tape, which hangs from the reader slot down
  to the window edge (same 8-track rows and ragged free end as the punched
  tape). **START** feeds the tape at the console speed; **AUTO** sends one
  byte and then one per DL11 "input drained" signal (paused by DC3/X-OFF,
  resumed by DC1/X-ON); **STOP** and **FREE** show the **Remove tape**
  button (hidden while START or AUTO is running); loading a tape forces
  the reader to **STOP** so a fresh tape never starts feeding on its own.
  The ASR tape unit is cast from the SAME plastic as the teletype cover —
  the keyboard deck's sand gradient with the same subtle grain and inner
  top shadow, no contrasting frame (the punch/reader areas are transparent
  parts of the one body). The grain texture is shared with the printer
  face, the deck and the ASR unit, so the whole console reads as one
  moulded cabinet. The punch and reader contours are raised plastic
  plates (relief): a lighter sand tone than the body with the same grain,
  a top highlight and a drop shadow; both plates are the same width
  (144px) and the TAPE PUNCH / TAPE READER labels centre on them. The
  decorative corner screws were removed.
  The CCU routes every read byte
  exactly like the keyboard: **LOCAL** prints the tape on paper only
  (tape-to-paper copy), **LINE** sends it to the machine and the guest's
  echo prints it (a local print would double every character on echoing
  guests like BASIC); with the punch engaged every read byte is also
  punched onto the output tape — the classic ASR tape-to-tape duplication
  trick. Removing a tape from the reader is silent (no rip sound). The
  punched tape hangs one step above the reader tape (z-index), so it
  always passes in front of the reader mechanism — as on the real ASR-33.
  The tape visibly moves up and shortens as it is read, and the reader
  tape joins the machine-state snapshots (L2) alongside the punched tape.

- **Full machine-state snapshots.** The snapshot feature now captures the
  whole machine, not just the CPU: RAM, MMU and mounted images ([`d292244`](https://github.com/amesk/yaPDP/commit/d292244)); the registers of all nine I/O-page devices — KW11, DL11×3, LP11, PTR11/PTP11 (including the punch buffer), TM11, RK11, RL11, RP11, UDA50 — through clean `snapshot()`/`restore()` hooks that never read registers with hardware side effects ([`f0b866a`](https://github.com/amesk/yaPDP/commit/f0b866a)); the punched paper tape ([`d06f564`](https://github.com/amesk/yaPDP/commit/d06f564)); the LP11 printed paper ([`27a95a1`](https://github.com/amesk/yaPDP/commit/27a95a1)); the LP11 ON LINE state ([`142b2c9`](https://github.com/amesk/yaPDP/commit/142b2c9)); the VT52 terminals with their screen buffers ([`3940ebb`](https://github.com/amesk/yaPDP/commit/3940ebb)); and the VT11 vector display — registers and the CRT image itself ([`21d420f`](https://github.com/amesk/yaPDP/commit/21d420f)).
- **Machine-state dialog.** The STATE floating button opens a snapshot
  manager (save/load/rename/delete) that replaces the old snapshot section
  on the Storage page ([`0c4289b`](https://github.com/amesk/yaPDP/commit/0c4289b)). Restoring a snapshot also restores the hardware device set, with styled confirm modals ([`24d3772`](https://github.com/amesk/yaPDP/commit/24d3772)) and a styled rename dialog instead of the native `window.prompt` ([`8e42159`](https://github.com/amesk/yaPDP/commit/8e42159)).
- **Persistent disk write-back cache (DiskStore).** Guest-OS writes are
  saved to browser storage and overlaid on the base image on the next
  launch, with per-image or full reset on the Storage page ([`49f379b`](https://github.com/amesk/yaPDP/commit/49f379b)).
- **Linux desktop builds**: deb and AppImage bundle targets for the Tauri
  app ([`14c14a7`](https://github.com/amesk/yaPDP/commit/14c14a7)).
- **About block**: version marker in the navigation sidebar and an About
  section on the Info page ([`e091062`](https://github.com/amesk/yaPDP/commit/e091062)).
- **Storage page tabs** (Images / Paper Tapes): the two storage workflows
  are now separated; the Paper Tapes tab gets its own `.ptap` drop zone,
  and the full-window drop target appears only while the Storage page is
  active (previously it showed on every page, where a drop mounted the
  image with no visible feedback) ([`faae411`](https://github.com/amesk/yaPDP/commit/faae411)).
- **Quick boot button** in the welcome dialog and an **Auto-boot shortcut**
  in the power-off dialog ([`d2e8a72`](https://github.com/amesk/yaPDP/commit/d2e8a72)).
- Floating **REBOOT and STATE buttons on the VT52 console page** too
  ([`820def1`](https://github.com/amesk/yaPDP/commit/820def1)).

### Changed

- Repository moved from GitVerse to GitHub — the canonical home is now
  [`github.com/amesk/yaPDP`](https://github.com/amesk/yaPDP). The git remote,
  all landing-page links and the `repository` fields in `package.json` and
  `Cargo.toml` now point at GitHub; every commit/release URL in this changelog
  has been updated accordingly ([`2e13a61`](https://github.com/amesk/yaPDP/commit/2e13a61)).
- Snapshot UI hint updated to reflect the full L2/L3 state capture
  ([`1c3f208`](https://github.com/amesk/yaPDP/commit/1c3f208)).

### Fixed

- **LP11 printer buttons render at full brightness again.** The cabinet's
  drop shadow (`0 26px 44px`) was painting over the button row below it (the
  cabinet is a positioned element, so it draws after the inline content),
  making the buttons ~30% darker than every other operator button. The
  printer action row now sits above the shadow (`.printer-actions` gets
  `position: relative; z-index: 1`).

- ASR punch **BSP** no longer erases the last byte by itself — it pulls the
  tape back one step, so the hanging tail visibly shortens as the row
  disappears into the punch unit, and the next punch overpunches the row now
  under the punch head, holes OR-ing together like a real overpunch. The
  erasure is the **DELETE / RUB OUT** key's job: it punches all holes over
  the byte, turning it into DEL — the authentic two-step ASR-33 correction
  ([`92e10c5`](https://github.com/amesk/yaPDP/commit/92e10c5)).
- ASR receive punch now records machine output too: a **NUL** from the
  machine punches a blank row with only the feed hole — the classic tape
  leader/trailer that threads the reader — and a received **DEL** punches an
  all-holes RUB OUT row, exactly like a real ASR-33 receive punch. The LOCAL
  echo no longer punches a second row for bytes the keyboard punch already
  recorded ([`1671979`](https://github.com/amesk/yaPDP/commit/1671979)).
- **UI chrome re-fonted to VT323** (OFL, bundled woff2): buttons, dialogs,
  sidebar, badges, labels, the CONFIG page, the machine lettering (DEC
  wordmark, bezel letters) and the ASR/LP11 key legends now render in the
  VT320-style terminal face instead of Arial/Helvetica, so the whole
  interface reads like a 1970s DEC terminal. The console output keeps its
  authentic bitmap VT52 glyphs and the LP11 paper keeps lp1_regular; the
  handwritten Help Me! sticker is untouched. Font sizes were re-tuned per
  element (VT323 is a pixel face, illegible below ~11 px).
- **Help Me! sticker re-fonted to Kalam** (OFL, bundled): the operator's
  handwritten note now uses a real handwriting face (Kalam) instead of the
  system cursive stack (Segoe Script/Comic Sans), with sizes bumped for
  legibility; the boot-command listing on the note stays monospaced (VT323)
  so the address columns line up.
- **Chrome font sizes re-tuned for readability**: after the VT323 retrofit
  every label was re-checked on the real screen; sizes were raised across
  the board (sidebar 9→12 px, keycap legends 9–10→11–12 px, switch
  positions 11→13 px, badges/labels 13→15 px, CONFIG labels 12→14 px,
  modal titles 22→24 px, and more). Form controls (buttons, selects,
  inputs) now inherit the chrome font too — the UA stylesheet was silently
  rendering them in Arial.
- **Chrome font switched VT323 → Courier Prime** (OFL, bundled): the
  pixel VT323 was still hard to read at UI sizes (small x-height, thin
  strokes). Courier Prime (typewriter face, real Bold included) keeps the
  rough, hand-made feel of the original while staying legible; a brief
  Share Tech Mono experiment was dropped for lacking that character. The
  console output keeps its bitmap VT52 glyphs, the LP11 paper keeps
  lp1_regular, the sticker keeps Kalam.
- **Teletype machine chrome stays pixel VT323**: the ASR-33's own labels
  (keycaps, punch/reader switch positions, CCU knob, operator buttons)
  were too wide in Courier Prime and shifted the machine layout, so they
  keep the narrow VT323 their geometry was tuned for. Courier Prime
  remains everywhere else (panel, dialogs, sidebar, CONFIG, LP11 badges).
- **LP11 and VT52 machine chrome also back to VT323** (badge, keys,
  bezel lettering, status): same narrow-advance logic as the teletype —
  machines speak the pixel font, the rest of the UI speaks Courier Prime.
- **Front-panel machine chrome back to VT323 too**: Courier Prime's wider
  and taller glyphs overflowed the keycaps (ENABLE/HALT, S INST/S BUS,
  START) and the status label strips (PAR/ADRS ERR/RUN/...). The panel —
  like the teletype, LP11 and VT52 — keeps the narrow pixel VT323.
- **Engraved "digital" wordmark and cabinet caption set in Michroma**
  (OFL, bundled): the real DEC lettering was in the spirit of
  Microgramma/Eurostile, and Michroma is the closest free analogue — the
  wordmark letters on the front panel, the VT52 bezel and the LP11 cover,
  plus the "digital equipment corporation • maynard, massachusetts"
  caption, now use it. Keycaps and status strips keep pixel VT323.
- **Front-panel masthead caption placement fixed for good**: checked
  against a photo of a real PDP-11/70 masthead, the caption belongs *to
  the right* of the boxed "digital" wordmark on the same line, vertically
  centred — which is where the emulator had it all along; the earlier
  "under the wordmark" reading of the photo was wrong. The caption is now
  engraved-small (Michroma at 8px, ~1/3 of the letter height, like the
  original) so the full "digital equipment corporation • maynard,
  massachusetts" fits on one line in the space next to the wordmark.
- **Status LED labels readable again**: the labels next to the LEDs (PAR,
  ADRS ERR, RUN, ..., ADDRESSING 16/18/22, PARITY HIGH/LOW, ADDRESS) were
  set at 7px — fine for Arial, but VT323's thin pixel strokes became
  nearly invisible at that size. Bumped the status blocks and LED base
  plates to 9px (~0.7 of the LED height, matching the real panel) and
  fixed the label strip's line-height so the text sits inside its strip
  instead of bleeding into the LED area.
- **Front-panel lettering back to its original arial** (deployed version
  as the reference): Alexei compared the panel against the live GitHub
  Pages build and the arial lettering there was far more readable than
  VT323's thin pixel strokes at the small sizes the keycaps and status
  strips need. The panel base returns to arial 7px (switch labels, status
  labels, LED base plates) exactly like the deployed build; only the
  engraved Michroma masthead stays. All labels fit their keycaps and
  strips again.
- **LP11 "digital" wordmark lowercase again**: the stamped wordmark on the
  LP11 cover was forced to uppercase by a stray `text-transform: uppercase`
  in `.lp11-dec-letter` — the real DEC wordmark is lowercase, like the
  front-panel masthead. Removed the transform; the seven letters now read
  "digital" (Michroma, engraved look).
- **One face for all operator buttons**: Help Me! / Bootstrap now! (panel
  actions), the teletype controls (Tear tape / Tear paper / Save tape /
  Load tape / Remove tape) and the printer actions (Print / Save .txt /
  Tear paper) now share a single typeface — VT323 14px bold — and the same
  dark-amber gradient, exactly like the already-unified teletype controls.
  Previously the panel actions were Courier Prime 12px and the printer
  actions Courier Prime 14px, so identical-looking buttons rendered in
  three different faces. The CONFIG/STORAGE action buttons (Restore
  defaults, Apply, Unmount, Reset image, Reset all, Rewind tape, Download,
  Clear) were already uniform (Courier Prime 14px bold) and stay as their
  own set.
- **Storage "Persistent disk changes" row no longer merges**: "Reset all"
  used to wrap onto the line below the combobox and sat flush against it,
  looking like part of the select. The field is now a flex row (gap 8px);
  the select is capped at 190px and the buttons at 12px padding so all
  three controls fit on one line — and if the window is ever too narrow,
  the wrap keeps the same clean gap instead of touching the select.
- **CONFIG hint spacing after action buttons**: the "Fills the form with
  factory values…" hint sat 4px under "Restore defaults", looking glued to
  the button. Hints that directly follow an action button now get an 8px
  gap (the "Apply" field benefits too); hints after selects/radios keep
  the tighter 4px spacing.
- **Operator buttons restyled to the manual's "Launch the Emulator"
  recipe**: the PANEL (Help Me! / Bootstrap now!), CONSOLE (Tear tape /
  Tear paper / Save tape / Load tape / Remove tape) and PRINTER (Print /
  Save .txt / Tear paper) buttons looked flat and muddy at VT323 14px with
  faux bold. They now follow the manual page's call-to-action exactly:
  Courier Prime 11px uppercase with 0.5px letter-spacing, the engraved
  inset amber top highlight and a soft drop shadow (same dark-amber
  gradient and border as before).
- **One shared action-button recipe for the whole app**: the operator
  buttons (PANEL / CONSOLE / PRINTER) and the form buttons (CONFIG /
  STORAGE: Restore defaults, Apply, Unmount, Reset image, Reset all,
  Rewind tape, Download, Clear) now all read from a single grouped rule —
  `.panel-action-btn, .tty-btn, .printer-actions button, .config-control
  button` — instead of three duplicated copies in two files. The
  CONFIG/STORAGE buttons were still Courier Prime 14px sentence case and
  flat; they now use the same small uppercase + engraved bevel recipe as
  the operator buttons, so one edit tunes every action button at once.
  (The round punch-key caps keep their VT323 labels; the Apply "dirty"
  highlight and the persist-row sizing overrides still apply.)
- **Manual: the console section is readable again**: the "Paper-tape
  reader" bullet had grown into a 200-word wall covering five topics. It
  is now four separate bullets — reader/load, the four-position reader
  switch (START / AUTO / STOP / FREE as a nested list), the CCU knob
  (LINE / OFF / LOCAL) and tape duplication — so each topic can be
  scanned on its own.
- **Printer buttons are no longer dimmed by the machine's shadow**: the
  LP11 cabinet's drop shadow (`0 26px 44px rgba(0,0,0,0.5)`) landed
  exactly on the Print / Save .txt / Tear paper row, and because the
  cabinet is `position: relative` it painted over the inline buttons —
  they rendered ~30% darker than every other action button. The
  `.printer-actions` row is now lifted above the shadow
  (`position: relative; z-index: 1`), so the buttons read as bright as
  the PANEL / CONSOLE ones while the cabinet keeps its floating look.
- **Manual screenshots regenerated**: all 27 images under
  `assets/images/manual/` were re-captured so they show the current
  look — the shared action-button recipe (small uppercase buttons on
  PANEL / CONSOLE / CONFIG / STORAGE), the brighter printer buttons and
  the current fonts.
- **Mute during continuous LP11 printing** now silences the line-printer
  whirr immediately (and it resumes on unmute). Previously the whirr's stop
  was debounced by 150 ms and re-armed on every print tick, so a mute pressed
  while output kept flowing never took effect — the sound played until the
  print job ended.
- **Restore defaults** on the CONFIG page now really resets the four live
  BEHAVIOUR options — **Reboot confirmation**, **Help Me! sticker**,
  **Machine power** and **Auto-boot** — immediately (they persist the moment
  they change and are read from the config, not the form, so a form-only
  reset never reached them). The machine powers down to the factory "off"
  state; the remaining fields still wait for **Apply**.
- The reboot confirmation dialog ("Reboot the machine?") now carries an
  Auto-boot shortcut: **Start the default bootstrap automatically after
  reboot** — a live mirror of the CONFIG|BEHAVIOUR **Auto-boot** option. The
  tick persists to the config, stays in sync with the CONFIG page checkbox
  and decides whether this reboot runs the built-in default loader or halts
  the machine (the CPU now really stops; a bootstrap already in RAM no
  longer keeps running after a boot-less reboot).
- The CCU knob (LINE/OFF/LOCAL) and the TAPE READER switch (START/STOP/FREE/AUTO)
  now turn by clicking the switch itself, not only the position labels: the
  knob/disc cycles one detent clockwise (LINE → OFF → LOCAL → LINE, START →
  STOP → FREE → AUTO → START) like rotating the real control; labels still
  jump straight to a position.
- The Model 33 keyboard is bit-paired: SHIFT flips bit 4 of the base code,
  CTRL flips bit 6. Held together on a key that carries both legends
  (P @ DLE, K [ VT, N ^ SO, M ] CR) both code bars engage, so
  **CTRL+SHIFT+P** = 0x50^0x10^0x40 = **0x00 = NUL** — the keyboard's only
  way to generate a NULL. With the punch engaged it punches a blank row
  with just the feed hole: the tape leader, punched by hand exactly as
  operators did on the iron. On a PC keyboard **Ctrl+@** does the same
  ([`8a91c2e`](https://github.com/amesk/yaPDP/commit/8a91c2e)).
- CONFIG|Equipment: teletype-only parameters and the LP11 printer width are
  now **disabled and dimmed** (opacity .45) instead of hidden when they do
  not apply to the current selection — the form reads as a stable list where
  greyed-out options explain their dependency, and their values survive the
  switch back ([`ea570ba`](https://github.com/amesk/yaPDP/commit/ea570ba)).
- `trap()`: runaway trap recursion on a corrupted stack (e.g. from an e2e
  test mutating PC/SP/RAM while the CPU is running) now halts the machine
  like real PDP-11 hardware instead of crashing with a `RangeError`
  ([`7d85b61`](https://github.com/amesk/yaPDP/commit/7d85b61)).
- Restoring a snapshot that changes the hardware config no longer triggers
  the browser's "Reload site?" beforeunload prompt ([`6c6d420`](https://github.com/amesk/yaPDP/commit/6c6d420)).
- Quick boot typed boot commands in lower case for the upper-case-only DEC
  guests (BASIC-11, ODT-11, ED-11, RT-11, RSTS, XXDP, RSX-11M) — a real
  ASR-33 teletype cannot produce lower case, and those systems do not
  understand it. The wizard now types `BOOT PR` / `BOOT RK1` etc.; the
  case-sensitive *nix guests (Unix V5, BSD 2.9/2.11, ULTRIX-11) keep their
  lower-case commands ([`1f999ab`](https://github.com/amesk/yaPDP/commit/1f999ab)).

### Documentation

- **Info page**: the "What makes it special" table gains an **Authentic LP11
  Line Printer** row (faithful DEC line printer — cabinet, fanfold paper,
  ON LINE / TOP OF FORM / PAPER FEED — printing at ~300 lines/min, with the
  finished job exportable to a real printer via the system dialog or as a
  `.txt`); table headers on the Info page are now left-aligned. The README
  "What makes it special" table mirrors the new row, and the landing page
  (index.html) mentions the printout export.

- README and user manual: machine-state section, the STATE button in the
  floating-controls table, refreshed screenshots ([`9fdd8bf`](https://github.com/amesk/yaPDP/commit/9fdd8bf)).
- User manual: internal cross-links between sections ([`906c274`](https://github.com/amesk/yaPDP/commit/906c274)).
- User manual: CONFIG screenshots cropped to the page's content column
  ([`43c992d`](https://github.com/amesk/yaPDP/commit/43c992d)).
- User manual and README: Storage section rewritten for the two tabs, with
  new per-tab screenshots ([`faae411`](https://github.com/amesk/yaPDP/commit/faae411)).

### Chore

- **`npm run version:sync` now covers every version location.** It used
  to regenerate only `src/version.js`; the installer versions in
  `src-tauri/tauri.conf.minimal.json` / `tauri.conf.full.json` and the
  `Cargo.toml` crate version had to be bumped by hand and were easy to
  forget. One `package.json` edit + `npm run version:sync` now syncs all
  four (idempotent).
- **Test runner**: `npm test` now delegates to
  [`tools/run-tests.js`](tools/run-tests.js) instead of a 35-entry `&&`
  chain — same canonical order, but the run continues past failures and
  reports every broken file, `npm test -- <substr>` filters by file name and
  `--list` prints the order.
- **Sidebar version marker** now reads `yaPDP v0.1.0`: the marker was
  rendering as `YAPDP` because `.sidebar-version-name` had
  `text-transform: uppercase` in the CSS. The name is displayed as written
  now. (The stylised all-caps `YAPDP` on the promo-video intro title card
  is intentional and unchanged.)

### Chore

- Demo video pipeline: teletype human-input capture, VT52 pacing, MP4
  montage and YouTube-ready exports ([`18549e7`](https://github.com/amesk/yaPDP/commit/18549e7)).

## [0.1.0-alpha2] - 2026-08-24

Changes since [v0.1.0-alpha1] (2026-08-19). 70 commits, 69 of them
non-merge — the bulk of the work went into authentic peripherals (Model 33
ASR teletype, DECscope VT52, DEC LP11 printer) and front-panel/machine
controls.

### Added

#### Peripherals — Model 33 ASR

- Redraw the console teletype as an authentic Model 33 ASR ([`d9ccd78`](https://github.com/amesk/yaPDP/commit/d9ccd78)).
- Authentic ASR-33 paper tape with punch controls ([`70ddb41`](https://github.com/amesk/yaPDP/commit/70ddb41)).
- Four-position TAPE READER switch and latching REL ([`0ceb537`](https://github.com/amesk/yaPDP/commit/0ceb537)).
- Authentic Model 33 ASR keyboard with special keys and BREAK support ([`1229e29`](https://github.com/amesk/yaPDP/commit/1229e29)).
- Rotary CCU switch replacing the LOCAL/LINE buttons ([`4e3e072`](https://github.com/amesk/yaPDP/commit/4e3e072)).
- Sticky CTRL/SHIFT latch, dual-legend keys and echo punch for dropped control codes ([`f0d51d5`](https://github.com/amesk/yaPDP/commit/f0d51d5)).
- Teletype Corporation logo on the console front panel ([`31fd8ab`](https://github.com/amesk/yaPDP/commit/31fd8ab)).

#### Peripherals — LP11 line printer

- DEC-style LP11 printer cabinet with rising paper ([`a1376c7`](https://github.com/amesk/yaPDP/commit/a1376c7)).
- LP11 cabinet hood, indicator panel and working ON LINE key ([`798c9a6`](https://github.com/amesk/yaPDP/commit/798c9a6)).
- Sidebar output-activity lamps and historical LP11 DONE/ERROR semantics ([`6af0ab3`](https://github.com/amesk/yaPDP/commit/6af0ab3)).

#### Peripherals — DECscope VT52

- Authentic VT52 cabinet: slanted beige monoblock, dark side panel, dark grey-green glass, scanline tuning and proportional window scaling ([`d21646a`](https://github.com/amesk/yaPDP/commit/d21646a)).
- Authentic fritzm/vt52 bitmap display font ([`adbf6e2`](https://github.com/amesk/yaPDP/commit/adbf6e2)).
- IRM insert mode, ESC L/M and previously missing escape sequences ([`f7a5860`](https://github.com/amesk/yaPDP/commit/f7a5860)).
- DEC 'digital' wordmark on the cabinet side panels ([`2879fe7`](https://github.com/amesk/yaPDP/commit/2879fe7)).
- VT52 text mode option and shared PasteUtil paste helper ([`98d72b2`](https://github.com/amesk/yaPDP/commit/98d72b2)).

#### Front panel & machine controls

- Machine power/auto-boot config options, power lamp on the Panel nav button and auto-boot-aware reboot ([`16a2c40`](https://github.com/amesk/yaPDP/commit/16a2c40)).
- Bootstrap sticky note with "Help Me!"/"Bootstrap now!" controls and a power-off guard ([`27c2c05`](https://github.com/amesk/yaPDP/commit/27c2c05)).
- Control OFF/POWER/LOCK by clicking position labels instead of cycling the switch ([`8186471`](https://github.com/amesk/yaPDP/commit/8186471)).
- Global reboot and quick-boot buttons; panel controls reset on reboot ([`f481344`](https://github.com/amesk/yaPDP/commit/f481344)).
- PANEL nav-button status indicators: power lamp and run-state pause/play icon ([`9c1d642`](https://github.com/amesk/yaPDP/commit/9c1d642)).
- "Power on & Bootstrap" and "Apply & Leave" dialog buttons ([`33b9958`](https://github.com/amesk/yaPDP/commit/33b9958)).

#### UI, config & misc

- Global mute button for all sounds ([`d9fe637`](https://github.com/amesk/yaPDP/commit/d9fe637)).
- CONFIG: retitle the Visual tab to "Look and sound", add a Development tab for VT52 text mode ([`fb536c3`](https://github.com/amesk/yaPDP/commit/fb536c3)).
- CONFIG Equipment: group each device with its parameters, hide inapplicable fields without layout shift ([`af06612`](https://github.com/amesk/yaPDP/commit/af06612)).
- Storage: mounted image count indicator next to Unmount ([`59959a4`](https://github.com/amesk/yaPDP/commit/59959a4)).
- Info page: animated front-panel GIF instead of the static large panel ([`01240b1`](https://github.com/amesk/yaPDP/commit/01240b1)).
- Quick Boot: always show terminal type and printer state; BSD 2.11 waits for the boot prompt ([`4ec1d6b`](https://github.com/amesk/yaPDP/commit/4ec1d6b)).
- Project Page link on the landing page hero CTA buttons ([`ebb3f71`](https://github.com/amesk/yaPDP/commit/ebb3f71)).
- Tooltips on all navigation sidebar buttons ([`99ba26d`](https://github.com/amesk/yaPDP/commit/99ba26d)).
- Click sounds for panel switches, punch buttons and teletype keys ([`ecc53f4`](https://github.com/amesk/yaPDP/commit/ecc53f4)).

### Changed

- Model 33 ASR: restyle the teletype cabinet and flat-top keycaps ([`a5d76f0`](https://github.com/amesk/yaPDP/commit/a5d76f0)).
- Model 33 ASR: polish controls and printer body styling ([`d1b74e4`](https://github.com/amesk/yaPDP/commit/d1b74e4)).
- Model 33 ASR: slim the printer and keyboard and reposition keys ([`0e8bd3c`](https://github.com/amesk/yaPDP/commit/0e8bd3c)).
- Model 33 ASR: sans-serif grotesk for keycap legends ([`665923e`](https://github.com/amesk/yaPDP/commit/665923e)).
- Model 33 ASR: stack the punch above the reader with the historical 2x2 button layout ([`dc2ceac`](https://github.com/amesk/yaPDP/commit/dc2ceac)).
- Model 33 ASR: refine punch tongue, button alignment and punch block height ([`149fc61`](https://github.com/amesk/yaPDP/commit/149fc61)).
- Model 33 ASR: align the tape unit bottom with the keyboard deck bottom ([`5c43e86`](https://github.com/amesk/yaPDP/commit/5c43e86)).
- Model 33 ASR: console paper grows to the top of the window like the LP11 printer page ([`1163675`](https://github.com/amesk/yaPDP/commit/1163675)).
- Scale the LP11 printer cabinet to fit the window like the VT52 console ([`e22f721`](https://github.com/amesk/yaPDP/commit/e22f721)).
- Move the autoloading balloon to the top of the window ([`6b76eb1`](https://github.com/amesk/yaPDP/commit/6b76eb1)).
- Center the teletype tear/save buttons on screen like the PANEL actions ([`11b7bdc`](https://github.com/amesk/yaPDP/commit/11b7bdc)).
- Config page: clarify which settings require Apply and which apply immediately ([`f4cf32e`](https://github.com/amesk/yaPDP/commit/f4cf32e)).
- Remove the DIGITAL logo from the bottom of the navigation sidebar ([`ba858c6`](https://github.com/amesk/yaPDP/commit/ba858c6)).
- Remove the external link from the 'Open the PDP-11/70 emulator' walkthrough step ([`02cc040`](https://github.com/amesk/yaPDP/commit/02cc040)).
- Order the Image load interrupted dialog buttons: "Got it" before "Open Storage" ([`f971c52`](https://github.com/amesk/yaPDP/commit/f971c52)).
- Teletype: proportionally scale the Model 33 ASR rig to fit the window; divide paper/tape max-heights by the scale and fix subpixel punchtape seams ([`d0a0d25`](https://github.com/amesk/yaPDP/commit/d0a0d25)).
- Panel: proportionally scale the front panel with the Help Me! sticker to fit narrow windows ([`cbd80e5`](https://github.com/amesk/yaPDP/commit/cbd80e5)).

### Fixed

- VT52 bell (BEL): let 0x07 reach the terminal and always ring/flash ([`08cc77e`](https://github.com/amesk/yaPDP/commit/08cc77e)).
- VT52: do not render bold/underline attributes in VT52 mode ([`6e98ae5`](https://github.com/amesk/yaPDP/commit/6e98ae5)).
- VT52: restore the authentic 4:3 aspect ratio on the tube ([`ae0c294`](https://github.com/amesk/yaPDP/commit/ae0c294)).
- VT52 cabinet side panel overflowing the case on Windows 10 ([`334940c`](https://github.com/amesk/yaPDP/commit/334940c)).
- Tear sound plays only when paper/tape is actually torn off ([`72d914b`](https://github.com/amesk/yaPDP/commit/72d914b)).
- Restore the cycling POWER LOCK key click alongside the position labels ([`8f20c55`](https://github.com/amesk/yaPDP/commit/8f20c55)).
- POWER LOCK: clicking the LOCK label keeps the key pointing at LOCK instead of leaving it on POWER (ON) — the front-panel switches are now properly disabled while the panel is locked.
- LP11 whirr sound no longer aborted by a play/pause race in the renderer ([`60bbc70`](https://github.com/amesk/yaPDP/commit/60bbc70)).
- REBOOT description: the default loader boots only when Auto-boot is enabled ([`92b1bf3`](https://github.com/amesk/yaPDP/commit/92b1bf3)).

### Documentation

- User manual page linked from the landing page ([`8bca590`](https://github.com/amesk/yaPDP/commit/8bca590)).
- Screenshot generator; user manual illustrated with emulator screenshots ([`f4ce4a5`](https://github.com/amesk/yaPDP/commit/f4ce4a5)).
- Per-tab config, dialog and Lunar Lander illustrations for the user manual ([`3812fa4`](https://github.com/amesk/yaPDP/commit/3812fa4)).
- Remove the ExampleBoots link and add author contact on the instructions page ([`16b08c1`](https://github.com/amesk/yaPDP/commit/16b08c1)).
- README: toolchain installation section for the desktop build ([`a47159b`](https://github.com/amesk/yaPDP/commit/a47159b)).
- Document every Config page option in the user manual ([`3524994`](https://github.com/amesk/yaPDP/commit/3524994)).
- Guest-OS screenshot generator and landing-page OS carousel ([`553058e`](https://github.com/amesk/yaPDP/commit/553058e)).
- XXDP+ diagnostics screenshot added to the guest-OS carousel ([`7ea4706`](https://github.com/amesk/yaPDP/commit/7ea4706)).
- Document the fast teletype speed used for guest-OS screenshots ([`af0d6f9`](https://github.com/amesk/yaPDP/commit/af0d6f9)).
- Fix onboarding screenshot capture in the manual generator ([`0f568a2`](https://github.com/amesk/yaPDP/commit/0f568a2)).
- Regenerate user-manual screenshots ([`460137e`](https://github.com/amesk/yaPDP/commit/460137e)).
- Regenerate landing-page carousel screenshots ([`dfcb1cd`](https://github.com/amesk/yaPDP/commit/dfcb1cd)).

### Chore

- Remove OS/editor junk entries from `.gitignore` ([`ba26696`](https://github.com/amesk/yaPDP/commit/ba26696)).

## [0.1.0-alpha1] - 2026-08-19

Initial public alpha release.

[0.1.0]: https://github.com/amesk/yaPDP/compare/v0.1.0-alpha2...releases/v0.1.0
[0.2.0]: https://github.com/amesk/yaPDP/compare/releases/v0.1.0...releases/v0.2.0
[0.3.0]: https://github.com/amesk/yaPDP/compare/releases/v0.2.0...releases/v0.3.0
[0.4.0]: https://github.com/amesk/yaPDP/compare/releases/v0.3.0...releases/v0.4.0
[0.5.0]: https://github.com/amesk/yaPDP/compare/releases/v0.4.0...releases/v0.5.0
[Unreleased]: https://github.com/amesk/yaPDP/compare/releases/v0.5.0...HEAD
[0.1.0-alpha2]: https://github.com/amesk/yaPDP/compare/releases/v0.1.0-alpha1...v0.1.0-alpha2
[0.1.0-alpha1]: https://github.com/amesk/yaPDP/releases/tag/releases/v0.1.0-alpha1
