## Configuration (Config page)

The Config page controls the emulated peripherals and is persisted between sessions. The form is split
into four tabs, with the **Apply** and **Restore defaults** actions in a bar below the tabs. The
Equipment tab itself is split into one nested tab per device, and a parameter that does not belong to
the selected terminal type is hidden, so each device tab shows only what that device uses:

:::config-item
![CONFIG - Equipment tab](assets/images/manual/config-equipment.png){.config-item-img}
:::config-item-text

### Equipment

The Equipment tab is split into one nested tab per device — **Console**, **TTY1**, **TTY2**,
**Printer** and **Vector display** — and a parameter that does not belong to the selected terminal
type is hidden instead of greyed out.

**Console** (tty0)

- **Console terminal** — the [operator console](#console) (tty0): a Model 33 ASR teletype, a DECscope VT52, a 15IE-00-013 or a DEC VT100. Switching it rewires tty0, so it applies on **Apply**.
- **Console line speed** — the DL11 line rate of the console (tty0): 110, 150, 300, 600, 1200, 2400, 4800, 9600 (default) or 19200 baud; 9600 is what the bootable images expect. Independent of the teletype echo speed — raising it makes the guest send and receive faster, not the paper print faster. Shown for every console type. Applies immediately, even while a character is on the line.
- **VT100 key click** — audible key-click feedback on this VT100 (the console slot). Each terminal slot keeps its own choice; the field is shown only while the console is a VT100. Applies immediately.
- **VT100 phosphor** — the tube of this VT100, picked per terminal as a row of buttons: P4 white (the phosphor it was introduced on), P1 green (the 1980s tube) or P3 amber — a later tube, characteristic of the VT220 era and the DEC terminals that followed it, and a factory option from the VT300 series on; a 1978 VT100 never came in amber. Shown only for a VT100 slot; the DECscope stays pinned to P4. Applies immediately.
- **VT52 reverse video** — the historical DECscope reverse-video mode (black text on white) for this VT52-family terminal (VT52 or 15IE-00-013). Each terminal slot keeps its own switch, and the field is shown only for a DECscope-family slot. Applies immediately.
- **15IE-00-013 charset** — KOI-7 N2 without shift codes for this Soviet 15IE-00-013 terminal: a single register, 0x60-0x7E printing uppercase Cyrillic, 0x24 the currency sign ¤, 0x5E the logical NOT ¬ and 0x7F DEL, and no SO/SI travelling in either direction. Off by default (the historical SO/SI pair); per terminal and shown only while the slot is a 15IE-00-013.
- **Teletype print width** — 72 or 80 columns for the Model 33 ASR console (a teletype is at most an 80-column machine); shown only for a teletype console.
- **Teletype speed** — authentic (real 110-baud Model 33 ASR, ~10 chars/sec) or fast development pace; shown only for a teletype console.
- **Upper Case Only** — send letters from the physical keyboard in upper case (authentic Model 33 ASR); off by default so lower-case (e.g. 2.11 BSD file names) passes through; shown only for a teletype console.
- **Force PDP Output Uppercase** — print machine output in upper case (authentic Model 33 ASR, which cannot print lower case); on by default. The paper tape keeps the raw code, and a video terminal (VT52 or VT100) is not affected at all — both print lower case. Shown only for a teletype console.

**TTY1 / TTY2**

- **Terminal type** — the two [user terminals (TTY 1 / TTY 2)](#user-terminals), each `None | VT52 | 15IE-00-013 | VT100` and each with its own sidebar page; the number of terminals is read off the two selects, and TT2 can only be filled once TT1 is — its select stays disabled until TT1 names a terminal.
- **TT1 / TT2 line speed** — the DL11 line rate of that user terminal, the same values with 9600 by default; the field is shown while the terminal is installed. Applies immediately.
- **TT1 / TT2 15IE-00-013 charset** — the KOI-7 N2 switch for that terminal's 15IE-00-013, kept independently per slot; shown only while the slot is a 15IE-00-013. Applies immediately.
- **TT1 / TT2 VT100 key click** — audible key-click feedback for that terminal's VT100, kept independently from the console and the other user terminal; shown only while the slot is a VT100. Applies immediately.
- **TT1 / TT2 phosphor** — the tube of that terminal's VT100, picked independently for the slot (P4 white, P1 green or P3 amber); shown only while the slot is a VT100. Applies immediately.
- **TT1 / TT2 reverse video** — the DECscope reverse-video switch for that terminal (black text on white); shown only while the slot is a VT52 or 15IE-00-013. Applies immediately.

**Printer**

- **Line printer (LP11)** — install the animated LP11 line printer on its own [Printer page](#printer) (applies on **Apply**).
- **Printer width** — 72/80/100/132 columns for the LP11 printer page; dimmed while no printer is installed. Applies immediately.

**Vector display**

- **VT11 graphics display** — install the DEC VT11 vector-graphics terminal on its own [Display page](#vt11) (applies on **Apply**).

:::

:::config-item
![CONFIG - Look & sound tab](assets/images/manual/config-visual.png){.config-item-img}
:::config-item-text

### Look & sound

- **CRT effects** — pure-CSS CRT simulation: brightness flicker, phosphor shimmer and a vertical-hold roll band.
- **Output volume** — overall sound level, shown as a percentage (0–100%); applies immediately and is independent of Mute.
- **Machine hum** — ambient power-supply hum and fan noise while the machine is on.
- **Photo backdrop** — show the PDP-11 machine-room photo behind the pages.

:::

:::config-item
![CONFIG - Behaviour tab](assets/images/manual/config-behaviour.png){.config-item-img}
:::config-item-text

### Behaviour

- **Reboot confirmation** — ask before rebooting the machine; the "Don't show this warning anymore" option can be restored here at any time.
- **Help Me! sticker** — show the operator's hand-written bootstrap sticky note on the Panel page.
- **Machine power** — the machine is powered on; switching it off powers down the PDP-11 (POWER LOCK in the off position).
- **Boot device** — the emulated Boot ROM socket: what the machine does on its own after power-on. **None** leaves it idle (use **Bootstrap now!** on the Panel page); **Interactive loader** starts the built-in loader (the `@` prompt); **Last medium** boots the device directly with no `@` prompt — the guest OS or disc loaded most recently from the gallery, Games, a teleport link or a manual `BOOT` at the `@` prompt. The reboot and power-off dialogs offer the same three-way choice as a shortcut.
- **First-run hint** — replay the first-run welcome overlay with quick-start boot suggestions on the next launch.

:::

:::config-item
![CONFIG - Development tab](assets/images/manual/config-development.png){.config-item-img}
:::config-item-text

### Development

- **Plain text input instead of the canvas CRT** — render the terminal as a text field instead of the canvas CRT, giving native text selection and Windows Clipboard (Ctrl+C / Ctrl+V / right-click paste) for fast source-code entry; loses SGR attributes (bold/underline/reverse). It acts on the page, so a VT52 and a VT100 terminal are both rendered this way.

:::

#### All options at a glance

| Option                     | Tab          | Values                                  | Applies                     |
| -------------------------- | ------------ | --------------------------------------- | --------------------------- |
| Console terminal           | Equipment → Console | Teletype / VT52 / 15IE-00-013 / VT100 | On Apply (machine restarts) |
| Console line speed         | Equipment → Console | 110 / 150 / 300 / 600 / 1200 / 2400 / 4800 / 9600 / 19200 baud | Immediately |
| 15IE-00-013 character set  | Equipment → Console / TTY1 / TTY2 | Off / On (per slot, 15IE only) | Immediately                 |
| Teletype print width       | Equipment → Console | 72 / 80 columns                         | Immediately                 |
| Teletype speed             | Equipment → Console | Authentic / Fast                        | Immediately                 |
| Upper Case Only            | Equipment → Console | Off / On                                | Immediately                 |
| Force PDP Output Uppercase | Equipment → Console | Off / On                                | Immediately                 |
| VT100 key click            | Equipment → Console | Off / On (per slot, VT100 only)        | Immediately                 |
| VT100 phosphor             | Equipment → Console | P4 white / P1 green / P3 amber (per slot, VT100 only) | Immediately |
| VT52 reverse video         | Equipment → Console | Off / On (per slot, VT52 / 15IE only)   | Immediately                 |
| User terminals (TTY 1)     | Equipment → TTY1 | None / VT52 / 15IE-00-013 / VT100 | On Apply (machine restarts) |
| TT1 line speed             | Equipment → TTY1 | 110 / 150 / 300 / 600 / 1200 / 2400 / 4800 / 9600 / 19200 baud | Immediately |
| VT100 key click (TT1)      | Equipment → TTY1 | Off / On (VT100 only)                   | Immediately                 |
| VT100 phosphor (TT1)       | Equipment → TTY1 | P4 white / P1 green / P3 amber (VT100 only) | Immediately             |
| VT52 reverse video (TT1)   | Equipment → TTY1 | Off / On (VT52 / 15IE only)             | Immediately                 |
| User terminals (TTY 2)     | Equipment → TTY2 | None / VT52 / 15IE-00-013 / VT100 | On Apply (machine restarts) |
| TT2 line speed             | Equipment → TTY2 | 110 / 150 / 300 / 600 / 1200 / 2400 / 4800 / 9600 / 19200 baud | Immediately |
| VT100 key click (TT2)      | Equipment → TTY2 | Off / On (VT100 only)                   | Immediately                 |
| VT100 phosphor (TT2)       | Equipment → TTY2 | P4 white / P1 green / P3 amber (VT100 only) | Immediately             |
| VT52 reverse video (TT2)   | Equipment → TTY2 | Off / On (VT52 / 15IE only)             | Immediately                 |
| Line printer (LP11)        | Equipment → Printer | Off / On                             | On Apply (machine restarts) |
| Printer width              | Equipment → Printer | 72 / 80 / 100 / 132 columns         | Immediately                 |
| VT11 graphics display      | Equipment → Vector display | Off / On                      | On Apply (machine restarts) |
| CRT effects                | Look & sound | Off / On                                | Immediately                 |
| Output volume              | Look & sound | 0–100%                                  | Immediately                 |
| Machine hum                | Look & sound | Off / On                                | Immediately                 |
| Photo backdrop             | Look & sound | Off / On                                | Immediately                 |
| Reboot confirmation        | Behaviour    | Off / On                                | Immediately                 |
| Help Me! sticker           | Behaviour    | Off / On                                | Immediately                 |
| Machine power              | Behaviour    | Off / On                                | Immediately                 |
| Boot device                | Behaviour    | None / Interactive loader / Last medium | Immediately                 |
| First-run hint             | Behaviour    | Off / On                                | Immediately                 |
| Plain text input           | Development  | Off / On                                | Immediately                 |

Leaving the Config page with uncommitted changes asks for confirmation, so nothing is lost silently:

![Unapplied configuration warning](assets/images/manual/dialog-config-leave.png){.shot}
The emulator warns before leaving Config with uncommitted changes.{.shot-caption}

**Structural changes** (console type, terminals, printer, VT11 display) are committed with
**Apply**, which restarts the machine so the emulated hardware matches the configuration. Print
widths, teletype speed, the 15IE character set, the Upper Case Only and Force PDP Output Uppercase
flags, the per-terminal VT100 key click, phosphor and DECscope reverse video, CRT effects, VT52 text
mode, output volume, machine hum and the photo backdrop apply immediately.
**Restore defaults** fills the form with
factory values (committed by **Apply**); output volume is reset immediately, as are the four live BEHAVIOUR options — **Reboot
confirmation**, **Help Me! sticker**, **Machine power** and **Boot device** — are reset
to their factory values immediately, without waiting for Apply (the machine powers down, since the
factory state is off).

The hum is synthesized with Web Audio on its own audio channel, so it never cuts off the
teletype/printer or the VT100 key-click sounds.
