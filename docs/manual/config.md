## Configuration (Config page)

The Config page controls the emulated peripherals and is persisted between sessions. The form is split
into four tabs, with the **Apply** and **Restore defaults** actions in a bar below the tabs:

:::config-item
![CONFIG - Equipment tab](assets/images/manual/config-equipment.png){.config-item-img}
:::config-item-text

### Equipment

- **Console terminal** — the [operator console](#console) (tty0): a Model 33 ASR teletype, a DECscope VT52 or a DEC VT100.
- **15IE-00-013 charset** — KOI-7 N2 without shift codes for the Soviet 15IE-00-013 video console: a single register, 0x60-0x7E printing uppercase Cyrillic, 0x24 the currency sign ¤, 0x5E the logical NOT ¬ and 0x7F DEL, and no SO/SI travelling in either direction. Off by default (the historical SO/SI pair); the field dims unless the console is a 15IE-00-013.
- **User terminals** — the two [user terminals (TTY 1 / TTY 2)](#user-terminals), each `None | VT52 | VT100` and each with its own sidebar page; the number of terminals is read off the two selects, and TT2 can only be filled once TT1 is.
- **Console line speed** — the DL11 line rate of the console (tty0): 110, 150, 300, 600, 1200, 2400, 4800, 9600 (default) or 19200 baud; 9600 is what the bootable images expect. Independent of the teletype echo speed below — raising it makes the guest send and receive faster, not the paper print faster. Applies immediately, even while a character is on the line.
- **TT1 line speed** — the DL11 line rate of the first user terminal, the same values with 9600 by default; the field is dimmed while that terminal is not installed. Applies immediately.
- **TT2 line speed** — the DL11 line rate of the second user terminal, the same values with 9600 by default; the field is dimmed while that terminal is not installed. Applies immediately.
- **Line printer (LP11)** — install the animated LP11 line printer on its own [Printer page](#printer).
- **VT11 graphics display** — install the DEC VT11 vector-graphics terminal on its own [Display page](#vt11).
- **Teletype print width** — 72 or 80 columns for the Model 33 ASR console (a teletype is at most an 80-column machine).
- **Printer width** — 72/80/100/132 columns for the LP11 printer page.
- **Teletype speed** — authentic (real 110-baud Model 33 ASR, ~10 chars/sec) or fast development pace.
- **Upper Case Only** — send letters from the physical keyboard in upper case (authentic Model 33 ASR); off by default so lower-case (e.g. 2.11 BSD file names) passes through.
- **Force PDP Output Uppercase** — print machine output in upper case (authentic Model 33 ASR, which cannot print lower case); on by default. The paper tape keeps the raw code, and a video terminal (VT52 or VT100) is not affected at all — both print lower case.

:::

:::config-item
![CONFIG - Look & sound tab](assets/images/manual/config-visual.png){.config-item-img}
:::config-item-text

### Look & sound

- **VT100 key click** — audible key-click feedback on VT100 terminals; the DECscope keyboard was mechanical and has no click to make, so the field dims when no VT100 is installed.
- **VT100 phosphor** — the VT100 tube, picked as a row of buttons: P4 white (the phosphor it was introduced on), P1 green (the 1980s tube) or P3 amber — a later tube, characteristic of the VT220 era and the DEC terminals that followed it, and a factory option from the VT300 series on; a 1978 VT100 never came in amber. The DECscope is pinned to P4 — it was never sold with another.
- **VT52 reverse video** — the historical DECscope reverse-video mode: black text on white. It is the DECscope’s own switch; a VT100 shows inverse text only when the software asks for it with the SGR 7 attribute.
- **CRT effects** — pure-CSS CRT simulation: brightness flicker, phosphor shimmer and a vertical-hold roll band.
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
| Console terminal           | Equipment    | Teletype / VT52 / VT100                 | On Apply (machine restarts) |
| 15IE-00-013 character set  | Equipment    | Off / On                                | Immediately                 |
| User terminals (TTY 1)     | Equipment    | None / VT52 / VT100                     | On Apply (machine restarts) |
| User terminals (TTY 2)     | Equipment    | None / VT52 / VT100                     | On Apply (machine restarts) |
| Console line speed         | Equipment    | 110 / 150 / 300 / 600 / 1200 / 2400 / 4800 / 9600 / 19200 baud | Immediately |
| TT1 line speed             | Equipment    | 110 / 150 / 300 / 600 / 1200 / 2400 / 4800 / 9600 / 19200 baud | Immediately |
| TT2 line speed             | Equipment    | 110 / 150 / 300 / 600 / 1200 / 2400 / 4800 / 9600 / 19200 baud | Immediately |
| Line printer (LP11)        | Equipment    | Off / On                                | On Apply (machine restarts) |
| VT11 graphics display      | Equipment    | Off / On                                | On Apply (machine restarts) |
| Teletype print width       | Equipment    | 72 / 80 columns                         | Immediately                 |
| Printer width              | Equipment    | 72 / 80 / 100 / 132 columns             | Immediately                 |
| Teletype speed             | Equipment    | Authentic / Fast                        | Immediately                 |
| Upper Case Only            | Equipment    | Off / On                                | Immediately                 |
| Force PDP Output Uppercase | Equipment    | Off / On                                | Immediately                 |
| VT100 key click            | Look & sound | Off / On                                | Immediately                 |
| VT100 phosphor             | Look & sound | P4 white / P1 green / P3 amber          | Immediately                 |
| VT52 reverse video         | Look & sound | Off / On                                | Immediately                 |
| CRT effects                | Look & sound | Off / On                                | Immediately                 |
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
flags, key click, reverse video, CRT effects, VT52 text mode, machine hum and the photo backdrop
apply immediately.
**Restore defaults** fills the form with
factory values (committed by **Apply**); the four live BEHAVIOUR options — **Reboot
confirmation**, **Help Me! sticker**, **Machine power** and **Boot device** — are reset
to their factory values immediately, without waiting for Apply (the machine powers down, since the
factory state is off).

The hum is synthesized with Web Audio on its own audio channel, so it never cuts off the
teletype/printer or the VT100 key-click sounds.
