# yaPDP v0.5.0 — Release Notes

- **Release date:** 2026-12-21
- **Baseline:** [releases/v0.4.0](https://github.com/amesk/yaPDP/releases/tag/releases%2Fv0.4.0) (2026-10-30)
- **Full diff:** [releases/v0.4.0...releases/v0.5.0](https://github.com/amesk/yaPDP/compare/releases/v0.4.0...releases/v0.5.0)

**yaPDP — Yet Another PDP-11/70 web emulator** with an authentic front panel,
a Model 33 ASR teletype, DECscope VT52 and VT100 terminals, a Soviet
15IE-00-013 video terminal and a DEC LP11 line printer.

## What's new

- **A Soviet terminal joins the machine room.** The 15IE-00-013
  ("Elektronika") can now stand in for the console or either user terminal. It
  has its own tube and its own Cyrillic character set, its cabinet carries
  working RUS and LAT keys, and it changes alphabet by itself as you type: a
  Cyrillic letter selects Cyrillic and tells the computer, a Latin one tells it
  the way back. A switch lets the single-register alphabet (no shift codes) be
  used by the Soviet software that expects it, and the terminal comes back in
  the alphabet it was saved in.
- **RAFOS+, the Soviet RT-11, boots in one click.** Its system messages are in
  Russian, it is offered in the magic wand with its own games shelf and the
  original Elektronika Tetris, and ready-made machines — at the monitor prompt
  and with Tetris waiting at its level screen — open from the Scenario tab like
  any other saved machine.
- **Unix V5 with two user terminals and a line printer.** A new preloaded disk
  brings Unix V5 with two more terminals and printer support, with its own
  quick-boot entry and a saved machine already logged in, so multi-user Unix
  with a line printer is one click away.
- **Every terminal line can run at its own speed** — from 110 to 19200 baud,
  set per console and per user terminal, taking effect on the running line
  without a reboot.
- **The Storage page is three tabs.** Images is the library, where a new empty
  disk of any drive type can be created; Drive Assignments holds three compact
  rows that mount, unmount or boot the drive they name — booting switches the
  machine on first — list the shipped images under their proper names and enable
  Boot only for media that really can boot; Paper Tapes is the tape bench, where
  a tape can be saved as a file and an imported one removed. An image stays in
  the library after it is unmounted or the page is reloaded, a drive always boots
  the image its row names, and a file dropped anywhere on the page is imported
  and brought into view.
- **The machine room can be presented as a kiosk.** A museum page that already
  runs full screen can switch off the floating full-screen and camera buttons,
  so a visitor is never offered an action the exhibit cannot honour.
- **The idle hand-off warns first.** Five seconds before a page leaves for its
  idle destination a notice appears; any activity withdraws it and restarts the
  wait.

## Improved

- **The serial lines behave like cables.** A character takes the time its line
  speed allows in both directions, and the processor sees the line finish on
  the same clock instead of on a loose timer — so typing, pasting and printing
  run at a believable pace.
- **Each video terminal looks like itself** — the VT52, the VT100 and the
  15IE-00-013 draw with their own original character shapes, and the amber tube
  joins the white and green phosphors on a row of three buttons. The glass and
  the surround follow the colour of the phosphor, with no seam between the
  picture and its frame.
- **Settings pages tidied.** Equipment is split per device — Console, TTY1,
  TTY2, Printer and the vector display — with each terminal's own options inside
  its tab and the long notes folded behind an info button until asked for.
- **The magic wand opens on saved machines** when the build ships any, boots
  the device a scenario names straight away, and asks before replacing a drive
  you assigned yourself. A video-terminal scenario starts with the cabinet at
  normal size.
- **A fresh start mounts the newest published version of a disk**, while a
  saved machine keeps the version it was captured on.
- **Games run at their historical tempo** — Tetris moves at the pace of the
  machine it was written for.

## Fixed

- Typing no longer swaps or stalls characters: input waits for the handler that
  is really on the stack, so a guest that switches stacks or abandons a frame
  cannot wedge the console, and pasted text arrives in order.
- A terminal that echoed a type query back to itself no longer replied to its own
  echo in an endless loop that swallowed letters on the screen.
- Paper tape: copying a tape from inside the guest no longer adds a stray NUL
  byte at the start, and reading the tape in the browser reaches end-of-tape
  instead of streaming zeros forever.
- The line printer prints composed characters such as braces and the tilde as
  the characters they are, on paper and in the saved text, so a listing keeps
  its columns aligned.
- ULTRIX-11 reaches multi-user mode again.
- Restoring a shared or saved machine no longer hangs behind its notice when
  the browser blocks storage, and the list of saved machines no longer stops
  halfway when one of them has steps but no description.
- Launches with stored disks no longer freeze while their fingerprints are
  computed.

---

# yaPDP v0.4.0 — Release Notes

- **Release date:** 2026-10-30
- **Baseline:** [releases/v0.3.0](https://github.com/amesk/yaPDP/releases/tag/releases%2Fv0.3.0) (2026-09-30)
- **Full diff:** [releases/v0.3.0...releases/v0.4.0](https://github.com/amesk/yaPDP/compare/releases/v0.3.0...releases/v0.4.0)

**yaPDP — Yet Another PDP-11/70 web emulator** with an authentic front panel,
a Model 33 ASR teletype, DECscope VT52 and VT100 terminals and a DEC LP11 line
printer.

## What's new

- **Ready-made machines, one click away.** The magic wand has a Scenario tab:
  a saved machine — a game mid-flight, a prepared RT-11 session, a BASIC
  prompt waiting for you — comes back exactly as it was left, with a picture
  of it and a line saying what it is, and a prepared machine can carry a short
  guide that walks the guest to the right screen and then hands you the
  console.
- **Games have their own shelf.** Lunar Lander, Space Invaders, Dungeon,
  Adventure and Time52 open already running, on both the new landing page and
  the classic one, an enlarged screenshot carries its own Play button, and the
  galleries loop, so the last card is one more click away.
- **Share a machine, not just a file.** A saved machine can travel as a file,
  as text you paste anywhere, through a GitHub Gist, or through your system's
  share sheet — and importing accepts every one of those forms.
- **A service mode for exhibits.** A hidden maintenance screen returns the
  whole emulator to the way it was delivered — settings, imported disks, saved
  machines — and brings the exhibit back in one confirmation. It is meant for
  a kiosk with no keyboard and no address bar.
- **A stopped machine explains itself.** When the guest stops on its own
  instruction, or the emulator catches it running wild, a notice says where it
  stopped and which button brings it back, instead of leaving what looks like
  a frozen screen.
- **A machine remembers how it was set up.** A saved machine brings back the
  whole setup it was taken with — terminals, printer, panel and every disk on
  the drive it was bound to — not only its memory.
- **Tidying up after a session.** An imported image can be deleted from the
  storage page once it is no longer needed, unmounting a disk keeps the stored
  image, and an image with nothing to export says so where it is mounted.

## Improved

- **The line printer prints on line-printer paper**: green-bar stock, tractor
  feed holes down both edges, the right proportions in the print dialog and on
  screen, bold and underlined text, and a fold that never cuts a hole.
- **The printed manual reads like a book** — running headers and footers, a
  two-column index with page numbers, cross-references that jump where they
  should and a clean black-and-white layout.
- **The documentation grew up.** The user manual — and the guide on the
  landing page — gained a glossary, a keyboard-shortcut table, a reference of
  every setting, troubleshooting for the usual failures, a chapter on what the
  emulator reproduces faithfully and where it approximates, and recipes for
  embedding the machine into a museum page.
- **The emulator speaks up** when a download fails, a saved machine does not
  apply or the fullscreen switch does not take, in a short notice instead of
  the developer console — and Pause, Resume and Reboot report what they just
  did.
- **Neater controls.** The state button moved next to the magic wand, the
  camera stays on the machine pages where a picture is worth taking, and a
  long image name no longer pushes buttons off the storage page.
- **The boot device is a real choice**: nothing, a typed boot prompt, or the
  device the machine booted last — so a reboot needs no typed command.
- **The desktop app ships its machines properly**: the Full installer offers
  every prepared machine and every image it carries, and the Minimal one no
  longer complains about disks it never included.

## Fixed

- A fresh start is a machine with the key in the POWER OFF position, not a
  halted processor complaining about address 2 on every reload.
- Disks and tapes keep what they are given: an unmounted disk still boots and
  its stored image survives, and the paper-tape reader holds its tape across a
  reset and really rewinds it.
- One machine after another: a long restore no longer replays the previous
  machine's typed commands, leaves its text on the paper or mounts its disks
  twice, and a shared link no longer reloads itself in a loop.
- A saved machine travels with the changes the guest wrote to its disks, so a
  file that went out and came back still has an intact file system.
- A restored Lunar Lander keeps flying, the pointer over the vector display is
  where you think it is, and sharing or importing a saved machine works in
  every path — from a file, with a pasted screenshot, and with a name that
  carries a quote.
- A machine saved by a newer version is not restored behind your back: it asks
  whether to update, open it anyway or cancel, and a refused machine names the
  disks it wanted and offers to keep or delete it.
- Desktop: the fullscreen button no longer claims it failed while it worked,
  screenshots are saved on black, and a gallery link no longer traps a
  first-time visitor behind a welcome hint.

---

# yaPDP v0.3.0 — Release Notes

- **Release date:** 2026-09-30
- **Baseline:** [releases/v0.2.0](https://github.com/amesk/yaPDP/releases/tag/releases%2Fv0.2.0) (2026-09-10)
- **Full diff:** [releases/v0.2.0...releases/v0.3.0](https://github.com/amesk/yaPDP/compare/releases/v0.2.0...releases/v0.3.0)

**yaPDP — Yet Another PDP-11/70 web emulator** with an authentic front panel,
a Model 33 ASR teletype, DECscope VT52 and VT100 terminals and a DEC LP11 line
printer.

## What's new

- **The emulator now works on phones and tablets.** Touch brings on-screen
  keyboards for the terminals, a special-key bar for the keys a phone cannot
  give up (CR, ESC, TAB, BACKSPACE, RUBOUT and control codes), and two-finger
  zoom and pan on every machine page — with the operator controls kept at a
  readable size and the frequent actions one tap away.
- **VT100 terminals join the DECscope VT52.** A cabinet can now carry a VT100
  with its own tube, the original white (P4) phosphor or the classic green (P1),
  its own key click, and correct scrolling and cursor behaviour.
- **Run any guest from the landing page.** Every operating system in the
  galleries has a RUN button that opens the emulator and boots it in one click.
- **Disk and tape downloads show their progress** with a thin status strip while
  an image streams in.
- **Pick the drive an image mounts to.** Mounted disks and tapes can be bound to
  a chosen drive — or unbound — and the choice is remembered between sessions.

## Improved

- The front panel now glows in a single monochrome red, like a real 11/70, with
  every lamp sharing one light and one dark lens.
- BSD 2.11 boots in roughly half the time, on a leaner, networkless kernel with
  more free memory.
- While a guest auto-boots, a "Take control!" button returns the machine to the
  operator instead of waiting out the sequence.
- The startup screen no longer flashes a stand-in machine while the artwork
  loads.

## Fixed

- Changes a guest OS writes to its disks are saved again, and can be exported as
  a raw disk image.
- A snapshot taken on a different build of a disk is refused rather than
  silently restoring mismatched memory.
- Typing on a Russian keyboard layout no longer turns letters into Latin.
- The Info page and every dialog now fit a phone screen.
- A VT100 terminal scrolls correctly under programs such as the `vi` editor.

---

# yaPDP v0.2.0 — Release Notes

- **Release date:** 2026-09-10
- **Baseline:** [releases/v0.1.0](https://github.com/amesk/yaPDP/releases/tag/releases%2Fv0.1.0) (2026-09-04)
- **Full diff:** [releases/v0.1.0...releases/v0.2.0](https://github.com/amesk/yaPDP/compare/releases/v0.1.0...releases/v0.2.0)

**yaPDP — Yet Another PDP-11/70 web emulator** with an authentic front panel,
a Model 33 ASR teletype, DECscope VT52 terminals and a DEC LP11 printer.

## What's new

- **Demo videos are now built on the server.** One click in GitHub Actions
  records every guest-OS demo, assembles the reel and the per-clip MP4s, and
  hands them back as a downloadable set — no local setup needed.
- **The demo reel is narrated.** The intro, each clip's title card and the
  outro are spoken with a natural local voice, with a quiet music bed that
  steps back while the narration plays.
- **Chapter markers and subtitles come with the videos**, ready for YouTube
  uploads.

## Improved

- The desktop app starts every bundled guest reliably — including Lunar Lander
  and the disk-based systems, which on some machines previously appeared to
  hang on start.
- The Minimal desktop build ships only the guests it can actually boot, so the
  quick-boot list never offers something that will not start.

## Fixed

- Lunar Lander no longer freezes after its first screen.
- The Manual page's "Launch the Emulator" button works.
- Manual screenshots in the documentation match the current look.

---

# yaPDP v0.1.0 — Release Notes

- **Release date:** 2026-09-04
- **Baseline:** [v0.1.0-alpha2](https://github.com/amesk/yaPDP/releases/tag/v0.1.0-alpha2) (2026-08-24)
- **Full diff:** [v0.1.0-alpha2...releases/v0.1.0](https://github.com/amesk/yaPDP/compare/v0.1.0-alpha2...releases/v0.1.0)

**yaPDP — Yet Another PDP-11/70 web emulator** with an authentic front panel,
a Model 33 ASR teletype, DECscope VT52 terminals and a DEC LP11 line printer
— and, as of this release, a machine layer that finally looks like the
hardware it emulates.

## Headline: the machine layer becomes cards on a bus

The biggest change of 0.1.0 is invisible on screen and changes everything
under it. The emulator's machine was welded to the browser UI in one
monolithic file; it is now a set of device *cards* on a *bus*
(`src/core/` + `src/devices/`) — the same architectural idea DEC shipped
with the real PDP-11 in 1969. The same machine assembles in the browser
(default) and in pure Node, where RT-11 boots to its prompt in ~1.6 s with
no browser at all. Tooling that used to drive a whole Chromium now runs
headless (`tools/headless-term.js`, with a SIMH-style Ctrl+E command mode).

Every guest OS the project supports is the acceptance test: **ten operating
systems** — Unix V5, RT-11 (×2), RSX-11M 3.2/4.6, RSTS V06C/V7.0/E 9.6/10.1,
XXDP, BSD 2.9/2.11 and BASIC-11 — boot through the quick-boot wizard on the
new stack, and the same matrix runs against the legacy stack
(`E2E_LEGACY=1`) as the parity gate. The guests even found real bugs during
the migration: RSTS/E 9.6 crashed the browser on an unguarded debug hook,
BSD 2.11's loader exposed a Unibus-map range bug, BASIC-11 taught us that a
paper tape must be re-mounted after a reset. All fixed, all green.

The legacy monolith stays behind `?core=0` for comparison and rollback;
retiring it is tracked ([#18](https://github.com/amesk/yaPDP/issues/18)).

## What's New since alpha2

- **Stack-parity e2e gate (10 guests × 2 stacks).** `npm run e2e:os` now
  boots ten real guest OSes to their ready prompts on the refactored core
  stack; `E2E_LEGACY=1` repeats the whole matrix on the legacy stack.
- **Automatic NUL lead-in/trailer on the ASR paper tape** — a fresh tape
  starts with the historic 6-row blank lead-in, and disengaging the punch
  adds a matching trailer (only when data was actually punched — a bare
  tape stays bare).
- **Project roadmap & issue tracking**: `docs/ROADMAP.md`, known issues
  linked to GitHub issues (#15 ULTRIX panic, #16 e2e flake, #18 legacy
  retirement).
- **Full machine-state snapshots (L2/L3).** Save/restore now captures the
  whole machine: CPU, RAM, MMU, mounted images, the registers of all nine
  I/O-page devices (including the punch buffer), the punched paper tape,
  the LP11 printed paper and ON LINE state, the VT52 terminals and the VT11
  vector display with its CRT image. Restoring also re-creates the hardware
  device set.
- **Machine-state dialog.** The STATE floating button opens a snapshot
  manager (save/load/rename/delete) with styled dialogs, replacing the old
  snapshot section on the Storage page.
- **Persistent disk write-back cache (DiskStore).** Guest-OS writes survive
  reloads and are overlaid on the base image, with per-image or full reset.
- **Linux desktop builds**: new deb and AppImage bundle targets.
- **Storage page tabs.** Images and Paper Tapes now live in separate tabs;
  the Paper Tapes tab has its own `.ptap` drop zone, and the full-window
  drop target appears only on the Storage page.
- **About block**: version marker in the sidebar and an About section on
  the Info page.
- **Working ASR paper-tape reader**: load a `.ptap` / `.ptap.zst` / `.txt`
  tape into the teletype's TAPE READER and read it into the machine — START
  feeds at console speed, AUTO feeds one byte per DL11 "input drained"
  signal (X-ON/X-OFF pauses and resumes), STOP and FREE show the Remove
  tape button (loading a tape forces STOP), and the tape moves up and
  shortens as it is read. The CCU
  routes every byte like the keyboard: LOCAL prints the tape on paper
  (tape-to-paper copy), LINE sends to the machine and the echo prints;
  with the punch ON the read bytes are punched onto the output tape —
  tape-to-tape duplication.
- **Availability-aware quick boot.** A build manifest
  (`media/manifest.json`, generated from `media/` at build time) now tells
  the magic-wand picker which guest OS images this deployment actually
  ships — the picker lists only those OSes (plus anything you have imported
  by drag & drop), and the Info page's guest-OS table dims rows whose image
  is not in the build. Deployments without a manifest keep the previous
  show-everything behaviour. The **Minimal** desktop build therefore
  advertises exactly what it can boot: the paper tapes, Unix V5 and RT-11.
- **Guest-OS boot tests (`npm run e2e:os`).** Real operating systems —
  Unix V5, RT-11, BSD 2.11 and DEC BASIC-11 — are now booted by an automated
  test through the quick-boot wizard in Chromium, each verified to reach its
  ready state (shell prompt / monitor prompt), so a regression in the
  emulator core or a boot sequence fails CI-style instead of being noticed
  by eye.
- **Smaller UX wins**: Quick boot button in the welcome dialog, Auto-boot
  shortcut in the power-off dialog, floating REBOOT/STATE buttons on the
  VT52 console page.
- **Fixes**: `trap()` halts on runaway recursion instead of crashing,
  config-changing restores no longer trigger the browser's "Reload site?"
  prompt, and the quick boot types `BOOT PR` / `BOOT RK1` in the historical
  upper case for the upper-case-only DEC guests (the *nix family keeps its
  lower-case commands).
- **Branding**: the sidebar version marker reads `yaPDP v0.1.0` — it no
  longer uppercases the name via CSS. (The stylised all-caps `YAPDP` on the
  promo-video intro title card is intentional and unchanged.)
- **Docs**: user manual cross-links, cropped CONFIG screenshots, rewritten
  Storage section with per-tab screenshots.

---

# yaPDP v0.1.0-alpha2 — Release Notes

- **Release date:** 2026-08-24
- **Baseline:** [v0.1.0-alpha1](https://github.com/amesk/yaPDP/releases/tag/releases/v0.1.0-alpha1) (2026-08-19)
- **Full diff:** [releases/v0.1.0-alpha1...v0.1.0-alpha2](https://github.com/amesk/yaPDP/compare/releases/v0.1.0-alpha1...v0.1.0-alpha2)

**yaPDP — Yet Another PDP-11/70 web emulator** with an authentic front panel,
a Model 33 ASR teletype, DECscope VT52 terminals and a DEC LP11 line printer.
This alpha focuses on making the peripherals look and behave like the real
DEC hardware.

## Repository

The yaPDP project has moved to GitHub:
[`github.com/amesk/yaPDP`](https://github.com/amesk/yaPDP).

## Highlights

- The console teletype is now an **authentic Model 33 ASR**: redrawn cabinet,
  flat-top keycaps, paper tape punch/reader, rotary CCU switch, sticky
  CTRL/SHIFT latch and BREAK support.
- The **DEC LP11 line printer** gets a full DEC-style cabinet with a rising
  paper page, a hood, an indicator panel and a working ON LINE key.
- The **DECscope VT52** gets a faithful cabinet (slanted beige monoblock,
  dark grey-green glass, scanline tuning), a display font recreated from the
  terminal's original character generator and the missing escape sequences
  (IRM insert mode, ESC L/M).
- The **front panel** is now controllable by clicking the OFF/POWER/LOCK
  position labels, and a bootstrap sticky note adds "Help Me!"/"Bootstrap
  now!" assistance with a power-off guard.
- The Model 33 ASR and the front panel **scale proportionally** to fit the
  window, so the machine stays usable on narrow screens.
- New **click sounds** for panel switches, punch buttons and teletype keys.
- Every navigation sidebar button gets a **tooltip**, and the PANEL button
  shows live machine state (power lamp and a pause/play run indicator).

## What's New

### Model 33 ASR console

- Authentic redraw of the console teletype and cabinet.
- Real ASR-33 paper tape with punch controls, four-position TAPE READER
  switch and latching REL.
- Full keyboard with special keys, BREAK support, sticky CTRL/SHIFT latch,
  dual-legend keys and echo punch for dropped control codes.
- Rotary CCU switch (replaces the LOCAL/LINE buttons) and the Teletype
  Corporation logo on the front panel.

### DEC LP11 printer

- DEC-style cabinet with rising paper that grows to the top of the window.
- Hood, indicator panel and a working ON LINE key.
- Sidebar output-activity lamps with historical DONE/ERROR semantics.

### DECscope VT52

- Authentic cabinet with proportional window scaling and scanline tuning.
- A display font recreated from the terminal's original character generator
  and the DEC 'digital' wordmark.
- IRM insert mode, ESC L/M and other previously missing escape sequences.
- New VT52 text mode option (with the shared PasteUtil paste helper).

### Front panel & machine

- Machine power/auto-boot configuration options and a power lamp on the
  Panel nav button.
- Bootstrap sticky note with "Help Me!"/"Bootstrap now!" controls and a
  power-off guard.
- Click OFF/POWER/LOCK position labels to control the switch.
- Global reboot and quick-boot buttons; panel controls reset on reboot.
- New "Power on & Bootstrap" and "Apply & Leave" dialog buttons.
- PANEL nav button shows live status indicators: a power lamp and a
  pause/play icon reflecting the machine run state.

### Scale & layout

- The Model 33 ASR rig scales proportionally to fit the window; paper and
  tape max-heights are divided by the scale and subpixel punchtape seams
  are fixed.
- The front panel (with the Help Me! sticker) scales proportionally to fit
  narrow windows.

### UI & configuration

- Global mute button for all sounds.
- Click sounds for panel switches, punch buttons and teletype keys.
- Tooltips for every navigation sidebar button.
- CONFIG: "Look and sound" and new "Development" tabs; Equipment devices
  grouped with their parameters (no layout shift for inapplicable fields).
- Storage: mounted image count indicator next to Unmount.
- Quick Boot now always shows the terminal type and printer state; BSD 2.11
  waits for the boot prompt.
- Info page uses the animated front-panel GIF.

## Improvements & Polish

- Model 33 ASR: cabinet restyle, flat-top keycaps, slimmer printer/keyboard,
  sans-serif grotesk keycap legends, punch-above-reader 2x2 layout and
  finer punch geometry.
- LP11 cabinet scaled to fit the window like the VT52 console.
- Autoloading balloon moved to the top of the window; teletype tear/save
  buttons centered on screen.
- Config page clarifies which settings require Apply and which take effect
  immediately.
- Landing page: Project Page CTA link; DIGITAL logo removed from the sidebar.
- Image load interrupted dialog: the "Got it" button now comes before
  "Open Storage".

## Bug Fixes

- VT52 bell (BEL) now reaches the terminal and always rings/flashes.
- VT52 no longer renders bold/underline attributes in VT52 mode.
- Authentic 4:3 aspect ratio restored on the VT52 tube.
- VT52 cabinet side panel no longer overflows on Windows 10.
- Tear sound only plays when paper/tape is actually torn off.
- POWER LOCK key click restored alongside the position labels.
- POWER LOCK key stays pointing at the selected LOCK position.
- LP11 whirr sound is no longer aborted by a play/pause race in the
  renderer.
- REBOOT description fixed: the default loader boots only when Auto-boot is
  enabled.

## Documentation

- New user manual page linked from the landing page, illustrated with
  emulator screenshots (config tabs, dialogs, Lunar Lander boot).
- Every Config page option documented in the user manual.
- Guest-OS screenshot generator and a landing-page OS carousel, including a
  new XXDP+ diagnostics screenshot.
- Instructions page cleanup (author contact added).
- README toolchain installation section for the desktop build.

## Installation & Usage

Follow the standard workflow from the repository root:

```sh
npm install
npm test          # run the test suite
npm run serve     # run the web emulator locally
npm run stage     # stage the frontend for the desktop build
npm run desktop:full   # build the full Tauri desktop app
```

## Feedback

This is an alpha release — expect rough edges. Report issues and suggestions
via the [yaPDP repository](https://github.com/amesk/yaPDP).
