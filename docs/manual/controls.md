## Buttons, Shortcuts & Indicators

### Switching pages

Use the sidebar to switch between:

- **[Panel](#front-panel)** — the front panel with switches and LEDs.
- **[Console](#console)** — the operator console: a Model 33 ASR teletype, or a DECscope VT52 / 15IE-00-013 / DEC VT100 when the console terminal is a video terminal.
- **[TTY 1 / TTY 2](#user-terminals)** — user video terminals (VT52, 15IE-00-013 or VT100), shown only when configured.
- **[Printer](#printer)** — the LP11 line printer page, shown only when configured.
- **[Display](#vt11)** — the VT11 vector-graphics CRT page, shown only when configured.
- **[Storage](#storage)** — storage media in three tabs: Images (import, selection, Delete, Download, Reset image / Reset all on the image library; the default tab), Drive Assignments (the mount / unmount / boot rows) and Paper Tapes (reader, Download tape / Delete tape for the selected tape image, punch export).
- **[Config](#config)** — configure the emulated peripherals (persisted between sessions).
- **Info** — detailed instructions, OS reference and the About block (version, website, author and license).

### Floating controls

| Control                                                                                                                 | Where                                                              | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| {.disk .control-cell} ![Magic wand](assets/images/manual/btn-magicwand.png){.control-btn} Magic wand{.control-name}     | Top-right corner (every page except Info)                          | Quick-start picker with two tabs, ready machines first: **Scenario** restores a saved machine state instantly (the default tab whenever the build ships saved states); **Boot** chooses a guest OS, reconfigures, reboots and types the boot/login. When the chosen scenario needs a drive already assigned to another image, a **Replace the drive assignment?** prompt offers **Cancel** or **Replace and boot** first. See [Quick Start](#quick-start).                                                                                                                                                                                                                                                                                                     |
| {.disk .control-cell} ![Pause / Resume](assets/images/manual/btn-pause.png){.control-btn} Pause / Resume{.control-name} | Top-left corner, leftmost of the operator buttons (operator pages) | Freezes the whole emulated machine — CPU, devices, terminals, sounds and the QuickBoot/snapshot step timers — without touching the PDP-11 HALT/WAIT state. Input is discarded rather than queued, the icon switches to play, and a toast confirms it. The paused flag survives a page reload; click again to resume.                                                                                                                                                                                      |
| {.disk .control-cell} ![Reboot](assets/images/manual/btn-reboot.png){.control-btn} Reboot{.control-name}                | Top-left corner, right of Pause (operator pages)                   | Round button with a restart icon. Restarts the machine; when a Boot device is configured (see CONFIG) it also boots. By default a confirmation dialog asks first, with a "Don't show this warning anymore" option. The dialog also carries a Boot device shortcut — pick None, Interactive loader (@) or Last medium: it is the CONFIG Boot device option itself, persists, and stays in sync with the CONFIG page. With None the machine halts after the reboot. The confirmation dialog is shown below. |
| {.disk .control-cell} ![Mute](assets/images/manual/btn-mute.png){.control-btn} Mute{.control-name}                      | Bottom-left corner, just right of the sidebar                      | Round button that toggles *all* sounds at once — hum, teletype/LP11, paper feed/tear, key clicks and the bell. State is persisted with the rest of the configuration.                                                                                                                                                                                                                                                                                                                                     |
| {.disk .control-cell} ![Screenshot](assets/images/manual/btn-screenshot.png){.control-btn} Screenshot{.control-name}    | Bottom-left corner, next to Mute (machine pages only)              | Round camera-icon button. Left-click saves a PNG of the active page (cabinet, bezel, screen and panel); right-click opens a menu: Save image, Copy to clipboard, Share… It is offered on the machine pages only: Storage, CONFIG and Info leave the corner clean, because a picture of a settings or reference page is not what the operator saves mid-session.                                                                                                                                           |
| {.disk .control-cell} ![Fullscreen](assets/images/manual/btn-fullscreen.png){.control-btn} Fullscreen{.control-name}    | Bottom-right corner of the window                                  | Floating button that hides the browser/system chrome (address bar, OS window frame, taskbar) while leaving the emulator UI untouched. Press again or Esc to return.                                                                                                                                                                                                                                                                                                                                       |
| {.disk .control-cell} ![Terminal zoom](assets/images/manual/btn-zoom.png){.control-btn} Terminal zoom{.control-name}    | Bottom-right corner, left of the fullscreen button                 | Floating button that hides the terminal cabinet and grows the tube to the largest 4:3 box the window allows. The state is remembered per terminal.                                                                                                                                                                                                                                                                                                                                                        |

![Reboot confirmation dialog](assets/images/manual/dialog-reboot.png){.shot}

The REBOOT button asks for confirmation by default: the dialog carries the
[Boot device](#config) shortcut (None / Interactive loader / Last medium) and the
"Don't show this warning anymore" option.{.shot-caption}

### Sidebar activity lamps

Each output sidebar button has a small blinking green LED in its top-right corner: it pulses while the
PDP-11 writes output to that console/terminal (and blinks for the whole print job on the [Printer](#printer)
button), then switches off about half a second after the output stops.

### Keyboard shortcuts

| Shortcut                     | Where              | What it does                                                          |
| ---------------------------- | ------------------ | --------------------------------------------------------------------- |
| `F11`                        | Any page           | Toggle fullscreen mode (same as the Fullscreen button).               |
| `Escape`                     | Any page           | Exit fullscreen mode.                                                 |
| `Ctrl+0` (Cmd+0)             | Any page           | Reset browser zoom to 100%.                                           |
| `Ctrl+Shift+S` (Cmd+Shift+S) | Any page           | Take a screenshot of the active page (same as the Screenshot button). |
| `Enter`                      | Console (teletype) | Send a carriage return / line feed.                                   |
| `Backspace`                  | Console (teletype) | Send a rubout (DEL) character.                                        |
| `Ctrl+C`                     | Console / terminal | Send the interrupt signal to the guest OS.                            |
| `Ctrl+Z`                     | Console / terminal | Send the suspend signal to the guest OS.                              |
| `Page Up` / `Page Down`      | Console / terminal | Scroll the terminal output history.                                   |
