/**
 * yaPDP — PDP-11/70 Application Initialization
 *
 * Bootstraps the emulator after all core modules are loaded:
 * - G60 Printer (console teletype)
 * - G60 Keyboard (punch-keyboard input)
 * - VT52 terminal page
 *
 * Must be loaded AFTER pdp11.js, vt52.js, g60printer.js, vt11.js and
 * src/browser-machine.js.
 */
'use strict';

// ------------------------------------------------------------------
// Console input bridge — route bytes to a DL11 unit's receive queue.
// In-page features MUST go through the internal bridge (__yapdpBridge);
// the legacy window.dlReceiveQueue surface is gated behind ?bridge=1
// and exists only for external tooling (rt11-term legacy, tests). The
// fallback
// keeps older callers/tests working when no bridge is installed.
// ------------------------------------------------------------------
function bridgeSendToUnit(unit, bytes) {
  // Input is deliberately discarded while paused, never queued for later.
  if (window.EmulationControl && window.EmulationControl.isPaused()) return false;
  var bridge = window.__yapdpBridge;
  var q = bridge
    ? bridge.dlReceiveQueue
    : (unit === 0 ? window.dlReceiveQueue : window['dlReceiveQueue' + unit]);
  if (typeof q === 'function') q(unit, bytes);
}

// ------------------------------------------------------------------
// Google60 Printer — console output (teletype paper / line printer)
// ------------------------------------------------------------------

var g60printer = null;
var g60Console = null;

// Console teletype echo pace (ms per character) for each CONFIG speed.
// 'authentic' is the real Model 33 ASR at 110 baud (~10 chars/sec); 'fast' is the
// accelerated development pace (~33 chars/sec).
var TELETYPE_CHAR_DELAY_MS = { authentic: 100, fast: 30 };

function teletypeDelay(speed) {
  return TELETYPE_CHAR_DELAY_MS[speed] || 30;
}

// Punch enable flag. On a real Model 33 ASR the punch is OFF by default and
// is switched on by the operator (ON button) or by the machine sending DC2.
// While OFF, printed output is NOT duplicated onto the paper tape.
var ttyRelHeld = false; // the REL (release) button is latched
function setRelHeld(on) {
  ttyRelHeld = !!on;
  var relBtn = document.getElementById('punch-rel');
  if (relBtn) relBtn.classList.toggle('active', ttyRelHeld);
}
function setTtyPunch(on) {
  // While the CCU is in OFF the whole unit is powered down, so the punch
  // cannot be engaged (its motor is dead) even if the operator presses ON.
  if (on && window.ttyMode === 'off') return;
  window.ttyPunchEnabled = !!on;
  var onBtn = document.getElementById('punch-on');
  var offBtn = document.getElementById('punch-off');
  if (onBtn) onBtn.classList.toggle('active', !!on);
  // While REL is latched the punch is disengaged through RELEASE, not OFF,
  // so the OFF button stays unlit (pressed-out).
  if (offBtn) offBtn.classList.toggle('active', !on && !ttyRelHeld);
  // Engaging the punch releases the latched REL (release) button.
  if (on) setRelHeld(false);
}

// SnapshotStore persists the operator's punch controls through this narrow
// API. Keep the logical latches here; the snapshot layer must not reconstruct
// button state by editing CSS classes. Enabling the punch mechanically
// releases REL, and CCU OFF always wins over a saved ON state.
window.getTtyPunchState = function () {
  return {
    enabled: !!window.ttyPunchEnabled,
    relHeld: !!ttyRelHeld
  };
};
window.setTtyPunchState = function (state) {
  state = state || {};
  setRelHeld(!!state.relHeld);
  setTtyPunch(!!state.enabled);
  // setTtyPunch(true) is intentionally rejected while CCU is OFF. Make the
  // resulting state explicit and keep the controls' artwork in sync.
  if (window.ttyMode === 'off') {
    setRelHeld(false);
    setTtyPunch(false);
  }
};

// Tape reader switch state. On the automatic (ASR) Model 33 the reader is
// controlled by a VERTICAL four-detent lever whose positions read top to
// bottom as on the machine: START (manual run — the reader feeds continuously
// at console speed), AUTO (line-controlled run: one byte goes out, then each
// next byte follows the DL11 "input drained" signal, paused by DC3/X-OFF and
// resumed by DC1/X-ON), STOP (forced stop) and FREE (tape released for manual
// pull). The array order IS the physical order, top to bottom, so each mode's
// index is also the lever's detent (--reader-lever-i).
var readerModes = ['start', 'auto', 'stop', 'free'];
var readerXoffPaused = false; // DC3/X-OFF pause latch, only used in AUTO

// The latch is part of the reader's logical peripheral state. Expose narrow
// accessors so the reader snapshot can preserve it without owning CCU logic.
window.getTtyReaderXoffPaused = function () { return readerXoffPaused; };
window.setTtyReaderXoffPaused = function (paused) {
  readerXoffPaused = !!paused;
  updateReaderCanFeed();
};

// Recompute whether the ASR reader may feed bytes, honouring the CCU power
// state. START always feeds; STOP/FREE never; AUTO feeds unless a DC3
// (X-OFF) pause is latched. In CCU OFF the unit is powered down, so the
// reader never feeds.
function updateReaderCanFeed() {
  if (window.ttyMode === 'off') { window.ttyReaderCanFeed = false; return; }
  if (window.ttyReaderMode === 'start') window.ttyReaderCanFeed = true;
  else if (window.ttyReaderMode === 'stop' || window.ttyReaderMode === 'free') window.ttyReaderCanFeed = false;
  else window.ttyReaderCanFeed = !readerXoffPaused; // AUTO
}

function setReaderMode(mode) {
  if (readerModes.indexOf(mode) === -1) return;
  window.ttyReaderMode = mode;
  updateReaderCanFeed();
  var pos = document.querySelectorAll('.asr-switch-pos');
  for (var i = 0; i < pos.length; i++) {
    pos[i].classList.toggle('active', pos[i].getAttribute('data-reader-mode') === mode);
  }
  // Slide the vertical lever to its detent: 0 = START (top) ... 3 = FREE
  // (bottom). The CSS turns that index into the handle position over the
  // four-detent slot (see .asr-reader-switch in css/g60printer.css).
  var rail = document.getElementById('asr-reader-switch');
  if (rail) rail.style.setProperty('--reader-lever-i', String(readerModes.indexOf(mode)));
  // Drive the reader mechanism (src/reader.js) and show the "Remove tape"
  // operator button: it appears while the reader is paused (STOP or FREE)
  // and hides while START or AUTO is running — pulling the tape out mid-run
  // would be surprising. FREE is now a purely decorative switch position.
  if (window.tapeReader && typeof window.tapeReader.setMode === 'function') {
    window.tapeReader.setMode(mode);
  }
  var removeBtn = document.getElementById('tty-remove-tape');
  if (removeBtn) removeBtn.classList.toggle('hidden', mode === 'start' || mode === 'auto');
}

// ---- CCU (Call Control Unit) line switch: LINE / OFF / LOCAL -----------
// On a real Model 33 ASR the mode is chosen with the rotary knob of the
// Call Control Unit: LINE (connected to the machine), OFF (power fully off
// — teletype, punch and reader are all disabled) and LOCAL (closed local
// loop — the keyboard prints locally and machine output is ignored). The
// knob's "beak" pointer sweeps from -60° (LINE, left) through 0° (OFF, up)
// to +60° (LOCAL, right). Default is LINE so the console is live until the
// operator moves the knob.
var ttyModes = ['line', 'off', 'local'];
window.ttyMode = 'line';

// Pointer angle per CCU detent: LINE -60°, OFF 0° (straight up), LOCAL +60°.
function ttyLeverAngle(mode) {
  if (mode === 'line') return -60;
  if (mode === 'local') return 60;
  return 0;
}

function setTtyMode(mode) {
  if (ttyModes.indexOf(mode) === -1) return;
  window.ttyMode = mode;
  // Light the active position label and rotate the knob (disc + beak)
  // around its own centre so the beak points at the active position.
  var pos = document.querySelectorAll('.ccu-switch-pos');
  for (var i = 0; i < pos.length; i++) {
    pos[i].classList.toggle('active', pos[i].getAttribute('data-tty-mode') === mode);
  }
  // Turn the BEAK, not the whole knob: the disc keeps its moulded shading and
  // the fixed highlight on the apron (see .ccu-switch in css/g60printer.css)
  // while the pointer sweeps to the active detent. The angle is also published
  // as a custom property: the grip inside the beak counter-rotates it, so the
  // raised peg's side wall and cast shadow stay screen-aligned (a peg standing
  // out of the knob must not spin its own moulding) — see .ccu-switch-grip and
  // .ccu-switch-beak in css/g60printer.css.
  var beak = document.getElementById('ccu-switch-lever');
  if (beak) {
    var beakAngle = ttyLeverAngle(mode);
    beak.style.transform = 'rotate(' + beakAngle + 'deg)';
    beak.style.setProperty('--ccu-lever-angle', beakAngle + 'deg');
  }
  // OFF cuts power to the whole unit: disengage the punch and stop the
  // reader from feeding. Returning to LINE/LOCAL restores the reader's feed
  // permission according to the reader-mode switch.
  if (mode === 'off') {
    setTtyPunch(false);
    window.ttyReaderCanFeed = false;
  } else {
    updateReaderCanFeed();
  }
  // AUTO re-paces itself when the CCU changes the byte route (LOCAL prints
  // only, LINE prints and sends) — see tapeReader.onTtyMode().
  if (window.tapeReader && typeof window.tapeReader.onTtyMode === 'function') {
    window.tapeReader.onTtyMode();
  }
}

// SnapshotStore restores the CCU selector through the same operator path,
// keeping the switch artwork and the reader/punch power interlocks in sync.
window.setTtyMode = setTtyMode;

function g60ConsoleWrite(code) {
  // In LOCAL mode the teletype is disconnected from the machine line: output
  // from the machine is ignored (it neither prints nor punches). In OFF the
  // unit is powered down, so machine output is ignored too.
  if (window.ttyMode !== 'line') return;
  // Programmatic punch control: DC2 (0x12) engages the punch, DC4 (0x14)
  // disengages it. These control bytes are not printed themselves.
  if (code === 0x12) { setTtyPunch(true); return; }
  if (code === 0x14) {
    // Disengaging the punch just stops it. Nothing is punched on the way out:
    // on the real machine the operator punched any trailing NULs by hand
    // before switching off, and the emulator adds nothing of its own.
    setRelHeld(false);
    setTtyPunch(false);
    return;
  }
  // Remote reader control in AUTO: DC1 / X-ON (0x11) starts reading,
  // DC3 / X-OFF (0x13) stops it.
  if (code === 0x11) {
    // X-ON resumes the AUTO reader after an X-OFF pause: clear the pause
    // latch and send one byte right away (the next bytes follow each
    // "input drained" signal from the DL11 console).
    readerXoffPaused = false;
    if (window.ttyReaderMode === 'auto') {
      window.ttyReaderCanFeed = true;
      if (window.tapeReader && typeof window.tapeReader.kick === 'function') {
        window.tapeReader.kick();
      }
    }
    return;
  }
  if (code === 0x13) {
    // X-OFF pauses the AUTO reader until the next X-ON.
    readerXoffPaused = true;
    if (window.ttyReaderMode === 'auto') window.ttyReaderCanFeed = false;
    return;
  }
  if (g60Console) g60Console.writeChar(code);
}

// Flush the console teletype's pending output queue (see G60Printer.flush()).
// Used on reboot, on the front-panel HALT and when the operator sends ^C to
// the console, so a runaway program's buffered backlog stops printing at once
// and the machine becomes responsive again. No-op for a VT52 console.
// NOTE: the queue lives on the G60Printer instance (g60printer); the console
// adapter (g60Console) deliberately exposes a no-op flush().
function flushG60Console() {
  if (g60printer && typeof g60printer.flush === 'function') {
    g60printer.flush();
  }
}

function initG60Printer() {
  if (g60printer) return;
  var cfg = (typeof Config !== 'undefined') ? Config.get() : null;
  var maxCols = (cfg) ? cfg.printWidth : 72;
  // The Model 33 ASR console teletype used a smooth paper ROLL (no fanfold folds),
  // so it must NOT draw the LP11 fold-marker on form feed — only advance the
  // paper. The LP11 printer page keeps the marker (fanfold paper).
  // The Model 33 ASR console punches one row of holes on its paper tape for
  // every byte it renders — both the per-character echo (printChar) and the
  // line-based boot/program output (print()). Control codes (CR/LF/BS/TAB/FF)
  // are punched by their dedicated render handlers inside G60Printer. The
  // punch is OFF by default (see setTtyPunch) and only engages when the
  // operator presses ON or the machine sends DC2. The LP11 line printer has
  // no punch, so it never receives this callback.
  g60printer = new G60Printer('g60printer', {
    maxCols: maxCols,
    // The Model 33 ASR prints on a smooth roll with no side margins; the LP11
    // keeps the default 33px fanfold tractor-hole margins.
    paperMarginX: 0,
    pageBreakMarker: false,
    charPrintDelay: teletypeDelay((cfg) ? cfg.teletypeSpeed : null),
    // Authentic physical carriage return: the head glides back to the left
    // margin over ~100 ms instead of teleporting (the fast LP11 keeps the
    // instant return — see carriageReturnMs in g60printer.js).
    carriageReturnMs: 100,
    // Authentic Model 33 ASR line feed: LF only advances the paper, the
    // carriage keeps its column (the LP11 line printer keeps the default
    // false — its LF snaps the head back to the left margin).
    lfKeepsColumn: true,
    onChar: function (code) {
      if (window.ttyMode !== 'off' && window.ttyPunchEnabled && window.paperTape) {
        window.paperTape.punchChar(code);
      }
      // Render hook for the Puppeteer screenshot/video generators: fired
      // whenever a character is ACTUALLY rendered on the paper. Unlike
      // window.__consoleOutputHook (fired at generation time, ahead of the
      // paced render), this lets the harness wait until the teletype has
      // really printed the byte — so captures never cut mid-print.
      if (typeof window !== 'undefined' &&
          typeof window.__consoleRenderHook === 'function') {
        window.__consoleRenderHook(code);
      }
    },
    // Force PDP Output Uppercase (CONFIG, on by default): the Model 33 ASR
    // print mechanism has no lower-case type, so the PRINTED glyph is folded
    // to upper case — the punch above already recorded the raw byte, so a
    // lower-case loader cannot sneak lower case onto the paper while the tape
    // keeps the code the machine really sent. Config is read per character,
    // so the CONFIG toggle applies immediately. Only the console teletype gets
    // this: the LP11 line printer prints both cases, and a VT52 console never
    // reaches this printer at all (the machine routes it to vt52Write).
    foldGlyph: function (ch) {
      var on = false;
      if (typeof Config !== 'undefined' && Config.get()) {
        on = !!Config.get().forceUpperCaseOut;
      }
      return String.fromCharCode(model33UpperOnly(ch.charCodeAt(0), on));
    }
  });
  g60Console = createG60Console(g60printer);
  // SnapshotStore and browser integrations use the public peripheral handle.
  window.g60printer = g60printer;
}

// ==================================================================
// Model 33 ASR console keyboard — historical Teletype layout
// ==================================================================
// Renders the authentic Model 33 ASR keyboard: round two-tone keys
// (light alphanumeric, dark modifiers) with two-line legends — the
// base glyph in the centre and the CTRL-code name or shift symbol
// above it. Upper Case Only: the keycaps carry only upper-case glyphs
// (0x41-0x5A). The on-screen keyboard always sends upper case; the
// PHYSICAL keyboard normalizes letters to upper case only when
// Config.upperCaseOnly is set (off by default so 2.11 BSD receives
// lower case).
// ==================================================================

// Pure DOM-free helpers (unit-testable in Node, see
// tests/model33-keyboard.test.js).

// Fold a lower-case letter (a-z) to upper case when upperCaseOnly is
// on; otherwise pass the character code through unchanged. Used by the
// physical keyboard handler so a Model 33 console behaves like the
// Upper-Case-Only hardware only when the operator asks for it.
function model33UpperOnly(ch, upperCaseOnly) {
  if (upperCaseOnly && ch >= 0x61 && ch <= 0x7A) return ch - 0x20;
  return ch;
}

// Resolve Model 33 text-input routing without physical-key mechanics.
// The caller supplies snapshots of CCU mode and Upper-Case-Only configuration.
// This pure policy has no punch, modifier, repeat or bell side effects.
function model33TextInputPolicy(text, mode, upperCaseOnly) {
  if (mode !== 'off' && mode !== 'local' && mode !== 'line') {
    throw new RangeError("invalid Model 33 CCU mode: " + mode);
  }
  if (mode === 'off') {
    return { accepted: false, route: 'off', text: '' };
  }
  text = String(text).replace(/\r\n/g, "\r").replace(/\n/g, "\r");
  if (upperCaseOnly) {
    text = text.replace(/[a-z]/g, function (ch) {
      return String.fromCharCode(ch.charCodeAt(0) - 0x20);
    });
  }
  return { accepted: true, route: mode, text: text };
}

// Map a Model 33 key definition plus the current modifier state to the
// byte it produces. `def` carries: code (base byte), shiftCode,
// ctrlCode and `special` (esc|lf|cr|del|space|hereis|break|rept|ctrl|
// shift) for keys that do not map through modifiers. `state` is
// { shifted, ctrl }. Returns the byte to transmit, or the special key
// token for modifier/mechanical keys the caller must handle itself.
function model33KeyCode(def, state) {
  if (!def) return null;
  if (def.special) return def.special;
  var shifted = state && state.shifted;
  var ctrl = state && state.ctrl;
  if (ctrl && shifted && def.ctrlCode != null && def.shiftCode != null) {
    // Both code bars engaged: the bit-paired keyboard XORs one bit per
    // modifier — SHIFT toggles bit 4, CTRL toggles bit 6. On a key with
    // both legends (P @ DLE, K [ VT, N ^ SO, M ] CR) the combination is
    // the base with BOTH bits flipped: CTRL+SHIFT+P = 0x50^0x10^0x40 =
    // 0x00 = NUL — the one way the keyboard can produce a NULL.
    return def.ctrlCode ^ (def.code ^ def.shiftCode);
  }
  if (ctrl && def.ctrlCode != null) return def.ctrlCode;
  if (shifted && def.shiftCode != null) return def.shiftCode;
  return def.code;
}

// Model 33 CTRL/SHIFT keys are sticky modifiers: pressing one latches it
// (a second press does NOT cancel it), and pressing any OTHER key releases
// both latches. `mods` is { shifted, ctrl }; `def.special` selects the
// transition: 'ctrl'/'shift' latch their flag, 'rept' leaves them alone,
// and any other key trips both latches. Pure and unit-testable.
function model33StickyMods(mods, def) {
  var special = def && def.special;
  if (special === 'ctrl') return { shifted: mods.shifted, ctrl: true };
  if (special === 'shift') return { shifted: true, ctrl: mods.ctrl };
  if (special === 'rept') return { shifted: mods.shifted, ctrl: mods.ctrl };
  return { shifted: false, ctrl: false };
}

// Does the console print path punch this byte on the ASR tape by itself?
// Printable ASCII (32..126) goes through printChar -> onChar; BS/TAB/LF/FF/CR
// are punched by their dedicated render handlers (TAB as the equivalent
// spaces); NUL and DEL are punched by the receive path too (blank row / RUB
// OUT row). The keyboard transmit punch only needs to cover the remaining
// control codes that the print path drops (BEL, VT, SO..US).
function m33EchoPunches(code) {
  if (code >= 32 && code < 127) return true;
  return code === 8 || code === 9 || code === 10 || code === 12 || code === 13;
}

// ---- Key definition helpers ---------------------------------------
// letter: upper-case glyph with a small CTRL-code name printed at the top
// of the cap and the letter itself drawn low (as on a real Model 33). A
// hover tooltip repeats the CTRL function together with its hex code.
function m33Letter(label, ctrlName, ctrlCode) {
  return { label: label, code: label.charCodeAt(0), top: ctrlName,
    ctrlCode: ctrlCode, cls: 'alpha',
    title: 'CTRL ' + ctrlName + ' (0x' + ctrlCode.toString(16).toUpperCase() + ')' };
}
// shifted: key whose SHIFT variant shows a symbol (digit row, N, M, ...).
function m33Shifted(label, shiftLabel, shiftCode) {
  return { label: label, code: label.charCodeAt(0), top: shiftLabel,
    shiftCode: shiftCode, cls: 'alpha' };
}
// both: key carrying BOTH a shift symbol and a CTRL-code name on the cap
// (P @ DLE, K [ VT, N ^ SO, M ] CR). Alone, each modifier gives its own
// legend; held together the code bars XOR both bits — CTRL+SHIFT+P is the
// bit-paired NUL (0x00), the keyboard's only way to make a NULL.
function m33Both(label, shiftLabel, shiftCode, ctrlLabel, ctrlCode) {
  return { label: label, code: label.charCodeAt(0), shiftLabel: shiftLabel,
    shiftCode: shiftCode, ctrlLabel: ctrlLabel, ctrlCode: ctrlCode, cls: 'alpha',
    title: 'CTRL ' + ctrlLabel + ' (0x' + ctrlCode.toString(16).toUpperCase() +
      ') / SHIFT ' + shiftLabel };
}
// plain: ordinary key without a top legend.
function m33Plain(label, cls) {
  return { label: label, code: label.charCodeAt(0), cls: cls || 'alpha' };
}
// special: dark modifier/function key (ESC, RETURN, CTRL, BREAK, ...).
function m33Special(label, special, code, cls) {
  return { label: label, special: special, code: code, cls: cls || 'mod' };
}

// ---- Layout (staggered rows; key pitch 40px, diameter 36px) -------
var MODEL33_KEYS = [
  { top: 0, left: 0, keys: [
    m33Shifted('1', '!', 0x21), m33Shifted('2', '"', 0x22),
    m33Shifted('3', '#', 0x23), m33Shifted('4', '$', 0x24),
    m33Shifted('5', '%', 0x25), m33Shifted('6', '&', 0x26),
    m33Shifted('7', "'", 0x27), m33Shifted('8', '(', 0x28),
    m33Shifted('9', ')', 0x29), m33Plain('0'),
    m33Shifted(':', '*', 0x2A), m33Shifted('-', '=', 0x3D),
    m33Special('HERE\nIS', 'hereis', null)
  ]},
  { top: 44, left: 20, keys: [
    m33Special('ESC', 'esc', 0x1B),
    m33Letter('Q', 'DC1', 0x11), m33Letter('W', 'ETB', 0x17),
    m33Letter('E', 'ENQ', 0x05), m33Letter('R', 'DC2', 0x12),
    m33Letter('T', 'DC4', 0x14), m33Letter('Y', 'EM', 0x19),
    m33Letter('U', 'NAK', 0x15), m33Letter('I', 'HT', 0x09),
    m33Letter('O', 'SI', 0x0F), m33Both('P', '@', 0x40, 'DLE', 0x10),
    m33Special('LINE\nFEED', 'lf', 0x0A),
    m33Special('RE-\nTURN', 'cr', 0x0D)
  ]},
  { top: 88, left: 20, keys: [
    m33Special('CTRL', 'ctrl', null),
    m33Letter('A', 'SOH', 0x01), m33Letter('S', 'DC3', 0x13),
    m33Letter('D', 'EOT', 0x04), m33Letter('F', 'ACK', 0x06),
    m33Letter('G', 'BELL', 0x07), m33Letter('H', 'BS', 0x08),
    m33Letter('J', 'LF', 0x0A), m33Both('K', '[', 0x5B, 'VT', 0x0B),
    m33Letter('L', 'FF', 0x0C),
    m33Shifted(';', '+', 0x2B),
    m33Special('DE-\nLETE', 'del', 0x7F),
    m33Special('REPT', 'rept', null),
    m33Special('BREAK', 'break', null)
  ]},
  { top: 132, left: 0, keys: [
    m33Special('SHIFT', 'shift', null),
    m33Letter('Z', 'SUB', 0x1A), m33Letter('X', 'CAN', 0x18),
    m33Letter('C', 'ETX', 0x03), m33Letter('V', 'SYN', 0x16),
    m33Letter('B', 'STX', 0x02),
    m33Both('N', '^', 0x5E, 'SO', 0x0E), m33Both('M', ']', 0x5D, 'CR', 0x0D),
    m33Shifted(',', '<', 0x3C), m33Shifted('.', '>', 0x3E),
    m33Shifted('/', '?', 0x3F),
    m33Special('SHIFT', 'shift', null)
  ]},
  // The space bar is as tall as the other keys and spans the bottom row
  // from the V key (x=160) to the comma key (right edge x=356).
  { top: 176, left: 160, keys: [
    { space: true, special: 'space', code: 0x20 }
  ]}
];

// HERE IS (answerback drum): CR LF ACK <station id> CR LF, up to 20
// characters. The station id is a constant by default.
var MODEL33_ANSWERBACK = [13, 10, 6]; // CR LF ACK
(function () {
  var id = 'PDP-11/70';
  for (var i = 0; i < id.length; i++) MODEL33_ANSWERBACK.push(id.charCodeAt(i));
  MODEL33_ANSWERBACK.push(13, 10); // CR LF
})();

// ---- Flat key grid (one entry per key, row by row) ------------------
// The Model 33 keycap grid, derived from MODEL33_KEYS so the keycaps drawn in
// assets/Model-33-ASR.svg and the click boxes in the DOM can never disagree:
// every entry carries a stable positional id ('r<row>c<col>'), the baseline
// x/y of its box (staggered rows, 40px pitch, 36px caps, 196px space bar) and
// its key definition. The block it spans is 576x212 px (KEY_BLOCK_W/H below),
// which is what #punchkeyboard is sized to and what the "Keyboard" marker of
// the artwork is contain-fitted to. Pure and unit-testable
// (see tests/model33-keyboard.test.js).
var M33_GRID_PITCH = 40;    // key pitch (px)
var M33_GRID_CELL = 36;     // keycap diameter (px)
var M33_GRID_SPACE_W = 196; // space-bar width (px)

function model33KeyGrid(rows, pitch, spaceW, cell) {
  var out = [];
  for (var r = 0; r < rows.length; r++) {
    for (var c = 0; c < rows[r].keys.length; c++) {
      var def = rows[r].keys[c];
      out.push({
        id: 'r' + r + 'c' + c,
        row: r,
        col: c,
        x: rows[r].left + c * pitch,
        y: rows[r].top,
        w: def.space ? spaceW : cell,
        h: cell,
        def: def
      });
    }
  }
  return out;
}

