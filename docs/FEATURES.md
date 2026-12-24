# yaPDP Features — Deep Dive

The README gives the two-minute tour. This document is the full walkthrough of
every feature: the Model 33 ASR teletype, the LP11 line printer, the VT52 and
VT100 terminals, the VT11 display, the startup gate, the quick-boot wizard and
the UI pages.

## Feature overview

| Feature                         | Description                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Authentic Front Panel**       | Every switch, LED, and rotary knob faithfully recreated. Toggle in a bootstrap loader the way DEC engineers did in the 1970s.                                                                                                                                                                                                                                                            |
| **Model 33 ASR Teletype**       | A fully animated teletype drawn as an authentic Model 33 ASR — see [below](#model-33-asr-teletype).                                                                                                                                                                                                                                                                                      |
| **Per-Channel DL11 Line Speed** | The console, TTY 1 and TTY 2 are separate DL11 line cards, each with its own wire-wrap rate from 110 to 19200 baud (9600 by default, what the bootable images expect), set live on the CONFIG page and independent of the teletype echo speed.                                                                                                                                          |
| **Authentic LP11 Line Printer** | A faithful recreation of the DEC line printer that stood beside real PDP‑11s — beige/grey cabinet, fanfold paper, ON LINE lamp and TOP OF FORM / PAPER FEED controls, printing at a near‑authentic ~300 lines/min. The accumulated job can be handed to your real printer via the system dialog (**Print**) or exported as a **.txt** file — hardcopy, just as it left the machine room. |
| **VT52 Terminal**               | A DECscope VT52 terminal (TT1:) rendered on canvas with its authentic white/grey (P4) phosphor on a black tube — an optional reverse-video mode swaps it to black text on white — for guest OSes that prefer video terminals. See [below](#vt52-terminal).                                                                                                                               |
| **VT100 Terminal**              | The terminal the 1980s guests actually ran on: canvas tube with a P4 white, P1 green or P3 amber phosphor (the DECscope pins P4; amber is the later VT220-era tube), the VT100 key click, reverse video only when the software asks for it with SGR 7, and the ANSI dialect built on the DECscope the hardware superseded. See [below](#vt100-terminal). |
| **VT11 Display**                | An optional DEC VT11 vector-graphics display processor on its own green-phosphor CRT page (1024x768 logical resolution, auto-scaled to fit the window), enabled from the CONFIG page.                                                                                                                                                                                                    |
| **Bootable Media & Quick Boot** | Boot Unix V5, BSD 2.9 &amp; 2.11, ULTRIX-11, RSX-11M (3.2 &amp; 4.6), RSTS/E (4B-17 through 10.1), RT-11 and XXDP diagnostics — fifteen bootable disk and tape images, plus the paper-tape reader for the self-building bootstrap and for programs like BASIC-11 and Lunar Lander.                                                                                                       |
| **Persistent Disk Images**      | All disk and tape images are preloaded. Changes to disk contents persist in browser storage across sessions.                                                                                                                                                                                                                                                                             |
| **Paper Tape Reader**           | Load BASIC‑11, ODT‑11, ED‑11, or Lunar Lander from simulated paper tape.                                                                                                                                                                                                                                                                                                                 |
| **Machine States & Sharing**    | Save, export, import and share the whole machine — memory, devices, screens, paper and disk overlays — as a `.state.zst`, a text envelope or a GitHub Gist link. A state can also be **self-contained**, carrying the disk images so it restores anywhere.                                                                                                                               |
| **Instant Run & Games**         | Landing-page carousels that teleport into a guest that is already running (`?state=`), with the historical games — Lunar Lander on the VT11, Space Invaders, Dungeon, Adventure, Time52 — and an LP11 ASCII-art demo.                                                                                                                                                                    |
| **Host-level Pause / Resume**   | One control that freezes the whole emulated machine — CPU, devices, terminals, sounds — without touching the PDP-11 HALT/WAIT state, and survives a reload.                                                                                                                                                                                                                              |
| **Startup gate**                | A first-paint overlay holds the page until the artwork, the fonts and the media manifest are ready, so the machine no longer assembles itself on screen on a slow link. See [below](#startup-gate).                                                                                                                                                                                      |

## Model 33 ASR Teletype

A fully animated teletype drawn as an authentic Model 33 ASR. The machine
itself — the sand-cream cabinet, the platen rollers, the glass carriage window
and the stamped Teletype Corporation wordmark — is drawn from SVG artwork
(`assets/Model-33-ASR.svg`) used as an inert backdrop, and every control stays
live HTML anchored to the artwork's marked areas (keyboard, the punch and
reader control areas with their label plates, CCU knob, paper, hanging tapes)
in one shared coordinate system: the
`--tty-*` variables of the "SVG art layer" block in `css/g60printer.css`. The
markers are **read from the artwork at page load** (`ttyMarkerVars`), so moving
or resizing a marked area in the SVG is enough — the controls follow it (the
stylesheet keeps the same numbers only as a fallback, and
`tests/teletype-svg-backdrop.test.js` pins both sides). A marker may also be
**tilted or drawn as a quadrilateral** (a rotated rect, a trapezoid): the page
then projects the matching layer onto it with a `matrix3d()` — key deck, CCU
block, printed sheet, punch and reader controls — so every overlay lies in the
perspective of the cabinet drawing instead of standing upright in it. A layer
the artist labels **Foreground** is inlined into its own `pointer-events: none`
overlay above every control, so drawings like the platen lip and the punch head
cover the printed paper and the hanging tape exactly as the real machine does.
It is connected as the
operator console with a faithful Model 33 ASR
keyboard: round dark keycaps with light two-line legends (the base glyph
centred, the CTRL-code name or shift symbol above), and the historical special
keys ESC, LINE FEED, RETURN, DELETE (RUB OUT — with the punch engaged it
punches the all-holes DEL row on the tape), HERE IS (answerback), REPT
(auto-repeat) and BREAK (asserts the console DL11 break condition). Upper Case
Only: the on-screen keycaps send only upper-case letters; the physical
keyboard folds a-z to A-Z when the **Upper Case Only** CONFIG option is enabled
(off by default, so 2.11 BSD receives lower case). **Force PDP Output
Uppercase** (on by default) folds the *printed* glyph, because a real Model 33
ASR print mechanism has no lower-case type — the paper shows A-Z even for a
loader that writes lower case, while the punch keeps the raw byte (so reading
such a tape in LOCAL prints upper case and in LINE delivers the original lower
case to the machine); a VT52 console, which prints both cases, is unaffected.
Complete with paper
printing, keypunch sounds, line-feed whirs, and authentic nroff/man overstrike
(^H) rendering: re-printing the same glyph gives bold, underscores give
underline, and striking a *different* glyph (e.g. a 2.11 BSD boot countdown)
leaves the real dark overstrike blot a hard-copy terminal makes. Long lines
faithfully jam the carriage at the right margin (72 or 80 columns; characters
overstrike the last column instead of wrapping, no horizontal scrollbar), and
the paper width follows the selected width so a full line reaches the paper
edge — while the sheet itself fills the platen the artwork draws (the Paper
marker sets the printable width, so a 72-column page gets a larger character
cell than an 80-column one on the same machine). Like the LP11 page, the
console paper is anchored to the carriage and
**grows upward**: it rises out of the top of the machine body until its edge
reaches the top of the window, at which point the paper's own scrollbar
appears and the view follows the freshly printed line.

Beside the machine sits the ASR tape **reader/punch** unit: every byte echoed
to the console punches a matching row of holes on an 8-track paper tape.
The punch is drawn as two marked areas — the control cluster (REL/OFF/BSP/ON)
and the tape itself — so the artwork owns both where the strip leaves the
mechanism and where the buttons sit,
(tracks 1–7 = ASCII, track 8 = parity, feed holes between tracks 3/4), which
grows downwards, and once it fills the window it is scrolled through with the
**mouse wheel** — the hanging tapes deliberately draw **no scrollbar**. The
strip does not slide silently either: every step of the mechanism — a punch
cycle, the automatic lead-in/trailer, **BSP**, a byte read off the reader tape —
tugs the hanging paper one row and lets it swing back with a short damped
overshoot, so the tape answers its ratchet the way the real machine does. That
overshoot is only physical because the tapes paint no scrollbar: it overflows
their own viewport for a frame or two, which is exactly what used to flash a
scrollbar on a short tape. The swing is skipped under
`prefers-reduced-motion`, and fast output is throttled so a burst reads as one
motion. As on a real
ASR-33 the punch is **OFF by default**: it engages via the **ON** button on
the TAPE PUNCH cabinet (or when the machine sends **DC2 / 0x12**) and
disengages via **OFF** (**DC4 / 0x14**); **BSP** pulls the tape back one step —
the hanging tail visibly shortens as the last punched row disappears into the
punch unit — and the next punch overpunches the row now under the punch head,
the holes OR-ing together exactly like real hardware: **DELETE** (RUB OUT)
punches all holes and turns the byte into DEL, any other key corrupts it the
same way it would on a real ASR-33. **REL** releases it. The receive path
records machine output too: a **NUL** (0x00) from the machine punches a blank
row with only the feed hole, and a received **DEL** punches an all-holes RUB
OUT row, exactly as a real ASR-33 receive punch would. The keyboard can make a
NULL too — the bit-paired combination **CTRL+SHIFT+P** (P's shifted symbol is
**@**; with both code bars the base 0x50 ends up with bits 4 and 6 flipped,
i.e. 0x00); on a PC keyboard **Ctrl+@** does the same. Punching NULs is how a
tape gets its leader: on the real machine the operator held REPT and tapped the
NUL key as many times as the tape needed, and that is exactly what this does —
nothing is added automatically, so a tape punched here is the bytes that were
punched, which is what a tape used to carry data between machines wants.

The TAPE READER reads a loaded tape into the machine: **Load tape** opens a
file dialog for a raw `.ptap`, a compressed `.ptap.zst`, or a `.txt` (its
characters become 7-bit tape codes), and the full tape hangs from the reader
slot down to the window edge, its ragged free end torn like the punched
tape's (like the punched tape it is scrolled with the mouse wheel and draws no
scrollbar). Reading is governed by the authentic **vertical four-detent reader
lever** — **START** at the top, then **AUTO**, **STOP** and **FREE** at the
bottom, printed top to bottom as on the machine (**STOP by default**): drag the
handle up or down the slot, click it to step one position down, or click a
label. START runs the reader continuously at the console speed; AUTO sends one
byte and feeds the next only when the machine's DL11 has accepted the previous
one, pausing on **DC3 / X-OFF (0x13)** and resuming on **DC1 / X-ON (0x11)**;
STOP pauses; **STOP** and **FREE** both show the
**Remove tape** button (hidden while the reader is START or AUTO, so a tape is
never pulled out mid-run; FREE is now a purely decorative switch position).
**Load tape** always switches the reader to **STOP** first, so a freshly
loaded tape never starts feeding on its own. The CCU routes every read byte
exactly like the keyboard: in **LOCAL** the tape prints on paper only
(tape-to-paper copy), in **LINE** it is sent to the machine and printed by the
machine's echo. With the punch engaged, every read byte is also punched onto
the output tape — the classic ASR trick for duplicating tapes. A loaded tape
sits **inside** the reader; as it is read it comes **out of the slot** and
spills downwards, exactly like the punched tape leaving the punch, so at the end
the whole tape hangs outside (the tail at the bottom) until it is pulled out or
a fresh tape is loaded. Mode is chosen
with the **Call Control Unit (CCU)** rotary knob on the apron right of the
keyboard — **LINE / OFF / LOCAL** (LINE connects to the machine, OFF powers the
whole unit down — teletype, punch and reader — and LOCAL prints the keyboard
locally while ignoring the machine line). Operator controls below the machine
switch **Tear tape** / **Tear paper** (tear off the punched tape / printed
paper) and **Save tape** (download the punched bytes as a `.ptap`). The
console echo speed is selectable in the CONFIG page: **authentic 110 baud
(~10 chars/sec)** or a fast development pace (~33 chars/sec).

## VT52 Terminal

A DECscope VT52 terminal (TT1:) rendered on canvas with its authentic
white/grey (P4) phosphor on a black tube — an optional reverse-video mode
swaps it to black text on white — for guest OSes that prefer video terminals.
The terminal is drawn as an authentic slanted DECscope monoblock: an off-white
moulded-plastic cabinet with a vent grille, a recessed screen in a deep bezel
and a plain plastic side panel with a raised ridge; input comes from the
physical keyboard, as on the original DECscope. Text is rendered in the
DECscope's own display font, recreated from the font stored in its ROM
(`monospace` is the fallback until the webfont loads); the VT100 and the
15IE-00-013 likewise render in their own faces. The cabinet scales down
proportionally to fit the window.
Clear screen (ESC E) and form feed (^L) both wipe the display and home the
cursor, so `clear` and multi-page nroff/man output start each page from the
top row. An optional pure-CSS CRT simulation adds brightness flicker,
scanline shimmer and a vertical-hold roll band. An optional **text mode**
renders the terminal as a plain text field instead of the canvas, enabling
native text selection and Windows Clipboard (Ctrl+C / Ctrl+V / right-click
paste) for fast source-code entry — at the cost of the SGR emphasis rendering.

## VT100 Terminal

The terminal DEC introduced in 1978 — and the one the guests of the 1980s
actually ran on, which is why the picker gives RT‑11 v4.0, ULTRIX‑11, BSD 2.11,
RSTS/E 9.6/10.1 and RSX‑11M v4.6 a VT100 console (see `src/osboot.js`).

The VT100 is a superset of the DECscope, exactly as the hardware was, and the
emulator is built the same way: one terminal core carries the canvas, the
character grid and everything the two terminals share, and the VT100 dialect
sits on top of the DECscope dialect and overrides only what genuinely differs —
ANSI from power-on (no hardcopy mode and no lazy entry into the screen), the DEC
private modes, DECKPAM/DECKPNM in place of the VT52 keypad codes, `ESC E` as NEL
rather than clear-screen, and a device-attribute answer of "VT100 with AVO".
`CSI ? 2 h` (DECANM) drops it into VT52 compatibility mode — real VT100
behaviour, and the reason the ANSI grammar is inherited rather than
reimplemented.

Its cabinet is its own drawing ([`assets/vt100.svg`](../assets/vt100.svg),
authored from scratch rather than derived from the DECscope) and its tube is
recolourable from the stylesheet. Two options belong to it alone: the
**phosphor** (P4 white, the tube the VT100 was introduced on; P1 green; or P3
amber, the later VT220-era tube, a DEC factory option from the VT300 series on)
and the **key click**. The DECscope pins its white phosphor through its dialect — it
was never sold with another — and its keyboard was mechanical, so it has no
click to make. Reverse video is the DECscope's switch only; a VT100 shows
inverse text when a program asks for it with the SGR 7 attribute.

## 15IE-00-013 terminal (Cyrillic)

The Soviet 15IE-00-013 video terminal — the "Friazino display" that served the
DVK and UK-NC class machines — is a VT52-class terminal over the KOI-7 N2
(GOST 19768-74) character generator. It has its own cabinet artwork
([`assets/15ie-00-013.svg`](../assets/15ie-00-013.svg)), a green-phosphor tube
and its own Cyrillic display face. SO (0x0E) selects the Cyrillic register and
SI (0x0F) returns to Latin, but those bytes come from the guest — the emulator
never switches the screen register on its own, exactly like the real terminal.

The keyboard layout follows the alphabet being typed. A Cyrillic letter selects
the RUS layout automatically, is folded to upper case and is sent as its KOI-7
N2 code; a Latin letter selects LAT and is sent as ASCII. The emulated terminal
reports SO/SI to the guest only when the switch actually moves, and the letter
travels in the same input write, so the guest's echo prints in the right
register. Digits, punctuation and control keys never move the switch, which
keeps the manual RUS/LAT choice meaningful for the ambiguous `0x40-0x5F` range
(letters in RUS). The behaviour applies to the physical keyboard, text mode and
the on-screen (mobile) keyboard alike. Cyrillic outside KOI-7 N2 (`yo`,
Ukrainian letters) has no code and the key is ignored rather than mangled.

The cabinet's own RUS/LAT keys are clickable; in zoom mode, where the cabinet
is hidden, a floating RUS/LAT pair appears in the corner of the tube so the
layout stays selectable and visible.

One CONFIG → Equipment switch belongs to this terminal alone: **15IE-00-013
charset** (`KOI-7 N2`, off by default) loads the single-register KOI-7 N2
table — no SO/SI in either direction, 0x60-0x7E drawing uppercase Cyrillic,
0x24 as `¤`, 0x5E as `¬` and 0x7F as DEL — the shape Soviet software written
against N2 (RAFOS, the Elektronika games) expects. The field dims unless the
console is a 15IE. See [`docs/manual/config.md`](manual/config.md).

## Startup gate

Opening the emulator on a slow link used to assemble the machine on screen: the
CSS fallback artwork painted first, then the SVG art arrived and the layers
jumped, the webfonts swapped under the labels, and the media manifest landed
late. The operator saw two different machines in a row.

A single **loading gate** now holds an inline overlay over the page until the
first screen is really ready: the Model 33 artwork marker pass, the terminal
artwork marker pass, the first-screen webfonts and `media/manifest.json`. The
overlay names what it is waiting for ("Drawing the machines…", "Loading
typefaces…", "Reading the media…") instead of showing a percentage. What is
*not* boot-critical — sounds, the machine-room photo, alternative panels and the
disk/tape images themselves (2–20 MB) — keeps downloading behind the gate, so a
slow link stays slow but no longer looks broken. Every source is best-effort and
a 15 s ceiling lifts the gate regardless, because an overlay that never leaves
would be worse than the flash it hides.

## Quick boot (magic wand)

A magic-wand button in the top-right corner of the window (visible on every
page except the **Info** page) opens a picker for every guest OS. The
first-run welcome dialog also has a **Quick boot** button that opens the same
picker directly. Choosing one
switches to the operator console,
reboots the machine and types `boot <dev>` — and where the credentials are
known, the login too (e.g. Unix V5: `boot rk0` → `unix` → `root`). The boot
sequences live in [`src/osboot.js`](../src/osboot.js) (a hand-curated
machine-readable config, so the picker never has to parse the free-text Info
table); the flow itself is implemented in [`src/quickboot.js`](../src/quickboot.js)
and feeds the console through the same input queue the physical keyboard uses.

The picker shows only the guest OSes whose image this deployment actually
ships: the build manifest ([`media/manifest.json`](../media/manifest.json),
generated by `node tools/gen-media-manifest.js`) lists the shipped images,
and images mounted at runtime (desktop bundle, drag & drop) are added on top.
Paper tapes always stay in the picker — they are tiny, so even a minimal
build keeps the demo bootable. When a deployment has no manifest and nothing
is mounted (ad-hoc hosts, `file://`), the picker shows every scenario, exactly
as before. The Info page's guest-OS table is annotated the same way: rows
whose image is not in the build are dimmed with an "image not in this build"
note.

The dialog has two lists, ready machines first. **Scenario** lists the pre-built
machine states from `states/`, generated into `states/manifest.json` by
`tools/gen-state-manifest.js`, and restores one instantly through the same path
as a `?state=` link — no boot, no waiting for the guest to come up. It is the
first tab and the default one whenever the manifest has entries: a restored
machine needs no boot knowledge at all. A state
that carries a screenshot shows a thumbnail; clicking the thumbnail opens the
full picture in the shared lightbox (`src/lightbox.js`) instead of starting the
state, while the card's own click starts it. States without a screenshot are
plain rows with their label and description. The manifest stores screenshot
paths (`states/previews/*.png`), not inline base64, so opening the dialog stays
inside the startup budget. **Boot** is the guest-OS picker above: a boot
command is typed into a fresh machine. When the deployment ships no saved
states it is the first and default tab, so an empty Scenario is never the
welcome screen.

Login steps are prompt-aware: instead of firing on a timer, the wizard watches
the console output and types only when the guest prints `login:` (with a
timeout fallback), so slow boots with lots of output (e.g. 2.11 BSD) still
reach the login prompt reliably.

While it types, the autoload toast ("Autoloading in progress…") LOCKS the
operator's input — keyboard and mouse, for the console, the terminals and the
front panel alike — so a stray keystroke cannot race the wizard's bytes into the
console. The single way out is the toast's **Take control!** button, which aborts
the autoload and hands the machine back; F11 (fullscreen) stays available so the
operator cannot get stuck in a mode they cannot leave. Because a locked page is
easy to mistake for a freeze, the behaviour is documented in
`docs/known-issues.md` as well.

Disk and tape images run to a few megabytes, so the fetch can take a while on a
slow link — during an autoload, a manual boot or a mount. A thin `Loading N%`
strip at the bottom of the window reports the download. The strip reads the
transfer as it arrives; when the host content-encodes the `.zst` image (or sends
no Content-Length) it falls back to an indeterminate sweep instead of guessing a
figure. The channel lives in [`src/media-progress.js`](../src/media-progress.js).

Each OS also declares the machine profile it wants (`hardware` in
`src/osboot.js`): Unix V5, BSD 2.9 and the paper-tape guests force a Model 33
teletype console, the 1980s guests (RT‑11 v4.0, ULTRIX‑11, BSD 2.11, RSTS/E
9.6/10.1, RSX‑11M v4.6) a VT100, and RT‑11 is also available with a DECscope
console (`rk1vt52`) and with a teletype (`rk1tty`) — the image is the same, the
operator's desk is not. RT‑11 / RSX / RSTS enable the LP11 line printer. If the
current configuration differs, the wizard applies the profile (like the CONFIG
Apply button), reloads, and resumes the boot automatically.

Paper tapes (BASIC-11, ODT-11, ED-11, Lunar Lander) live in the same picker:
the wizard selects the tape in the Storage `#ptr` select and boots it via
`BOOT PR`. Lunar Lander additionally enables the VT11 vector display and
switches to the **Display** page so the landing module is visible.

Each wizard boot starts "on a fresh page": the teletype and LP11 paper, the
ASR paper tape and the VT52 screens are cleared before the machine reboots,
so the boot banner lands on clean output. While the sequence is being typed
a small toast warns
"Autoloading in progress — don't touch the teletype/keyboard"; it disappears
when the boot finishes, as soon as the operator presses any key, or the moment
an image fails to load (the wizard stops typing and the "Image load
interrupted" dialog takes over).

## The UI pages

Use the sidebar to switch between:

- **Panel** — the front panel with switches and LEDs
- **Console** — the operator console: a Model 33 ASR teletype, a DECscope VT52
  or a DEC VT100, whichever the console terminal is configured as
- **TTY 1 / TTY 2** — user terminals (DECscope or VT100), shown only when configured
- **Printer** — the LP11 line printer page, shown only when configured
- **Display** — the VT11 vector-graphics CRT page, shown only when configured
- **Storage** — storage media in three tabs: Images (import, selection, Delete,
  Download, Reset image / Reset all on the image library; the default tab), Drive Assignments (the mount / unmount / boot
  rows) and Paper Tapes (reader, Download tape / Delete tape for the selected tape image, punch export)
- **Config** — configure the emulated peripherals (persisted between sessions)
- **Info** — detailed instructions, OS reference and the About block
  (version, website, author and license). A "yaPDP vX.Y.Z" marker at the
  bottom of the sidebar opens this page

A floating **fullscreen** button (bottom-right of the window) hides the browser/
system chrome — the address bar in the browser, the OS window frame and the
taskbar in the Tauri desktop app — while leaving the emulator UI untouched.
Press it again (or Esc) to return.

Next to it sits the floating **zoom** button (double-clicking a tube does the
same thing). It hides the cabinet and
grows the tube to the largest 4:3 box the window allows, clearing the floating
corner controls, so the screen can be read from across the room. The state is
**per terminal** — the console (TT0), TTY 1 and TTY 2 each remember their own —
and is persisted between sessions. The button's icon mirrors what is on screen:
a display while the cabinet (the artwork) is shown, the whole terminal (screen
over a keyboard) in zoom mode. It is disabled on pages with no video terminal.

The **pause** control sits in the top-left corner, immediately left of REBOOT.
It is a host-level freeze, not the PDP-11 HALT/WAIT state: the CPU timer, every
device tick, the terminal blink, the sounds and the QuickBoot/snapshot step
timers all stop, input is discarded rather than queued, and the icon switches
from pause to play. Clicking again resumes everything with the remaining
delays. The flag lives in `sessionStorage`, so a page reload comes back paused
rather than running behind the operator's back; a toast confirms both
directions ("Emulation paused" / "Emulation resumed").

When the machine stops **on its own** the operator is told instead of being left
with a frozen screen: the guest's `HALT` instruction and the emulator's
runaway-trap guard raise a toast carrying the address in octal and the way out
("Press CONT to continue, or RESET to reboot"), and the pause glyph on the PANEL
sidebar button keeps the reason as a tooltip and repeats the notice when
clicked. A halt at 0/2/4 (the CPU trapped into an empty vector, which is what a
failed boot leaves behind) is an error — a warning when no Boot ROM is
configured, because then the machine simply had nothing to run and the notice
names the missing boot device — an ordinary guest halt a warning, and a
stop the operator caused himself — the **HALT** switch or one **STEP** pass — is
not announced at all. The notice stays quiet while the quick-boot wizard owns
the machine, so it can never hide its **Take control!** button.

The **Config** page controls the console terminal type (a Model 33 ASR teletype,
a DECscope VT52 or a DEC VT100), the two user terminals (TTY 1 / TTY 2, each of
them `None | VT52 | VT100` — the number of terminals is read off them, and TT2
can only be filled once TT1 is), the presence of the LP11
line printer and the
VT11 graphics display, the teletype print width (72/80 — a Model 33 ASR is at
most 80 columns), the printer print width (72/80/100/132), the per-terminal
VT100 key-click sound, the VT100 tube's phosphor (P4 white, P1 green or P3 amber)
the historical VT52 reverse-video mode (black text on white, the DECscope's
own switch — a VT100 has no such control) and the 15IE-00-013 KOI-7 N2 switch —
each stored per terminal slot (Console, TTY1, TTY2) and shown only while that
slot holds a matching terminal type — a pure-CSS CRT simulation (brightness flicker, scanline
shimmer and a vertical-hold roll band), an optional VT52 **text mode** (plain
text field with native Windows Clipboard — Ctrl+C/Ctrl+V/right-click paste — for
fast source-code entry), the ambient PDP-11 power-supply hum and fan noise while
the machine is on, and the PDP-11 machine-room photo backdrop behind the pages.
The LP11 line printer defaults to the authentic 132-column width.
The form is split into four tabs — **Equipment** (console terminal, user
terminals, LP11 printer, VT11 display, print widths, teletype speed, the
per-channel DL11 line speeds, the Upper Case Only keyboard flag, the Force
PDP Output Uppercase teletype flag and the per-terminal VT100 key click, VT100
phosphor and DECscope reverse-video options in the Console / TTY1 / TTY2 device
tabs),
**Look & sound** (CRT effects, machine hum, photo
backdrop), **Behaviour** (reboot confirmation, the Help Me! sticker, machine
power, the three-way **Boot device** — None / Interactive loader / Last medium —
and the first-run hint) and **Development** (VT52 text mode) — with the
**Apply** and **Restore defaults** actions in a bar below the tabs. A field that
belongs to a terminal type or slot that is not installed is hidden, so each
device tab shows only what that device uses (the printer width stays dimmed
while no LP11 printer is installed).
Structural changes (console type, terminals, printer, VT11 display) are
committed with the **Apply** button, which restarts the machine so the emulated
hardware matches the configuration; print widths, the teletype speed, the
per-channel DL11 line speeds, the Upper Case Only and Force PDP Output Uppercase
flags, the per-terminal key click, phosphor and reverse
video, the CRT effects, the VT52 text
mode, the machine hum and the photo backdrop apply immediately. A **Restore defaults** button fills the
form with factory values (committed by **Apply**).
The hum is synthesized with Web Audio on its own audio channel, so it never
cuts off the teletype/printer or the VT52 key-click sounds.
A round **mute** button pinned to the bottom-left corner (just right of the
navigation sidebar) toggles *all* sounds at once — hum, teletype/LP11, paper
feed/tear, VT52 key clicks, the bell and the mechanical click of every
switch, button and teletype key — like a checkbox; its state is persisted
with the rest of the configuration.
The Model 33 ASR tape unit is audible too, synthesized with Web Audio like the
switch clicks: the reader rattles (a mechanical ratchet chatter) for every byte it
reads off the tape, the punch clicks crisply when its solenoids fire a data
byte, and punching an empty byte (NUL — only the feed hole) gives the same
quiet ratchet with no solenoid strike.

The **Storage** page manages the storage media in three tabs: **Images** (the
drag & drop disk/tape image drop zone, the image library list and the disk
download/reset actions), **Drive Assignments** (three compact slots that mount
an image into an emulated drive, unmount it or boot from it) and **Paper Tapes**
(the paper-tape reader file selector, **Download tape** to save the selected
tape image as a `.ptap` — shipped tapes included — and **Delete tape** to erase
a tape imported into this browser, a
small `.ptap` drop zone and the punch-tape export). Images dropped anywhere on
the page are stored in IndexedDB and persist across sessions; dropping either
kind reveals the tab it landed on. Disk and tape images load when a drive reads
them, while a dropped `.ptap` becomes available in the reader's file selector
straight away. A drive can be
bound to any mounted image (a remapped drive, e.g. rk4 holding rk5.dsk); that
binding survives saving, exporting and teleporting into the state from a link,
and it is restored on a machine that never made the binding itself. Opening a
state replaces the local drive bindings of this browser with the ones the state
was taken with — a state describes a machine, it does not add a preference. The
drop target (including the full-window one) appears only while the Storage page
is active.

The **REBOOT** button is a round button with a restart icon, pinned to the
top-left corner of the window just right of the navigation sidebar (mirroring
the sound-mute button in the bottom-left corner; a tooltip describes it).
Pressing it restarts the machine; the confirmation dialog carries the same
three-way **Boot device** choice as CONFIG — None, Interactive loader (`@`) or
Last medium — so the reboot either waits, reaches the `@` prompt or boots the
last-used device directly. By default the dialog asks first, with a
"Don't show this warning anymore" option. The warning can be restored at any
time from the Config page's **Behaviour** tab. A confirmed reboot announces
itself with a "Rebooting…" toast; opening or cancelling the dialog does not.

In the top-right corner, immediately left of the magic wand, sits the round
**STATE** button — the machine-state dialog. It is a session-level action, so
it groups with quick boot rather than with the pause/reboot pair on the left. It
saves and restores the whole emulated PDP-11, not just the CPU: registers,
memory, every I/O device (console, terminals, printer, disks, tape and the
paper-tape reader/punch), the paper in the teletype and LP11, the VT52 screen
contents and the VT11 vector picture. **Save state** captures the machine as it
is now under an auto-generated name; **Load** restores a state and hands the
machine back at once, while **Load as shared state** replays the guided restore
for a state that carries a guide (steps, a button label or a screenshot);
**Export / Import** move a state through a `.state` file, a text envelope or a
URL; **Share** turns one into a file to hand to somebody else — through the
system share sheet, which sends the `.state.zst` file and, if the sheet refuses
it, offers the full text envelope on a second click — with the words they will
read and a command that types itself once the machine is back; and
**Rename / Delete** organise the list. States live in the
browser's IndexedDB, survive reloads and sessions, and states saved by older
emulator versions keep working.

A state carries the whole configuration profile it was saved with, except the
two sound settings (`mute`, `hum`), which belong to the person at the
keyboard: restoring re-applies console, terminals, printer, VT11, widths,
teletype speed, zoom, glow, phosphor and backdrop. A reload happens only when
the device set differs; the viewer's previous configuration is remembered and
can be brought back later. Images are identified by SHA-256 of their
decompressed bytes and may be pinned to a published version in the media
registry, so a state is never silently applied on top of different disk bytes;
a mismatch refuses the restore and explains itself, and a state written by a
newer yaPDP warns before it is opened. **Export** bundles what it can and
warns through a toast about an image whose bytes are not loaded, while the
Share dialog's **Make state self-contained** option embeds the images too, so
the file restores on a host that has none of them. A state can also be opened
from a link (`pdp11.html?state=<url>`), which is how the Games tiles teleport
into a running guest — the host serving the file must allow the read
(`Access-Control-Allow-Origin`). Both buttons appear on the Panel, Console
(teletype, VT52 or VT100) and TTY pages.

The **Printer** page renders the LP11 output on an animated paper machine (no
keyboard) and offers **Print** (send the accumulated jobs to the real OS printer
via the system dialog) and **Save .txt** buttons. Like the real LP11, it echoes
characters far faster than the Model 33 ASR console teletype (the console keeps its
authentic ~33 cps pacing) and prints on a wide 132-column paper at close to the
original's ~300 lines/min. The LP11 also honours the historical DONE handshake: writing LPDB clears DONE and re-asserts it as each character is actually consumed by the mechanism, so a guest print job is throttled at printer speed instead of being dumped into the buffer ahead of the paper. When the printer is OFF LINE (or powered off) the controller latches a sticky ERROR flag in LPCS while keeping DONE set, so a guest OS driver reports an error (e.g. `?LP0: I/O error`) instead of silently discarding the job. Both the teletype and the printer size their paper
to the configured print width (centred in the machine body), so a full line
always reaches the paper edge. The LP11 sheet keeps the machine's own
proportions too: its 132 columns of 7px glyphs are set 6 LPI at 10 pitch
(11⅔px lines), so one 66-line sheet is wider than it is tall, exactly like the
14⅞ × 11″ fanfold it stands in for. Both also advance the carriage to the next
8-column tab stop on TAB, matching real Model 33 ASR / LP11 behaviour. Like the
VT52 console, the LP11 cabinet auto-scales down proportionally to fit the
window when it gets too small (transform: scale, driven by a ResizeObserver),
so the full-width machine is never clipped on narrow screens — and the rising
fanfold paper still climbs the same fraction of the window after scaling. The
front panel uses the same trick: on narrow windows (or at a high UI zoom) the
panel and its "Help Me!" bootstrap sticker shrink together — the fit reserves
the sticker's measured, rotated bounding box — so the note never slides under
the navigation sidebar. The Model 33 ASR teletype rig scales the same way: on
short windows it shrinks to stay inside the window top and above the operator
buttons (its viewport-driven paper and hanging tape divide their max-heights
by the scale, so they still reach the window edges).

The LP11 also reproduces a **composed glyph**, the trick a driver uses when the
printer's type train has no such character: Unix V5's `lp.c` prints a `{` as
`(` struck over by `-`, backing the carriage up one column so the pair shares a
single column. The paper paints the two strikes over each other — exactly what
a real printout shows — while **Save .txt** and the saved-state paper carry the
composed character (`{`, `}`, `|`, `~`, `` ` ``), so a listing keeps its
columns and the export stays readable. A character the guest printed directly,
with no overstrike, is never composed back.

Both also honour form feed (FF, 0x0C): the 2.11BSD spooler (`lpr`/`lpd`) sends
FF between print jobs so each starts on a fresh page. The LP11 ejects to the
top of the next fanfold page — it fills the rest of the sheet (66 lines at
6 LPI for an 11″ page) and closes it with a dashed fold/perforation marker;
the Model 33 ASR console teletype (which also supported FF via its FORM key) simply
advances its smooth paper roll. The **Save .txt** export keeps a real `\f`
sentinel so the page breaks survive in the file.

**Print** reproduces that paper. The job is paginated on the guest's form feeds
and on the 66-line sheet length (an FF that arrives with nothing printed since
the previous one costs no blank sheet), and the type is sized from the printable
box rather than from a guessed sheet: the configured column count — 132 by
default — spans the printable width of whatever paper the system dialog hands
us, so a full line reaches the edge instead of wrapping. The sheet is turned
landscape and the character cell is the machine's own — 6 LPI at 10 pitch —
because a line-printer sheet is wider than it is tall (14⅞ × 11″): the 132 × 66
block then keeps the 1.2 proportion of the real 13.2 × 11″ printed area and the
leftover width stands in for the tractor strips. The glyph is drawn *inside*
that cell, as a dot matrix always was, so 6 LPI type keeps air between the lines
instead of touching: the pitch stays the machine's while the type is smaller
than its cell. The sheet is drawn with the very artwork the Printer page uses —
the green-bar paper tile at one tile per four character rows, and a column of
black feed holes down each edge half an inch apart — with the 132 columns
filling the space between the strips (they take width from the text column, as
the real tractor feed does); those are CSS backgrounds, so the dialog needs
**Background graphics** on, and `paper: "plain"` drops them for a job that
really goes onto fanfold. Overstruck glyphs keep
their styling too: double-struck text (nroff bold, `A` ⌫ `A`) prints bold and
underscored text prints underlined, and the advance width is unchanged, so the
column grid survives the bold. `Save .txt` stays plain text — a .txt has no
styling — and the printed strip is clipped at the platen edge, exactly as the
132-column mechanism would.

## Service mode (museum maintenance)

Every exhibit accumulates state the ordinary interface is not meant to destroy:
the saved configuration, imported disk and tape images, saved machine states
and the "disk overlays" holding the guest OS's own writes. In a museum a
machine has to be brought back to the state it was delivered in, and that is a
destructive operation — so it lives on a screen of its own and nowhere else.

It is entered with `pdp11.html?maintenance=1`, by **5 clicks within 2 seconds**
on the version marker (`v0.4.0` under the `yaPDP` name, bottom-left; on a
tablet, the version row of the Info page), or by launching the desktop app with
`--maintenance`. The marker is not a link — a single click there does nothing,
the Info page has its own navigation button — so a series never flips the page
under the operator's finger. The screen offers **System reset** — which asks for
confirmation with the focus on **Cancel**, then stops the machine, wipes the
persisted state, erases the saved images, states and disk overlays, and reloads
— and **Close**, which returns to the exhibit with its URL parameters intact.

The GitHub token used by the Share dialog deliberately survives: a factory
reset restores the exhibit, it does not log the operator out. Full details,
including the kiosk procedure and how to add an operation, are in
[MAINTENANCE.md](MAINTENANCE.md).

## Panel tricks

### A simple light chaser

Toggle this into the front panel to see the address and data LEDs dance:

```
Switch sequence: HALT, 001000, LOAD ADDRESS
                 012700, DEPOSIT
                 000001, DEPOSIT
                 006100, DEPOSIT
                 000005, DEPOSIT
                 000775, DEPOSIT
                 001000, LOAD ADDRESS, ENABLE, START
```

### Restart the bootloader

```
HALT, 120000, LOAD ADDRESS, ENABLE, START
```
