# yaPDP Roadmap

Where the project is going. Each item is one or two lines — details live in
linked docs/issues. Known emulator bugs are tracked separately in
[known-issues.md](known-issues.md); this file is for direction, not defects.

## Next release (0.6.0)

- _No commitments are fixed for 0.6.0 yet — the `Backlog / ideas` pool below is
  a list of candidates, not commitments for the next release._

## Retired

- **Legacy stack retired** — the monolithic `src/iopage.js`, the `E2E_LEGACY`
  parity run and the legacy-only tooling are gone; the core stack
  (`src/core/` + `src/devices/`, `browser-machine.js`) is the only machine
  layer. Tracked as [#18](https://github.com/amesk/yaPDP/issues/18).

## Planned for 0.4.0 — shipped 2026-10-30

- **Shareable and reproducible emulator states.** Snapshots became portable:
  import and export, and loading one from an external URL. A snapshot carries
  enough metadata to name the emulator build and the machine configuration it
  was taken on, so a link opens yaPDP **in that exact state** — not "boot this
  OS", but "here is the moment". The one-click launch went from
  `image → launch an operating system` to
  `image / link → launch the exact historical state`.

  This was more than a feature: a disk image is "somewhere over there" — the
  game is on it, but it has to be found, booted and reached. A state is "right
  here": the machine is already where the sender left it. That made a snapshot
  shareable the way a screenshot is shareable, except the reader does not look
  at the moment, they _stand in it_. Nothing else in this niche shares a runnable
  moment as a link.

  RT-11 was the lever. It is small and boots instantly, so a shared state opened
  faster than the visitor could decide whether it was worth it: a 1984 game, one
  tap, no commands and no instructions. Heavy guests (BSD, RSTS/E) worked too,
  but their startup cost was visible — so the curated set led with the light
  systems and stayed honest about the heavy ones.

  Two things this reused rather than invented:
  - `imageFingerprints` (added for 0.3.0, #126) already answered "is this the
    same disk?". A shared state names the image it needs, and the identity
    (SHA-256 of the decompressed bytes) is how the receiver is told honestly
    that it is the right one — or that it is not, before anything was restored.
  - `SCHEMA_VERSION` and the machine configuration already travelled with a
    snapshot. Between emulator versions the _devices_ can drift too, so a shared
    state is only trustworthy when it declares both.

  The curated collection was the other half: states hosted by the project and
  launchable from the site, so a visitor went from "interesting" to "I am
  inside it" in one click. That made yaPDP not only an emulator but a medium
  for publishing, discovering and exchanging interactive historical computing —
  with a **"Play this exact state"** link that can sit beside a screenshot, an
  article, a forum post or a video.

  Design rules settled before the release:
  - **Two kinds of link, two different rules.** A _curated_ state carries an
    identifier into the project's own catalogue — the `?boot=` rule, nothing
    foreign travels. A _user_ state cannot work that way: the payload lives on
    somebody's host, so its URL is necessarily a pointer to foreign content.
    The design accepted that and defended instead of forbidding — it validated
    the schema, the machine configuration and the image identities; refused a
    state beyond a sane size bound; never inlined a state in the URL itself (a
    `#state=<base64>` fragment would put a stranger's multi-megabyte save into
    history, logs and bookmarks); and made it visible to the operator that a
    state came from a third party.
  - **User states shipped first, curation second.** A catalogue only the project
    fills is a site; a catalogue other people bring states to is a platform.
    The user mechanism shipped before the curated collection, so the first
    person who contributed a state made it a platform, instead of the site
    having to be re-taught as one later.
  - **A point of entry, not an exclusive distributor.** Hosting the states that
    make a 1984 game one tap away made yaPDP where that game is found — but
    the goal is a catalogue, not a monopoly. Exclusivity defends and restricts;
    an entry point welcomes everything that arrives.
  - **Instant-start is a property of the combination** of a small image and a
    small state, not a slogan.

## Backlog / ideas

- **Unified Audio Engine.** Replace the independent Web Audio and HTML Audio
  paths with one browser-side engine, named buses, a master dynamics stage and
  an explicit machine-event adapter. Preserve device-specific sound behaviour;
  keep audio outside the CPU/device model and usable without Worker or 3D.
  Contract and staged design: [AUDIO-ENGINE.md](AUDIO-ENGINE.md).


- **OverlayArbiter — one authority over the modal overlays.** Every dialog
  decides on its own how to coexist with the quick-boot autoload: `imgerror`
  calls `window.__autoloadAbort()`, `quickboot` holds the input gate and its
  toast, the first-run hint and the refused-snapshot dialog call
  `QuickBoot.yieldToOperator()`. On 2026-10-01 the first-run hint met a running
  autoload and produced a **trap with no exit**: the input gate swallowed the
  click that would dismiss the hint, and the toast's "Take control!" sat
  underneath it — the only way out was waiting out the 45 s prompt budget or
  reloading the page. Fixed in `2bee5ba` (see the 0.3.0 notes), but the
  mechanism is still a convention, not a structure.

  What the arbiter should be:
  - a single place that knows **who owns the machine** (a state, not a DOM
    element — the toast being visible is a symptom, not the ownership);
  - a distinction between **system-raised dialogs** (the autoload, an image
    error, a refused snapshot, the first-run hint) and **operator-raised ones**
    (reboot confirm, config-leave, the snapshot manager): the criterion is not
    "modal or not" but **who raised it** — the input gate already makes an
    operator dialog unreachable while the autoload runs, so only the
    system-raised ones can collide;
  - the rule that a system-raised dialog arriving while the autoload owns the
    machine makes the autoload **yield automatically** — "Take control!"
    becomes something the system does, not a button the operator has to find;
  - `QuickBoot` split explicitly into its two states — the **wizard** (an
    ordinary operator dialog, owns nothing) and `launch()` (system, owns the
    machine). Today one module holds both, which is how the collision stayed
    invisible in review.

  Test the **invariant**, not the cases: "no two owners of the machine" and
  "any system-raised dialog takes the machine back". Migration: move
  `imgerror`, `quickboot`, `onboarding`, the snapshot dialogs, config-leave and
  the reboot/power-off confirms onto the arbiter, and delete the ad-hoc
  `window.__autoloadAbort()` / `yieldToOperator()` call sites.

- **e2e-teletype-tape "HERE IS" flake** — root cause found: the LINE check
  required the station id to appear contiguously in the guest output, but the
  drum's leading CR makes KMON print its own response in the middle of the
  asynchronous echo (the bytes themselves arrive in order). The check now
  matches the id as an ordered subsequence; tracked as
  [#16](https://github.com/amesk/yaPDP/issues/16).

- **Decouple equipment models from presentation.** Gradually separate the
  logical models and state of operator equipment from their visual
  representations and browser-specific implementations. The same equipment
  interfaces should support the existing SVG/DOM UI, headless operation,
  automation and potential alternative presentations, without making a
  particular rendering technology an architectural dependency.

- **Headless operation and automation API.** Evolve the existing headless
  machine interfaces into a stable API for automated operation, testing,
  scripting and reproducible historical scenarios. Keep machine execution,
  equipment behaviour and presentation concerns independently usable.

- **Preserve provenance and historical correspondence.** Document the
  provenance of preserved software, disk images, source code and other
  historical materials. Archive relevant correspondence, permissions,
  attribution records and restoration notes alongside the project
  documentation. Started in 0.5.0: `docs/acknowledgements/` archives the
  author correspondence with Norbert Landsteiner and Paul Nankervis; shipped
  media and guest software still need their provenance notes.

- **Derived media images.** Explore representing related disk images as
  derived variants of immutable base images, using versioned patches bound
  to the base image identity and disk geometry. Preserve standalone images
  as first-class media; derivation should not make an image dependent on an
  ambiguous or mutable base. The content-versioned media registry shipped in
  0.5.0 is the base this builds on; no derived-patch workflow exists yet.

- **Durable resource archive for published media.** A media version pinned by
  a saved state must stay fetchable even after the site rolls back to an older
  checkout; `docs/RESOURCE-STORAGE.md` sets out the model for an immutable
  archive kept separate from the checkout that serves it.

- **More terminals from the same era.** The terminal layer now takes dialects
  and historical character generators, so another DEC or Soviet tube should be
  a dialect module and a font rather than a fork of the terminal engine.

- **Reproducible system validation.** Improve deterministic execution and
  regression coverage for historical operating systems, diagnostics,
  peripheral devices and saved-state restoration. Use real guest software
  and diagnostics wherever they provide a meaningful validation oracle.

- **Integrated PDP-11 debugging facilities.** Investigate a dedicated
  debugger interface for register inspection, memory examination,
  disassembly, breakpoints, single-stepping and execution tracing. Keep
  debugger functionality separate from the machine execution core.

## Done (0.5.0) — 2026-12-25

- **The Soviet 15IE-00-013 video terminal joins the console list.** A
  VT52-compatible "Elektronika" tube with the KOI-7 N2 character generator:
  SO/SI swap Latin and Cyrillic, the keyboard follows the typed alphabet and
  sends the same shift codes, front-panel RUS/LAT keys (and a floating pair
  while zoomed) switch the layout, and CONFIG can run the tube in a
  single-register KOI-7 N2 table for Soviet software that never sends a shift
  code. (`src/dialect/ie15.js`, `assets/15ie-00-013.svg`)

- **Each terminal draws with its own historical character generator.** The
  DECscope VT52, the VT100 and the 15IE-00-013 no longer share a face: each
  dialect carries its original glyph grid (`DEC-VT52`, `DEC VT100`,
  `Elektronika 15IE-00-013`), the tube and the glass follow the chosen
  P4/P1/P3 phosphor with no glyph halo, and amber P3 joined the picker.

- **RAFOS+, the Russian RT-11, runs on an RK05 pack.** `rafos.dsk` carries
  Russian KMON messages plus the original Elektronika games and Tetris, is a
  QuickBoot scenario and two saved states (prompt and Tetris level select),
  and has its cards in the galleries.

- **Unix V5 with two user terminals and an LP11 ships as its own image and
  ready-state.** `unix-v5-ttys.dsk` (two DL11 user lines and the LP11) has a
  QuickBoot scenario and a pinned `unix-v5-ttys-ready.state.zst` that resumes
  logged in as root.

- **Disk images are versioned.** A fresh start mounts the newest published
  version of a logical image from the media registry, while a saved state
  keeps the exact version and SHA-256 it was captured on; a missing version or
  a digest mismatch is an error, never a silent fallback.

- **Storage is three tabs: Images, Drive Assignments and Paper Tapes.** Images
  uploads, resets, deletes and downloads; Drive Assignments pairs an image with
  a device in one row with Mount, Unmount and Boot, knows the format and
  category of every shipped image, offers the shipped media as a group, and
  refuses a drive-named image on a foreign drive without confirmation; Boot is
  disabled with a reason for media marked not bootable. A dropped image lands
  in the library and a new empty disk can be created for RK05, RL01/RL02,
  RP04/RP06 and RA81.

- **Media authoring is end to end.** A guest-modified image is exported as a
  file with its writes included, a created empty image lands in the library,
  and a paper tape can be downloaded as `.ptap` or, when it was imported,
  deleted after an export-first confirmation.

- **Write-back is visible.** The library reports how many blocks a guest
  changed for each image, and Reset image / Reset all reach images the machine
  auto-loaded, dropping the live drive cache so the guest re-reads the pristine
  bytes.

- **The DL11 runs at its cable speed.** Each line has its own baud rate (110 to
  19200) that applies live, a transmitter holding register so the last write
  wins, and character times — plus the matching interrupts — delivered from the
  shared device deadline queue, so the console and the terminals keep the pace
  their hardware would give, a WAITing guest wakes at the next line deadline,
  and a restored state re-arms the byte in flight.

- **Console input follows the frames on the stack.** A frame is identified by
  its stack position and interrupt vector and retired only by its own RTI/RTT
  or by its saved PC leaving memory, so typed characters arrive in order across
  kernel-stack switches, abandoned boot-ROM frames and reused slots.

- **ULTRIX-11 reaches multi-user.** The quick-boot scenario declares the two
  extra DL11 terminals the image's `getty` lines need
  ([#15](https://github.com/amesk/yaPDP/issues/15)).

- **CONFIG → Equipment is five device tabs** (Console, TTY1, TTY2, Printer,
  Vector display) with per-slot terminal options and long notes behind
  collapsible `(i)` triggers instead of a wall of inline text.

- **The quick-boot wizard leads with the Scenario tab** when the build ships
  saved machines, and a magic-wand disk or tape scenario boots through the
  ROM's own preset device, asking before it replaces a drive assignment.

- **Museum and kiosk deployments.** `?idle-timeout=` hands the page over to
  `?idle-redirect=` with a five-second warning, `?fullscreen-button=off` and
  `?screenshot-button=off` remove the floating controls for a host that owns
  the window chrome, and an embedding host can skip the onboarding hint.

- **State files became editable without re-packing.** `npm run state:strip`
  turns a self-contained state back into one that references the published
  media version (only after proving the bytes match), and
  `node tools/state-manifest.js edit` changes a manifest field while copying
  every blob verbatim.

- **A round of peripheral fidelity fixes.** An echoed VT52/VT100
  device-attributes reply no longer answers itself, PTR11/PTP11 raised its
  interrupt only on completion so the Unix V5 `pc` driver no longer reads a
  leading NUL, a browser paper tape reaches end-of-tape, LP11 composed
  characters print as paper, a wedged IndexedDB open no longer stalls a
  `?state=` restore, and the snapshot list survives a state with steps but no
  description.

- **The legacy machine layer is gone** — see Retired.

## Done (0.4.0) — 2026-10-30

- **A saved state is now a portable artifact, not a pointer.** The `.state`
  container has a canonical blob catalog with SHA-256 digests, image identity
  is SHA-256 of the decompressed bytes (with a verified migration from the
  legacy FNV-1a value), a versioned media registry lets a state pin the exact
  image version it was taken on, and a **self-contained** share embeds the disk
  images so it restores on a host that has none of them. `?state=` links,
  imports and the wizard all share the same preflight: identify, verify, then
  touch CPU/RAM.

- **The quick-boot wizard gained a Scenario tab.** Pre-built states from
  `states/` are listed from a generated manifest with screenshot thumbnails;
  picking one restores the machine in about a second instead of booting it.

- **A state applies the whole configuration except the sound.** Restoring
  re-applies the console, terminals, printer, VT11, widths, speed, zoom, glow,
  phosphor and backdrop, reloads only when the device set differs, and
  remembers the viewer's own setup so it can be returned later.

- **Host-level pause/resume.** One control freezes CPU, devices, terminals,
  sounds and the QuickBoot/snapshot step timers without touching the PDP-11
  HALT/WAIT state, and survives a reload.

- **Games and Instant-Run galleries.** Lunar Lander, Space Invaders, Dungeon,
  Adventure, Time52 and an LP11 ASCII-art demo ship as saved states that the
  landing pages open already running.

## Done (0.3.0) — 2026-09-30

- **The emulator runs on phones and tablets.** On-screen keyboards for the
  terminals, special-key bars, two-finger pan/zoom, the operator controls kept
  at a readable size.

- **VT100 beside the VT52.** A terminal's capabilities are now stated by the
  terminal: `terminal-core.js` drives dialect modules (`dialect/vt100.js` is
  212 lines against the original 2724-line module), and the engine no longer
  knows which terminal it is driving. Vector cabinets, P4/P1 phosphor, key
  click.

- **One click from the gallery to a running guest.** `?boot=<device>` opens the
  emulator configured for that OS and types the boot; a missing image explains
  itself. Hardened further in `#121`, `#126`, `#131`.

- **Image downloads show progress**; the startup gate holds the first frame.

- **Disks are safer.** The write-back cache, the disk overlay and every
  snapshot are tagged with an FNV-1a fingerprint of the image bytes
  (`src/imagefingerprint.js`) instead of a hand-maintained `IMAGE_VERSION` that
  had already been forgotten once; a snapshot taken on a disk this build no
  longer ships is refused, with an explanation, instead of corrupting the
  guest's file system (`#126`).

- **The manual is a build product**, generated in both languages from one
  Markdown source, with the PDFs rebuilt on every site release.

- **Release artifacts are built in CI** from a `releases/v*` tag
  (`.github/workflows/release.yml`), rehearsed on `yapdp-bot/yaPDP` and
  promoted to `amesk/yaPDP`.

- **A gallery link no longer traps a first-time visitor** behind the first-run
  hint (`2bee5ba`, `#131`): a deep link stands the hint down, and any dialog
  the system raises hands the machine back before it appears.

- **XXDP field diagnostics are the authenticity gate.** EKBBF0 (11/70 CPU) and
  KFPAD0 (FP11-F) run to a clean END PASS in the e2e gate (`e2e:xxdp`,
  `e2e:xxdp:kfp`), the map of what the field diagnostics cover lives in
  `docs/xxdp-diagnostics.md`, and from 0.4.0 a diagnostic that HALTs reports
  its PC through the halt notice instead of timing out.

- **The landing manual is searchable.** The ported manual searches section
  titles, subsection titles and the guest-OS table in both languages.

## Done (0.2.0) — 2026-09-10

- **Desktop builds.** The same emulator packaged with Tauri v2, offline, in a
  Minimal and a Full variant; the bundled-image mount race fixed so late images
  are not empty at guest start.

- **A startup loading gate**, so the machine is not shown half-assembled.

- The release CI workflow and `docs/RELEASING.md`.

- Machine-state snapshots grew their L2 (device registers) and L3 (terminals,
  printer, punched tape) layers.

- **Release artifacts built in CI.** The 0.1.0 dirty-tree incident (a local
  uncommitted teletype CSS experiment shipped in the Windows installers
  while the clean-built site was fine) proved the last non-CI release step
  is the local desktop build. Move installer builds (Windows + Linux) onto a
  releases/v* workflow: clean tag checkout, windows/ubuntu runners, and
  the artifacts attach to the GitHub Release automatically.

## Done (0.1.0)

- Core machine layer refactor: bus + device cards + adapters
  (`src/core/`, `src/devices/`), headless machine (`tools/headless-machine.js`),
  shared DiskStore write-back, `?bridge=1` tooling seam.

- The refactored core stack became the default; the legacy monolith was
  retired afterwards.

- The 10-guest e2e matrix on the core stack is the boot gate
  (`tests/e2e-osboot.js`).

- ASR paper-tape lead-in/trailer, bare-tape fix, Ctrl+E command mode in the
  CLI tools (SIMH style).