var g60Keyboard = (function () {
  'use strict';

  // Key geometry: the flat grid above (40px pitch, 36px caps, staggered rows);
  // positions are absolute within #punchkeyboard.
  var GRID = model33KeyGrid(MODEL33_KEYS, M33_GRID_PITCH, M33_GRID_SPACE_W,
    M33_GRID_CELL);

  var shifted = false;
  var ctrlHeld = false;
  var reptHeld = false;
  var repeatTimer = null;

  // Is the given modifier special-token currently latched? The mouseleave
  // handler uses this so it does not clear the 'down' visual of a latched
  // CTRL/SHIFT/REPT key (which would make the latch look un-stuck).
  function isLatched(sp) {
    if (sp === 'ctrl') return ctrlHeld;
    if (sp === 'shift') return shifted;
    if (sp === 'rept') return reptHeld;
    return false;
  }

  function buildKeyboard() {
    var kbd = document.getElementById('punchkeyboard');
    if (!kbd) return;
    kbd.innerHTML = '';

    for (var gi = 0; gi < GRID.length; gi++) {
      var slot = GRID[gi];
      var def = slot.def;

      var el = document.createElement('div');
      el._def = def;
      // Stable positional id of this key in the flat grid — exactly the box
      // the artwork draws its keycap in.
      el.dataset.key = slot.id;
      el.style.left = slot.x + 'px';
      el.style.top = slot.y + 'px';
      if (def.space) el.style.width = slot.w + 'px';

      if (def.space) {
        el.className = 'm33-space';
        } else {
          el.className = 'm33-key ' + (def.cls === 'alpha' ? 'alpha' : 'mod');
          if (def.title) el.title = def.title;
          if (def.label) {
            if (def.ctrlLabel && def.shiftLabel) {
              // Triple-named cap (P @ DLE, K [ VT, N ^ SO, M ] CR): the
              // shift symbol sits on the left, the CTRL name on the right.
              el.classList.add('dual');
              var sh = document.createElement('span');
              sh.className = 'm33-shift';
              sh.textContent = def.shiftLabel;
              el.appendChild(sh);
              var ctl = document.createElement('span');
              ctl.className = 'm33-top';
              ctl.textContent = def.ctrlLabel;
              el.appendChild(ctl);
            } else if (def.top) {
              var top = document.createElement('span');
              top.className = 'm33-top';
              top.textContent = def.top;
              el.appendChild(top);
            }
            var center = document.createElement('span');
            center.className = 'm33-center';
            center.textContent = def.label;
            el.appendChild(center);
          }
        }

        el.addEventListener('mousedown', function (e) {
          e.preventDefault();
          // Every teletype key makes a computer-button click when pressed.
          playComputerButton();
          this.classList.add('down');
        });
        el.addEventListener('mouseup', function (e) {
          e.preventDefault();
          if (!this.classList.contains('down')) return;
          this.classList.remove('down');
          activateKey(this._def);
        });
        el.addEventListener('mouseleave', function (e) {
          // Latch-driven modifiers (CTRL/SHIFT/REPT) keep their pressed
          // state owned by updateMods(); only a momentary press clears
          // 'down' when the cursor drags off before release.
          var sp = this._def && this._def.special;
          if (this.classList.contains('down') && !isLatched(sp)) {
            this.classList.remove('down');
          }
        });

      kbd.appendChild(el);
    }
  }

  // Apply the sticky modifier transition for the pressed key, updating the
  // on-screen CTRL/SHIFT key lighting when the latch state changes.
  function applyStickyMods(def) {
    var next = model33StickyMods({ shifted: shifted, ctrl: ctrlHeld }, def);
    if (next.shifted !== shifted || next.ctrl !== ctrlHeld) {
      shifted = next.shifted;
      ctrlHeld = next.ctrl;
      updateMods();
    }
  }

  // Send the byte a key produces, honouring the sticky modifier latch and
  // the REPT auto-repeat. `def.special` keys (ctrl/shift/rept/break/hereis/
  // esc/lf/cr/del/space) are dispatched here.
  function activateKey(def) {
    if (!def || (window.EmulationControl && window.EmulationControl.isPaused())) return;
    if (def.special) {
      switch (def.special) {
        case 'ctrl':
          // Model 33 CTRL latches when pressed; a second click does not
          // cancel it — only another keypress trips the latch.
          applyStickyMods(def);
          return;
        case 'shift':
          // Model 33 SHIFT latches when pressed; a second click does not
          // cancel it — only another keypress trips the latch.
          applyStickyMods(def);
          return;
        case 'rept':
          reptHeld = !reptHeld;
          if (!reptHeld) stopRepeat();
          updateMods();
          return;
        case 'break':
          sendBreak();
          applyStickyMods(def);
          return;
        case 'hereis':
          sendHereIs();
          applyStickyMods(def);
          return;
        case 'space':
          if (reptHeld) startRepeat(def.code); else sendChar(def.code);
          applyStickyMods(def);
          return;
        default: // esc / lf / cr / del
          sendChar(def.code);
          applyStickyMods(def);
          return;
      }
    }
    var code = model33KeyCode(def, { shifted: shifted, ctrl: ctrlHeld });
    if (reptHeld) {
      startRepeat(code);
    } else {
      sendChar(code);
    }
    // Sticky Model 33 CTRL/SHIFT release after the next keypress of any
    // other key (character or function key).
    applyStickyMods(def);
  }

  // REPT: repeat a character key at the teletype's 10 chars/sec while the
  // repeat latch stays engaged.
  function startRepeat(code) {
    stopRepeat();
    sendChar(code);
    repeatTimer = setInterval(function () { sendChar(code); }, 100);
  }

  function stopRepeat() {
    if (repeatTimer) {
      clearInterval(repeatTimer);
      repeatTimer = null;
    }
  }

  // Stop a held REPT key on pause; do not replay the held character on resume.
  if (window.EmulationControl && window.EmulationControl.register) {
    window.EmulationControl.register("model33-keyboard", {
      pause: stopRepeat,
      resume: function () {}
    });
  }

  // BREAK: open the line for >150 ms — signals the console DL11's break
  // condition (see window.dlConsoleBreak in the machine adapter).
  function sendBreak() {
    if (window.ttyMode !== 'line') return; // LOCAL/OFF: no line, no break
    if (typeof window.dlConsoleBreak === 'function') window.dlConsoleBreak();
  }

  // HERE IS: the answerback drum mechanically "taps out" its fixed
  // sequence (CR LF ACK <station id> CR LF) into the line.
  function sendHereIs() {
    var bytes = MODEL33_ANSWERBACK;
    if (window.ttyMode === 'off') return; // powered down: the drum is silent
    if (window.ttyMode === 'local') {
      if (g60Console) {
        for (var i = 0; i < bytes.length; i++) g60Console.writeChar(bytes[i]);
      }
      return;
    }
    bridgeSendToUnit(0, bytes);
  }

  function updateMods() {
    var keys = document.querySelectorAll('#punchkeyboard .m33-key');
    for (var i = 0; i < keys.length; i++) {
      var sp = keys[i]._def && keys[i]._def.special;
      if (sp === 'ctrl') keys[i].classList.toggle('down', ctrlHeld);
      else if (sp === 'shift') keys[i].classList.toggle('down', shifted);
      else if (sp === 'rept') keys[i].classList.toggle('down', reptHeld);
    }
  }

  // Does the operator want the historical Upper-Case-Only behaviour
  // (Config.upperCaseOnly)? Off by default so lower case passes through
  // (2.11 BSD file names, etc.). Shared by the physical and mobile keyboards.
  function upperOnly() {
    if (typeof Config !== 'undefined' && Config.get()) {
      return !!Config.get().upperCaseOnly;
    }
    return false;
  }

  // Physical keyboard handlers
  function installPhysicalKeyboard() {
    document.addEventListener('keydown', function (e) {
      if (/^(input|textarea)$/i.test(e.target.tagName)) return;
      // Let native keyboard events through when a modal overlay is visible
      // (e.g. the Share-snapshot dialog, which needs Ctrl+V for image paste).
      // The focus may be on the BODY behind the modal, so check the document
      // for any visible .modal-overlay rather than relying on e.target.closest().
      if (typeof document.querySelectorAll === "function") {
        var overlays = document.querySelectorAll('.modal-overlay');
        for (var i = 0; i < overlays.length; i++) {
          if (overlays[i].classList.contains('visible')) return;
        }
      }

      // Only intercept keyboard when the Teletype page is active —
      // on Panel and Info pages browser shortcuts (Ctrl+F etc.) must work normally.
      var termPage = document.getElementById('page-teletype');
      if (!termPage || !termPage.classList.contains('active')) return;
      if (window.EmulationControl && window.EmulationControl.isPaused()) return;

      // Special keys: Enter, Backspace, Tab, Escape, Delete.
      var code = e.keyCode || e.which;
      if (code === 13) { sendDL([13]); e.preventDefault(); return; }
      if (code === 8) { sendDL([8]); e.preventDefault(); return; }
      if (code === 9) { sendDL([9]); e.preventDefault(); return; }
      if (code === 27) { sendDL([27]); e.preventDefault(); return; }
      // The physical Delete key maps to the Model 33 DELETE (0x7F) key.
      if (code === 46) { sendDL([127]); e.preventDefault(); return; }
      if (e.ctrlKey && code >= 65 && code <= 90) {
        sendDL([code - 64]); e.preventDefault(); return;
      }

      // Printable characters — taken from the event's own `key` only. A non-US
      // layout (Cyrillic, Greek, ...) is NOT transliterated from the physical
      // key position: the 7-bit line cannot carry those characters, and a
      // partial recode translates letters but leaves the digits and
      // punctuation of the same key behind, so it is worse than nothing.
      // Ctrl+letter above still reads keyCode, so Ctrl+C and friends keep
      // working in every layout.
      var ch = 0;
      if (typeof e.key === 'string' && e.key.length === 1) {
        ch = e.key.charCodeAt(0);
      }

      // The Model 33's @ key is SHIFT+P, and CTRL+@ is the bit-paired
      // NUL (0x00): pressing whatever PC combination yields @ while holding
      // Ctrl transmits a NULL — the keyboard's only way to punch the blank
      // leader row on the tape.
      if (e.ctrlKey && ch === 0x40) {
        sendDL([0]); e.preventDefault(); return;
      }

      if (ch >= 32 && ch < 127) {
        // Historical Upper-Case-Only: fold a-z to A-Z when requested.
        ch = model33UpperOnly(ch, upperOnly());
        sendDL([ch]);
        e.preventDefault();
      }
    });

    var pane = document.getElementById('punchkeypane');
    if (pane) {
      pane.addEventListener('paste', function (e) {
        e.preventDefault();
        var text = (e.clipboardData || window.clipboardData).getData('text');
        // Model 33 Paste is Text Input, not a burst of physical key events:
        // it obeys the captured CCU route and never punches or rings the bell.
        if (text) {
          try {
            getPasteTextInputServices().pasteText(text, { profile: 'model33' })
              .catch(reportPasteTextInputError);
          } catch (error) {
            reportPasteTextInputError(error);
          }
        }
      });
    }
  }
  // Mechanical ASR transmit punch: on a real Model 33 the punch is coupled to
  // the keyboard, so every key pressed punches the tape directly whenever the
  // punch is engaged — in LOCAL and LINE alike. Bytes the console print path
  // already punches (printable + BS/TAB/LF/FF/CR) are left to that path to
  // avoid a double row; only the dropped control codes (NUL..BEL, VT, SO..US,
  // DEL) are punched here so they are not lost. Returns true when the byte
  // was recorded on the tape by this call.
  function punchKeyboard(code) {
    if (window.ttyMode === 'off') return false;
    if (!window.ttyPunchEnabled) return false;
    if (!window.paperTape) return false;
    if (m33EchoPunches(code)) return false;
    window.paperTape.punchChar(code);
    return true;
  }
  // Model 33 keyboard bell: typing BEL (CTRL+G, 0x07) rings the teletype
  // gong mechanically on the keyboard — in LOCAL and LINE alike, and
  // independent of the punch. Reuses the shared synthesized bell.
  function bellKeyboard(code) {
    if (code !== 7) return;
    if (window.ttyMode === 'off') return;
    if (typeof window.playBell === 'function') window.playBell();
  }
  function sendChar(code) {
    if (window.EmulationControl && window.EmulationControl.isPaused()) return;
    bellKeyboard(code);
    var punched = punchKeyboard(code);
    // OFF: the unit is powered down — the key does nothing. LOCAL mode: the
    // keyboard is not connected to the machine — the typed character is
    // printed locally (paper + tape) instead of being sent. Bytes the
    // keyboard punch already recorded (NUL..BEL, VT, SO..US, DEL) are NOT
    // echoed through the print path: echoing would punch a second row.
    if (window.ttyMode === 'off') return;
    if (window.ttyMode === 'local') {
      if (!punched && g60Console) g60Console.writeChar(code);
      return;
    }
    bridgeSendToUnit(0, [code]);
  }
  function sendDL(bytes) {
    if (window.EmulationControl && window.EmulationControl.isPaused()) return;
    var punched = [];
    for (var i = 0; i < bytes.length; i++) {
      bellKeyboard(bytes[i]);
      punched.push(punchKeyboard(bytes[i]));
    }
    // OFF: powered down — nothing typed is echoed or transmitted.
    if (window.ttyMode === 'off') return;
    if (window.ttyMode === 'local') {
      if (g60Console) {
        for (i = 0; i < bytes.length; i++) {
          // Skip bytes the keyboard punch already recorded (NUL..BEL, VT,
          // SO..US, DEL) — echoing them would punch a second row.
          if (!punched[i]) g60Console.writeChar(bytes[i]);
        }
      }
      return;
    }
    bridgeSendToUnit(0, bytes);
  }

  // The Model 33 ASR needs NO bridge to the system keyboard, on any device: the
  // machine has its own keys drawn on the glass — the printed keycaps plus the
  // punch keyboard's CTRL/SHIFT/REPT/BREAK/HERE IS — and those are what an
  // operator presses. A phone's own keyboard cannot latch SHIFT or CTRL anyway,
  // so it could only ever type half of what the teletype offers; the VT52/VT100
  // terminals, which have no drawn keys, get the invisible-textarea bridge
  // instead (see installCanvasMobileKeyboard) together with the special-key bar
  // (src/mobile-keys.js, shown on those pages only).

  return {
    init: function () {
      buildKeyboard();
      installPhysicalKeyboard();
    }
  };
})();

// ---- VT52 page keyboard handler (parameterized by unit and page) ----
// Routes physical keyboard input to a given VT52 unit while its page is
// active. The global handler pattern keeps input consistent across the
// console VT52 and every user terminal page.
function installVT52Keyboard(unit, pageId, dialect) {
  document.addEventListener('keydown', function (e) {
    if (/^(input|textarea)$/i.test(e.target.tagName)) return;

    // Ignore browser auto-repeat (key held down)
    if (e.repeat) return;

    // Only intercept when THIS VT52 page is active
    var pageEl = document.getElementById(pageId);
    if (!pageEl || !pageEl.classList.contains('active')) return;

    // Don't intercept when the teletype console page is active
    // (let g60Keyboard handle it)
    var telePage = document.getElementById('page-teletype');
    if (telePage && telePage.classList.contains('active')) return;
    if (window.EmulationControl && window.EmulationControl.isPaused()) return;

    // Prevent Tab switching away from the emulator
    if (e.key === 'Tab') { e.preventDefault(); return; }

    // Route to the given unit via the internal bridge (__yapdpBridge).
    // Unit 0 → dlReceiveQueue, unit N → dlReceiveQueueN (bridge is
    // unit-aware; the legacy window surface is ?bridge=1-gated).
    function sendToUnit(bytes) {
      // Optional audible key click (VT100-style feedback)
      if (typeof window.playKeyClick === 'function') window.playKeyClick(unit);
      bridgeSendToUnit(unit, bytes);
    }

    // Special keys: Enter, Backspace
    var code = e.keyCode || e.which;
    if (code === 13) { sendToUnit([13]); e.preventDefault(); return; }
    if (code === 8) { sendToUnit([8]); e.preventDefault(); return; }

    // Ctrl+V: canvas mode has no editable target for the browser's native paste
    // action, so read the clipboard explicitly. The shared Text Input adapter
    // snapshots this terminal's policy before invoking the asynchronous read;
    // text mode uses the native textarea paste event below.
    if (e.ctrlKey && !e.altKey && (e.key === 'v' || e.key === 'V' || code === 86)) {
      e.preventDefault();
      if (typeof navigator !== 'undefined' && navigator.clipboard &&
          typeof navigator.clipboard.readText === 'function') {
        try {
          getPasteTextInputServices().readText(function () {
            return navigator.clipboard.readText();
          }, { unit: unit, dialect: dialect }).catch(function () {
            // Preserve the canvas shortcut's existing quiet permission-denied behavior.
          });
        } catch (error) {
          reportPasteTextInputError(error);
        }
      }
      return;
    }

    // Ctrl+letter → control codes. AltGr on Windows reports ctrlKey as well,
    // so an AltGr character must NOT become a control code: the !altKey guard
    // lets it fall through to the local layout below.
    if (e.ctrlKey && !e.altKey && code >= 65 && code <= 90) {
      sendToUnit([code - 64]); e.preventDefault(); return;
    }

    // Dialect-local keyboard layout (the 15IE's RUS/LAT switch). The 15IE's
    // local layout follows the alphabet being typed: Cyrillic selects RUS and
    // sends the KOI-7 N2 byte, Latin selects LAT and sends ASCII. The SO/SI
    // prefix and the letter travel as one queue write, so the guest's echo
    // prints in the right register. A terminal without a local layout
    // (VT52/VT100) exposes neither method and the plain ASCII path below runs.
    var localTerm = (typeof window.yapdpCore !== 'undefined' &&
                     window.yapdpCore.terminals)
      ? window.yapdpCore.terminals.get(unit) : null;
    if (localTerm && typeof e.key === 'string' && e.key.length === 1 &&
        (!e.ctrlKey || e.altKey) && !e.metaKey) {
      if (typeof localTerm.encodeLocalKeys === 'function') {
        var seq = localTerm.encodeLocalKeys(e.key);
        if (Array.isArray(seq)) {
          if (seq.length) sendToUnit(seq); // one click sound, one queue write
          e.preventDefault();
          return;
        }
      } else if (typeof localTerm.encodeKeyboardKey === 'function') {
        // Fallback for terminals without the auto-layout hook (headless
        // benches, existing tests): one local byte or the plain ASCII path.
        var keyByte = localTerm.encodeKeyboardKey(e.key);
        if (keyByte !== null && keyByte !== undefined) {
          sendToUnit([keyByte]);
          e.preventDefault();
          return;
        }
      }
    }

    // Printable characters — the event's own `key` only, never a transliteration
    // of the physical key position (see installPhysicalKeyboard above): a
    // Cyrillic layout types nothing here instead of half-translated Latin.
    var ch = 0;
    if (typeof e.key === 'string' && e.key.length === 1) {
      ch = e.key.charCodeAt(0);
    }

    if (ch >= 32 && ch < 127) {
      sendToUnit([ch]);
      e.preventDefault();
    }
  });

  // Direct paste events on the canvas use the same Text Input policy and
  // pause-aware coordinator as Ctrl+V and native textarea paste.
  var crt = document.querySelector('#' + pageId + ' canvas');
  if (crt) {
    crt.addEventListener('paste', function (e) {
      e.preventDefault();
      var text = (e.clipboardData || window.clipboardData).getData('text');
      if (text) {
        try {
          getPasteTextInputServices().pasteText(text, { unit: unit, dialect: dialect })
            .catch(reportPasteTextInputError);
        } catch (error) {
          reportPasteTextInputError(error);
        }
      }
    });
  }
}



// ==================================================================
// Authentic display fonts
// ------------------------------------------------------------------
// The webfont 'DEC VT52' (declared via @font-face in css/pdp11.css, asset at
// assets/fonts/DEC-VT52.woff2) reproduces the DECscope's bitmap-style glyphs.
// The VT100 has its own face (assets/fonts/DEC-VT100.woff2). The 15IE-00-013
// has one too (assets/fonts/Elektronika-15IE-00-013.woff2), which carries the
// Cyrillic register and the filled cell (U+2588) the DECscope font lacks; the
// DEC VT52 face stays as its fallback.
// loadTerminalFont() waits for the family with the CSS Font Loading API
// before the CRT re-measures its cell grid, so the canvas never renders with
// the wrong metrics. It always resolves: on failure the terminals keep their
// fallback faces.
// ==================================================================
// The single source of truth for every terminal display stack: the dialect
// table, the initializer fallback and the text-mode metrics all read from it.
var TERMINAL_FONT_STACKS = {
  vt52:  "'DEC VT52', monospace",
  vt100: "'DEC VT100', monospace",
  ie15:  "'Elektronika 15IE-00-013', 'DEC VT52', monospace"
};

function loadTerminalFont(family) {
  try {
    if (document.fonts && typeof document.fonts.load === 'function') {
      var loaded = document.fonts.load('20px "' + family + '"');
      if (loaded && typeof loaded.then === 'function') {
        return loaded.catch(function () { /* font unavailable — keep fallback */ });
      }
    }
  } catch (err) { /* ignore */ }
  return Promise.resolve();
}

