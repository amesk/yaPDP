## Quick Start

On your very first launch the emulator greets you with a short onboarding hint that explains what to do
right away — which page to open, the mounted guest OSes and their boot commands. A **Quick boot**
button next to **Got it** opens the wizard directly, so a first-time user can see a guest OS running
in one click:

![First-run onboarding hint](assets/images/manual/dialog-onboarding.png){.shot}

The first-run onboarding hint.{.shot-caption}

### The magic wand

**In a hurry?** Use the **magic wand** button in the top-right corner of the window. It stays on
every page except **Info**. One click does everything:

1. Opens a picker listing every guest operating system (and the [paper tapes](#storage)) whose image this build ships — the picker is filtered by the build manifest (`media/manifest.json`), plus any images you have imported by drag & drop. Paper tapes always stay listed.
2. Chooses one, switches to the [operator console](#console), and reboots the machine.
3. Types the boot command — and the login too, where the credentials are known (e.g. Unix V5: `boot rk0` → `unix` → login root).

![Quick boot picker](assets/images/manual/dialog-quickboot.png){.shot}

The quick-boot dialog: the **Scenario** tab restores a saved machine state,
the **Boot** tab lists every guest OS and paper tape.{.shot-caption}

The wizard is prompt-aware: it watches the console output and types the login only when the guest
actually prints `login:`, so slow boots with lots of output (e.g. 2.11 BSD) still reach the
prompt reliably.

Each guest also declares the machine profile it wants — e.g. RT-11/RSX/RSTS enable the
[LP11 line printer](#printer), and Unix V5/BSD force a teletype console — so the wizard
reconfigures the machine if needed and resumes the boot automatically.

Every wizard boot starts on a fresh page (clean paper and clear screens).

While the sequence is being typed, a toast says *"Autoloading in progress…"* and
locks the emulator's input: the terminals, the front panel and the page itself
ignore the keyboard and the mouse, so nothing you type can race the wizard's own
characters into the console.

The only way out before it finishes is the toast's
**Take control!** button — it aborts the autoload at once and hands the machine
back to you.

![Autoloading in progress toast](assets/images/manual/dialog-autoload.png){.shot}

While the wizard types, input is locked; **Take control!** stops the autoload and
returns the machine to you.{.shot-caption}

If the drive a scenario boots already holds a different image assigned on the
Storage page, the wizard asks before touching anything: **Cancel** leaves that
assignment as it is, while **Replace and boot** mounts the scenario's image on
the drive, remembers the new binding and carries on with the boot.

![Replace the drive assignment?](assets/images/manual/dialog-quickboot-swap.png){.shot}

The drive-conflict prompt: **Cancel** keeps the current assignment,
**Replace and boot** mounts the scenario's image and continues.{.shot-caption}

Disk and tape images run to several megabytes, so on a slow link the machine can
sit silent for a while.

A thin **Loading N%** bar along the bottom of the window
shows how much of the image has arrived — during an autoload, a manual boot or a
mount alike.

### The Scenario tab

The wizard has two tabs, ready machines first. **Scenario** restores a machine
state saved in this build — the guest is already running, so it opens in about a
second instead of taking the full boot — and it is the default tab whenever the
build ships saved states. Click a card to restore it, exactly like a `?state=`
link (see [Machine State](#machine-state)); a state that carries a screenshot
shows a thumbnail, and clicking the thumbnail opens the full picture without
leaving the page. **Boot** is the list above: a boot command is typed into a
fresh machine.

The list is generated from the actual state files of this build, so it always
matches what ships. On a host without that list the dialog opens on the **Boot**
tab instead.

### The classic way

1. At the `@` prompt, type `boot rp1` and press ENTER.
2. BSD 2.11 will autoboot into multiuser mode. Login as `root` (no password).
3. Try `ls`, `ps -aux`, `df` — or compile a C program with `cc`.

The boot command is upper case in the manual (`BOOT RK1`) because that is what
works on every console: a Model 33 ASR teletype has no lower-case type at all, so
a lower-case command can never reach the machine from it. On a video terminal
(VT52 or VT100) lower case works just as well — the guest folds it.