// The family a stack names first is the one document.fonts.load() has to wait
// for; the dialect table stores stacks, the loader takes a family name.
function fontStackFamily(stack) {
  return String(stack).split(',')[0].replace(/['"]/g, '').trim();
}

// ---- Initialize a VT52 terminal on the given page ----
/**
 * initTerminalPage(unit, pageId, canvasId, textareaId, dialect)
 *
 * Build one operator terminal page. The DIALECT ('vt52' | 'ie15' | 'vt100')
 * decides
 * which cabinet artwork and which emulator class the terminal gets; every
 * other step (textarea backing store, canvas CRT, paste routing, keyboard,
 * webfont re-measure, zoom) is identical, so there is a single path rather
 * than one copy per terminal type.
 *
 * Dialect tables kept here: the terminal's initializers, the cabinet
 * artwork to fetch, and the CSS rig class whose marker the engine publishes.
 */
var TERMINAL_DIALECTS = {
  vt52: {
    initialize: function () { return window.vt52Initialize; },
    get: function () { return window.vt52Get; },
    artwork: 'assets/vt52.svg',
    font: TERMINAL_FONT_STACKS.vt52,
    rigClass: 'vt52-rig'
  },
  // The Soviet 15IE-00-013: the VT52 command set over the KOI-7 N2 character
  // generator (SO = RUS, SI = LAT). It is a dialect of its own, not a
  // DECscope with a switch; the cabinet is the DECscope artwork for now (the
  // rig states its dialect, so its own artwork can drop in without touching
  // the terminal stack). Its font is the Elektronika face, not the DECscope's.
  ie15: {
    initialize: function () { return window.ie15Initialize; },
    get: function () { return window.ie15Get; },
    artwork: 'assets/15ie-00-013.svg',
    font: TERMINAL_FONT_STACKS.ie15,
    rigClass: 'vt52-rig'
  },
  vt100: {
    initialize: function () { return window.vt100Initialize; },
    get: function () { return window.vt100Get; },
    artwork: 'assets/vt100.svg',
    font: TERMINAL_FONT_STACKS.vt100,
    rigClass: 'vt52-rig'
  }
};

//
// Shared operator Text Input services. The adapter/coordinator are page-lifetime
// objects because EmulationControl registrations are keyed by handler name;
// each paste operation carries its own terminal/unit request and captures an
// immutable encoding context synchronously.
//
var pasteTextInputServices = null;

function capturePasteTextInputContext(request) {
  request = request || {};

  // The Model 33 is the operator console, not a VT-family terminal. Capture
  // its CCU and configured text policy at the paste gesture, before encoding.
  if (request.profile === 'model33') {
    var config = (typeof Config !== 'undefined' && Config &&
      typeof Config.get === 'function') ? Config.get() : null;
    return Object.freeze({
      unit: 0,
      profile: 'model33',
      mode: window.ttyMode,
      upperCaseOnly: !!(config && config.upperCaseOnly)
    });
  }

  var unit = request.unit;
  var dialect = request.dialect;
  if (!Number.isInteger(unit) || unit < 0 || unit > 2) {
    throw new RangeError("Paste terminal unit must be 0, 1 or 2");
  }
  if (dialect !== 'vt52' && dialect !== 'vt100' && dialect !== 'ie15') {
    throw new RangeError("Unsupported Paste terminal dialect");
  }

  var registry = window.yapdpCore && window.yapdpCore.terminals;
  var terminal = registry && registry.get(unit);
  if (!terminal) throw new Error("Paste terminal is not initialized for unit " + unit);

  var context = { unit: unit, dialect: dialect };
  if (dialect === 'ie15') {
    context.layout = terminal.kbdCyrillic ? 'rus' : 'lat';
    context.n2 = !!terminal.n2;
  }
  return Object.freeze(context);
}

function encodePasteTextInput(text, context) {
  if (!context) throw new TypeError("Paste encoding context is required");
  if (context.profile === 'model33') {
    var decision = model33TextInputPolicy(text, context.mode, context.upperCaseOnly);
    return {
      accepted: decision.accepted,
      route: decision.route,
      bytes: window.PasteUtil.textToBytes(decision.text, true)
    };
  }
  if (context.dialect === 'ie15') {
    var dialects = window.yapdpDialects;
    var ie15 = dialects && dialects.IE15;
    if (!ie15 || typeof ie15.encodeText !== 'function') {
      throw new Error("15IE Text Input encoder is unavailable");
    }
    return ie15.encodeText(text, context.layout, context.n2);
  }
  if (context.dialect === 'vt52' || context.dialect === 'vt100') {
    return window.PasteUtil.textToBytes(text, true);
  }
  throw new RangeError("Unsupported Paste terminal dialect");
}

function getPasteTextInputServices() {
  if (pasteTextInputServices) return pasteTextInputServices;

  var bridge = window.__yapdpBridge;
  var control = window.EmulationControl;
  if (!bridge || typeof bridge.dlReceiveQueue !== 'function' ||
      typeof bridge.cancelInput !== 'function' ||
      typeof bridge.subscribeInputQueueDrained !== 'function') {
    throw new Error("The browser DL11 Text Input bridge is unavailable");
  }
  if (!control || typeof control.isPaused !== 'function' ||
      typeof control.register !== 'function') {
    throw new Error("EmulationControl is unavailable for Text Input");
  }
  if (!window.PasteCoordinator || !window.PasteClipboardAdapter) {
    throw new Error("Paste Text Input modules are not loaded");
  }

  var isPaused = function () { return control.isPaused(); };
  var registerPauseHandler = function (name, handler) {
    return control.register(name, handler);
  };
  var coordinator = window.PasteCoordinator.create({
    isPaused: isPaused,
    registerPauseHandler: registerPauseHandler,
    enqueue: function (unit, bytes, owner) {
      return bridge.dlReceiveQueue(unit, bytes, owner);
    },
    cancelInput: function (unit, owner) {
      return bridge.cancelInput(unit, owner);
    },
    subscribeQueueDrained: function (fn, unit) {
      return bridge.subscribeInputQueueDrained(fn, unit);
    }
  });

  var adapter;
  try {
    adapter = window.PasteClipboardAdapter.create({
      isPaused: isPaused,
      registerPauseHandler: registerPauseHandler,
      captureContext: capturePasteTextInputContext,
      encodeText: encodePasteTextInput,
      deliver: function (context, encoded) {
        if (context.profile === 'model33') {
          if (!encoded.accepted) {
            return Promise.resolve({ status: "rejected", reason: "off", count: 0 });
          }
          if (encoded.route === 'local') {
            if (typeof g60Console === 'undefined' || !g60Console ||
                typeof g60Console.writeChar !== 'function') {
              throw new Error("Model 33 local paper output is unavailable");
            }
            return coordinator.paste({
              unit: 0,
              route: "local",
              bytes: encoded.bytes,
              localWriter: function (code) { g60Console.writeChar(code); }
            });
          }
          return coordinator.paste({ unit: 0, bytes: encoded.bytes });
        }
        return coordinator.paste({ unit: context.unit, bytes: encoded });
      }
    });
  } catch (error) {
    coordinator.dispose();
    throw error;
  }

  pasteTextInputServices = {
    pasteText: function (text, request) {
      return adapter.pasteText(text, request);
    },
    readText: function (readText, request) {
      return adapter.read(readText, request);
    },
    dispose: function () {
      adapter.dispose();
      coordinator.dispose();
      pasteTextInputServices = null;
    }
  };
  return pasteTextInputServices;
}

function reportPasteTextInputError(error) {
  if (window.console && typeof window.console.error === 'function') {
    window.console.error("Text Input paste failed:", error);
  }
}

/**
 * rigDialect(rig) — which terminal a rig shows, from the rig itself.
 *
 * The rig states it once as data-dialect (stamped by initVT52Page from the table
 * above); everything else is derived from that. Before this the identity was
 * spread over data-artwork, three accepts* flags on the terminal objects and a
 * [data-artwork] selector in the stylesheet, and four separate leaks came out of
 * one of those copies disagreeing with another.
 *
 * A rig with no attribute predates the change: it is a DECscope.
 */
function rigDialect(rig) {
  return (rig && rig.dataset && rig.dataset.dialect) || 'vt52';
}

/** True when a rig shows the VT100 (the dialect that owns the artwork rig). */
function rigIsVt100(rig) {
  return rigDialect(rig) === 'vt100';
}

// unit -> the page that terminal lives on, filled by initVT52Page(). The live
// CONFIG switch walks the TERMINALS (units) and the special-key bar routes its
// keys by PAGE, so the mapping cannot belong to either of them.
var VT52_PAGE_BY_UNIT = {};

/**
 * installCanvasMobileKeyboard(unit, canvas, pageId) — give a canvas-mode
 * terminal the on-screen keyboard a touch device does not have.
 *
 * The bridge is an invisible textarea that never covers the CRT: tapping the
 * tube focuses it, and a real tap is what raises the system keyboard. The typed
 * bytes take the same route as a physical keystroke (bridgeSendToUnit), so the
 * CRT view is unchanged.
 *
 * Called from BOTH paths that put a terminal into canvas mode — initVT52Page()
 * and applyVT52TextMode(false). The pair matters because the CONFIG switch is
 * applied live: a terminal started in TEXT mode never runs initVT52Page's canvas
 * branch, so without this it reached canvas mode with no bridge at all and
 * tapping the tube raised no keyboard. Idempotent — the bridge is parked on the
 * canvas element, so a repeated call (every Apply) adds no second listener.
 */
function installCanvasMobileKeyboard(unit, canvas, pageId) {
  if (typeof MobileInput === 'undefined' || !MobileInput.isCoarse()) return;
  if (!canvas || canvas.__yapdpMobileBridge) return;
  var bridge = MobileInput.create({
    onBytes: function (bytes) { bridgeSendToUnit(unit, bytes); },
    // Clipboard paste is Text Input, not physical typing. Resolve the current
    // rig dialect at the gesture so a rebuilt terminal cannot retain stale
    // encoding policy in this page-lifetime mobile bridge.
    onPasteText: function (text) {
      var rig = canvas.closest ? canvas.closest('.vt52-rig') : null;
      var dialect = rig && rig.dataset && rig.dataset.dialect
        ? rig.dataset.dialect : 'vt52';
      try {
        getPasteTextInputServices().pasteText(text, { unit: unit, dialect: dialect })
          .catch(reportPasteTextInputError);
      } catch (error) {
        reportPasteTextInputError(error);
      }
    },
    // A dialect with an auto RUS/LAT follow (the 15IE) encodes each typed
    // character itself, so the on-screen keyboard sends KOI-7 bytes instead of
    // the masked `ch & 0x7F` (`0x441 & 0x7F` was a Latin 'A'). Resolved from
    // the registry on every call: the terminal may be rebuilt under the bridge.
    encodeChar: function (ch) {
      var t = (typeof window.yapdpCore !== 'undefined' && window.yapdpCore.terminals)
        ? window.yapdpCore.terminals.get(unit) : null;
      return (t && typeof t.encodeLocalKeys === 'function' && t.autoRusLat)
        ? t.encodeLocalKeys(ch) : null;
    },
    // The keyboard is now up on THIS terminal, so the special-key bar
    // (src/mobile-keys.js) must type into it rather than into whatever was
    // focused last.
    onActivate: function () {
      var target = MobileInput.findTarget(pageId);
      if (target) MobileInput.setActive(target);
    }
  });
  var tapTarget = canvas.parentElement || canvas;
  tapTarget.addEventListener('click', function () { bridge.focus(); });
  canvas.__yapdpMobileBridge = bridge;
}

function initVT52Page(unit, pageId, canvasId, textareaId, dialect) {
  var kind = TERMINAL_DIALECTS[dialect] ? dialect : 'vt52';
  var drv = TERMINAL_DIALECTS[kind];
  // The dialect's own display face: the 15IE has one that carries Cyrillic,
  // the VT100 has its own character generator, the DECscope keeps the
  // authentic bitmap VT52 face.
  var fontStack = drv.font || TERMINAL_FONT_STACKS.vt52;

  var canvas = document.getElementById(canvasId);
  if (!canvas) return;

  // Remember which page this terminal is on: the special-key bar routes its keys
  // by page, and applyVT52TextMode() walks units without knowing the pages.
  VT52_PAGE_BY_UNIT[unit] = pageId;

  // State the rig's dialect ONCE, then derive everything from it. The page
  // markup used to hard-code data-artwork on the console rig alone, so TT1/TT2
  // kept the DECscope backdrop whatever dialect they were built as — and the
  // stylesheet, the phosphor, the reverse-video switch and the key click each
  // decided "which terminal is this" on their own. One attribute now answers it
  // for all of them.
  var rigEl = canvas.closest ? canvas.closest('.vt52-rig') : null;
  if (rigEl) {
    rigEl.dataset.dialect = kind;
    // The unit lets per-terminal settings (phosphor, reverse video) find this
    // rig without knowing the page id, and even while the page is hidden.
    rigEl.dataset.unit = String(unit);
    // The artwork URL follows from the dialect, read back by the loader.
    if (kind === 'vt52') delete rigEl.dataset.artwork;
    else rigEl.dataset.artwork = drv.artwork;
  }

  var cfg = (typeof Config !== 'undefined') ? Config.get() : null;
  var textMode = !!(cfg && cfg.vt52TextMode);

  // Create a textarea for the VT52 to use as a backing store. In text mode it
  // becomes the visible "plain input" terminal (native selection + clipboard);
  // otherwise it stays hidden and only the authentic canvas CRT is shown. It is
  // inserted as a sibling of the canvas inside .vt52-crt so the CRT bezel and
  // the scanline overlays (pointer-events: none) keep framing the input.
  var crt = canvas.parentElement;
  var textarea = document.createElement('textarea');
  textarea.id = textareaId;
  textarea.className = 'vt52-textarea';
  textarea.setAttribute('autocomplete', 'off');
  textarea.setAttribute('autocorrect', 'off');
  textarea.setAttribute('autocapitalize', 'off');
  textarea.setAttribute('spellcheck', 'false');
  textarea.style.display = textMode ? 'block' : 'none';
  (crt || document.body).appendChild(textarea);

  // Input target for the special-key bar (src/mobile-keys.js): one per page,
  // whichever rendering path this terminal is in. In text mode the visible
  // textarea holds the keyboard, in canvas mode the invisible bridge does —
  // focus() picks the live one, and the bytes take the physical path either way.
  var pageTarget = (typeof MobileInput !== 'undefined') ? MobileInput.registerTarget({
    id: 'vt52:' + unit,
    pageId: pageId,
    unit: unit,
    send: function (bytes) { bridgeSendToUnit(unit, bytes); },
    focus: function () {
      var t = (typeof window.vt52Get === 'function') ? window.vt52Get(unit) : null;
      if (t && !t.allowCanvas) { textarea.focus(); return; }
      var b = canvas.__yapdpMobileBridge;
      if (b) b.focus();
    }
  }) : null;
  textarea.addEventListener('focus', function () {
    if (pageTarget) MobileInput.setActive(pageTarget);
  });

  // The cabinet is the artwork (assets/vt52.svg in .vt52-backdrop): the page
  // no longer builds a CSS shell around the tube, so .vt52-crt sits inside
  // .vt52-terminal and the artwork's Screen marker decides where it lands.

  // Initialize the VT52 terminal. In text mode the screen buffer is rendered
  // through the visible textarea; in canvas mode through the CRT canvas.
  var initialize = drv.initialize();
  if (typeof initialize !== 'function') return;
  initialize(unit, function (unit, bytes) {
    bridgeSendToUnit(unit, bytes);
  }, textarea, canvas, {
    allowCanvas: !textMode,
    noHardcopyFallback: true,
    fontSize: 20,
    fontFamily: fontStack,
    cols: 80,
    rows: 24,
    // The 15IE's KOI-7 N2 switch (see Config.ie15N2), per terminal. Other
    // dialects ignore the option: their constructors only read the keys they
    // know.
    n2Mode: !!(cfg && (Array.isArray(cfg.ie15N2) ? cfg.ie15N2[unit] : cfg.ie15N2))
  });

  // Native textarea paste is operator Text Input: capture this terminal's
  // profile/layout now, encode through its text policy, then deliver with
  // pause-aware bounded DL11 backpressure. Canvas Ctrl+V remains a separate
  // migration stage.
  textarea.addEventListener('paste', function (e) {
    e.preventDefault();
    var text = (e.clipboardData || window.clipboardData).getData('text');
    if (!text) return;
    try {
      getPasteTextInputServices().pasteText(text, { unit: unit, dialect: kind })
        .catch(reportPasteTextInputError);
    } catch (error) {
      reportPasteTextInputError(error);
    }
  });

  // Allow the native context menu on this textarea only, so right-click paste
  // works; the page-wide block in contextmenu.js stays untouched elsewhere.
  textarea.addEventListener('contextmenu', function (e) { e.stopPropagation(); });

  // Double click on the screen toggles zoom, exactly like the floating button
  // (see Vt52Zoom.toggleUnit).
  //
  // Counted from click events rather than taken from 'dblclick': the tube is a
  // canvas with user-select:none, and Chrome does not raise a dblclick over it
  // (measured — two real clicks arrive, dblclick never does). Counting two
  // clicks inside DBLCLICK_MS is the same gesture with no dependency on the
  // browser's own double-click detection.
  var DBLCLICK_MS = 400;
  var lastClickAt = 0;
  var onScreenClick = function (ev) {
    if (typeof Vt52Zoom === 'undefined' || typeof Vt52Zoom.toggleUnit !== 'function') return;
    // The handler is parked on BOTH the tube box (.vt52-crt) and the textarea,
    // and the textarea is a CHILD of that box. In text mode one physical click
    // is therefore delivered twice — the textarea's own handler, then the same
    // event bubbling to the box — so every single click was counted as the
    // second of a pair and the zoom flipped on each press. Stamp the event
    // object, which is the one thing both deliveries share.
    if (ev.__yapdpZoomClick) return;
    ev.__yapdpZoomClick = true;
    // Never steal a click that landed on a control.
    if (ev.target && ev.target.closest && ev.target.closest('button, a, input, select')) return;
    var now = (typeof performance !== 'undefined' && performance.now)
        ? performance.now() : Date.now();
    if (now - lastClickAt <= DBLCLICK_MS) {
      lastClickAt = 0;          // consume the pair so a third click starts over
      ev.preventDefault();
      Vt52Zoom.toggleUnit(unit);
    } else {
      lastClickAt = now;
    }
  };
  var crtBox = canvas.parentElement;
  if (crtBox) crtBox.addEventListener('click', onScreenClick);
  textarea.addEventListener('click', onScreenClick);

  // Install keyboard handler for this page.
  installVT52Keyboard(unit, pageId, kind);

  // Force terminal into screen mode with the right element visible immediately.
  // Without this, the terminal starts in hardcopy mode (output to the textarea)
  // and only switches to screen mode upon receiving an escape sequence.
  var term = (drv.get() || function () { })(unit);
  if (term) {
    // Keep a reference to the terminal's built-in key handler: text mode wraps
    // it for native-clipboard behaviour, canvas mode silences it (the global
    // installVT52Keyboard() handles keys there).
    term._builtinKey = term.handleKey.bind(term);
    term.modes.screen = true;
    term.rows = 24;
    term.cols = 80;
    term.clearScreen();

    if (textMode) {
      // Plain textarea terminal: native clipboard and text selection. Mirror the
      // authentic 4:3 canvas CRT onto the textarea (logical grid + scaleX).
      term.allowCanvas = false;
      canvas.style.display = 'none';
      textarea.style.display = 'block';
      applyVT52TextGeometry(term);
      // Keep the terminal's built-in key handler so typing reaches the emulator,
      // but let Ctrl+V always fall through to the native paste (the paste
      // listener routes it into the emulator) and Ctrl+C copy when a selection
      // exists, mirroring Windows Terminal; otherwise Ctrl+C stays ^C.
      term.handleKey = makeTextModeKeyHandler(term, textarea);
      textarea.focus();
    } else {
      // Canvas CRT terminal.
      term.allowCanvas = true;
      textarea.style.display = 'none';
      canvas.style.display = 'block';
      canvas.focus();

      // Size canvas to match font metrics for 80x24 (plus the inner margin).
      // resizeCanvas() keeps the geometry (grid + screenPadding) in one place.
      var charW = term.canvas.charWidth;
      if (charW > 0) {
        term.resizeCanvas();
        term.renderCanvas();
      }

      // Disable vt52's built-in keydown handler on the canvas to avoid
      // double-sending; the global installVT52Keyboard() captures physical
      // keyboard input instead. In text mode the built-in handler is kept so
      // typing into the focused textarea reaches the emulator.
      term.handleKey = function () { };

      // Touch devices have no physical keyboard: tapping the tube raises the
      // system keyboard through the shared bridge (see
      // installCanvasMobileKeyboard — applyVT52TextMode(false) installs the
      // same one when the CONFIG switch turns text mode off).
      installCanvasMobileKeyboard(unit, canvas, pageId);
    }
  }

  // Apply the dialect's webfont once the browser has loaded it. The terminal
  // is first measured with the fallback so the page never blocks on the font
  // fetch; setFont() re-measures the cell width from "M", re-sizes the CRT
  // canvas and repaints. In text mode the <textarea> grid is mirrored to the
  // new metrics too (the CSS font-family picks the font up by itself, so no
  // DOM re-render is needed there).
  loadTerminalFont(fontStackFamily(fontStack)).then(function () {
    var t = (typeof window.vt52Get === 'function') ? window.vt52Get(unit) : null;
    if (!t || typeof t.setFont !== 'function') return;
    t.setFont(fontStack);
    if (t.textArea && t.textArea.style.display !== 'none') {
      // After the webfont re-measures the cell width, re-apply the mirrored
      // 4:3 textarea geometry (logical grid + scaleX + tube size).
      applyVT52TextGeometry(t);
    }
  });
}

// ==================================================================
// Optional audible key click, for the VT100 only.
//
// The click is the VT100's own setting; the DECscope's keyboard was mechanical,
// and the click this project used to offer the VT52 was period flavour rather
// than emulation. The unit therefore travels with the call (see handleKey in
// terminal-core.js and installVT52Keyboard here) and the hook asks that terminal
// whether it takes a click at all — the dialects share one registry, so the unit
// is the only reliable way to know who is typing.
//
// Synthesized with Web Audio (no binary asset needed). The CONFIG "keyClick"
// setting is checked live on every keystroke.
// ==================================================================
// VT100 key click — routed through the shared Audio Engine.
(function installKeyClick() {
  window.playKeyClick = function (unit) {
    var cfg = (typeof Config !== 'undefined') ? Config.get() : null;
    if (!cfg || cfg.mute) return;
    var enabled = Array.isArray(cfg.keyClick)
        ? !!cfg.keyClick[unit]
        : !!cfg.keyClick;
    if (!enabled) return;
    var t = (typeof unit === 'number' &&
             typeof window.yapdpCore !== 'undefined' && window.yapdpCore.terminals)
        ? window.yapdpCore.terminals.get(unit) : null;
    if (!t || !t.acceptsKeyClick || !window.yapdpAudio) return;
    window.yapdpAudio.play('terminals', function (ctx, bus, now) {
      var osc = ctx.createOscillator();
      var gain = ctx.createGain();
      osc.type = 'square';
      osc.frequency.value = 2000;
      gain.gain.setValueAtTime(0.06, now);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.03);
      osc.connect(gain);
      gain.connect(bus);
      osc.start(now);
      osc.stop(now + 0.03);
      osc.onended = function () {
        try { osc.disconnect(); gain.disconnect(); } catch (err) {}
      };
    });
  };
})();

// ==================================================================
// ==================================================================
// Shared mechanical sound recipes. Every source is routed through the
// page-wide Audio Engine; no UI module owns an AudioContext or connects
// directly to AudioContext.destination.
// ==================================================================
function playMechanicalTicks(busName, ticks) {
  var audio = window.yapdpAudio;
  if (!audio) return false;
  return audio.play(busName, function (ctx, bus, now) {
    var noise = audio.getNoiseBuffer();
    if (!noise) return;
    ticks.forEach(function (tick) {
      var at = now + tick[0];
      var duration = tick[4];
      var source = ctx.createBufferSource();
      var filter = ctx.createBiquadFilter();
      var gain = ctx.createGain();
      source.buffer = noise;
      filter.type = 'bandpass';
      filter.frequency.value = tick[2];
      filter.Q.value = tick[3];
      gain.gain.setValueAtTime(tick[1], at);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + duration);
      source.connect(filter);
      filter.connect(gain);
      gain.connect(bus);
      source.onended = function () {
        try { source.disconnect(); filter.disconnect(); gain.disconnect(); } catch (err) {}
      };
      source.start(at);
      source.stop(at + duration);
    });
  });
}

// Front-panel clicks follow the richer Night Shift transient: a short,
// descending triangular mechanical resonance, a filtered contact-noise layer,
// and a quieter delayed return tick. Keep the recipe in yaPDP's shared engine;
// only the timbre is borrowed, not Night Shift's scene/input code.
function playPanelTransient(amount, bodyFrequency) {
  var audio = window.yapdpAudio;
  if (!audio || amount <= 0) return false;
  var pitch = 0.91 + Math.random() * 0.19;

  return audio.play('panel', function (ctx, bus, now) {
    var noise = audio.getNoiseBuffer();

    function makeEnvelope(level, duration, delay) {
      var gain = ctx.createGain();
      var start = now + delay;
      var end = start + duration;
      gain.gain.setValueAtTime(0, start);
      gain.gain.linearRampToValueAtTime(level * amount * 0.5,
        start + Math.min(duration * 0.15, 0.035));
      gain.gain.exponentialRampToValueAtTime(0.00003, end);
      gain.connect(bus);
      return { gain: gain, start: start, end: end };
    }

    function tone(from, to, level, duration, delay) {
      var env = makeEnvelope(level, duration, delay || 0);
      var osc = ctx.createOscillator();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(from * pitch, env.start);
      osc.frequency.exponentialRampToValueAtTime(to * pitch, env.end);
      osc.connect(env.gain);
      osc.onended = function () {
        try { osc.disconnect(); env.gain.disconnect(); } catch (err) {}
      };
      osc.start(env.start);
      osc.stop(env.end + 0.005);
    }

    function contact(from, to, level, duration) {
      if (!noise) return;
      var env = makeEnvelope(level, duration, 0);
      var source = ctx.createBufferSource();
      var filter = ctx.createBiquadFilter();
      source.buffer = noise;
      filter.type = 'bandpass';
      filter.Q.value = 0.88;
      filter.frequency.setValueAtTime(from * pitch, env.start);
      filter.frequency.exponentialRampToValueAtTime(to * pitch, env.end);
      source.connect(filter);
      filter.connect(env.gain);
      source.onended = function () {
        try { source.disconnect(); filter.disconnect(); env.gain.disconnect(); } catch (err) {}
      };
      source.start(env.start, Math.random() * Math.max(0, noise.duration - duration));
      source.stop(env.end + 0.005);
    }

    // The main click has a little body and a soft, non-metallic contact layer.
    tone(710, 138, 0.177, 0.046, 0);
    contact(3300, 1300, 0.32, 0.051);
    tone(480, 190, 0.078, 0.044, 0.042);

    // Rockers have a lower mechanical thunk beneath the shared contact click.
    if (bodyFrequency) tone(bodyFrequency, 91, 0.115, 0.061, 0);
  });
};

// Rotary selectors keep yaPDP's original three-detent mechanical click:
// release, engage the next detent, then settle. The richer transient is used
// for the rocker and momentary controls, not the rotary indexer.
window.playSwitchClick = function () {
  var cfg = (typeof Config !== 'undefined') ? Config.get() : null;
  if (cfg && cfg.mute) return;
  playMechanicalTicks('panel', [
    [0,     0.14, 3800, 2.4, 0.010],
    [0.026, 0.20, 3000, 2.2, 0.012],
    [0.052, 0.10, 4300, 2.6, 0.009]
  ]);
};

// Latching data/address rocker: the low mechanical body makes the action feel
// like a physical switch rather than a pair of dry high-frequency ticks.
window.playPanelToggle = function () {
  var cfg = (typeof Config !== 'undefined') ? Config.get() : null;
  if (cfg && cfg.mute) return;
  playPanelTransient(0.25, 365);
};

// Momentary switches have distinct press and spring-return events. The return
// is deliberately quieter, as in the Night Shift panel interaction.
window.playPanelPress = function () {
  var cfg = (typeof Config !== 'undefined') ? Config.get() : null;
  if (cfg && cfg.mute) return;
  playPanelTransient(0.25, 313);
};
window.playPanelRelease = function () {
  var cfg = (typeof Config !== 'undefined') ? Config.get() : null;
  if (cfg && cfg.mute) return;
  playPanelTransient(0.25, 0);
};

// Model 33 ASR reader ratchet and punch solenoids are independent one-shots.
window.playReaderRatchet = function () {
  var cfg = (typeof Config !== 'undefined') ? Config.get() : null;
  if (cfg && cfg.mute) return;
  playMechanicalTicks('peripherals', [
    [0,     0.12, 3400, 2.6, 0.009],
    [0.016, 0.10, 2900, 2.4, 0.010],
    [0.032, 0.07, 2400, 2.2, 0.011]
  ]);
};
window.playPunchClick = function () {
  var cfg = (typeof Config !== 'undefined') ? Config.get() : null;
  if (cfg && cfg.mute) return;
  playMechanicalTicks('peripherals', [
    [0,     0.30, 1900, 2.2, 0.014],
    [0.010, 0.22, 3100, 2.8, 0.010]
  ]);
};
window.playPunchQuiet = function () {
  var cfg = (typeof Config !== 'undefined') ? Config.get() : null;
  if (cfg && cfg.mute) return;
  playMechanicalTicks('peripherals', [
    [0,     0.05, 3000, 2.4, 0.009],
    [0.018, 0.04, 2600, 2.2, 0.010]
  ]);
};

// VT52/VT100 bell: preserve the three-partial mechanical bell and visual fallback.
window.playBell = function () {
  var cfg = (typeof Config !== 'undefined') ? Config.get() : null;
  if (cfg && cfg.mute) return false;
  var audio = window.yapdpAudio;
  if (!audio) return false;
  return audio.play('terminals', function (ctx, bus, now) {
    [[880, 0.5], [1760, 0.25], [2637, 0.12]].forEach(function (partial) {
      var osc = ctx.createOscillator();
      var gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = partial[0];
      gain.gain.setValueAtTime(0.08 * partial[1], now);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.4);
      osc.connect(gain);
      gain.connect(bus);
      osc.onended = function () {
        try { osc.disconnect(); gain.disconnect(); } catch (err) {}
      };
      osc.start(now);
      osc.stop(now + 0.4);
    });
  });
};

// ---- Sidebar visibility according to the configuration ----
function setNavVisible(page, visible) {
  var btn = document.querySelector('.nav-btn[data-page="' + page + '"]');
  if (btn) {
    if (visible) btn.classList.remove('hidden');
    else btn.classList.add('hidden');
  }
}

function applyVisibility() {
  var cfg = (typeof Config !== 'undefined') ? Config.get() : null;
  if (!cfg) return;
  // The video terminals share the vt52-console page (a VT100 is a VT52
  // superset, the 15IE shares the grammar, and that page holds the cabinet +
  // canvas every video dialect uses).
  setNavVisible('teletype', cfg.consoleType === 'teletype');
  setNavVisible('vt52-console',
    cfg.consoleType === 'vt52' || cfg.consoleType === 'ie15' ||
    cfg.consoleType === 'vt100');
  setNavVisible('vt52', cfg.userTerminals >= 1);
  setNavVisible('vt52-2', cfg.userTerminals >= 2);
  setNavVisible('printer', cfg.printer);
  setNavVisible('vt11', cfg.vt11);
}

// Toggle the PDP-11 photo backdrop on body. The 'no-photo-bg' class restores
// the plain dark background (see css/pdp11.css).
function applyPhotoBackdrop(enabled) {
  document.body.classList.toggle('no-photo-bg', !enabled);
}

// Toggle the pure-CSS CRT simulation on body. The 'crt-effects' class drives
// the VT52 flicker/roll overlays (see css/pdp11.css); disabling it restores
// the static scanline-only tube.
function applyCRTEffects(enabled) {
  document.body.classList.toggle('crt-effects', !!enabled);
}

// Apply the configured reverse-video mode to every live VT52 terminal
// (console + user terminals). Non-canvas terminals simply ignore it.
function vt52TerminalForUnit(unit) {
  return (typeof window.yapdpCore !== 'undefined' && window.yapdpCore.terminals)
      ? window.yapdpCore.terminals.get(unit) : null;
}

// The .vt52-rig of a terminal unit, even when its page is hidden. initVT52Page
// stamps dataset.unit on the rig; the page-id fallback covers markup built
// before that attribute existed.
var VT52_RIG_PAGE_IDS = ['page-vt52-console', 'page-vt52', 'page-vt52-2'];
function vt52RigForUnit(unit) {
  if (typeof document === 'undefined') return null;
  var rigs = document.querySelectorAll('.vt52-rig[data-unit]');
  for (var i = 0; i < rigs.length; i++) {
    if (Number(rigs[i].dataset.unit) === unit) return rigs[i];
  }
  var page = document.getElementById(VT52_RIG_PAGE_IDS[unit]);
  return (page && page.querySelector) ? page.querySelector('.vt52-rig') : null;
}

/**
 * applyTerminalPhosphor(listOrScalar) — light the VT100 tubes with the chosen
 * phosphor, per terminal [console TT0, TTY1, TTY2].
 *
 * Only the VT100 takes the option: the VT52 was never offered another phosphor,
 * and its dialect pins p4 through powerOnState(), so a value pushed here is
 * ignored by a DECscope on its own. The three tubes are p4 white, p1 green and
 * p3 amber — the LATER phosphor (the VT220 era and after; a DEC factory option
 * from the VT300 series, never a VT100 one). The stylesheet reads the rig's own
 * data-phosphor attribute, because it paints the tube's surround and the
 * plain-text field — the canvas paints the glyphs, and if only one side moved
 * the picture would come apart. Anything unrecognised falls back to p4, so a
 * hand-edited config cannot leave the canvas and the stylesheet on two tubes.
 * A legacy scalar applies the same tube to every slot; an array is per slot.
 */
function applyTerminalPhosphorSlot(unit, name) {
  var phosphor = (name === 'p1' || name === 'p3') ? name : 'p4';
  // Every dialect shares ONE registry (window.yapdpCore.terminals), so ask the
  // terminal whether it takes a phosphor at all: the VT100 dialect says yes,
  // the VT52 does not implement it, so it is left on P4.
  var t = vt52TerminalForUnit(unit);
  if (t && t.acceptsPhosphor && typeof t.setPhosphor === 'function') {
    t.setPhosphor(phosphor);
  }
  var rig = vt52RigForUnit(unit);
  if (rig && rig.dataset) rig.dataset.phosphor = phosphor;
}

function applyTerminalPhosphor(listOrScalar) {
  var isList = Array.isArray(listOrScalar);
  for (var u = 0; u <= 2; u++) {
    applyTerminalPhosphorSlot(u, isList ? listOrScalar[u] : listOrScalar);
  }
  // A legacy body[data-phosphor] from an older build would repaint every tube
  // with one choice; the rigs carry their own attribute now.
  if (typeof document !== 'undefined' && document.body &&
      document.body.hasAttribute && document.body.hasAttribute('data-phosphor')) {
    document.body.removeAttribute('data-phosphor');
  }
}

function applyVT52ReverseVideoSlot(unit, enabled) {
  // The canvas renderer swaps its own fg/bg (see setReverseVideo in the engine);
  // the tube AROUND the canvas is styled from CSS, so a class on the DECscope
  // rig tells the stylesheet to flip --vt52-bg/--vt52-fg with it.
  //
  // Reverse video is the DECscope's OWN panel switch — the VT100 has no such
  // control. Ask the terminal whether it takes the switch at all: the terminals
  // share one registry, so vt52Get(u) also returns a VT100 sitting on that unit.
  var t = vt52TerminalForUnit(unit);
  if (!t || !t.acceptsReverseVideo) return;   // the VT100 has no such switch
  if (typeof t.setReverseVideo === 'function') t.setReverseVideo(!!enabled);
  var rig = vt52RigForUnit(unit);
  if (!rig) return;
  if (rig.dataset && rig.dataset.dialect === 'vt100') return;
  rig.classList.toggle('reverse-video', !!enabled);
  // The dataset carries the applied flag per rig, so a page change can keep
  // the class in step without a body-wide flag.
  if (rig.dataset) rig.dataset.reverseVideo = enabled ? '1' : '0';
}

function applyVT52ReverseVideo(listOrScalar) {
  // A legacy scalar keeps flipping every accepting unit (the e2e suite calls
  // it with a boolean); an array carries one flag per slot.
  var isList = Array.isArray(listOrScalar);
  for (var u = 0; u <= 2; u++) {
    applyVT52ReverseVideoSlot(u, isList ? listOrScalar[u] : listOrScalar);
  }
  // Vt52Zoom owns re-stamping on page changes; ask it to re-read the per-rig
  // flags now so a hidden page is caught up too.
  if (typeof Vt52Zoom !== 'undefined' && typeof Vt52Zoom.applyReverseVideo === 'function') {
    Vt52Zoom.applyReverseVideo();
  }
}

// KOI-7 N2 for the 15IE-00-013: one character register with no SO/SI shift
// codes. A configuration switch, not guest state, so it is pushed into the
// matching live 15IE slot and takes effect without a reboot. The flag is the
// dialect's own — the DECscope and the VT100 never declare it, so they are
// skipped. A legacy scalar still broadcasts to all slots.
function applyIE15N2Slot(unit, enabled) {
  var t = vt52TerminalForUnit(unit);
  if (!t || typeof t.n2 !== 'boolean') return;   // not a 15IE-00-013
  t.n2 = !!enabled;
}

function applyIE15N2Mode(listOrScalar) {
  var isList = Array.isArray(listOrScalar);
  for (var u = 0; u <= 2; u++) {
    applyIE15N2Slot(u, isList ? listOrScalar[u] : listOrScalar);
  }
}

// Build the text-mode key handler for a VT52 terminal: the terminal's built-in
// handler routes typing to the emulator, but Ctrl+V always falls through to the
// native paste (routed by the textarea paste listener) and Ctrl+C copies when a
// selection exists, mirroring Windows Terminal; otherwise Ctrl+C stays ^C
// (interrupt), which interactive DEC software relies on.
function makeTextModeKeyHandler(term, ta) {
  var builtin = (typeof term._builtinKey === 'function')
      ? term._builtinKey
      : term.handleKey.bind(term);
  return function (ev) {
    if (window.EmulationControl && window.EmulationControl.isPaused()) return;
    var codeV = ev.keyCode || ev.which;
    var isPaste = ev.ctrlKey && (ev.key === 'v' || ev.key === 'V' || codeV === 86);
    var isCopy = ev.ctrlKey && (ev.key === 'c' || ev.key === 'C' || codeV === 67);
    if (isPaste) return; // native paste (routed by the textarea paste listener)
    if (isCopy && (ta.selectionEnd - ta.selectionStart) > 0) return; // native copy
    // Mirror the canvas path: a dialect with an auto RUS/LAT follow recodes
    // the character (and may move the switch) before the built-in handler
    // masks it. done in the app wrapper, not in terminal-core.js, so the
    // VT52/VT100 and teletype paths are untouched.
    if (typeof term.encodeLocalKeys === 'function' &&
        typeof ev.key === 'string' && ev.key.length === 1 &&
        (!ev.ctrlKey || ev.altKey) && !ev.metaKey) {
      var seq = term.encodeLocalKeys(ev.key);
      if (Array.isArray(seq)) {
        if (seq.length) {
          if (typeof window.playKeyClick === 'function') window.playKeyClick(term.unit);
          term.receiveRoutine(term.unit, seq);
        }
        ev.preventDefault();
        return;
      }
    }
    builtin(ev);
  };
}

// ---- Mirror the authentic 4:3 canvas geometry onto the text-mode <textarea> ----
// The textarea keeps its logical 80x24 grid (so monospace text still lays out
// in 80 columns) and is then squeezed to the 4:3 tube with the same horizontal
// scale the canvas path applies via ctx.setTransform (gridMetrics in vt52.js).
// The .vt52-crt is pinned to the visible footprint so the cabinet and the
// auto-scaler (installVT52Scaling) measure the same proportions as the canvas.
function applyVT52TextGeometry(t) {
  if (!t || typeof t.gridMetrics !== 'function') return;
  var m = t.gridMetrics();
  if (!m || m.logicalW <= 0) return;
  if (t.textArea) {
    t.textArea.style.width = m.logicalW + 'px';
    t.textArea.style.height = m.logicalH + 'px';
    t.textArea.style.transformOrigin = 'left top';
    t.textArea.style.transform = (m.scaleX < 1) ? 'scaleX(' + m.scaleX + ')' : '';
  }
  // The tube's BOX is owned by the artwork: .vt52-crt is absolutely positioned
  // on the Screen marker (see css/pdp11.css, .vt52-crt), so writing a px size
  // here would override that geometry with inline styles (they win over any
  // rule) and the canvas would sit outside the glass. The textarea keeps the
  // grid instead (see below), which is what the eye reads in text mode.
}

// ---- Undo the text-mode geometry when switching back to the canvas CRT ----
function clearVT52TextGeometry(t) {
  if (!t) return;
  if (t.textArea) {
    t.textArea.style.transform = '';
  }
  // Nothing to undo on the tube: its box comes from the Screen marker and is
  // never written inline (see applyVT52TextGeometry).
}

// Apply the configured text-mode preference to every live VT52 terminal
// (console + user terminals). When enabled each terminal renders through its
// visible <textarea>, giving native text selection and Windows Clipboard
// (Ctrl+C / Ctrl+V / right-click paste) for fast source-code entry; otherwise
// the authentic canvas CRT is shown again. The DOM elements are created by
// initVT52Page() (textarea is a sibling of the canvas inside .vt52-crt).
function applyVT52TextMode(enabled) {
  enabled = !!enabled;
  for (var u = 0; u <= 2; u++) {
    var t = (typeof window.vt52Get === 'function') ? window.vt52Get(u) : null;
    if (!t) continue;
    var canvas = t.screenCanvas;
    var ta = t.textArea;
    if (!canvas || !ta) continue;
    if (enabled) {
      t.allowCanvas = false;
      canvas.style.display = 'none';
      ta.style.display = 'block';
      // Restore the text-mode key handler so typing reaches the emulator and
      // Ctrl+V / Ctrl+C behave like Windows Terminal (native clipboard).
      if (typeof t._builtinKey === 'function') t.handleKey = makeTextModeKeyHandler(t, ta);
      // Mirror the authentic 4:3 canvas CRT onto the textarea (logical grid +
      // horizontal scaleX), keeping the tube the same proportions as the canvas.
      applyVT52TextGeometry(t);
      if (typeof ta.focus === 'function') ta.focus();
    } else {
      t.allowCanvas = true;
      ta.style.display = 'none';
      canvas.style.display = 'block';
      // Drop the text-mode squeeze so the canvas path fully controls the tube.
      clearVT52TextGeometry(t);
      // Size the canvas to the current grid first: the buffer may still hold
      // the raw HTML attribute dimensions (672x504) when the terminal was
      // started in text mode and initVT52Page's canvas branch never ran, which
      // would otherwise render a squashed, wide-flat CRT. resizeCanvas() is
      // idempotent, so re-sizing an already-correct canvas is harmless.
      if (typeof t.resizeCanvas === 'function') t.resizeCanvas();
      // Canvas mode relies on the global installVT52Keyboard() handler, so the
      // terminal's built-in keydown listener is silenced to avoid double
      // sending (mirrors initVT52Page's canvas branch).
      t.handleKey = function () { };
      if (typeof canvas.focus === 'function') canvas.focus();
      // The tube is interactive again: a touch device needs the on-screen
      // keyboard bridge here too, because a terminal that STARTED in text mode
      // never ran initVT52Page's canvas branch. No-op for every other terminal
      // (and for a desktop) — see the guard inside the helper.
      installCanvasMobileKeyboard(u, canvas, VT52_PAGE_BY_UNIT[u]);
    }
    // Redraw the whole screen in the newly active rendering path.
    if (typeof t.render === 'function') t.render(true);
  }
}

// ---- Leaving the CONFIG page with uncommitted changes ----
// Confirmation dialog reusing the shared modal overlay style (modal-* classes,
// see css/pdp11.css) so it matches the first-run hint. onLeave() runs when the
// user confirms leaving; onStay() when they cancel or click the backdrop.
var __configLeaveCallbacks = { onLeave: null, onStay: null };
var __configLeaveOverlay = null;

window.configConfirmLeave = function (onLeave, onStay) {
  __configLeaveCallbacks.onLeave = onLeave || null;
  __configLeaveCallbacks.onStay = onStay || null;
  if (!__configLeaveOverlay) {
    __configLeaveOverlay = document.createElement('div');
    __configLeaveOverlay.id = 'config-leave-overlay';
    __configLeaveOverlay.className = 'modal-overlay';
    __configLeaveOverlay.innerHTML =
      '<div class="modal-box">' +
        '<span class="modal-title">Unapplied configuration</span>' +
        '<p class="modal-intro">You have uncommitted configuration changes. ' +
        'Press Apply on the Config page to commit them before leaving.</p>' +
        '<button type="button" class="modal-close" data-leave-action="stay">Stay</button>' +
        '<button type="button" class="modal-close" data-leave-action="leave">Leave</button>' +
        '<button type="button" class="modal-close" data-leave-action="apply-leave">Apply & Leave</button>' +
      '</div>';
    __configLeaveOverlay.addEventListener('click', function (e) {
      var action = e.target.getAttribute && e.target.getAttribute('data-leave-action');
      var cb = __configLeaveCallbacks;
      if (action === 'apply-leave') {
        // Commit the pending changes through the form's own Apply button and
        // then leave the page (switchPage runs as the onLeave callback).
        __configLeaveOverlay.classList.remove('visible');
        var applyBtn = document.getElementById('config-apply');
        if (applyBtn) applyBtn.click();
        if (cb.onLeave) cb.onLeave();
      } else if (action === 'leave') {
        __configLeaveOverlay.classList.remove('visible');
        if (cb.onLeave) cb.onLeave();
      } else if (action === 'stay' || e.target === __configLeaveOverlay) {
        __configLeaveOverlay.classList.remove('visible');
        if (cb.onStay) cb.onStay();
      }
    });
    document.body.appendChild(__configLeaveOverlay);
  }
  __configLeaveOverlay.classList.add('visible');
};

// ---- CONFIG / Storage page tabs: switch between the grouped panels ----
// One tab list per .config-tabs container (the CONFIG page and the Storage
// page), so both tab sets share the same markup, styling and behaviour.
function initConfigTabs() {
  document.querySelectorAll('.config-tabs').forEach(function (container) {
    // A tab set can be NESTED inside another one's panel: the Equipment panel
    // splits its devices into Console / TTY1 / TTY2 / Printer / Vector display
    // with the same classes. Take only THIS container's own bar (a direct
    // child), or the outer set would also toggle the nested panels and both
    // handlers would fight over the same aria-controls list.
    var bar = null;
    for (var b = 0; b < container.children.length; b++) {
      if (container.children[b].classList.contains('config-tab-bar')) {
        bar = container.children[b];
        break;
      }
    }
    if (!bar) return;
    var tabs = bar.querySelectorAll('.config-tab');
    if (!tabs.length) return;

    // Only the Storage tab set keeps its selection across page switches and
    // reloads; CONFIG always starts on its first tab. The choice is a
    // per-tab convenience, not machine state.
    var storageTabKey = (typeof container.closest === 'function' &&
      container.closest('#page-storage')) ? 'yapdp.storage.tab' : null;

    function indexOf(tab) {
      for (var i = 0; i < tabs.length; i++) {
        if (tabs[i] === tab) return i;
      }
      return -1;
    }

    function selectTab(tab, silent) {
      for (var i = 0; i < tabs.length; i++) {
        var t = tabs[i];
        var active = (t === tab);
        t.classList.toggle('active', active);
        t.setAttribute('aria-selected', active ? 'true' : 'false');
        t.tabIndex = active ? 0 : -1;
        var panel = document.getElementById(t.getAttribute('aria-controls'));
        if (panel) panel.classList.toggle('active', active);
      }
      if (tab && !silent) tab.focus();
      if (storageTabKey && tab) {
        try {
          var key = tab.getAttribute('data-config-tab');
          if (key) sessionStorage.setItem(storageTabKey, key);
        } catch (e) { /* storage unavailable: the tab choice is cosmetic */ }
      }
    }

    for (var j = 0; j < tabs.length; j++) {
      tabs[j].addEventListener('click', function () { selectTab(this); });
    }

    // Arrow-key navigation within the tab list (WAI-ARIA tabs pattern).
    for (var k = 0; k < tabs.length; k++) {
      tabs[k].addEventListener('keydown', function (e) {
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
        e.preventDefault();
        var idx = indexOf(this);
        var next = (e.key === 'ArrowRight') ? idx + 1 : idx - 1;
        if (next < 0) next = tabs.length - 1;
        if (next >= tabs.length) next = 0;
        selectTab(tabs[next]);
      });
    }

    // Restore the Storage tab the operator last used; an unknown or absent
    // value keeps the markup default (the first tab, Images).
    if (storageTabKey) {
      var saved = null;
      try { saved = sessionStorage.getItem(storageTabKey); } catch (e) { /* ignore */ }
      var restored = null;
      for (var r = 0; r < tabs.length; r++) {
        if (tabs[r].getAttribute('data-config-tab') === saved) {
          restored = tabs[r];
          break;
        }
      }
      selectTab(restored || tabs[0], true);
    }
  });
}

// ---- CONFIG page: collapsed parameter hints -------------------------------
// Long notes live in .config-hint--tip behind a small .config-info button.
// A mouse previews them on hover and pins them on click; keyboard focus opens
// them; touch taps toggle them. Only one hint is open at a time and Escape or
// an outside tap closes it. The note stays in the DOM as the trigger's
// aria-describedby target, so screen readers still get the full description.
function initConfigHints() {
  var page = document.getElementById('page-config');
  if (!page) return;

  function triggerOf(target) {
    var el = target;
    while (el && el !== page) {
      if (el.classList && el.classList.contains('config-info')) return el;
      el = el.parentNode;
    }
    return null;
  }

  function hintFor(btn) {
    var id = btn.getAttribute('aria-describedby');
    return id ? document.getElementById(id) : null;
  }

  function closeHint(btn) {
    var hint = hintFor(btn);
    if (!hint) return;
    hint.classList.remove('is-open');
    hint._pinned = false;
    btn.setAttribute('aria-expanded', 'false');
  }

  function closeAll(except) {
    var open = page.querySelectorAll('.config-hint--tip.is-open');
    for (var i = 0; i < open.length; i++) {
      if (open[i] === except) continue;
      var id = open[i].id;
      var btn = id ? page.querySelector('.config-info[aria-describedby="' + id + '"]') : null;
      if (btn) closeHint(btn);
      else open[i].classList.remove('is-open');
    }
  }

  function openHint(btn, pinned) {
    var hint = hintFor(btn);
    if (!hint) return;
    closeAll(hint);
    hint.classList.add('is-open');
    hint._pinned = !!pinned;
    btn.setAttribute('aria-expanded', 'true');
  }

  // Mouse hover previews the note; leaving closes an unpinned preview.
  page.addEventListener('pointerover', function (e) {
    if (e.pointerType && e.pointerType !== 'mouse') return;
    var btn = triggerOf(e.target);
    if (!btn) return;
    var hint = hintFor(btn);
    if (!hint || hint.classList.contains('is-open')) return;
    openHint(btn, false);
  });

  page.addEventListener('pointerout', function (e) {
    if (e.pointerType && e.pointerType !== 'mouse') return;
    var btn = triggerOf(e.target);
    if (!btn) return;
    var hint = hintFor(btn);
    if (hint && !hint._pinned) closeHint(btn);
  });

  // Click/tap toggles; a hover preview is pinned by the first click.
  page.addEventListener('click', function (e) {
    var btn = triggerOf(e.target);
    if (!btn) return;
    e.preventDefault();
    var hint = hintFor(btn);
    if (!hint) return;
    if (!hint.classList.contains('is-open')) {
      openHint(btn, true);
    } else if (!hint._pinned) {
      hint._pinned = true;
    } else {
      closeHint(btn);
    }
  });

  // Keyboard focus opens the note; blur closes it unless it was pinned.
  page.addEventListener('focusin', function (e) {
    var btn = triggerOf(e.target);
    if (!btn) return;
    var hint = hintFor(btn);
    if (hint && !hint.classList.contains('is-open')) openHint(btn, false);
  });

  page.addEventListener('focusout', function (e) {
    var btn = triggerOf(e.target);
    if (!btn) return;
    var hint = hintFor(btn);
    if (hint && !hint._pinned) closeHint(btn);
  });

  // Escape closes every open note. Outside pointerdown closes pinned ones.
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' || e.key === 'Esc') closeAll(null);
  });

  document.addEventListener('pointerdown', function (e) {
    if (triggerOf(e.target)) return;
    closeAll(null);
  });
}

// ---- Help Me! sticker visibility (CONFIG -> Behaviour) ----
// Shows/hides the operator's hand-written bootstrap sticky note on the Panel
// page. Shared by the Help Me! button (pdp11-panel.js) and the Behaviour-tab
// checkbox, so both stay in sync. Live: no reload needed.
function applyPanelSticker(visible) {
  var sticker = document.querySelector('.panel-sticker');
  if (sticker) sticker.classList.toggle('hidden', !visible);
  var btn = document.getElementById('panel-sticker-btn');
  if (btn) {
    btn.classList.toggle('active', !!visible);
    btn.setAttribute('aria-pressed', visible ? 'true' : 'false');
  }
}
window.applyPanelSticker = applyPanelSticker;

// ---- Machine power (CONFIG -> Behaviour) -----------------------------
// Powers the PDP-11 on/off: turns the front-panel POWER LOCK key, halts the
// CPU when powering down and silences the ambient hum. Shared by the
// Behaviour-tab "Machine power" checkbox and the front-panel POWER LOCK labels
// (pdp11-panel.js). With the "auto-boot" option set, turning the machine ON
// starts the default bootstrap; otherwise the operator presses Bootstrap now!
// on the Panel page or types a boot command on the console. `skipAutoBoot`
// suppresses that for programmatic power-ons that already reboot (e.g.
// resetPanelControls during doReboot). Live: no reload needed.
function applyMachinePower(powerOn, skipAutoBoot) {
  if (typeof panel === 'undefined') return;
  var wasOn = panel.powerSwitch >= 0;
  panel.powerSwitch = powerOn ? 0 : -1;
  if (!powerOn && typeof CPU !== 'undefined') {
    if (window.yapdpMachineControl) window.yapdpMachineControl.halt();
    else CPU.runState = STATE_HALT;
  }
  var key = document.getElementById('key');
  if (key) key.style.transform = 'rotate(' + (panel.powerSwitch * 90 - 45) + 'deg)';
  if (window.Hum) window.Hum.update();
  // Sync the Panel nav status indicators immediately (power lamp + run-state
  // icon — see PanelLed in src/panel-led.js; its timer keeps them in sync as
  // the CPU run state changes elsewhere).
  if (window.PanelLed) window.PanelLed.update();
  // Persist the live power state so it survives reloads and stays in sync
  // with the Behaviour checkbox.
  if (typeof Config !== 'undefined') Config.set({ powerOn: powerOn });
  // Start the Boot ROM path when the machine is turned on, unless the caller
  // already reboots (skipAutoBoot) — gated on the boot-device option. What
  // the ROM does (interactive @ or replay the last medium) is decided in boot().
  var bootDevice = (typeof Config !== 'undefined' && Config.get)
      ? Config.get().bootDevice
      : 'none';
  if (powerOn && !skipAutoBoot && !wasOn && bootDevice !== 'none') {
    boot();
  } else if (powerOn && !wasOn && !skipAutoBoot && bootDevice === 'none' &&
      typeof CPU !== 'undefined' && CPU.runState === STATE_RUN) {
    // An empty Boot ROM socket: there is nothing for the machine to run. The
    // CPU loop starts on its own when the page loads (src/pdp11.js), so a
    // powered-on machine without a ROM executed the zeroed memory and trapped
    // into the empty vector — an "empty vector" ERROR toast on every reload of
    // a config that had been through a reboot (doReboot persists powerOn, and
    // the landing page's Reset is a reload). Park the CPU instead: the same
    // resting state doReboot() leaves for this configuration.
    CPU.runState = STATE_HALT;
  }
}
window.applyMachinePower = applyMachinePower;

// ---- Equipment tab: which optional fields each terminal type owns ----------
// A pure table from the Equipment device types to the optional fields that
// apply to them. updateEquipmentVisibility() hides everything that is not
// listed, and readForm() trusts a control only while it is visible, so a value
// left in a field the operator cannot see can neither go stale nor make the
// form look dirty. Kept at module scope so a test can run it on its own (see
// tests/config-equipment-tabs.test.js).
function equipmentVisibleFields(consoleType, tty1Type, tty2Type) {
  function isVt100(v) { return v === 'vt100'; }
  function isIe15(v) { return v === 'ie15'; }
  // The VT52-family display: the DECscope and the 15IE-00-013, which borrows
  // the tube and therefore keeps the DECscope's reverse-video switch.
  function isVt52Family(v) { return v === 'vt52' || v === 'ie15'; }
  var tty1Installed = tty1Type !== 'none';
  // TT2 is only ever installed behind TT1 (updateTerminalOrder keeps the pair
  // consistent), so its fields follow the same rule.
  var tty2Installed = tty1Installed && tty2Type !== 'none';
  var visible = {
    'config-field-ie15N2': isIe15(consoleType),
    'config-field-ie15N2_1': tty1Installed && isIe15(tty1Type),
    'config-field-ie15N2_2': tty2Installed && isIe15(tty2Type),
    'config-field-printWidth': false,
    'config-field-teletypeSpeed': false,
    'config-field-upperCaseOnly': false,
    'config-field-forceUpperCaseOut': false,
    'config-field-serialBaud1': tty1Installed,
    'config-field-serialBaud2': tty2Installed,
    // Per-terminal display options, one field per slot [console, TT1, TT2]:
    // key click and phosphor belong to a VT100 slot, reverse video to a
    // VT52-family slot.
    'config-field-keyClick0': isVt100(consoleType),
    'config-field-vt100Phosphor0': isVt100(consoleType),
    'config-field-vt52ReverseVideo0': isVt52Family(consoleType),
    'config-field-keyClick1': tty1Installed && isVt100(tty1Type),
    'config-field-vt100Phosphor1': tty1Installed && isVt100(tty1Type),
    'config-field-vt52ReverseVideo1': tty1Installed && isVt52Family(tty1Type),
    'config-field-keyClick2': tty2Installed && isVt100(tty2Type),
    'config-field-vt100Phosphor2': tty2Installed && isVt100(tty2Type),
    'config-field-vt52ReverseVideo2': tty2Installed && isVt52Family(tty2Type)
  };
  if (consoleType === 'teletype') {
    visible['config-field-printWidth'] = true;
    visible['config-field-teletypeSpeed'] = true;
    visible['config-field-upperCaseOnly'] = true;
    visible['config-field-forceUpperCaseOut'] = true;
  }
  return visible;
}

// ---- CONFIG page form: populate controls and wire up events ----
function initConfigForm() {
  var cfg = (typeof Config !== 'undefined') ? Config.get() : null;
  if (!cfg) return;

  // Per-slot config arrays always carry three entries in a validated config; a
  // legacy scalar broadcasts to all three slots so an old state still fills
  // the form correctly.
  function asTriple(value, fallback) {
    if (value === undefined || value === null) return [fallback, fallback, fallback];
    if (!Array.isArray(value)) return [value, value, value];
    return [
      typeof value[0] === 'undefined' ? fallback : value[0],
      typeof value[1] === 'undefined' ? fallback : value[1],
      typeof value[2] === 'undefined' ? fallback : value[2]
    ];
  }

  var consoleSelect = document.getElementById('config-consoleType');
  // The console type used to be a radio group. Callers below iterate `radios`
  // looking for the checked entry; keep that shape by projecting the select onto
  // a one-element list, so nothing else in this function has to change.
  var radios = consoleSelect ? [consoleSelect] : [];
  function radioValue() {
    return consoleSelect ? consoleSelect.value : 'teletype';
  }
  // One radio group per terminal slot (console 0, TTY1 1, TTY2 2): the groups
  // have distinct names so the three terminals keep independent choices.
  var phosphorRadios = [
    document.querySelectorAll('input[name="vt100Phosphor0"]'),
    document.querySelectorAll('input[name="vt100Phosphor1"]'),
    document.querySelectorAll('input[name="vt100Phosphor2"]')
  ];
  var speedSelect = document.getElementById('config-teletypeSpeed');
  // Same projection for the teletype speed.
  var speedRadios = speedSelect ? [speedSelect] : [];
  function speedValue() {
    return speedSelect ? speedSelect.value : 'authentic';
  }
  // One select per user terminal, each naming the terminal or None. The COUNT is
  // derived from these two rather than set beside them: a count and a list can
  // disagree, and did.
  var userTermTypeEls = [
    document.getElementById('config-userTerminalType0'),
    document.getElementById('config-userTerminalType1')
  ];
  function selectedTypes() {
    return userTermTypeEls.map(function (el) {
      var v = el ? el.value : 'none';
      return (v === 'vt52' || v === 'ie15' || v === 'vt100') ? v : 'none';
    });
  }
  /** The number of installed user terminals, derived from the two selects. */
  function derivedCount() {
    return selectedTypes().filter(function (v) { return v !== 'none'; }).length;
  }
  // Per-channel DL11 line speed selects, in console / TT1 / TT2 order. An absent
  // control (markup that predates the option) reads as the 9600 default.
  var baudEls = [
    document.getElementById('config-serialBaud0'),
    document.getElementById('config-serialBaud1'),
    document.getElementById('config-serialBaud2')
  ];
  function serialValues() {
    return baudEls.map(function (el) {
      var v = el ? Number(el.value) : 0;
      return (v > 0) ? v : 9600;          // an absent control means the default rate
    });
  }
  var printerEl = document.getElementById('config-printer');
  var vt11El = document.getElementById('config-vt11');
  var pwEl = document.getElementById('config-printWidth');
  var pwrEl = document.getElementById('config-printerWidth');
  var keyClickEls = [
    document.getElementById('config-keyClick0'),
    document.getElementById('config-keyClick1'),
    document.getElementById('config-keyClick2')
  ];
  var upperCaseEl = document.getElementById('config-upperCaseOnly');
  var pdpUpperEl = document.getElementById('config-forceUpperCaseOut');
  var reverseVideoEls = [
    document.getElementById('config-vt52ReverseVideo0'),
    document.getElementById('config-vt52ReverseVideo1'),
    document.getElementById('config-vt52ReverseVideo2')
  ];
  var crtEl = document.getElementById('config-crtEffects');
  var textModeEl = document.getElementById('config-vt52TextMode');
  var ie15FieldIds = [
    'config-field-ie15N2',
    'config-field-ie15N2_1',
    'config-field-ie15N2_2'
  ];
  var ie15N2Els = [
    document.getElementById('config-ie15N2'),
    document.getElementById('config-ie15N2_1'),
    document.getElementById('config-ie15N2_2')
  ];
  var humEl = document.getElementById('config-hum');
  var volumeEl = document.getElementById('config-volume');
  var volumeValueEl = document.getElementById('config-volume-value');
  var pbEl = document.getElementById('config-photoBackdrop');
  var confirmRebootEl = document.getElementById('config-confirmReboot');
  var panelStickerEl = document.getElementById('config-panelSticker');
  var powerOnEl = document.getElementById('config-powerOn');
  var bootDeviceEl = document.getElementById('config-bootDevice');
  var firstRunEl = document.getElementById('config-showFirstRunHint');
  var applyBtn = document.getElementById('config-apply');
  var resetBtn = document.getElementById('config-reset');

  // Write one value into a control list. The console type, the teletype speed
  // and the VT100 phosphor used to be radio groups, so this writes `.checked`
  // — but the first two are <select> elements now (#75), and a <select> has no
  // `.checked`: the assignment was silently ignored, the form kept whatever
  // the markup had chosen, and CONFIG then disagreed with the config it was
  // meant to show (and Apply could push that wrong value back, dropping the
  // user terminals). Route by control type instead of assuming radios.
  function setRadioChecked(list, value) {
    for (var i = 0; i < list.length; i++) {
      var el = list[i];
      if (!el) continue;
      if (el.tagName === 'SELECT') {
        el.value = value;
      } else {
        el.checked = (el.value === value);
      }
    }
  }

  // Populate the form from the persisted config.
  setRadioChecked(radios, cfg.consoleType);
  // Per-terminal phosphor: Config.validate() guarantees three entries, and the
  // helper still accepts a legacy scalar if an older object reaches this form.
  var storedPhosphors = asTriple(cfg.vt100Phosphor, 'p4');
  phosphorRadios.forEach(function (group, i) {
    var p = (storedPhosphors[i] === 'p1' || storedPhosphors[i] === 'p3')
        ? storedPhosphors[i] : 'p4';
    setRadioChecked(group, p);
  });
  setRadioChecked(speedRadios, cfg.teletypeSpeed);
  // The count is no longer a control of its own: TT1 and TT2 each name
  // themselves, and "None" is an empty slot. Close any gap so the installed
  // terminals are always TT1, then TT2 — a TT2 with no TT1 would be a terminal
  // numbered 2 and no terminal numbered 1.
  var storedTypes = (cfg.userTerminalTypes && cfg.userTerminalTypes.length)
      ? cfg.userTerminalTypes.slice() : ['vt52', 'vt52'];
  var wanted = Number(cfg.userTerminals) || 0;
  var shown = [];
  for (var ti = 0; ti < 2; ti++) {
    shown.push(ti < wanted ? (storedTypes[ti] || 'vt52') : 'none');
  }
  userTermTypeEls.forEach(function (el, i) {
    if (el) el.value = shown[i];
  });
  updateTerminalOrder();
  // Per-channel line speed; Config.validate() always yields three entries, and
  // a config saved before the option existed reads [9600, 9600, 9600].
  var storedBauds = (cfg.serialBaud && cfg.serialBaud.length)
      ? cfg.serialBaud : [9600, 9600, 9600];
  baudEls.forEach(function (el, i) {
    if (el) el.value = String(storedBauds[i]);
  });
  if (printerEl) printerEl.checked = cfg.printer;
  if (vt11El) vt11El.checked = cfg.vt11;
  if (pwEl) pwEl.value = String(cfg.printWidth);
  if (pwrEl) pwrEl.value = String(cfg.printerWidth);
  var storedKeyClicks = asTriple(cfg.keyClick, false);
  var storedReverseVideos = asTriple(cfg.vt52ReverseVideo, false);
  keyClickEls.forEach(function (el, i) {
    if (el) el.checked = Boolean(storedKeyClicks[i]);
  });
  if (upperCaseEl) upperCaseEl.checked = cfg.upperCaseOnly;
  if (pdpUpperEl) pdpUpperEl.checked = cfg.forceUpperCaseOut;
  reverseVideoEls.forEach(function (el, i) {
    if (el) el.checked = Boolean(storedReverseVideos[i]);
  });
  if (crtEl) crtEl.checked = cfg.crtEffects;
  if (textModeEl) textModeEl.checked = cfg.vt52TextMode;
  var storedIe15N2 = asTriple(cfg.ie15N2, false);
  ie15N2Els.forEach(function (el, i) {
    if (el) el.checked = Boolean(storedIe15N2[i]);
  });
  if (humEl) humEl.checked = cfg.hum;
  if (volumeEl) volumeEl.value = String(cfg.volume);
  if (volumeValueEl) volumeValueEl.textContent = cfg.volume + '%';
  if (pbEl) pbEl.checked = cfg.photoBackdrop;
  if (confirmRebootEl) confirmRebootEl.checked = cfg.confirmReboot;
  if (panelStickerEl) panelStickerEl.checked = cfg.panelSticker;
  if (powerOnEl) powerOnEl.checked = cfg.powerOn;
  if (bootDeviceEl) bootDeviceEl.value = cfg.bootDevice;
  // The first-run hint is not part of the persisted Config: its state lives in
  // the onboarding flag, so read it straight from the Onboarding module.
  if (firstRunEl && typeof Onboarding !== 'undefined') {
    firstRunEl.checked = Onboarding.isEnabled();
  }
  applyPhotoBackdrop(cfg.photoBackdrop);
  applyCRTEffects(cfg.crtEffects);
  updateEquipmentVisibility();

  // Read every control into a full config-shaped object. The values come from
  // the fixed option lists, so they always survive Config.validate() unchanged.
  function readForm() {
    var consoleType = radioValue();
    // A field hidden for the selected terminal type is NOT part of the form:
    // its control keeps whatever value it last had, and reading it would
    // either resurrect a stale value or mark the form dirty for a setting the
    // operator cannot even see. The persisted value is what Apply would write
    // anyway, and every hideable option is a LIVE one (persisted on change),
    // so the two agree for every field that can be hidden.
    function saved(key) {
      return (typeof Config !== 'undefined' && Config.get)
          ? Config.get()[key] : cfg[key];
    }
    // One slot of a per-terminal array, with legacy-scalar tolerance (an older
    // Config object may still carry the broadcast scalar).
    function savedSlot(key, index, fallback) {
      var stored = saved(key);
      if (Array.isArray(stored)) {
        return (typeof stored[index] === 'undefined') ? fallback : stored[index];
      }
      return (stored === undefined || stored === null) ? fallback : stored;
    }
    function fieldHidden(fieldId) {
      var f = document.getElementById(fieldId);
      return !!(f && f.hidden);
    }
    var teletypeSpeed = fieldHidden('config-field-teletypeSpeed')
        ? saved('teletypeSpeed') : speedValue();
    var baudValues = serialValues();
    ['config-field-serialBaud0', 'config-field-serialBaud1',
      'config-field-serialBaud2'].forEach(function (id, i) {
      if (!fieldHidden(id)) return;
      var stored = saved('serialBaud');
      if (stored && typeof stored[i] === 'number') baudValues[i] = stored[i];
    });
    // Per-terminal display options, read per slot: a hidden field keeps the
    // persisted value (readForm ignores a control the operator cannot see).
    function slotPhosphor(index) {
      if (!fieldHidden('config-field-vt100Phosphor' + index)) {
        var group = phosphorRadios[index];
        if (group && group.length) {
          for (var r = 0; r < group.length; r++) {
            if (group[r].checked) return group[r].value;
          }
        }
      }
      var stored = savedSlot('vt100Phosphor', index, 'p4');
      return (stored === 'p1' || stored === 'p3') ? stored : 'p4';
    }
    var keyClickValues = [false, false, false];
    var phosphorValues = ['p4', 'p4', 'p4'];
    var reverseVideoValues = [false, false, false];
    var ie15N2Values = [false, false, false];
    for (var slot = 0; slot < 3; slot++) {
      var kcSlot = keyClickEls[slot];
      keyClickValues[slot] = fieldHidden('config-field-keyClick' + slot)
          ? Boolean(savedSlot('keyClick', slot, false))
          : ((kcSlot) ? kcSlot.checked : Boolean(savedSlot('keyClick', slot, false)));
      phosphorValues[slot] = slotPhosphor(slot);
      var rvSlot = reverseVideoEls[slot];
      reverseVideoValues[slot] = fieldHidden('config-field-vt52ReverseVideo' + slot)
          ? Boolean(savedSlot('vt52ReverseVideo', slot, false))
          : ((rvSlot) ? rvSlot.checked : Boolean(savedSlot('vt52ReverseVideo', slot, false)));
      var n2Slot = ie15N2Els[slot];
      ie15N2Values[slot] = fieldHidden(ie15FieldIds[slot])
          ? Boolean(savedSlot('ie15N2', slot, false))
          : ((n2Slot) ? n2Slot.checked : Boolean(savedSlot('ie15N2', slot, false)));
    }
    return {
      consoleType: consoleType,
      // Derived: the number of slots that name a terminal. The form has no
      // separate count any more, so the two can no longer disagree.
      userTerminals: derivedCount(),
      // Keep the stored array two entries wide, with 'vt52' as the filler for a
      // slot the operator has not filled yet: the shape is the snapshot format's.
      userTerminalTypes: (function () {
        var t = selectedTypes();
        return [t[0] === 'none' ? 'vt52' : t[0], t[1] === 'none' ? 'vt52' : t[1]];
      })(),
      printer: (printerEl) ? printerEl.checked : cfg.printer,
      vt11: (vt11El) ? vt11El.checked : cfg.vt11,
      printWidth: fieldHidden('config-field-printWidth')
          ? saved('printWidth')
          : ((pwEl) ? Number(pwEl.value) : cfg.printWidth),
      printerWidth: (pwrEl) ? Number(pwrEl.value) : cfg.printerWidth,
      teletypeSpeed: teletypeSpeed,
      // Per-channel DL11 line speed (console, TT1, TT2). Live: read here so the
      // dirty check compares it like every other form field.
      serialBaud: baudValues,
      // Per-terminal VT100 key click [console, TT1, TT2].
      keyClick: keyClickValues,
      upperCaseOnly: fieldHidden('config-field-upperCaseOnly')
          ? saved('upperCaseOnly')
          : ((upperCaseEl) ? upperCaseEl.checked : cfg.upperCaseOnly),
      forceUpperCaseOut: fieldHidden('config-field-forceUpperCaseOut')
          ? saved('forceUpperCaseOut')
          : ((pdpUpperEl) ? pdpUpperEl.checked : cfg.forceUpperCaseOut),
      // Per-terminal DECscope reverse video [console, TT1, TT2].
      vt52ReverseVideo: reverseVideoValues,
      crtEffects: (crtEl) ? crtEl.checked : cfg.crtEffects,
      // Per-terminal VT100 phosphor [console, TT1, TT2].
      vt100Phosphor: phosphorValues,
      vt52TextMode: (textModeEl) ? textModeEl.checked : cfg.vt52TextMode,
      // Per-terminal 15IE KOI-7 N2 switch [console, TT1, TT2].
      ie15N2: ie15N2Values,
      hum: (humEl) ? humEl.checked : cfg.hum,
      photoBackdrop: (pbEl) ? pbEl.checked : cfg.photoBackdrop,
      // confirmReboot is a live setting that can also be toggled from the
      // reboot confirmation dialog (pdp11-panel.js), which never touches the
      // form DOM. Read it from the persisted config so a stale checkbox cannot
      // mark the form as dirty or be overwritten by Apply.
      // Volume is live and persisted as the slider moves; read it from Config
      // so pending structural edits cannot overwrite it.
      volume: (typeof Config !== 'undefined') ? Config.get().volume : cfg.volume,
      confirmReboot: (typeof Config !== 'undefined')
          ? Config.get().confirmReboot
          : cfg.confirmReboot,
      // panelSticker is live (toggled by the Help Me! button outside this
      // form), so read it from the persisted config like confirmReboot.
      panelSticker: (typeof Config !== 'undefined')
          ? Config.get().panelSticker
          : cfg.panelSticker,
      // powerOn is live (the front-panel POWER LOCK updates it outside this
      // form), so read it from the persisted config like panelSticker.
      powerOn: (typeof Config !== 'undefined')
          ? Config.get().powerOn
          : cfg.powerOn,
      bootDevice: (typeof Config !== 'undefined')
          ? Config.get().bootDevice
          : cfg.bootDevice
    };
  }

  // Element-wise compare for the per-terminal arrays (dialect, line speed,
  // key click, phosphor, reverse video): a plain !== compares by reference and
  // would always report "dirty".
  function sameTypes(a, b) {
    a = a || []; b = b || [];
    if (a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  // Compare only the INSTALLED terminal slots' dialects. A slot beyond the
  // count keeps whatever it last held, so the stored tail can differ from the
  // form's 'vt52' filler even though nothing is installed — comparing it made
  // the form read as "dirty" forever (pick VT100 for TT1 once, remove the
  // terminals later: userTerminalTypes stayed ['vt100', …] while the form
  // showed the filler). The count itself is compared separately in isDirty().
  function sameInstalledTypes(form, current) {
    var n = Math.min(form.userTerminals, current.userTerminals);
    return sameTypes(form.userTerminalTypes.slice(0, n),
      current.userTerminalTypes.slice(0, n));
  }

  // The form is dirty when its values differ from the persisted config. Live
  // settings update Config immediately, so only uncommitted structural edits
  // (and a pending Restore-defaults) surface as a difference.
  function isDirty() {
    if (typeof Config === 'undefined') return false;
    var current = Config.get();
    var form = readForm();
    return form.consoleType !== current.consoleType ||
      !sameTypes(form.vt100Phosphor, current.vt100Phosphor) ||
      form.userTerminals !== current.userTerminals ||
      !sameInstalledTypes(form, current) ||
      form.printer !== current.printer ||
      form.vt11 !== current.vt11 ||
      form.printWidth !== current.printWidth ||
      form.printerWidth !== current.printerWidth ||
      form.teletypeSpeed !== current.teletypeSpeed ||
      !sameTypes(form.serialBaud, current.serialBaud) ||
      !sameTypes(form.keyClick, current.keyClick) ||
      form.upperCaseOnly !== current.upperCaseOnly ||
      form.forceUpperCaseOut !== current.forceUpperCaseOut ||
      !sameTypes(form.vt52ReverseVideo, current.vt52ReverseVideo) ||
      !sameTypes(form.ie15N2, current.ie15N2) ||
      form.crtEffects !== current.crtEffects ||
      form.vt52TextMode !== current.vt52TextMode ||
      form.hum !== current.hum ||
      form.photoBackdrop !== current.photoBackdrop ||
      form.confirmReboot !== current.confirmReboot;
  }

  // Re-tune the live console/printer instances from a full config snapshot.
  function applyLive(f) {
    if (g60printer) {
      if (g60printer.setMaxCols) g60printer.setMaxCols(f.printWidth);
      if (g60printer.setCharPrintDelay) g60printer.setCharPrintDelay(teletypeDelay(f.teletypeSpeed));
      ttySyncSheetWidth();
    }
    if (window.lp11G60Printer && window.lp11G60Printer.setMaxCols) {
      window.lp11G60Printer.setMaxCols(f.printerWidth);
    }
    applyVT52ReverseVideo(f.vt52ReverseVideo);
    applyIE15N2Mode(f.ie15N2);
    applyTerminalPhosphor(f.vt100Phosphor);
    applyVT52TextMode(f.vt52TextMode);
    applyCRTEffects(f.crtEffects);
    if (window.yapdpAudio) {
      window.yapdpAudio.setMasterVolume(Number(f.volume) / 100);
      window.yapdpAudio.setMuted(!!f.mute);
    }
    applyPhotoBackdrop(f.photoBackdrop);
    applyPanelSticker(f.panelSticker);
    // Per-channel DL11 line rate; harmless when the machine bridge is absent
    // (headless / a page whose machine layer never loaded).
    if (window.__yapdpBridge && window.__yapdpBridge.setSerialBauds) {
      window.__yapdpBridge.setSerialBauds(f.serialBaud);
    }
  }

  function updateDirtyUI() {
    if (applyBtn) applyBtn.classList.toggle('dirty', isDirty());
  }

  // Structural changes are no longer applied on the fly; they only mark the
  // form as dirty and are committed together by the Apply button.
  function markStructural() {
    updateDirtyUI();
  }

  // Conditional state on the Equipment tab. Device-type fields are HIDDEN when
  // they do not apply to the selected terminal (each device has its own tab
  // now, so an inapplicable parameter is simply not part of that tab); the
  // printer width is still DIMMED, because "needs the printer" reads better as
  // a greyed-out row than as a vanishing one (see .config-field.config-disabled
  // in css/pdp11.css).
  function setFieldDisabled(field, disabled) {
    field.classList.toggle('config-disabled', disabled);
    var controls = field.querySelectorAll('input, select, button');
    for (var i = 0; i < controls.length; i++) {
      controls[i].disabled = disabled;
    }
  }

  // A hidden field leaves the layout entirely (unlike .config-disabled, which
  // keeps a dimmed row that explains the dependency). Its controls are disabled
  // too, so the tab order skips them and nothing can edit an invisible control;
  // readForm() ignores the value while the field is hidden.
  function setFieldHidden(fieldId, hidden) {
    var f = document.getElementById(fieldId);
    if (!f) return;
    f.hidden = hidden;
    var controls = f.querySelectorAll('input, select, button');
    for (var i = 0; i < controls.length; i++) {
      controls[i].disabled = hidden;
    }
  }

  function updateEquipmentVisibility() {
    // The optional fields each terminal type owns (equipmentVisibleFields).
    var types = selectedTypes();
    var visible = equipmentVisibleFields(radioValue(), types[0], types[1]);
    Object.keys(visible).forEach(function (id) {
      setFieldHidden(id, !visible[id]);
    });

    // The printer width keeps its dimmed look: it is a parameter OF the LP11
    // tab, and "needs the printer" reads better greyed out than vanished.
    var pwField = document.getElementById('config-field-printerWidth');
    if (pwField) setFieldDisabled(pwField, !(printerEl && printerEl.checked));

    // KOI-7 N2 belongs to the 15IE-00-013's character generator alone; the
    // visibility table above already hides it for every other console. The
    // per-terminal VT100/VT52 fields are hidden as well (not dimmed), each one
    // only when its own slot has the matching terminal type.
  }

  // Apply: persist the whole form in one Config.set() call, then reload only
  // when the hardware layout changed (so the machine re-registers the devices).
  function applyForm() {
    if (typeof Config === 'undefined') return;
    var before = Config.get();
    var form = readForm();
    var structuralChanged =
      form.consoleType !== before.consoleType ||
      form.userTerminals !== before.userTerminals ||
      !sameTypes(form.userTerminalTypes, before.userTerminalTypes) ||
      form.printer !== before.printer ||
      form.vt11 !== before.vt11;
    // Persist the complete form (validated) and refresh the in-memory snapshot.
    Config.set(form);
    // Re-tune live instances; harmless if we are about to reload anyway.
    applyLive(readForm());
    // The operator explicitly applied their own configuration — the baseline
    // saved from a previous state is no longer relevant. Clear it so the
    // "return my configuration" offer does not appear after the reload.
    if (typeof SnapshotStore !== 'undefined' &&
        typeof SnapshotStore.clearConfigBaseline === 'function') {
      SnapshotStore.clearConfigBaseline();
    }
    if (structuralChanged) {
      // The form now equals the saved config, so the beforeunload guard
      // (registered below) won't intercept this intentional reload.
      window.location.reload();
    } else {
      updateDirtyUI();
    }
  }

  for (var i = 0; i < radios.length; i++) {
    radios[i].addEventListener('change', function () {
      // The console type is a select now (no .checked), and it rewires tty0, so
      // it stays a structural change: dirty the form and recompute the fields
      // that depend on which terminal the console is.
      markStructural();
      updateEquipmentVisibility();
    });
  }
  // The type selects ARE the user terminals now: each names one or says None, and
  // the count is derived from them. They decide which dialect each terminal is,
  // which is what the capability fields depend on — so they recompute visibility,
  // not just the dirty flag (marking dirty alone left the fields stale until a
  // page reload). TT1 must be filled before TT2: a TT2 with no TT1 would be a
  // terminal numbered 2 and none numbered 1.
  function markStructuralAndVisibility() {
    markStructural();
    updateEquipmentVisibility();
  }
  /**
   * updateTerminalOrder() — TT2 cannot be chosen until TT1 is.
   *
   * The slots are numbered: tty1 then tty2. Filling the second while the first
   * is empty would describe a terminal numbered 2 with no terminal numbered 1.
   * This DISABLES the second select rather than filling the first behind the
   * operator's back — a control that cannot be used is easier to understand than
   * one that changes a field they did not touch.
   */
  function updateTerminalOrder() {
    var tt1Filled = userTermTypeEls[0] && userTermTypeEls[0].value !== 'none';
    if (!userTermTypeEls[1]) return;
    if (!tt1Filled) userTermTypeEls[1].value = 'none';
    userTermTypeEls[1].disabled = !tt1Filled;
  }
  userTermTypeEls.forEach(function (el) {
    if (!el) return;
    el.addEventListener('change', function () {
      updateTerminalOrder();
      markStructuralAndVisibility();
    });
  });

  // The phosphor radios are live per terminal: each group changes one slot,
  // copies the whole array, persists it and repaints only that terminal.
  phosphorRadios.forEach(function (group, slot) {
    if (!group) return;
    group.forEach(function (el) {
      if (!el) return;
      el.addEventListener('change', function () {
        if (!this.checked) return;
        var current = (typeof Config !== 'undefined') ? Config.get() : cfg;
        var next = asTriple(current.vt100Phosphor, 'p4');
        next[slot] = this.value;
        if (typeof Config !== 'undefined') Config.set({ vt100Phosphor: next });
        applyTerminalPhosphorSlot(slot, this.value);
        updateDirtyUI();
      });
    });
  });

  if (printerEl) {
    printerEl.addEventListener('change', function () {
      markStructural();
      updateEquipmentVisibility();
    });
  }
  if (vt11El) {
    vt11El.addEventListener('change', markStructural);
  }

  // Teletype speed applies live (no reload): persist the choice and retune the
  // existing console printer's char pacing.
  for (var j = 0; j < speedRadios.length; j++) {
    speedRadios[j].addEventListener('change', function () {
      // A select has no .checked, so there is nothing to guard on — the change
      // event fires only for a real pick.
      if (typeof Config !== 'undefined') Config.set({ teletypeSpeed: this.value });
      if (g60printer && g60printer.setCharPrintDelay) {
        g60printer.setCharPrintDelay(teletypeDelay(this.value));
      }
      updateDirtyUI();
    });
  }

  // Per-channel DL11 line speed applies live: each select persists the whole
  // array and pushes it to the running devices (setBaud is idempotent, so
  // repeated changes are cheap).
  baudEls.forEach(function (el) {
    if (!el) return;
    el.addEventListener('change', function () {
      var values = serialValues();
      if (typeof Config !== 'undefined') Config.set({ serialBaud: values });
      if (window.__yapdpBridge && window.__yapdpBridge.setSerialBauds) {
        window.__yapdpBridge.setSerialBauds(values);
      }
      updateDirtyUI();
    });
  });

  // Live changes apply without reloading.
  if (pwEl) {
    pwEl.addEventListener('change', function () {
      if (typeof Config !== 'undefined') Config.set({ printWidth: Number(this.value) });
      if (g60printer && g60printer.setMaxCols) g60printer.setMaxCols(Number(this.value));
      // The printable width changed: publish the new sheet width and re-fit the
      // sheet onto the artwork's Paper marker (the scale is derived from it).
      ttySyncSheetWidth();
      if (typeof window.__ttyRescale === 'function') window.__ttyRescale();
      updateDirtyUI();
    });
  }
  if (pwrEl) {
    pwrEl.addEventListener('change', function () {
      if (typeof Config !== 'undefined') Config.set({ printerWidth: Number(this.value) });
      if (window.lp11G60Printer && window.lp11G60Printer.setMaxCols) {
        window.lp11G60Printer.setMaxCols(Number(this.value));
      }
      updateDirtyUI();
    });
  }
  // Per-terminal VT100 key click: persist the whole array with this slot
  // changed; playKeyClick() reads the array live on the next keystroke.
  keyClickEls.forEach(function (el, slot) {
    if (!el) return;
    el.addEventListener('change', function () {
      var current = (typeof Config !== 'undefined') ? Config.get() : cfg;
      var next = asTriple(current.keyClick, false);
      next[slot] = this.checked;
      if (typeof Config !== 'undefined') Config.set({ keyClick: next });
      updateDirtyUI();
    });
  });
  // Force PDP Output Uppercase applies immediately (no reload, no Apply): the
  // console printer reads Config.forceUpperCaseOut per printed character, so
  // persisting the checkbox is all it takes (see the foldGlyph option in
  // initG60Printer). Ignored on a VT52 console (the field is dimmed there).
  if (pdpUpperEl) {
    pdpUpperEl.addEventListener('change', function () {
      if (typeof Config !== 'undefined') Config.set({ forceUpperCaseOut: this.checked });
      updateDirtyUI();
    });
  }
  // Per-terminal VT52 reverse video applies immediately to its own terminal
  // (no reload): persist the whole array with this slot changed.
  reverseVideoEls.forEach(function (el, slot) {
    if (!el) return;
    el.addEventListener('change', function () {
      var current = (typeof Config !== 'undefined') ? Config.get() : cfg;
      var next = asTriple(current.vt52ReverseVideo, false);
      next[slot] = this.checked;
      if (typeof Config !== 'undefined') Config.set({ vt52ReverseVideo: next });
      applyVT52ReverseVideoSlot(slot, this.checked);
      updateDirtyUI();
    });
  });
  // The 15IE character set applies immediately (no reload): push the KOI-7 N2
  // flag into the live terminals.
  // Per-terminal 15IE character set: persist the whole array with this slot
  // changed and push the flag into that slot's live terminal.
  ie15N2Els.forEach(function (el, slot) {
    if (!el) return;
    el.addEventListener('change', function () {
      var current = (typeof Config !== 'undefined') ? Config.get() : cfg;
      var next = asTriple(current.ie15N2, false);
      next[slot] = this.checked;
      if (typeof Config !== 'undefined') Config.set({ ie15N2: next });
      applyIE15N2Slot(slot, this.checked);
      updateDirtyUI();
    });
  });
  // CRT effects apply immediately (no reload): toggling the body class that
  // drives the pure-CSS flicker/roll overlays (see css/pdp11.css).
  if (crtEl) {
    crtEl.addEventListener('change', function () {
      if (typeof Config !== 'undefined') Config.set({ crtEffects: this.checked });
      applyCRTEffects(this.checked);
      updateDirtyUI();
    });
  }
  // VT52 text mode applies immediately (no reload): switch every live VT52
  // terminal between the canvas CRT and a plain <textarea> (native clipboard).
  if (textModeEl) {
    textModeEl.addEventListener('change', function () {
      if (typeof Config !== 'undefined') Config.set({ vt52TextMode: this.checked });
      applyVT52TextMode(this.checked);
      updateDirtyUI();
    });
  }
  // Overall output volume is live: preview continuously while dragging, then
  // persist the integer percentage when the slider is committed.
  function syncVolumeLabel() {
    if (volumeValueEl && volumeEl) volumeValueEl.textContent = Number(volumeEl.value) + '%';
  }
  if (volumeEl) {
    volumeEl.addEventListener('input', function () {
      var volume = Number(this.value);
      syncVolumeLabel();
      if (window.yapdpAudio) window.yapdpAudio.setMasterVolume(volume / 100);
    });
    volumeEl.addEventListener('change', function () {
      var volume = Number(this.value);
      if (typeof Config !== 'undefined') Config.set({ volume: volume });
      if (window.yapdpAudio) window.yapdpAudio.setMasterVolume(volume / 100);
      updateDirtyUI();
    });
  }
  // Ambient power-supply hum applies immediately (no reload): persist the
  // choice; Hum.update() re-reads the config on its next tick.
  if (humEl) {
    humEl.addEventListener('change', function () {
      if (typeof Config !== 'undefined') Config.set({ hum: this.checked });
      if (window.Hum) window.Hum.update();
      updateDirtyUI();
    });
  }
  if (pbEl) {
    pbEl.addEventListener('change', function () {
      if (typeof Config !== 'undefined') Config.set({ photoBackdrop: this.checked });
      applyPhotoBackdrop(this.checked);
      updateDirtyUI();
    });
  }
  // Reboot confirmation applies immediately (no reload): the REBOOT handler
  // re-reads the config on every click.
  if (confirmRebootEl) {
    confirmRebootEl.addEventListener('change', function () {
      if (typeof Config !== 'undefined') Config.set({ confirmReboot: this.checked });
      updateDirtyUI();
    });
  }
  // Help Me! sticker applies immediately (no reload): the Panel-page button
  // persists the same CONFIG option.
  if (panelStickerEl) {
    panelStickerEl.addEventListener('change', function () {
      if (typeof Config !== 'undefined') Config.set({ panelSticker: this.checked });
      applyPanelSticker(this.checked);
      updateDirtyUI();
    });
  }
  // Machine power applies immediately (no reload): power the PDP-11 on/off
  // (the front-panel POWER LOCK persists the same option). With a Boot ROM
  // configured, turning it on starts the boot.
  if (powerOnEl) {
    powerOnEl.addEventListener('change', function () {
      applyMachinePower(this.checked, false);
      updateDirtyUI();
    });
  }
  // Boot device applies immediately (no reload): it only affects the next
  // power-on, so just persist the choice.
  if (bootDeviceEl) {
    bootDeviceEl.addEventListener('change', function () {
      if (typeof Config !== 'undefined') Config.set({ bootDevice: this.value });
      updateDirtyUI();
    });
  }
  // First-run hint applies immediately (no reload): toggling the checkbox
  // clears/sets the onboarding "seen" flag, so the welcome overlay shows or
  // stays hidden on the next launch.
  if (firstRunEl && typeof Onboarding !== 'undefined') {
    firstRunEl.addEventListener('change', function () {
      Onboarding.setEnabled(this.checked);
    });
  }

  if (resetBtn) {
    resetBtn.addEventListener('click', function () {
      if (typeof Config === 'undefined') return;
      var d = Config.DEFAULTS;
      setRadioChecked(radios, d.consoleType);
      setRadioChecked(speedRadios, d.teletypeSpeed);
      // Defaults restore: the count became the two type selects, so write into
      // them rather than into a control that no longer exists.
      var dTypes = (d.userTerminalTypes && d.userTerminalTypes.length)
          ? d.userTerminalTypes.slice() : ['vt52', 'vt52'];
      var dCount = Number(d.userTerminals) || 0;
      userTermTypeEls.forEach(function (el, i) {
        if (el) el.value = (i < dCount) ? (dTypes[i] || 'vt52') : 'none';
      });
      updateTerminalOrder();
      if (printerEl) printerEl.checked = d.printer;
      if (vt11El) vt11El.checked = d.vt11;
      if (pwEl) pwEl.value = String(d.printWidth);
      if (pwrEl) pwrEl.value = String(d.printerWidth);
      var dKeyClicks = asTriple(d.keyClick, false);
      var dPhosphors = asTriple(d.vt100Phosphor, 'p4');
      var dReverseVideos = asTriple(d.vt52ReverseVideo, false);
      keyClickEls.forEach(function (el, i) {
        if (el) el.checked = Boolean(dKeyClicks[i]);
      });
      phosphorRadios.forEach(function (group, i) {
        var p = (dPhosphors[i] === 'p1' || dPhosphors[i] === 'p3')
            ? dPhosphors[i] : 'p4';
        setRadioChecked(group, p);
      });
      reverseVideoEls.forEach(function (el, i) {
        if (el) el.checked = Boolean(dReverseVideos[i]);
      });
      if (crtEl) crtEl.checked = d.crtEffects;
      if (textModeEl) textModeEl.checked = d.vt52TextMode;
      var dIe15N2 = asTriple(d.ie15N2, false);
      ie15N2Els.forEach(function (el, i) {
        if (el) el.checked = Boolean(dIe15N2[i]);
      });
      if (humEl) humEl.checked = d.hum;
      if (volumeEl) volumeEl.value = String(d.volume);
      if (volumeValueEl) volumeValueEl.textContent = d.volume + '%';
      if (window.yapdpAudio) window.yapdpAudio.setMasterVolume(d.volume / 100);
      if (typeof Config !== 'undefined') Config.set({ volume: d.volume });
      if (pbEl) pbEl.checked = d.photoBackdrop;
      if (confirmRebootEl) confirmRebootEl.checked = d.confirmReboot;
      if (panelStickerEl) panelStickerEl.checked = d.panelSticker;
      if (powerOnEl) powerOnEl.checked = d.powerOn;
      if (bootDeviceEl) bootDeviceEl.value = d.bootDevice;
      // The four BEHAVIOUR settings above are live options: they persist the
      // moment their controls change and can be changed outside this form
      // (the reboot dialog, the Help Me! button, the front-panel POWER LOCK),
      // so readForm() never reads them from the controls. Restore defaults
      // therefore resets them for real, exactly as if each control had been
      // set to the factory value: confirmReboot and bootDevice are
      // persisted, the sticker is re-applied, and the machine powers down to
      // the factory "off" state.
      if (confirmRebootEl && typeof Config !== 'undefined') {
        Config.set({ confirmReboot: d.confirmReboot });
      }
      if (panelStickerEl) {
        if (typeof Config !== 'undefined') Config.set({ panelSticker: d.panelSticker });
        applyPanelSticker(d.panelSticker);
      }
      if (powerOnEl) applyMachinePower(d.powerOn, false);
      if (bootDeviceEl && typeof Config !== 'undefined') {
        Config.set({ bootDevice: d.bootDevice });
      }
      // The rest of the form now shows factory values; nothing is persisted
      // until Apply.
      updateEquipmentVisibility();
      updateDirtyUI();
    });
  }

  if (applyBtn) {
    applyBtn.addEventListener('click', applyForm);
  }

  // Expose the dirty state so sidebar navigation (pdp11-panel.js) and the
  // beforeunload guard below can warn about uncommitted changes.
  window.isConfigDirty = isDirty;

  // Hand the live applier to the ConfigApply seam (src/config-apply.js), so
  // src/snapshots.js can re-tune the console/printer/terminals from a fresh
  // config without reaching for a page global. Explicit registration instead
  // of a magic window hook.
  if (typeof ConfigApply !== 'undefined' && typeof ConfigApply.register === 'function') {
    ConfigApply.register(applyLive);
  }

  // Diagnostics: the form fields whose value differs from the persisted config
  // (an empty array means clean). Handy when an "uncommitted changes" prompt
  // appears without an obvious edit — run configDiff() in the browser console
  // to see exactly which control the form disagrees about.
  window.configDiff = function () {
    if (typeof Config === 'undefined') return [];
    var current = Config.get();
    var form = readForm();
    return Object.keys(form).filter(function (k) {
      var a = form[k], b = current[k];
      if (Array.isArray(a) && Array.isArray(b)) {
        return a.length !== b.length ||
          a.some(function (v, i) { return v !== b[i]; });
      }
      return a !== b;
    });
  };

  // Warn before closing/reloading the page with uncommitted config changes.
  // The quick-boot wizard sets __allowConfigReload before its intentional
  // profile-driven reload, so the browser does not ask "Reload site?".
  window.addEventListener('beforeunload', function (e) {
    if (window.__allowConfigReload) return;
    if (!window.isConfigDirty || !window.isConfigDirty()) return;
    e.preventDefault();
    e.returnValue = '';
  });

  updateDirtyUI();
}

// ---- VT52 zoom (cabinet hidden, tube grown to the window) ----
// Zoom mode drops the cabinet artwork and grows the tube to the largest 4:3 box
// that fits the page without touching the corner controls. It works on the
// artwork's own unit (--vt52-u): the tube is the Screen marker times that unit,
// so setting the unit from the available box scales the glass, the canvas and
// the frame together. The state itself is per terminal and lives in Config
// (see src/vt52zoom.js); these two functions only apply it.
var VT52_SCREEN_W = 112.852;   // Screen marker width, SVG units
var VT52_SCREEN_H = 84.639;    // Screen marker height, SVG units
// Zoom case walls, in SVG units rather than pixels, so the frame scales with the
// tube it surrounds. As fixed pixels it was right on a desktop and three times
// too heavy on a phone: measured at a 1440 window the frame was 36px a side
// against an 855px tube (4.2%), and at 393 the same 36px against a 285px tube
// (12.6%). The frame never grew — it failed to shrink with the machine.
//
// The reference is that desktop, where the proportions looked right: 36px total
// per side at u = 7.5763, i.e. 22px case = 2.9038u and 14px bezel = 1.8479u.
var VT52_REF_U = 7.5763;         // the scale the proportions were chosen at
var VT52_CASE_WALL_U = 2.9038;   // was 22px at the reference scale
var VT52_BEZEL_WALL_U = 1.8479;  // was 14px at the reference scale
// The two 1px layer borders do not scale: a hairline is a hairline at any size.
var VT52_LAYER_BORDER = 1;

function vt52Zoom(rig) {
  if (!rig) return;
  var page = rig.closest('.page') || document.body;
  // The available box, measured where the tube will actually sit. A pt52 page
  // centres its content with a flex column, so the box does NOT start at the
  // page top: sizing from page.clientHeight alone pushed the tube ~185px below
  // the fold and over the corner controls. Measure from the box's real top.
  rig.classList.add('vt52-zoomed');
  rig.style.width = '';
  rig.style.height = '';
  var tube = rig.querySelector('.vt52-crt');
  if (tube) { tube.style.width = ''; tube.style.height = ''; }
  var boxTop = rig.getBoundingClientRect().top -
      (page.getBoundingClientRect().top - page.scrollTop);
  // u is what we are solving for, so this first pass reserves the walls at the
  // reference scale. The real walls shrink with the tube, so over-reserving
  // here can only make the fit conservative — never overflow it.
  var wallGuess = (VT52_CASE_WALL_U + VT52_BEZEL_WALL_U + VT52_LAYER_BORDER * 2)
      * VT52_REF_U * 2;
  var availW = page.clientWidth - VT52_GUTTER_SIDE * 2 - wallGuess;
  var availH = page.clientHeight - boxTop - VT52_GUTTER_BOTTOM - VT52_GUTTER_TOP - wallGuess;
  if (availW <= 0 || availH <= 0) {
    // Fall back to the whole page when the layout is not measurable yet.
    availH = page.clientHeight - VT52_GUTTER_TOP - VT52_GUTTER_BOTTOM - wallGuess;
  }
  if (availW <= 0 || availH <= 0) return;
  // The 4:3 tube, sized to whichever axis runs out first.
  var u = Math.min(availW / VT52_SCREEN_W, availH / VT52_SCREEN_H);
  if (!isFinite(u) || u <= 0) return;
  // Second pass. The first pass reserved the walls as if they were at the
  // reference scale, but they shrink with the tube — so the reservation was too
  // large and the glass came out smaller than the box allowed (259px against a
  // 285px tube at a 393 window). The walls are a known fraction of u, so the
  // fit can be solved exactly: the box is u*SCREEN + 2*(walls(u) + borders), and
  // with walls linear in u that is a linear equation in u. Solve it once, then
  // use the result.
  var wallPerUnit = (VT52_CASE_WALL_U + VT52_BEZEL_WALL_U) * 2;   // both sides
  var borderPx = VT52_LAYER_BORDER * 4;                          // four hairlines
  // availW/availH above were computed with the reference walls; add them back
  // and use the exact wall term instead.
  var exactW = (page.clientWidth - VT52_GUTTER_SIDE * 2 - borderPx) /
      (VT52_SCREEN_W + wallPerUnit);
  var exactH = (page.clientHeight - boxTop - VT52_GUTTER_BOTTOM - VT52_GUTTER_TOP - borderPx) /
      (VT52_SCREEN_H + wallPerUnit);
  var exact = Math.min(exactW, exactH);
  if (isFinite(exact) && exact > 0) u = Math.max(u, exact);
  rig.style.setProperty('--vt52-u', u.toFixed(6));
  // Publish the wall thicknesses as ready-made pixels, not as a calc() over
  // --vt52-u. A var() that is not yet defined makes the whole declaration
  // invalid, and this window is exactly when --vt52-u is being written: the
  // first cut of this change left the stylesheet on its fallback while the box
  // was built from the scaled walls, and the tube collapsed to a third of its
  // size. The stylesheet still carries a fallback, for the case where this
  // script never runs at all.
  var caseWallPx = VT52_CASE_WALL_U * u;
  var bezelWallPx = VT52_BEZEL_WALL_U * u;
  rig.style.setProperty('--vt52-case-wall', caseWallPx.toFixed(2) + 'px');
  rig.style.setProperty('--vt52-bezel-wall', bezelWallPx.toFixed(2) + 'px');
  // The tube's own offset is the same sum, and it is written here rather than
  // left to a calc() in the stylesheet: the calc() would be resolved against
  // the element's own inherited values, and the two lines above are inline —
  // so the tube kept the stylesheet's 36px fallback while the walls around it
  // shrank, and the glass sat off-centre inside its own case. Same lesson as
  // the walls themselves: compute it where the numbers are known.
  // The tube sits inside the CASE's BORDER (the case has a 1px border of its
  // own and box-sizing: border-box), so its offset is measured from the inner
  // edge. The box is therefore offset + tube + offset measured inside that
  // border, which means the case's own two hairlines are not part of the sum.
  var innerOffset = caseWallPx + bezelWallPx + VT52_LAYER_BORDER;   // one hairline
  var tubeOffset = innerOffset.toFixed(2) + 'px';
  rig.style.setProperty('--vt52-tube-left', tubeOffset);
  rig.style.setProperty('--vt52-tube-top', tubeOffset);
  // Size the box in px, right here. A calc() over --vt52-u resolves to 0 when
  // the variable is only just being written (the same trap as the cabinet box:
  // a var() that is not yet defined makes the whole declaration invalid), so the
  // zoomed box would collapse. The unit is already known — do the arithmetic.
  // The box is the CASE, so it is the tube plus the case wall on each side
  // (padding + border, mirrored by .vt52-zoomed in css/pdp11.css).
  // Three layers, so the box is the tube plus BOTH walls on each side: the
  // outer case and the recessed bezel, plus their borders. The tube's own
  // left/top offset is the same sum — built from the same two numbers that were
  // just published, so the box and the stylesheet cannot disagree.
  // The case is border-box, so its width includes its own 1px border on each
  // side. The content box must be offset + tube + offset, and the border is
  // added by the browser on top of the width — hence +2 for the case's own
  // hairlines here, while innerOffset above counts only the bezel's.
  var caseBorders = VT52_LAYER_BORDER * 2;
  var wall = (innerOffset * 2) + caseBorders;
  rig.style.width = (u * VT52_SCREEN_W + wall).toFixed(2) + 'px';
  rig.style.height = (u * VT52_SCREEN_H + wall).toFixed(2) + 'px';
  // The tube is an absolutely positioned sibling of the case wall (see
  // .vt52-zoomed .vt52-crt), so its own size is written here too: exactly the
  // Screen marker, which keeps the glass overlays on the glass.
  var tube = rig.querySelector('.vt52-crt');
  if (tube) {
    tube.style.width = (u * VT52_SCREEN_W).toFixed(2) + 'px';
    tube.style.height = (u * VT52_SCREEN_H).toFixed(2) + 'px';
  }
  // Hand the fit back to the scaler (see vt52Rescale below). The cabinet's
  // transform: scale(s) and the container height it reserved were both computed
  // for the NATURAL cabinet, and zoom moves neither the page's box (so the
  // ResizeObserver in installVT52Scaling() stays silent) nor them: the box just
  // written — already sized to the window — used to be multiplied by the old s,
  // so the maximised screen came out needlessly small (69% on a 1400x800
  // window) until something else happened to re-fit it.
  if (typeof window.vt52Rescale === 'function') window.vt52Rescale(rig);
}

function vt52Unzoom(rig) {
  if (!rig) return;
  rig.classList.remove('vt52-zoomed');
  // Drop the inline size so the artwork box rule applies again, hand the unit
  // back to the cabinet fit (syncVt52Unit re-derives it from the artwork) and
  // re-fit the cabinet RIGHT HERE (see vt52Rescale below).
  rig.style.width = '';
  rig.style.height = '';
  var tube = rig.querySelector('.vt52-crt');
  if (tube) { tube.style.width = ''; tube.style.height = ''; }
  if (typeof window.vt52SyncUnit === 'function') window.vt52SyncUnit();
  // Clearing the inline zoom size changes the TERMINAL's geometry, not the
  // page's box, so the ResizeObserver installed by installVT52Scaling() (it
  // watches the page) never fires: the cabinet came back at its natural
  // 1074x830 size, unscaled, and the page's overflow: hidden clipped its lower
  // half until the next window resize. The old call went to
  // window.__vt52Rescale, which was never defined anywhere — a silent no-op.
  if (typeof window.vt52Rescale === 'function') window.vt52Rescale(rig);
}

// ---- Proportional scaling of the VT52 cabinet ----
// When the browser window is too small for the full-size DECscope cabinet,
// scale it down proportionally (transform: scale) instead of clipping it.
// The natural (unscaled) size is measured on every pass after clearing the
// transform, so hidden pages (display:none → offsetWidth 0) are simply
// skipped and get sized once they become visible. The container's height is
// reserved to match the scaled cabinet (transform does not affect layout),
// so there is no dead space or overlap.
// Breathing space around the VT52 cabinet, in px. The artwork's outline
// reaches the viewBox border, so without it the cabinet is flush with the
// window edges after the fit. The vertical gutters clear the corner controls
// (.console-reboot / .quick-boot-btn at the top, .mute-btn / .fullscreen-btn
// at the bottom, 42px tall with a 12px inset = 54px), so the cabinet never
// slides under them; SIDE stays tighter because the buttons hug the corners.
var VT52_GUTTER_SIDE = 18;
var VT52_GUTTER_TOP = 62;    // 54px of controls + 8px of air
var VT52_GUTTER_BOTTOM = 62;

// The fit callback of each VT52 page, keyed by page id and published by
// installVT52Scaling(). The zoom toggle changes a terminal's own size without
// moving the page's box, so it cannot wait for that function's ResizeObserver
// and must not install a second one (they would stack): it calls vt52Rescale()
// instead.
var VT52_FIT = {};

function installVT52Scaling() {
  if (typeof ResizeObserver === 'undefined') return;

  ['page-vt52', 'page-vt52-console', 'page-vt52-2'].forEach(function (pageId) {
    var page = document.getElementById(pageId);
    if (!page) return;
    var container = page.querySelector('.vt52-container');
    var terminal = page.querySelector('.vt52-terminal');
    if (!container || !terminal) return;

    function apply() {
      // Clear the transform AND the reserved height before measuring: the height
      // written by the previous pass (natH*s + statusPad) would otherwise be
      // read back as if it were the natural content height, so statusPad (and
      // therefore the reservation) drifted whenever the terminal's own size
      // changed — the zoom toggle is exactly that case. Same trap the LP11
      // scaler documents below.
      terminal.style.transform = '';
      container.style.height = '';
      var natW = terminal.offsetWidth;
      var natH = terminal.offsetHeight;
      if (!natW || !natH) return; // hidden page — skip until visible
      // Height reserved for the status row below the cabinet.
      var statusPad = Math.max(0, container.offsetHeight - natH);

      // Fit on BOTH axes (mirrors lp11FitScale): the cabinet is taller than it
      // is wide relative to the window, so a width-only fit left the keyboard
      // and the top of the lid clipped by the page's overflow: hidden. The
      // artwork's own aspect is preserved by scaling both axes by one factor.
      // VT52_GUTTER keeps a small breathing space on every side, so the
      // cabinet never touches the window edges (the artwork is a full-bleed
      // drawing: its outline reaches the viewBox border).
      var s = Math.min(1, (page.clientWidth - VT52_GUTTER_SIDE * 2) / natW);
      var availH = page.clientHeight - statusPad - VT52_GUTTER_TOP - VT52_GUTTER_BOTTOM;
      if (availH > 0 && natH > availH) s = Math.min(s, availH / natH);
      if (s < 0.1) s = 0.1; // never collapse below readability
      terminal.style.transformOrigin = 'top center';
      terminal.style.transform = (s < 1) ? 'scale(' + s + ')' : '';
      container.style.height = (natH * s + statusPad) + 'px';
    }

    VT52_FIT[pageId] = apply;
    apply();
    var ro = new ResizeObserver(apply);
    ro.observe(page);
  });
}

// Re-run the cabinet fit for the page that owns a rig. Called by vt52Unzoom()
// once the inline zoom geometry is gone: the cabinet is back at its natural
// size and only the fit knows the scale that keeps it inside the page.
function vt52Rescale(rig) {
  if (!rig || typeof rig.closest !== 'function') return;
  var page = rig.closest('.page');
  var apply = page ? VT52_FIT[page.id] : null;
  if (typeof apply === 'function') apply();
}

// ---- Proportional scaling of the LP11 printer cabinet ----
// Mirrors installVT52Scaling: when the window is too small for the full-width
// (1160px) LP11 cabinet, scale it down proportionally (transform: scale)
// instead of clipping it. The cabinet is pinned to the bottom of the page
// (margin-top:auto), so its reserved layout height is shrunk to natH*s and the
// flex column keeps exactly the visual footprint — no dead space, no bottom
// clipping. The live --lp11-scale variable is consumed by g60printer.css so
// the paper's viewport-relative max-height is divided by the scale, keeping
// the fanfold climbing the same fraction of the window after scaling. Hidden
// pages (display:none → offsetWidth 0) are skipped and re-sized once they
// become visible.
function lp11FitScale(availW, availH, natW, natH, fixedH) {
  if (!natW || !natH) return 1;
  var s = Math.min(1, (availW > 0) ? availW / natW : 1);
  // Only constrain vertically when there is actually room left over for the
  // cabinet after the fixed (unscaled) spacer + actions rows are accounted for.
  var spaceH = availH - fixedH;
  if (spaceH > 0 && natH > spaceH) {
    s = Math.min(s, spaceH / natH);
  }
  if (s < 0.1) s = 0.1; // never collapse below readability
  return s;
}

function installLP11Scaling() {
  if (typeof ResizeObserver === 'undefined') return;
  var page = document.getElementById('page-printer');
  if (!page) return;
  var cabinet = page.querySelector('.lp11-cabinet');
  var spacer = page.querySelector('p.clear');
  var actions = page.querySelector('.printer-actions');
  if (!cabinet || !actions) return;

  function apply() {
    // Clear the transform, reserved geometry and margins before measuring, so
    // offsetHeight always returns the natural (unscaled) size. Leaving the
    // previously applied scale/height/margin in place would make each pass
    // compound on the last (offsetHeight would already be the shrunk height)
    // and the cabinet would never restore when the window grows back.
    cabinet.style.transform = '';
    cabinet.style.height = '';
    cabinet.style.marginBottom = '';
    cabinet.style.setProperty('--lp11-scale', 1);
    var natW = cabinet.offsetWidth;
    var natH = cabinet.offsetHeight;
    if (!natW || !natH) return; // hidden page — skip until visible

    // Unscaled chrome (top spacer + actions row) keeps its full layout height.
    var fixedH = (spacer ? spacer.offsetHeight : 0) +
                 (actions ? actions.offsetHeight : 0);
    var s = lp11FitScale(page.clientWidth - 24, page.clientHeight - 24,
                         natW, natH, fixedH);

    cabinet.style.transformOrigin = 'top center';
    cabinet.style.transform = (s < 1) ? 'scale(' + s + ')' : '';
    // Keep the cabinet at its natural height so its beige background covers the
    // full content (mechanics bay + operator console) and scales uniformly with
    // it. Reserving the height here would double-shrink the background (the
    // scale is applied again by the transform) and leave the console strip
    // sticking out below the cabinet. Transform does not affect layout, so pull
    // the following actions row up by the now-empty bottom (natH*(1-s)) with a
    // negative margin: the scaled cabinet sits flush above the actions row.
    cabinet.style.marginBottom = (s < 1) ? (-(natH * (1 - s))) + 'px' : '';
    cabinet.style.setProperty('--lp11-scale', s);
  }

  apply();
  var ro = new ResizeObserver(apply);
  ro.observe(page);
}

// ---- Proportional scaling of the front panel (with the Help Me! sticker) ----
// The PDP-11/70 front panel (.frame) has a fixed native size and — unlike the
// VT52 and LP11 cabinets — was never scaled down, so on narrow windows (small
// viewport or a high UI zoom) the operator's hand-written sticky note, which
// sticks out ~270px to the LEFT of the panel (see .panel-sticker in
// css/pdp11.css), slid under the navigation sidebar. This mirrors
// installLP11Scaling: when the panel page cannot fit the panel plus its
// sticker, scale the whole .frame (the sticker is a child of .frame, so it
// scales along) via transform: scale.
//
// The note must never be paid for with panel size. Beside the panel it costs
// its own width on BOTH sides, because the frame stays centred — and on a
// narrow window that reserve is exactly what used to shrink the cabinet. So
// when the note does not fit beside the panel it moves ABOVE or BELOW it,
// whichever side of the cabinet has more room to spare (panelStickerSide),
// where it costs height instead of width. Either way the room it occupies is
// reserved on both sides of the centred frame (the formula below is
// symmetric), which is also what keeps the note inside the page: #page-panel
// is overflow:hidden.
//
// The extent is measured live from the note's rotated bounding box
// (getBoundingClientRect already includes the -3deg tilt), so the fit always
// reserves exactly what the note actually needs. A 40px page margin keeps the
// note M/2 = 20px clear of the page edge — past the sidebar's box-shadow —
// whenever scaling is active.
function panelFitScale(availW, availH, natW, natH, stickerExtent, stickerVExtent) {
  if (!natW || !natH) return 1;
  var s = Math.min(1, (availW > 0) ? availW / (natW + 2 * stickerExtent) : 1);
  // The note stands beside the panel (stickerExtent wide, reserved twice) or
  // above/below it (stickerVExtent tall, reserved twice as well, because the
  // frame is centred on both axes). Only the axis the note occupies changes
  // the footprint; with no note at all the footprint is the panel itself.
  var footprintH = natH + 2 * ((stickerVExtent > 0) ? stickerVExtent : 0);
  if (availH > 0 && footprintH > availH) {
    s = Math.min(s, availH / footprintH);
  }
  if (s < 0.1) s = 0.1; // never collapse below readability
  return s;
}

// Which side of the cabinet the note takes: "left" (beside the panel, the
// default), "above" or "below". BESIDE the panel the note costs width on both
// sides of the centred frame — the room the cabinet would pay for by shrinking
// — so as soon as it does not fit there it moves above or below, where the
// roomier of the two sides wins. The inputs are CSS pixels: `side`, `above`
// and `below` are the free room the page has around the panel, while
// `needSide` and `needHeight` are what the note's own box asks for. An
// unmeasurable note (needHeight 0) stays beside the panel.
function panelStickerSide(room) {
  if (!room) return "left";
  var px = function (value) {
    var n = Number(value);
    return isFinite(n) ? n : 0;
  };
  var needSide = px(room.needSide);
  var needHeight = px(room.needHeight);
  if (needHeight <= 0) return "left";        // nothing measured yet
  if (px(room.side) >= needSide) return "left"; // fits beside the panel
  return (px(room.above) >= px(room.below)) ? "above" : "below";
}

function installPanelScaling() {
  if (typeof ResizeObserver === 'undefined') return;
  var page = document.getElementById('page-panel');
  if (!page) return;
  var frame = page.querySelector('.frame');
  if (!frame) return;
  var sticker = page.querySelector('.panel-sticker');
  // Fallback for the note's WIDTH when it cannot be measured (a visible note
  // whose layout has not flushed yet): 260px wide note + 8px gap to the panel
  // edge (see css/pdp11.css .panel-sticker). Its height stays 0, which keeps
  // the note beside the panel until the note itself is measurable.
  var fallbackExtent = 268;
  // The gaps the stylesheet leaves between the panel and the note: 2 units to
  // the side and 2 units above/below (--unitWidth = 4px, --unitHeight = 5px).
  var GAP_SIDE = 8;
  var GAP_VERTICAL = 10;

  // The note's own bounding box — its -3deg tilt and the gap to the panel edge
  // included — plus what each placement asks for. Measured from the note
  // ITSELF, never from where it currently sits: a decision fed by the current
  // protrusion would flip between the placements, because beside the panel the
  // protrusion is ~280px while above or below it is 0. Returns null while the
  // note is hidden or not rendered yet.
  function measureNote() {
    if (!sticker || sticker.classList.contains('hidden')) return null;
    var sr = sticker.getBoundingClientRect();
    if (!sr.width || !sr.height) return null; // not rendered yet
    var fr = frame.getBoundingClientRect();
    return {
      extent: Math.max(0, fr.left - sr.left),
      needSide: sr.width + GAP_SIDE,
      needHeight: sr.height + GAP_VERTICAL
    };
  }

  // Above or below the cabinet the note is a different animal: see the
  // .sticker-above / .sticker-below rules in css/pdp11.css.
  function setSide(side) {
    if (!sticker) return;
    sticker.classList.toggle('sticker-above', side === 'above');
    sticker.classList.toggle('sticker-below', side === 'below');
  }

  function apply() {
    // Clear the transform before measuring so offsetWidth returns the natural
    // (unscaled) size; hidden pages (display:none -> offsetWidth 0) are
    // skipped and re-sized once they become visible.
    frame.style.transform = '';
    var natW = frame.offsetWidth;
    var natH = frame.offsetHeight;
    if (!natW || !natH) return; // hidden page - skip until visible

    // 40px horizontal margin keeps the note's bounding box M/2 = 20px clear of
    // the page edge (and past the sidebar's box-shadow) whenever scaling is
    // active; the same 40px vertical margin mirrors it on the other axis.
    var availW = page.clientWidth - 40;
    var availH = page.clientHeight - 40;

    var note = measureNote();
    if (!note && sticker && !sticker.classList.contains('hidden')) {
      note = { extent: fallbackExtent, needSide: fallbackExtent, needHeight: 0 };
    }

    var side = 'left';
    if (note) {
      var fr = frame.getBoundingClientRect();
      var pr = page.getBoundingClientRect();
      // The machine's own controls are pinned to the top of the page on a
      // touch device (--touch-strip-h, see css/pdp11.css), on top of it: that
      // band is not free room for the note.
      var strip = 0;
      try {
        strip = parseFloat(getComputedStyle(document.body)
          .getPropertyValue('--touch-strip-h')) || 0;
      } catch (e) { strip = 0; }
      side = panelStickerSide({
        side: (availW - natW) / 2,
        above: fr.top - pr.top - 20 - strip,
        below: pr.bottom - fr.bottom - 20,
        needSide: note.needSide,
        needHeight: note.needHeight
      });
      setSide(side);
    }

    var extentH = (side === 'left' && note) ? note.extent : 0;
    var extentV = (side !== 'left' && note) ? note.needHeight : 0;
    var s = panelFitScale(availW, availH, natW, natH, extentH, extentV);
    // 'center center' pivots around the flex-centred layout box, so the
    // shrunk panel (and its sticker) stay visually centred in the page.
    frame.style.transformOrigin = 'center center';
    frame.style.transform = (s < 1) ? 'scale(' + s + ')' : '';
  }

  apply();
  var ro = new ResizeObserver(apply);
  ro.observe(page);
  // The note is absolute/out-of-flow, so toggling its visibility does not
  // resize the page; observe it directly so apply() re-runs (and re-measures
  // the extent) when the Help Me! button shows/hides the sticker.
  if (sticker) ro.observe(sticker);
}

// ---- Model 33 ASR console paper: grow upward to the top of the window ----
// Mirrors the LP11 printer page: the console paper is anchored to the
// carriage and grows upward (height:auto, bottom:64px in g60printer.css)
// until its top edge reaches the top of the browser window, at which point
// the paper's own scrollbar appears. The teletype page is vertically
// centred (justify-content:center), so the carriage-to-window-top distance
// is NOT a fixed constant (unlike the LP11 cabinet, which is pinned to the
// bottom of the page) — it must be measured live. The paper bottom (== the
// carriage) in viewport coordinates is exactly the max height that lets the
// paper top reach y=0, so it is applied as --tty-paper-max.
// Kept as a standalone, DOM-free helper so it can be extracted and
// unit-tested in Node (see tests/teletype-paper-growth.test.js).
function teletypePaperMaxHeight(carriageBottomPx, topReservePx) {
  var max = Number(carriageBottomPx) - (Number(topReservePx) || 0);
  return max > 0 ? max : 0;
}

// Visual scale of a teletype element: its rendered width (transforms applied)
// over its layout width (transform-free). The rig is scaled as a whole
// (installTeletypeScaling sets --tty-scale) and every block inside it carries
// its own contain scale (--tty-*-k, see the "SVG art layer" block in
// css/g60printer.css), so the ratio IS the product of those transforms — the
// paper window and the two hanging tapes divide their viewport-driven
// max-height by it to still reach the window edge. Pure (both widths are
// injected) so it can be extracted and unit-tested in Node.
function ttyScaleFor(rectWidth, offsetWidth) {
  var rendered = Number(rectWidth);
  var layout = Number(offsetWidth);
  if (!isFinite(rendered) || !isFinite(layout) || layout <= 0 || rendered <= 0) {
    return 1;
  }
  return rendered / layout;
}

// ---- The artwork is the source of truth ------------------------------------
// The marker rects of assets/Model-33-ASR.svg are read AT RUNTIME and pushed
// into the --tty-* variables of #teletype-rig, so moving a marker in Inkscape
// moves the matching HTML control — the numbers in css/g60printer.css are only
// the fallback for builds where the artwork cannot be fetched (strict file://
// origin). The parser is pure and unit-tested
// (tests/teletype-svg-backdrop.test.js).
var TTY_ART_URL = 'assets/Model-33-ASR.svg';

// The fetched artwork text, kept so the quad projections can be re-derived
// whenever their inputs move (the sheet factor follows the column count).
var ttyArtText = '';

// Marker id -> CSS variable prefix (the order is irrelevant).
var TTY_MARKER_VARS = [
  { id: 'Keyboard', prefix: '--tty-kbd' },
  { id: 'Apron', prefix: '--tty-apron' },
  // The punch unit is split in two: the control area (REL/OFF/BSP/ON buttons)
  // and the punched tape (its axis and exit line) are separate drawings on the
  // real machine, so they carry separate markers.
  { id: 'PuncherControl', prefix: '--tty-pctrl' },
  { id: 'PuncherTape', prefix: '--tty-ptape' },
  // ... and the reader unit the same way: the switch plate and the loaded tape.
  { id: 'ReaderControl', prefix: '--tty-rctrl' },
  { id: 'ReaderTape', prefix: '--tty-rtape' },
  { id: 'Paper', prefix: '--tty-paper' },
  { id: 'Caret', prefix: '--tty-caret' }
];

// ---- Four-point markers (perspective areas) --------------------------------
// A marker may be drawn as a QUADRILATERAL instead of a rectangle: the artist
// fits four corners over the drawing (Inkscape's Pen tool with straight
// segments, or a polygon) and the page projects the matching HTML layer onto
// them with a matrix3d(). Rectangles keep the honest uniform/contain fit, so
// only markers that really are quads change behaviour.

// Pure: the four corners of a marker in SVG user units, or null when it is not
// a quadrilateral. Accepts <polygon>/<polyline points="..."> and a
// straight-line <path> (M/L/H/V plus Z); anything with curves or arcs returns
// null, which keeps the stylesheet fallback.
function ttyMarkerQuad(svgText, id) {
  // A <rect> that carries its OWN transform (Inkscape's rotate()/matrix(), as
  // when the artist tilts a marker over a tilted drawing) is a quadrilateral
  // too: its four transformed corners are returned. A plain rect stays null —
  // rectangles keep the honest uniform fit.
  var rect = new RegExp('<rect[^>]*id="' + id + '"[^>]*/?>').exec(svgText);
  if (rect) {
    var transform = /transform="([^"]+)"/.exec(rect[0]);
    if (!transform) return null; // a plain rectangle: the uniform fit stays
    var matrix = ttyMarkerTransform(transform[1]);
    if (!matrix) return null;
    var attrs = {};
    var reAttr = /([a-zA-Z:-]+)="([^"]*)"/g;
    var hit;
    while ((hit = reAttr.exec(rect[0])) !== null) attrs[hit[1]] = hit[2];
    var x = parseFloat(attrs.x), y = parseFloat(attrs.y);
    var w = parseFloat(attrs.width), h = parseFloat(attrs.height);
    if (!isFinite(x) || !isFinite(y) || !isFinite(w) || !isFinite(h)) return null;
    var corners = [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];
    var out = [];
    for (var c = 0; c < corners.length; c++) {
      out.push([
        matrix[0] * corners[c][0] + matrix[2] * corners[c][1] + matrix[4],
        matrix[1] * corners[c][0] + matrix[3] * corners[c][1] + matrix[5]
      ]);
    }
    return out;
  }

  var element = new RegExp('<(polygon|polyline|path)[^>]*id="' + id + '"[^>]*/?>')
    .exec(svgText);
  if (!element) return null;
  var tag = element[1];
  var text = element[0];
  var points = [];
  if (tag === "polygon" || tag === "polyline") {
    var attr = /points="([^"]+)"/.exec(text);
    if (!attr) return null;
    var pairs = attr[1].trim().split(/[\s,]+/);
    if (pairs.length !== 8) return null;
    for (var i = 0; i < 8; i += 2) {
      points.push([parseFloat(pairs[i]), parseFloat(pairs[i + 1])]);
    }
  } else {
    var d = /d="([^"]+)"/.exec(text);
    if (!d) return null;
    points = ttyStraightPathPoints(d[1]);
    if (!points) return null;
  }
  for (var j = 0; j < points.length; j++) {
    if (!isFinite(points[j][0]) || !isFinite(points[j][1])) return null;
  }
  return points.length === 4 ? points : null;
}

// Pure: compose an SVG transform list (matrix/translate/scale/rotate) into the
// [a b c d e f] matrix, or null for anything not supported (skewX/skewY, bad
// numbers) so the caller falls back to the uniform fit.
function ttyMarkerTransform(text) {
  var re = /([a-zA-Z]+)\s*\(([^)]*)\)/g;
  var m = [1, 0, 0, 1, 0, 0];
  var part;
  var seen = false;
  while ((part = re.exec(String(text))) !== null) {
    seen = true;
    var name = part[1];
    var args = part[2].trim().split(/[\s,]+/).filter(function (v) { return v !== ""; })
      .map(parseFloat);
    var t = null;
    if (name === "matrix") {
      t = args.length === 6 ? args.slice() : null;
    } else if (name === "translate") {
      t = [1, 0, 0, 1, args[0] || 0, (args.length > 1) ? args[1] : 0];
    } else if (name === "scale") {
      var sy = (args.length > 1) ? args[1] : args[0];
      t = [args[0], 0, 0, sy, 0, 0];
    } else if (name === "rotate") {
      var rad = args[0] * Math.PI / 180;
      var cos = Math.cos(rad), sin = Math.sin(rad);
      if (args.length >= 3) {
        var cx = args[1], cy = args[2];
        t = [cos, sin, -sin, cos,
             cx - cos * cx + sin * cy, cy - sin * cx - cos * cy];
      } else {
        t = [cos, sin, -sin, cos, 0, 0];
      }
    }
    if (!t) return null;
    for (var i = 0; i < 6; i++) {
      if (!isFinite(t[i])) return null;
    }
    m = ttyMatrixMultiply(m, t);
  }
  return seen ? m : null;
}

// Pure: multiply two SVG matrices (m1 applied after m2, SVG nesting order).
function ttyMatrixMultiply(m1, m2) {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5]
  ];
}

// Pure: the corner list of a straight-line SVG path, or null when the path
// contains curves/arcs or does not end up with exactly four points.
function ttyStraightPathPoints(d) {
  var tokens = String(d).match(/[a-zA-Z]|-?\d*\.?\d+(?:[eE][-+]?\d+)?/g);
  if (!tokens) return null;
  var points = [];
  var cur = [0, 0];
  var cmd = null;
  var i = 0;
  while (i < tokens.length) {
    if (/^[a-zA-Z]$/.test(tokens[i])) cmd = tokens[i++];
    var a, b;
    switch (cmd) {
      case "M":
      case "m":
        a = parseFloat(tokens[i++]);
        b = parseFloat(tokens[i++]);
        cur = (cmd === "m") ? [cur[0] + a, cur[1] + b] : [a, b];
        points.push(cur.slice());
        cmd = (cmd === "m") ? "l" : "L"; // implicit lineto follows a moveto
        break;
      case "L":
      case "l":
        a = parseFloat(tokens[i++]);
        b = parseFloat(tokens[i++]);
        cur = (cmd === "l") ? [cur[0] + a, cur[1] + b] : [a, b];
        points.push(cur.slice());
        break;
      case "H":
      case "h":
        a = parseFloat(tokens[i++]);
        cur = [(cmd === "h") ? cur[0] + a : a, cur[1]];
        points.push(cur.slice());
        break;
      case "V":
      case "v":
        b = parseFloat(tokens[i++]);
        cur = [cur[0], (cmd === "v") ? cur[1] + b : b];
        points.push(cur.slice());
        break;
      case "Z":
      case "z":
        i = tokens.length;
        break;
      default:
        return null; // curves, arcs, or a malformed path
    }
  }
  return points.length === 4 ? points : null;
}

// Pure: the CSS matrix3d() that projects a w x h box onto four points
// (each [x, y] in the element's LOCAL px space — quad[0] is where the element's
// own top-left corner lands). Returns null for a degenerate quad, so the caller
// keeps the uniform fit. Implemented as a homography solved from the four point
// correspondences; the CSS argument list is column-major.
function ttyQuadMatrix3d(w, h, quad) {
  if (!quad || quad.length !== 4 || !(w > 0) || !(h > 0)) return null;
  var src = [[0, 0], [w, 0], [w, h], [0, h]];
  var rows = [];
  var rhs = [];
  for (var i = 0; i < 4; i++) {
    var x = src[i][0], y = src[i][1];
    var u = quad[i][0], v = quad[i][1];
    rows.push([x, y, 1, 0, 0, 0, -u * x, -u * y]);
    rhs.push(u);
    rows.push([0, 0, 0, x, y, 1, -v * x, -v * y]);
    rhs.push(v);
  }
  var m = ttySolveLinear(rows, rhs);
  if (!m) return null;
  var args = [m[0], m[3], 0, m[6],
              m[1], m[4], 0, m[7],
              0, 0, 1, 0,
              m[2], m[5], 0, 1];
  for (var j = 0; j < args.length; j++) {
    if (!isFinite(args[j])) return null;
  }
  return "matrix3d(" + args.join(", ") + ")";
}

// Pure: Gaussian elimination with partial pivoting for an n x n system.
// Returns null when the matrix is singular (a degenerate quad).
function ttySolveLinear(rows, rhs) {
  var n = rows.length;
  var a = [];
  for (var i = 0; i < n; i++) a.push(rows[i].slice().concat([rhs[i]]));
  for (var col = 0; col < n; col++) {
    var pivot = col;
    for (var r = col + 1; r < n; r++) {
      if (Math.abs(a[r][col]) > Math.abs(a[pivot][col])) pivot = r;
    }
    if (Math.abs(a[pivot][col]) < 1e-12) return null;
    var tmp = a[col]; a[col] = a[pivot]; a[pivot] = tmp;
    for (var r2 = 0; r2 < n; r2++) {
      if (r2 === col) continue;
      var factor = a[r2][col] / a[col][col];
      if (factor === 0) continue;
      for (var c = col; c <= n; c++) a[r2][c] -= factor * a[col][c];
    }
  }
  var out = [];
  for (var k = 0; k < n; k++) out.push(a[k][n] / a[k][k]);
  return out;
}

// Every layer that may be projected into a quad marker: the native px box it
// occupies, the marker it belongs to and HOW its stylesheet fallback lays it
// out (the projection must replace that fallback exactly):
//   anchor "corner" — the layer sits at the marker's TOP-LEFT corner and its
//     w x h box is fitted onto the marker rect (the fallback is that fit), so
//     the projection maps the same box from the same corner;
//   anchor "centre" — the layer is CENTRED on the marker (the fallback carries
//     the centring), so the box is projected from the marker CENTRE;
//   anchor "sheet"  — the layer keeps its own dynamic scale (the printed
//     sheet's width follows the column count), so only the artist's transform
//     is published, pivoting on `pivot` in the layer's own px.
// Only a marker drawn as a QUAD publishes anything: a rectangle keeps the
// stylesheet's honest fit, so nothing changes until the artist tilts a marker.
var TTY_QUAD_MARKERS = [
  // The REL/OFF/BSP/ON cluster.
  { id: "PuncherControl", prefix: "--tty-pctrl", name: "--tty-pctrl-matrix",
    anchor: "corner", w: 106, h: 64 },
  // The vertical four-detent reader lever block (its native PORTRAIT 40x115 px
  // frame — the artist's ReaderControl marker is a vertical slot, so the quad
  // projection must map THIS rectangle onto the marker, not the former knob).
  { id: "ReaderControl", prefix: "--tty-rctrl", name: "--tty-rctrl-matrix",
    anchor: "corner", w: 40, h: 115 },
  // The key deck: anchored to the Keyboard marker's corner and stretched to its
  // width/height (576x212 — see model33KeyGrid).
  { id: "Keyboard", prefix: "--tty-kbd", name: "--tty-kbd-matrix",
    anchor: "corner", w: 576, h: 212 },
  // The CCU apron block (knob + three labels), centred on the Apron marker.
  { id: "Apron", prefix: "--tty-apron", name: "--tty-apron-matrix",
    anchor: "centre", w: 118, h: 66 },
  // The printed sheet: the printer block's own scale stays (the sheet width
  // follows the column count), and the artist's transform of the Paper marker
  // — or, when that rect is plain, of the Caret band — is applied on top, so
  // the sheet tilts with the platen it lies in. 404/316 is the printer's print
  // point (sheet centre, print line) in the block's own px.
  { id: "Paper", prefix: "--tty-paper", name: "--tty-paper-matrix",
    anchor: "sheet", altId: "Caret", pivot: [404, 316] }
];

// Pure: the column-major matrix3d() of a 2D affine matrix [a b c d e f] in the
// SVG convention (x' = a*x + c*y + e, y' = b*x + d*y + f).
function ttyAffineMatrix3d(a, b, c, d, e, f) {
  var args = [a, b, 0, 0, c, d, 0, 0, 0, 0, 1, 0, e, f, 0, 1];
  for (var i = 0; i < args.length; i++) {
    if (!isFinite(args[i])) return null;
  }
  return "matrix3d(" + args.join(", ") + ")";
}

// Pure: the transform attribute of a marker <rect> ("" when it carries none).
function ttyMarkerRectTransform(svgText, id) {
  var element = new RegExp('<rect[^>]*id="' + id + '"[^>]*/>').exec(svgText);
  if (!element) return "";
  var transform = /transform="([^"]+)"/.exec(element[0]);
  return transform ? transform[1] : "";
}

// Pure: the matrix3d() the layer of a quad marker must consume, or null when
// the marker is not a quad (a rectangle keeps the stylesheet fit), its numbers
// are missing, the projection is degenerate or the layer's mode cannot express
// the artist's transform.
//   entry — one TTY_QUAD_MARKERS row
//   quad  — the four marker corners, SVG units (ttyMarkerQuad)
//   vars  — the marker numbers, SVG units (ttyMarkerVars output)
//   opts  — { unit, sheetK, artTransform }
function ttyQuadLayerMatrix(entry, quad, vars, opts) {
  if (!entry || !quad || quad.length !== 4 || !opts) return null;
  var unit = opts.unit;
  if (!isFinite(unit) || unit <= 0) return null;
  function marker(name) {
    var value = parseFloat(vars ? vars[name] : NaN);
    return isFinite(value) ? value : null;
  }
  if (entry.anchor === "sheet") {
    // The printer block keeps its own scale, so only the artist's transform is
    // published — expressed in the block's own px and pivoting on the print
    // point. For an affine transform L/t the map is
    //   M(p) = L*(p - pivot) + pivot + (L*C + t - C) / k
    // where C is the print point in rig px and k the factor the stylesheet
    // scales the block by (the block's px are k times smaller than the rig's,
    // so a translation shrinks by k).
    var affine = ttyMarkerTransform(opts.artTransform || "");
    var sheetK = opts.sheetK;
    if (!affine || !entry.pivot) return null;
    if (!isFinite(sheetK) || sheetK <= 0) return null;
    var cx = marker("--tty-paper-x");
    var cw = marker("--tty-paper-w");
    var lineY = marker("--tty-caret-line-y");
    if (cx === null || cw === null || lineY === null) return null;
    var line = [(cx + cw / 2) * unit, lineY * unit];
    var pivot = entry.pivot;
    var movedX = affine[0] * line[0] + affine[2] * line[1] + affine[4] - line[0];
    var movedY = affine[1] * line[0] + affine[3] * line[1] + affine[5] - line[1];
    var tx = pivot[0] - (affine[0] * pivot[0] + affine[2] * pivot[1]) + movedX / sheetK;
    var ty = pivot[1] - (affine[1] * pivot[0] + affine[3] * pivot[1]) + movedY / sheetK;
    return ttyAffineMatrix3d(affine[0], affine[1], affine[2], affine[3], tx, ty);
  }

  // The anchor is the point the stylesheet positions the layer BY: the marker's
  // top-left corner (corner fit) or its centre (centred block).
  var w = marker(entry.prefix + "-w");
  var h = marker(entry.prefix + "-h");
  var x = marker(entry.prefix + "-x");
  var y = marker(entry.prefix + "-y");
  if (w === null || h === null || x === null || y === null) return null;
  var centred = (entry.anchor === "centre");
  var anchorX = (centred ? x + w / 2 : x) * unit;
  var anchorY = (centred ? y + h / 2 : y) * unit;
  var target = [];
  for (var i = 0; i < 4; i++) {
    target.push([quad[i][0] * unit - anchorX, quad[i][1] * unit - anchorY]);
  }
  return ttyQuadMatrix3d(entry.w, entry.h, target);
}

// The factor the stylesheet scales the printer block by (--tty-sheet-k, see
// css/g60printer.css): the Paper marker divided by the sheet the printer really
// laid out. 741 is the fetch-less stylesheet fallback.
function ttySheetFactor(vars, unit) {
  var rig = document.getElementById('teletype-rig');
  var native = rig ? parseFloat(rig.style.getPropertyValue('--tty-sheet-native')) : NaN;
  if (!isFinite(native) || native <= 0) native = 741;
  var w = parseFloat(vars ? vars['--tty-paper-w'] : NaN);
  if (!isFinite(w) || !isFinite(unit) || unit <= 0) return NaN;
  return unit * w / native;
}

// Compute the projection of every quad marker and publish it on the rig; the
// stylesheet falls back to its own fit when the variable is absent, so a
// rectangular marker changes nothing.
function applyTtyQuadMatrices(rig, svgText) {
  var vars = ttyMarkerVars(svgText) || {};
  var unit = parseFloat(window.getComputedStyle(rig).getPropertyValue("--tty-u-num"));
  if (!isFinite(unit) || unit <= 0) return;
  var sheetK = ttySheetFactor(vars, unit);
  for (var i = 0; i < TTY_QUAD_MARKERS.length; i++) {
    var marker = TTY_QUAD_MARKERS[i];
    var quad = ttyMarkerQuad(svgText, marker.id);
    var source = marker.id;
    if (!quad && marker.altId) {
      // The printed sheet may be tilted through either of its two markers.
      quad = ttyMarkerQuad(svgText, marker.altId);
      source = marker.altId;
    }
    var matrix = quad
      ? ttyQuadLayerMatrix(marker, quad, vars, {
          unit: unit,
          sheetK: sheetK,
          artTransform: ttyMarkerRectTransform(svgText, source)
        })
      : null;
    if (matrix) rig.style.setProperty(marker.name, matrix);
    else rig.style.removeProperty(marker.name);
  }
}

// Pure: SVG text -> { '--tty-kbd-x': '127.64988', ... } (x/y/w/h per marker
// plus the viewBox and the derived print line). Missing markers are skipped, so
// a partial result keeps the stylesheet fallback for whatever is absent.
function ttyMarkerVars(svgText) {
  if (!svgText) return null;
  var out = {};
  var viewBox = /viewBox="0 0 ([-0-9.eE]+) ([-0-9.eE]+)"/.exec(svgText);
  if (viewBox) {
    out['--tty-vb-w'] = viewBox[1];
    out['--tty-vb-h'] = viewBox[2];
  }
  for (var i = 0; i < TTY_MARKER_VARS.length; i++) {
    var marker = TTY_MARKER_VARS[i];
    var element = new RegExp('<rect[^>]*id="' + marker.id + '"[^>]*/>').exec(svgText);
    if (!element) continue;
    var rect = element[0];
    var value = function (attr) {
      var m = new RegExp(attr + '="([-0-9.eE]+)"').exec(rect);
      return m ? m[1] : null;
    };
    var x = value('x'), y = value('y'), w = value('width'), h = value('height');
    if (x === null || y === null || w === null || h === null) continue;
    out[marker.prefix + '-x'] = x;
    out[marker.prefix + '-y'] = y;
    out[marker.prefix + '-w'] = w;
    out[marker.prefix + '-h'] = h;
  }
  // The print line is the Caret band's BOTTOM edge (y + h).
  if (out['--tty-caret-y'] && out['--tty-caret-h']) {
    out['--tty-caret-line-y'] = String(parseFloat(out['--tty-caret-y']) +
      parseFloat(out['--tty-caret-h']));
  }
  return out;
}

// Pure: the id of the artwork layer addressed by its Inkscape LABEL (the id
// itself may be renamed by the editor at any save) — "" when there is none.
// The top layer is "Foreground"; the middle one is "Middle" (a layer painted
// BETWEEN the two hanging tapes: the tongues the tapes slip under / come out
// over). Matched by label first, then by an id that mentions it.
function ttyArtLayerId(svgText, wanted) {
  var want = String(wanted || "").toLowerCase();
  if (!want) return "";
  var tags = String(svgText || "").match(/<g\b[^>]*>/g) || [];
  var i, label, id;
  for (i = 0; i < tags.length; i++) {
    label = /inkscape:label="([^"]*)"/.exec(tags[i]);
    if (label && label[1].trim().toLowerCase() === want) {
      id = /id="([^"]*)"/.exec(tags[i]);
      if (id && id[1]) return id[1];
    }
  }
  for (i = 0; i < tags.length; i++) {
    id = /id="([^"]*)"/.exec(tags[i]);
    if (!id || !id[1]) continue;
    if (id[1].toLowerCase().indexOf(want) === -1) continue;
    return id[1];
  }
  return "";
}

// The artwork's top layer: the one painted ABOVE every live control.
function ttyForegroundLayerId(svgText) {
  return ttyArtLayerId(svgText, "Foreground");
}

// The front-most layers the page inlines out of the artwork (the stylesheet
// owns the stacking order, see css/g60printer.css):
//   Middle     — BETWEEN the two hanging tapes: the tongues drawn there — the
//                reader tongue the reader tape slips UNDER, and the punch
//                tongue the punched tape comes out OVER;
//   Foreground — above everything.
// Either layer may be absent: its host is then simply left empty.
var TTY_ART_LAYERS = [
  { host: 'tty-foreground-back', label: 'Middle' },
  { host: 'tty-foreground', label: 'Foreground' }
];

// The machine itself is the #tty-backdrop artwork, i.e. BEHIND every control,
// so a layer that must cover the keys or the hanging tapes cannot be part of
// it. The page therefore inlines the SAME artwork — fetched once — stripped
// down to those layers (plus <defs>, where the artwork's gradients live) into
// their host elements, which the stylesheet stacks over the controls.
//
// The backdrop is the CSS background in css/g60printer.css (stretched to the
// rig box, so it follows --tty-scale with no help), and the fetched copy is
// the one whose layers get inlined here.
function installTtyLayer(svgText, hostId, id) {
  var node = document.getElementById(hostId);
  if (!node || typeof DOMParser === 'undefined') return;
  node.textContent = '';
  if (!id) return; // no such layer: nothing has to paint there
  var parsed = new DOMParser().parseFromString(String(svgText), 'image/svg+xml');
  var root = parsed && parsed.documentElement;
  if (!root || root.localName !== 'svg') return; // malformed artwork
  var viewBox = root.getAttribute('viewBox');
  if (!viewBox) return;
  var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', viewBox);
  // The backdrop stretches the artwork to the rig box (background-size: 100%
  // 100%), so these copies have to stretch exactly the same way to line up. The
  // size lives on the element itself: a stylesheet rule for the inlined <svg>
  // would only add a second place to keep in step.
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('width', '100%');
  svg.setAttribute('height', '100%');
  svg.setAttribute('style', 'display:block');
  var layer = null;
  for (var i = 0; i < root.children.length; i++) {
    var child = root.children[i];
    if (child.localName === 'defs') {
      svg.appendChild(document.importNode(child, true));
    } else if (child.getAttribute('id') === id) {
      layer = child;
    }
  }
  if (!layer) return;
  svg.appendChild(document.importNode(layer, true));
  node.appendChild(svg);
}

// Inline every front-most artwork layer into its host (see TTY_ART_LAYERS).
function installTtyForeground(svgText) {
  for (var i = 0; i < TTY_ART_LAYERS.length; i++) {
    installTtyLayer(svgText,
      TTY_ART_LAYERS[i].host,
      ttyArtLayerId(svgText, TTY_ART_LAYERS[i].label));
  }
}

// Paint the fetched artwork as the backdrop's CSS background.
//
// The stylesheet used to name the file in `background-image` AND the marker
// pass fetched it, so the browser downloaded the same 74 KB twice (a CSS
// background and a fetch are separate cache entries). Keeping the CSS copy
// would mean two downloads; inlining an <svg> instead broke the stretch,
// because a replaced element does not follow --tty-scale (see #77).
//
// So: keep exactly ONE network request (the fetch below) and hand the CSS the
// bytes it already has, as a blob URL. The background stays a CSS background —
// stretched into the box by the engine, following the rig scale with no help —
// and the second download is gone.
function paintTtyBackdrop(text) {
  var node = document.getElementById('tty-backdrop');
  if (!node || typeof Blob === 'undefined' || typeof URL === 'undefined' ||
      typeof URL.createObjectURL !== 'function') {
    return false;
  }
  try {
    var blob = new Blob([text], { type: 'image/svg+xml' });
    var url = URL.createObjectURL(blob);
    node.style.background = 'url("' + url + '") center center / 100% 100% no-repeat';
    // The blob must outlive the paint, but not the page: releasing it earlier
    // would blank the backdrop. Keep the handle for tests/diagnostics.
    node.dataset.artworkBlob = url;
    return true;
  } catch (err) {
    return false; // stylesheet fallback (or the plain URL) stays in charge
  }
}

// Fetch the artwork, apply the markers and re-derive everything that depends on
// them (the rig scale, the paper ceiling and the two hanging tapes).
function installTtyArtLayer() {
  var rig = document.getElementById('teletype-rig');
  if (!rig || typeof fetch !== 'function') return Promise.resolve(null);
  return fetch(TTY_ART_URL)
    .then(function (res) { return res && res.ok ? res.text() : null; })
    .then(function (text) {
      var vars = ttyMarkerVars(text);
      if (!vars) return;
      ttyArtText = text; // kept for later re-projections (sheet factor)
      // One request painted twice: the backdrop takes these very bytes as a CSS
      // background (see paintTtyBackdrop), so the browser never fetches the
      // artwork a second time for the stylesheet.
      paintTtyBackdrop(text);
      for (var name in vars) {
        if (Object.prototype.hasOwnProperty.call(vars, name)) {
          rig.style.setProperty(name, vars[name]);
        }
      }
      window.__ttyMarkerVars = vars; // inspectable from the console/tests
      // Four-point markers (perspective areas) switch their layer to matrix3d.
      applyTtyQuadMatrices(rig, text);
      // The artwork's Foreground layer goes ABOVE the controls (keys, tapes).
      installTtyForeground(text);
      // The sheet scale follows the marker AND the real sheet width.
      ttySyncSheetWidth();
      if (typeof window.__ttyRescale === 'function') window.__ttyRescale();
      else teletypePaperGrowthApply();
      if (window.paperTape && typeof window.paperTape.refreshHeight === 'function') {
        window.paperTape.refreshHeight();
      }
      if (window.tapeReader && typeof window.tapeReader.refreshHeight === 'function') {
        window.tapeReader.refreshHeight();
      }
    })
    .catch(function () { /* keep the stylesheet fallbacks */ });
}

// Publish the width of the sheet the printer actually laid out (it depends on
// the configured column count: computePaperGeometry centres the roll inside the
// 808px body). css/g60printer.css divides the artwork's Paper marker by it, so
// the printed sheet always fills the platen the SVG draws — without this the
// stylesheet could only assume the CSS base width (741px), which is wider than
// the real sheet and made the paper look too narrow with room to spare (and the
// text smaller than it should be).
function ttySyncSheetWidth() {
  var rig = document.getElementById('teletype-rig');
  var paper = document.getElementById('paper');
  if (!rig || !paper) return;
  // offsetWidth is 0 while the CONSOLE page is hidden (display:none), so this is
  // re-run whenever the page becomes visible (installTeletypeScaling.apply).
  var native = paper.offsetWidth; // layout px — transforms excluded
  if (native > 0) {
    // MUST live on the rig: --tty-sheet-k is computed there and inherited by the
    // printer block, so setting it on the block itself would have no effect.
    rig.style.setProperty('--tty-sheet-native', String(native));
    // The sheet's projection divides by that factor, so re-derive it now that
    // the real width is known (the first pass runs before the page is visible).
    if (ttyArtText) applyTtyQuadMatrices(rig, ttyArtText);
  }
}

// Size the console paper's growth ceiling from the carriage's live distance to
// the top of the window (CSS variable --tty-paper-max, consumed by
// css/g60printer.css). Split out of installTeletypePaperGrowth() so it can also
// be re-run when the artwork markers move the sheet (installTtyArtLayer).
function teletypePaperGrowthApply() {
  var container = document.getElementById('g60printer');
  var paper = document.getElementById('paper');
  if (!container || !paper) return;
  var bottom = paper.getBoundingClientRect().bottom;
  if (bottom <= 0) return; // hidden page — skip until visible
  // The paper lives in a scaled space: the rig is scaled as a whole and the
  // printer block is scaled again onto the artwork's Paper marker, so the
  // local max-height must be divided by the measured product (ttyScaleFor)
  // for the sheet's VISUAL top to still reach the window top.
  var scale = ttyScaleFor(container.getBoundingClientRect().width,
                          container.offsetWidth);
  container.style.setProperty('--tty-paper-max',
      (teletypePaperMaxHeight(bottom, 0) / scale) + 'px');
}

// Keep the ceiling fresh while the page is on screen: the observer fires when
// the page's layout size changes (show/hide of the page, window resize).
function installTeletypePaperGrowth() {
  if (typeof ResizeObserver === 'undefined') return;
  var page = document.getElementById('page-teletype');
  var container = document.getElementById('g60printer');
  var paper = document.getElementById('paper');
  if (!page || !container || !paper) return;

  function apply() {
    teletypePaperGrowthApply();
  }

  apply();
  var ro = new ResizeObserver(apply);
  ro.observe(page);
}

// ---- Proportional scaling of the Model 33 ASR teletype rig ----
// Mirrors installLP11Scaling / installPanelScaling: the teletype machine
// (#teletype-rig: printer + keyboard + ASR tape unit) has a fixed native size
// and was never scaled down, so on narrow/short windows it clipped under the
// page's overflow:hidden (and the pinned operator buttons overlapped it).
// When the page cannot fit the rig, scale the whole #teletype-rig (paper and
// hanging tape included — they are children of it) via transform: scale and
// expose the factor as --tty-scale so the paper and the punchtape can divide
// their viewport-driven max-heights and still reach the top/bottom of the
// window. The vertical fit is measured live: the rig's layout centre is
// flex-centred in the page (a top <p class=clear> spacer shifts it), so the
// scale keeps the visual inside the window top AND above the operator
// buttons, whatever the spacer/centring geometry happens to be.
function teletypeFitScale(availW, availH, natW, natH) {
  if (!natW || !natH) return 1;
  var s = Math.min(1, (availW > 0) ? availW / natW : 1);
  if (availH > 0 && natH > availH) {
    s = Math.min(s, availH / natH);
  }
  if (s < 0.1) s = 0.1; // never collapse below readability
  return s;
}

function installTeletypeScaling() {
  if (typeof ResizeObserver === 'undefined') return;
  var page = document.getElementById('page-teletype');
  if (!page) return;
  var rig = document.getElementById('teletype-rig');
  var container = document.getElementById('g60printer');
  var paper = document.getElementById('paper');
  if (!rig || !container || !paper) return;

  function apply() {
    // Clear the transform before measuring so offsetWidth returns the natural
    // (unscaled) size; hidden pages (display:none -> offsetWidth 0) are
    // skipped and re-sized once they become visible.
    rig.style.transform = '';
    var natW = rig.offsetWidth;
    var natH = rig.offsetHeight;
    if (!natW || !natH) return; // hidden page - skip until visible
    // The page is visible now, so the sheet can finally be measured: publish its
    // width, which the stylesheet divides the Paper marker by (see
    // ttySyncSheetWidth — it is a no-op while the page is hidden).
    ttySyncSheetWidth();

    // Measure the live vertical room around the rig's layout centre (the
    // page flex-centres the rig, but the top <p class=clear> spacer shifts
    // it up on short windows). The visual must stay inside the window top
    // (spaceTop) and above the pinned operator buttons (spaceBottom), so the
    // available height is 2 * min(spaceTop, spaceBottom). The width side is
    // symmetric, hence the plain 24px page margin.
    var controls = document.getElementById('teletype-controls');
    var controlsTop = controls
        ? controls.getBoundingClientRect().top
        : page.clientHeight;
    var rigTop = rig.getBoundingClientRect().top;
    var rigCenter = rigTop + natH / 2;
    // Keep a 24px breathing gap above the rig and above the operator buttons,
    // so the shrunk machine never touches the window top or the button row.
    var GAP = 24;
    var spaceTop = rigCenter - GAP;
    var spaceBottom = (controlsTop - GAP) - rigCenter;
    var availH = 2 * Math.min(spaceTop, spaceBottom);
    if (availH < 0) availH = 0;
    var s = teletypeFitScale(page.clientWidth - 24, availH, natW, natH);

    rig.style.setProperty('--tty-scale', s);
    rig.style.transformOrigin = 'center center';
    rig.style.transform = (s < 1) ? 'scale(' + s + ')' : '';

    // Re-derive the paper's growth ceiling for the new scale (the local
    // max-height must be divided by the FULL scale — rig transform times the
    // printer's own contain scale — so the sheet's visual top stays at y=0;
    // ttyScaleFor measures that product on the rendered block).
    var bottom = paper.getBoundingClientRect().bottom;
    if (bottom > 0) {
      var blockScale = ttyScaleFor(container.getBoundingClientRect().width,
                                   container.offsetWidth);
      container.style.setProperty('--tty-paper-max',
          (teletypePaperMaxHeight(bottom, 0) / blockScale) + 'px');
    }
    // The hanging punchtape is measured in the same scaled space; refresh it
    // so it still reaches the bottom of the window after the scale changes.
    if (window.paperTape && typeof window.paperTape.refreshHeight === 'function') {
      window.paperTape.refreshHeight();
    }
  }

  apply();
  var ro = new ResizeObserver(apply);
  ro.observe(page);
  // Exposed so installTtyArtLayer() can re-run the fit right after the artwork
  // markers have been applied (the rig size follows the marker numbers).
  window.__ttyRescale = apply;
}

// ---- Global sound mute button (bottom-left, magic-wand style) ----
// Toggles the CONFIG "mute" flag like a checkbox: syncs aria-pressed and the
// .muted CSS class from the persisted config, persists on every click and
// nudges Hum.update() so the ambient hum silences/restores instantly.
function initMuteButton() {
  var btn = document.getElementById('mute-btn');
  if (!btn) return;

  function sync() {
    var cfg = (typeof Config !== 'undefined') ? Config.get() : null;
    var muted = !!(cfg && cfg.mute);
    if (window.yapdpAudio && cfg) {
      window.yapdpAudio.setMasterVolume(Number(cfg.volume) / 100);
      window.yapdpAudio.setMuted(muted);
    }
    btn.classList.toggle('muted', muted);
    btn.setAttribute('aria-pressed', muted ? 'true' : 'false');
  }

  sync();
  btn.addEventListener('click', function () {
    if (typeof Config === 'undefined') return;
    Config.set({ mute: !Config.get().mute });
    sync();
    // The hum follows the config on its next tick anyway; updating now makes
    // the toggle feel instant.
    if (window.Hum && typeof window.Hum.update === 'function') window.Hum.update();
  });
}

// Sampled operator sounds are decoded and played by the shared Audio Engine.
// BufferSource instances are independent, so repeated presses can overlap.
function playTearSound() {
  try {
    if (typeof Config !== 'undefined' && Config.get().mute) return;
    if (window.yapdpAudio) {
      window.yapdpAudio.playAsset('peripherals', 'assets/sounds/paper-rip-sound-effect.mp3');
    }
  } catch (e) { /* ignore audio errors */ }
}

function playComputerButton() {
  try {
    if (typeof Config !== 'undefined' && Config.get().mute) return;
    if (window.yapdpAudio) {
      window.yapdpAudio.playAsset('panel', 'assets/sounds/pressing-a-computer-button.mp3');
    }
  } catch (e) { /* ignore audio errors */ }
}

function playButtonPress() {
  try {
    if (typeof Config !== 'undefined' && Config.get().mute) return;
    if (window.yapdpAudio) {
      window.yapdpAudio.playAsset('peripherals', 'assets/sounds/pressing-a-button-on-a-ballpoint-pen-on-the-table.mp3');
    }
  } catch (e) { /* ignore audio errors */ }
}

// ---- Model 33 ASR operator controls (CCU LINE/OFF/LOCAL, Tear, Save) ----
// Wires the #teletype-controls buttons and the CCU rotary switch. The CCU
// knob (LINE/OFF/LOCAL) selects the unit's mode: LINE is the normal connected
// mode, OFF powers the unit fully down (teletype, punch and reader), LOCAL
// disconnects it from the machine (keyboard types are printed locally, machine
// output is ignored). Tear tape rewinds the punched tape, Tear paper clears
// the printed paper, Save tape downloads the punched bytes as a .ptap file.
function initTtyControls() {
  // CCU rotary line switch (LINE / OFF / LOCAL) on the apron right of the
  // keyboard; each position label is a hit target that rotates the knob.
  var ccuPos = document.querySelectorAll('.ccu-switch-pos');
  for (var ci = 0; ci < ccuPos.length; ci++) {
    (function (btn) {
      btn.addEventListener('click', function () {
        // Only the actual act of switching produces the mechanical click.
        if (window.ttyMode !== btn.getAttribute('data-tty-mode')) playSwitchClick();
        setTtyMode(btn.getAttribute('data-tty-mode'));
      });
    })(ccuPos[ci]);
  }
  // Clicking the KNOB itself (not a label) turns it to the next detent,
  // like rotating the real knob clockwise: LINE -> OFF -> LOCAL -> LINE.
  var ccuKnob = document.getElementById('ccu-switch-disc');
  if (ccuKnob) {
    ccuKnob.addEventListener('click', function () {
      playSwitchClick();
      setTtyMode(ttyModes[(ttyModes.indexOf(window.ttyMode) + 1) % ttyModes.length]);
    });
  }

  var tearTapeBtn = document.getElementById('tty-tear-tape');
  if (tearTapeBtn) {
    tearTapeBtn.addEventListener('click', function () {
      // Play the rip sound only if there was actually punched tape to tear off.
      if (window.paperTape && typeof window.paperTape.clear === 'function') {
        if (window.paperTape.clear()) playTearSound();
      }
    });
  }

  var tearPaperBtn = document.getElementById('tty-tear-paper');
  if (tearPaperBtn) {
    tearPaperBtn.addEventListener('click', function () {
      // Play the rip sound only if printed paper was actually torn off.
      if (g60printer && typeof g60printer.clear === 'function') {
        if (g60printer.clear()) playTearSound();
      }
    });
  }

  var saveTapeBtn = document.getElementById('tty-save-tape');
  if (saveTapeBtn) {
    saveTapeBtn.addEventListener('click', function () {
      if (window.paperTape && typeof window.paperTape.save === 'function') {
        window.paperTape.save();
      }
    });
  }

  // Load tape: opens a file dialog (.ptap / .ptap.zst / .txt) and inserts
  // the tape into the reader (src/reader.js). Loading replaces any tape
  // already in the reader.
  var loadTapeBtn = document.getElementById('tty-load-tape');
  var tapeFileInput = document.getElementById('tty-tape-file');
  if (loadTapeBtn && tapeFileInput) {
    loadTapeBtn.addEventListener('click', function () {
      tapeFileInput.click();
    });
    tapeFileInput.addEventListener('change', function () {
      var file = tapeFileInput.files && tapeFileInput.files[0];
      if (!file) return;
      var fr = new FileReader();
      fr.onload = function () {
        if (window.tapeReader && typeof window.tapeReader.bytesFromFile === 'function') {
          var bytes = window.tapeReader.bytesFromFile(fr.result, file.name);
          if (bytes) {
            window.tapeReader.loadBytes(bytes);
            // Loading is a deliberate pause: force the reader to STOP so
            // the switch position, the motor state and the Remove button
            // all agree — leaving the switch on START/AUTO with a stopped
            // motor would be a mental mismatch.
            setReaderMode('stop');
            playSwitchClick();
          }
        }
      };
      fr.readAsArrayBuffer(file);
      // Allow re-selecting the same file after a failed or repeated load.
      tapeFileInput.value = '';
    });
  }

  // Remove tape from reader: the FREE-mode operator action — pull the tape
  // out of the reader by hand.
  var removeTapeBtn = document.getElementById('tty-remove-tape');
  if (removeTapeBtn) {
    removeTapeBtn.addEventListener('click', function () {
      // Pulling the tape out of the READER is a quiet action — no rip
      // sound (unlike tearing the punched tape).
      if (window.tapeReader && typeof window.tapeReader.removeTape === 'function') {
        window.tapeReader.removeTape();
      }
    });
  }

  // Punch operator buttons (ON/OFF/BSP/REL).
  var punchOnBtn = document.getElementById('punch-on');
  var punchOffBtn = document.getElementById('punch-off');
  var punchBspBtn = document.getElementById('punch-bsp');
  var punchRelBtn = document.getElementById('punch-rel');
  if (punchOnBtn) {
    punchOnBtn.addEventListener('click', function () {
      playButtonPress();
      setTtyPunch(true);
    });
  }
  if (punchOffBtn) {
    punchOffBtn.addEventListener('click', function () {
      playButtonPress();
      setRelHeld(false);
      setTtyPunch(false);
    });
  }
  if (punchBspBtn) {
    punchBspBtn.addEventListener('click', function () {
      playButtonPress();
      // BSP moves the tape back one step only — it punches nothing. The
      // next byte (e.g. the DELETE / RUB OUT key) overpunches the row the
      // punch head now sits over, exactly like a real ASR-33.
      if (window.paperTape && typeof window.paperTape.backspace === 'function') {
        window.paperTape.backspace();
      }
    });
  }
  // REL is a latching button: it releases the tape for manual pull-out, which
  // keeps the punch mechanically disengaged (functionally like OFF). Clicking
  // again (or pressing ON) unlatches it.
  if (punchRelBtn) {
    punchRelBtn.addEventListener('click', function () {
      playButtonPress();
      setRelHeld(!ttyRelHeld);
      if (ttyRelHeld) setTtyPunch(false);
    });
  }

  // Vertical four-detent tape reader lever (START/AUTO/STOP/FREE, top to
  // bottom). Each label is a hit target that moves the lever straight to that
  // detent, exactly as clicking a CCU label turns the knob.
  var switchPos = document.querySelectorAll('.asr-switch-pos');
  for (var si = 0; si < switchPos.length; si++) {
    (function (btn) {
      btn.addEventListener('click', function () {
        // Only the actual act of switching produces the mechanical click.
        if (window.ttyReaderMode !== btn.getAttribute('data-reader-mode')) playSwitchClick();
        setReaderMode(btn.getAttribute('data-reader-mode'));
      });
    })(switchPos[si]);
  }
  // The lever itself: DRAG the handle up/down the slot to pick a detent (it
  // follows the pointer and the mode latches on release, like pushing the real
  // lever to the next notch), or CLICK it to step one detent DOWN:
  // START -> AUTO -> STOP -> FREE -> START. Clicking the slot moves the lever
  // straight to the detent under the pointer.
  var rail = document.getElementById('asr-reader-switch');
  var handle = document.getElementById('reader-switch-lever');
  var slot = rail ? rail.querySelector('.asr-switch-slot') : null;
  if (rail && handle && slot) {
    var detents = readerModes.length;
    var dragging = false;
    var moved = false;
    // Nearest detent (0..detents-1, from the top) to a viewport Y. Only the
    // RELATIVE position inside the slot matters, so this stays correct under
    // the rig's scale transform and a tilted ReaderControl marker.
    var detentAt = function (clientY) {
      var box = slot.getBoundingClientRect();
      if (!box.height) return 0;
      var idx = Math.round(((clientY - box.top) / box.height) * (detents - 1));
      return Math.max(0, Math.min(detents - 1, idx));
    };
    var applyMode = function (idx) {
      var mode = readerModes[idx];
      if (window.ttyReaderMode !== mode) playSwitchClick();
      setReaderMode(mode);
    };
    handle.addEventListener('pointerdown', function (e) {
      e.preventDefault();
      dragging = true;
      moved = false;
      handle.classList.add('dragging');
      if (handle.setPointerCapture) handle.setPointerCapture(e.pointerId);
    });
    handle.addEventListener('pointermove', function (e) {
      if (!dragging) return;
      moved = true;
      // Preview the detent under the pointer; the mode latches on release.
      rail.style.setProperty('--reader-lever-i', String(detentAt(e.clientY)));
    });
    var releaseLever = function (e) {
      if (!dragging) return;
      dragging = false;
      handle.classList.remove('dragging');
      applyMode(moved
        ? detentAt(e.clientY)
        : (readerModes.indexOf(window.ttyReaderMode) + 1) % detents);
    };
    handle.addEventListener('pointerup', releaseLever);
    handle.addEventListener('pointercancel', releaseLever);
    slot.addEventListener('click', function (e) {
      if (e.target === handle) return; // the handle's own click steps instead
      applyMode(detentAt(e.clientY));
    });
  }

  // LINE is the default mode; the punch is OFF; the reader switch starts in
  // STOP (reading is not active until the operator or the machine engages it).
  setTtyMode('line');
  setTtyPunch(false);
  setReaderMode('stop');
}

// ---- Bootstrap ----
var __appCfg = (typeof Config !== 'undefined') ? Config.get() : null;

initG60Printer();
ttySyncSheetWidth();
g60Keyboard.init();
// Prepare the ASR paper tape (finds #punchtape and creates the tape body).
if (window.paperTape && typeof window.paperTape.init === 'function') {
  window.paperTape.init();
}
// Wire the LOCAL/LINE, Tear tape/paper and Save tape operator controls.
initTtyControls();

// Console terminal: the teletype is already initialized above; a VT52, a
// 15IE-00-013 or a VT100 console takes over tty0 (each has its own dialect
// and, eventually, its own cabinet artwork).
if (__appCfg && (__appCfg.consoleType === 'vt52' ||
                 __appCfg.consoleType === 'ie15' ||
                 __appCfg.consoleType === 'vt100')) {
  initVT52Page(0, 'page-vt52-console', 'vt52-console-screen',
    'console_vt52_textarea', __appCfg.consoleType);
}
// User terminals: one page per configured terminal (TT1 / TT2). Each has its
// own dialect from userTerminalTypes, in the same order as the pages.
if (__appCfg && __appCfg.userTerminals >= 1) {
  initVT52Page(1, 'page-vt52', 'vt52-screen', 'tty1_textarea',
    (__appCfg.userTerminalTypes || [])[0] || 'vt52');
}
if (__appCfg && __appCfg.userTerminals >= 2) {
  initVT52Page(2, 'page-vt52-2', 'vt52-2-screen', 'tty2_textarea',
    (__appCfg.userTerminalTypes || [])[1] || 'vt52');
}

// Fit the VT52 cabinets to the available window size (proportional scaling).
installVT52Scaling();
window.vt52Zoom = vt52Zoom;
window.vt52Unzoom = vt52Unzoom;
window.vt52Rescale = vt52Rescale;

// Read the artwork's Screen marker and push it into the --vt52-* variables of
// every .vt52-rig: assets/vt52.svg is the single source of truth for the tube
// geometry (the numbers in css/pdp11.css are only the fallback). The loader
// re-derives --vt52-u from the laid-out box, and syncVt52Unit keeps it in step
// when the window changes size.
var __vt52ArtworkPromise = (typeof window.vt52LoadArtwork === 'function')
    ? window.vt52LoadArtwork()
    : null;
if (window.Vt52Zoom && typeof window.Vt52Zoom.init === 'function') window.Vt52Zoom.init();
window.addEventListener('resize', function () {
  if (typeof window.vt52SyncUnit === 'function') window.vt52SyncUnit();
});

// Fit the LP11 printer cabinet to the available window size (proportional
// scaling, mirroring the VT52 cabinets above).
installLP11Scaling();

// Fit the front panel (and its Help Me! sticker) to the available window size
// (proportional scaling, mirroring the VT52/LP11 cabinets above).
installPanelScaling();

// Make the Model 33 ASR console paper grow up to the top of the window
// (viewport-driven max-height), like the LP11 printer page.
installTeletypePaperGrowth();

// Fit the Model 33 ASR teletype rig to the available window size
// (proportional scaling, mirroring the VT52/LP11/panel scalers above).
installTeletypeScaling();

// Read the artwork's marker rects and push them into the rig variables: the SVG
// is the single source of truth for the overlay geometry (the numbers in
// css/g60printer.css are only the fallback for fetch-less builds).
var __ttyArtworkPromise = installTtyArtLayer();

// Lift the startup overlay only once BOTH artwork passes have really been
// applied (markers published, front layers inlined), the first-screen webfonts
// are in and the build manifest has answered. issue #77
if (typeof LoadingGate !== 'undefined') {
  LoadingGate.start({
    artwork: Promise.all([__ttyArtworkPromise, __vt52ArtworkPromise])
  });
}

// Apply the configured VT52 reverse-video mode to the live terminals.
applyVT52ReverseVideo(__appCfg && __appCfg.vt52ReverseVideo);

// Push the configured 15IE character set (KOI-7 N2 or the SO/SI register pair)
// into the live terminals; idempotent with initVT52Page's option.
applyIE15N2Mode(__appCfg && __appCfg.ie15N2);

// Light the VT100 tubes with the configured phosphor (the VT52 ignores it and
// stays p4 — see applyTerminalPhosphor).
applyTerminalPhosphor(__appCfg && __appCfg.vt100Phosphor);

// Apply the configured VT52 text mode to the live terminals (idempotent with
// the mode chosen inside initVT52Page, but also covers late-created ones).
applyVT52TextMode(__appCfg && __appCfg.vt52TextMode);

// The touch devices' special-key bar: Enter (which the system keyboard reports
// as an IME action, if at all), ESC, TAB, RUBOUT and the control codes a guest
// like RT-11 asks for. Built only on a coarse pointer (see src/mobile-keys.js);
// its keys are routed to the terminal whose page is on screen.
if (typeof MobileKeys !== 'undefined') MobileKeys.install();

// Two-finger zoom/pan for the machine pages. A standalone context — an iOS
// home-screen web app, a desktop WebView — has no page zoom of its own, so the
// emulator takes that gesture over; where the browser does zoom (a tab, the
// landing page's iframe) the module notices and steps aside, leaving the
// behaviour the browser already gives. Coarse pointers only (src/touchzoom.js).
if (typeof TouchZoom !== 'undefined') TouchZoom.install();

// The "More…" overflow for the operator command strips (the Model 33, the LP11
// console, the printer and the front panel): a strip a phone cannot hold in one
// line folds its .action-secondary commands into a menu instead of scrolling
// sideways. Installed only on a coarse pointer and AFTER TouchZoom, so the
// menus are built inside the pinned layers the strips were just moved into
// (src/action-overflow.js).
if (typeof ActionOverflow !== 'undefined') ActionOverflow.install();

// Apply the configured CRT-effects mode (pure-CSS flicker/roll simulation).
applyCRTEffects(__appCfg && __appCfg.crtEffects);

// Apply the configured Help Me! sticker visibility (CONFIG -> Behaviour).
applyPanelSticker(__appCfg && __appCfg.panelSticker);

applyVisibility();
initConfigForm();
initMuteButton();
initConfigTabs();
initConfigHints();

// Power the machine per the CONFIG option (default: off). Reset the front
// panel to OFF first so applyMachinePower sees a genuine power-on transition;
// with the auto-boot option set, powering on starts the default bootstrap —
// otherwise the operator presses Bootstrap now! on the Panel page or types a
// boot command on the console.
if (typeof panel !== 'undefined') panel.powerSwitch = -1;
applyMachinePower(__appCfg && __appCfg.powerOn, false);

// A machine that comes up powered on shows its operator console, not the Panel:
// that is where the operator is about to work, and switchPage() is what gives
// the terminal canvas its keyboard focus. A machine left off stays on the Panel,
// where the POWER lock lives. The console page is the teletype, the VT52 or the
// VT100 depending on the configured console type — all three go through the
// same consolePageFor mapping QuickBoot uses.
if (__appCfg && __appCfg.powerOn && typeof QuickBoot !== 'undefined' &&
    typeof QuickBoot.consolePageFor === 'function') {
  switchPage(QuickBoot.consolePageFor(__appCfg));
}

// Keep the Panel nav status indicators (power lamp + run-state icon) in sync
// with the CPU run state even for transitions that originate inside the CPU
// core (HALT instruction, WAIT, RESET) — see src/panel-led.js.
if (window.PanelLed) window.PanelLed.start();

// First-run onboarding hint (no-op after the user has dismissed it once)
Onboarding.init();

// Annotate the Info page's guest-OS table with the build manifest: rows
// whose image is not shipped in this deployment are dimmed and marked, so
// the documentation matches what can actually boot (manifest generated by
// tools/gen-media-manifest.js). Availability = manifest ∪ DataLoader-mounted
// images (desktop bundle, drag-and-drop imports); when there is no manifest
// and nothing is mounted the table is left untouched — the deployment may
// still serve every image.
(function annotateGuestOsTable() {
    if (typeof QuickBoot === "undefined" ||
        typeof QuickBoot.manifest !== "function") return;
    var mounted = (typeof DataLoader !== "undefined" &&
                   typeof DataLoader.list === "function")
        ? DataLoader.list() : [];
    QuickBoot.manifest().then(function (manifest) {
        if (!manifest && (!mounted || mounted.length === 0)) return;
        var table = document.getElementById("guest-os-table");
        if (!table) return;
        var have = {};
        (manifest || []).forEach(function (u) { have[u] = true; });
        mounted.forEach(function (u) { have[u] = true; });
        table.querySelectorAll("tbody tr").forEach(function (tr) {
            var diskCell = tr.querySelector("td.disk");
            var sysCell = tr.querySelector("td.system");
            if (!diskCell || !sysCell) return;
            var dev = diskCell.textContent.trim().toLowerCase();
            var url = dev.indexOf("tm") === 0 ? dev + ".tap" : dev + ".dsk";
            if (have[url]) return;
            tr.classList.add("guest-os-missing");
            var note = document.createElement("span");
            note.className = "guest-os-note";
            note.textContent = " — image not in this build";
            sysCell.appendChild(note);
        });
    });
})();

// Toast DOM adapter: the Toasts subsystem (src/toasts.js) owns only the queue,
// timing and categories; every DOM and CSS manipulation lives here. The window
// injects these callbacks at startup, as required by the subsystem's contract.
(function initToasts() {
    if (typeof Toasts === "undefined" || !Toasts.configure) return;
    var el = null;
    Toasts.configure({
        mount: function () {
            el = document.createElement("div");
            el.className = "yapdp-toast";
            el.setAttribute("role", "status");
            el.setAttribute("aria-live", "polite");
            document.body.appendChild(el);
        },
        update: function (state) {
            if (!el) return;
            el.textContent = state.text;
            el.className = "yapdp-toast yapdp-toast--" + state.category;
        },
        show: function () { if (el) el.classList.add("visible"); },
        hide: function () { if (el) el.classList.remove("visible"); }
    });
})();

// CPU halt notifier: the core (src/pdp11.js) only raises an injectable slot when
// the machine stops on its own (HALT instruction, runaway trap recursion) and
// passes the structured event; this UI layer decides the reaction — an operator
// notice with a recovery hint. Same inversion as __consoleOutputHook.
//
// The wording/severity policy lives in src/halt-notice.js (DOM-free, unit
// tested); here we only route it to the toast subsystem.
(function initCpuHaltToast() {
    window.__yapdpCpuHaltHook = function (info) {
        if (typeof HaltNotice === "undefined") return;
        // While the quick-boot wizard autoloads it owns the machine through an
        // input gate whose only way out is its own toast (src/quickboot.js):
        // preempting that toast would strand the operator, so stay silent. The
        // stop is still recorded in CPU.haltReason and shown on the panel icon.
        if (typeof QuickBoot !== "undefined" && QuickBoot.isAutoloading &&
            QuickBoot.isAutoloading()) return;
        var notice = HaltNotice.haltNotice(info);
        if (!notice) return; // e.g. a panel STEP halts by design
        if (typeof Toasts !== "undefined" && Toasts.show) Toasts.show(notice);
    };
})();

// User-facing error/warning reporter: modules that hit a real, user-relevant
// failure (a bundled image that failed to load, a dropped state that did not
// apply, a fullscreen toggle that failed) call these hooks instead of relying
// on console alone. The Toasts subsystem owns the queue/timing/dedup; a missing
// subsystem is a silent no-op, so the same code path serves browser and tests.
// The optional key lets repeated identical failures extend one toast instead of
// spamming (see toasts.js dedup).
(function initErrorReporter() {
    function report(category) {
        return function (text, key) {
            if (typeof Toasts !== "undefined" && Toasts.show) {
                Toasts.show({ text: text, category: category, key: key });
            }
        };
    }
    window.__yapdpReportError = report("error");
    window.__yapdpReportWarning = report("warning");
})();
