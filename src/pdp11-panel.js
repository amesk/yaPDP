/**
 * yaPDP — PDP-11/70 Front Panel Controller
 *
 * Handles the physical front panel UI: switches, rotary encoders,
 * navigation sidebar, and examine/deposit operations.
 *
 * Must be loaded BEFORE pdp11.js because it defines CPU_TYPE
 * used by the CPU core.
 */

const CPU_TYPE = 70; // This is a PDP 11/70

// ==================================================================
// Page navigation (sidebar)
// ==================================================================

function switchPage(page) {
  var pages = document.querySelectorAll('.page');
  var btns = document.querySelectorAll('.nav-btn');
  for (var i = 0; i < pages.length; i++) {
    pages[i].classList.remove('active');
  }
  for (var i = 0; i < btns.length; i++) {
    btns[i].classList.remove('active');
  }
  var pageEl = document.getElementById('page-' + page);
  if (pageEl) pageEl.classList.add('active');
  var btn = document.querySelector('.nav-btn[data-page="' + page + '"]');
  if (btn) btn.classList.add('active');

  // Tell the floating controls that the visible page changed. The VT52 zoom
  // button is per terminal (console / TT1 / TT2), so it has to re-read which
  // terminal is on screen and repaint its state (see src/vt52zoom.js).
  if (typeof document !== 'undefined' && typeof document.dispatchEvent === 'function') {
    document.dispatchEvent(new CustomEvent('yapdp:pagechange', { detail: { page: page } }));
  }

  // Scroll the paper of the console teletype / LP11 printer when shown.
  // Scoped selectors keep the two G60Printer instances (teletype + printer)
  // independent even though they share the same inner element ids.
  var paperSelectors = {
    'teletype': '#page-teletype #paper',
    'printer': '#page-printer #lp11g60paper'
  };
  if (paperSelectors[page]) {
    var paper = document.querySelector(paperSelectors[page]);
    if (paper && paper.scrollHeight > paper.clientHeight) {
      paper.scrollTop = paper.scrollHeight - paper.clientHeight;
    }
  }

  // Focus the VT52 canvas on VT52 pages for keyboard capture.
  var canvasIds = {
    'vt52': 'vt52-screen',
    'vt52-console': 'vt52-console-screen',
    'vt52-2': 'vt52-2-screen'
  };
  if (canvasIds[page]) {
    var canvas = document.getElementById(canvasIds[page]);
    if (canvas) canvas.focus();
  }

  // The floating REBOOT and STATE buttons appear on every OPERATOR page: the
  // front Panel, the operator console (teletype or VT52 console), the VT52
  // terminal (TTY 1), the VT11 display and the LP11 printer.
  //
  // They used to be limited to the first four, on the reasoning that a
  // machine-state action belongs where the machine is operated. Time in the
  // field disproved it: a restored state can land on the VT11 display (Lunar
  // Lander is played there) or the printer, and from those pages the operator
  // could not save again without first navigating away — a step nobody
  // expects. The two displays are working screens; the buttons belong on
  // them.
  //
  // CONFIG and Storage keep their own controls (Apply, Reset, Bind, the drop
  // zones) and are not operator consoles — a machine-state button there would
  // sit among settings. INFO is long-form help text and stays clean, the same
  // rule the magic-wand button already follows.
  var OPERATOR_PAGES = ['panel', 'teletype', 'vt52-console', 'vt52', 'vt11', 'printer'];
  var onOperatorPage = OPERATOR_PAGES.indexOf(page) !== -1;

  var pauseBtn = document.getElementById('pause-btn');
  if (pauseBtn) {
    pauseBtn.classList.toggle('hidden', !onOperatorPage);
  }

  var rebootBtn = document.getElementById('reboot-btn');
  if (rebootBtn) {
    rebootBtn.classList.toggle('hidden', !onOperatorPage);
  }

  // The floating STATE button (machine-state dialog) is offered on exactly the
  // same pages as REBOOT, but it is docked on the other side: saving/restoring
  // a whole machine is a session-level action, so it sits next to the
  // quick-boot wand instead of next to the pause/reboot pair.
  var stateBtn = document.getElementById('state-btn');
  if (stateBtn) {
    stateBtn.classList.toggle('hidden', !onOperatorPage);
  }

  // The floating Screenshot (camera) button photographs the operator's screen,
  // so it follows the machine controls: a picture of a settings or reference
  // page is what the user manual carries, not what the operator saves
  // mid-session, and the camera would just stand in the corner of a form.
  var CONTENT_PAGES = ['storage', 'config', 'instructions'];
  var screenshotBtn = document.getElementById('screenshot-btn');
  if (screenshotBtn) {
    screenshotBtn.classList.toggle('hidden', CONTENT_PAGES.indexOf(page) !== -1);
  }

  // The floating quick-boot (magic wand) button is a global action: show it on
  // every page except the INFO page (instructions), whose long-form help text
  // already explains the wizard.
  var quickBootBtn = document.getElementById('quick-boot-btn');
  if (quickBootBtn) {
    quickBootBtn.classList.toggle('hidden', page === 'instructions');
  }
}

// ==================================================================
// Switch helpers (toggle / rocker / momentary)
// ==================================================================

function moveSwitch(id, position) { // -1 up  0 centre   1 down  - will move 5/16 units
  var style = window.getComputedStyle(id, null);
  id.style.borderTopWidth = 'calc(var(--unitHeight) * ' + (8 + 4 * position) + ')';
  id.style.borderBottomWidth = 'calc(var(--unitHeight) * ' + (7 - 4 * position) + ')';
}

function setSwitch(id, weight) {
  var mask = 1 << weight;
  CPU.switchRegister ^= mask;
  moveSwitch(id, (CPU.switchRegister & mask) ? -1 : 0);
  // Mechanical toggle snick (press + release) so flipping a data/address
  // switch is audible, not just a visual rocker move.
  if (typeof window.playPanelToggle === 'function') window.playPanelToggle();
}

function toggleSwitch(id) {
  moveSwitch(id, 1);
  // Momentary (self-returning) switch: one click on the press, a second,
  // softer click when it springs back after ~350 ms.
  if (typeof window.playPanelPress === 'function') window.playPanelPress();
  setTimeout(function () {
    moveSwitch(id, 0);
    if (typeof window.playPanelRelease === 'function') window.playPanelRelease();
  }, 350);
}

// ==================================================================
// Examine / Deposit logic
// ==================================================================

function examineDeposit(data) {
  var result, autoMask, trapState;
  if (data < 0) {
    autoMask = 1; // Examine auto increment mask
  } else {
    autoMask = 2; // Deposit auto increment mask
  }
  trapState = CPU.trapPSW;
  CPU.trapPSW = -2; // Disable trap handling
  if (panel.rotary0 >= 1 && panel.rotary0 <= 6) { // If a virtual address is selected...
    if (panel.autoIncr & autoMask) {
      CPU.displayAddress += 2; // auto increment if applicable
    }
    CPU.displayAddress &= 0xffff;
    CPU.displayAddress |= [0, 0, 0, 0, 0x10000, 0x10000, 0x10000, 0][panel.rotary0];
    CPU.mmuMode = [0, 0, 1, 3, 3, 1, 0, 0][panel.rotary0];
    if (data < 0) { // examine (read)
      result = readWordByVirtual(CPU.displayAddress);
    } else { // deposit (write)
      data &= 0xffff; // 16 bits only
      result = writeWordByVirtual(CPU.displayAddress, data);
      if (result >= 0) {
        result = data; // Write return may just be a status
      }
    }
    CPU.displayAddress &= 0xffff;
  } else { // Physical address stuff...
    CPU.displayAddress &= 0x3fffff; // 22 bits max
    if (CPU_TYPE !== 70 && CPU.displayAddress >= IOBASE_18BIT) { // For 18 bit CPU map address to 22 bit
      CPU.displayAddress |= IOBASE_22BIT;
    }
    if (panel.autoIncr & autoMask) {
      if (CPU.displayAddress >= 017777700 && CPU.displayAddress <= 017777717) {
        CPU.displayAddress++; // register addresses increment only by 1
        if (CPU.displayAddress >= 017777720) {
          CPU.displayAddress = 017777700; // and registers loop around! (!)
        }
      } else {
        CPU.displayAddress += 2; // ordinary increment to next word
      }
    }
    CPU.displayAddress &= 0x3fffff; // 22 bits only
    if (CPU.displayAddress < IOBASE_UNIBUS && ((CPU.displayAddress & 1) || CPU.displayAddress >= MAX_MEMORY)) {
      CPU.displayAddress |= 0x400000; // Set ADRS ERR light
    } else {
      if (data < 0) { // examine (read)
        result = readWordByPhysical(CPU.displayAddress);
      } else { // deposit (write)
        data &= 0xffff; // 16 bits only
        result = writeWordByPhysical(CPU.displayAddress, data);
        if (result >= 0) {
          result = data; // Write return may just be a status
        } else {
          if (CPU.displayAddress == 017777776) { // write to PSW
            result = readPSW(); // PSW write return is a false error
          }
        }
      }
    }
  }
  CPU.trapPSW = trapState; // Reenable trap handling
  writePSW(CPU.PSW); // Restore mode (CPU.mmuMode)
  if (result >= 0) {
    panel.autoIncr = autoMask; // Set auto increment for next time
    CPU.displayDataPaths = result;
  } else {
    panel.autoIncr = 0;
  }
}

// ==================================================================
// DOM event binding (replaces inline onclick / onClick)
// ==================================================================

(function initPanelUI() {

  // --- Sidebar navigation (data-page) ---
  // Leaving the CONFIG page with uncommitted changes asks for confirmation via
  // the shared modal overlay (window.configConfirmLeave) so the user does
  // not silently lose pending structural edits. The sidebar version marker is
  // NOT part of this path: it carries no data-page any more, because a single
  // click there fired in the middle of the service-mode gesture.
  function navigateTo(target) {
    if (target !== 'config' &&
        typeof window.isConfigDirty === 'function' &&
        window.isConfigDirty()) {
      var cfgPage = document.getElementById('page-config');
      var onConfig = cfgPage && cfgPage.classList.contains('active');
      if (onConfig) {
        if (typeof window.configConfirmLeave === 'function') {
          // The overlay's "Leave" button performs the switch asynchronously.
          window.configConfirmLeave(function () { switchPage(target); });
        } else if (window.confirm('You have uncommitted configuration changes. Leave without applying?')) {
          switchPage(target);
        }
        return;
      }
    }
    switchPage(target);
  }

  document.querySelectorAll('.nav-btn[data-page]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      navigateTo(this.dataset.page);
    });
  });

  // --- Version marker (sidebar bottom) ---
  // The "yaPDP" name is static; the "vX.Y.Z" line and the Info page "About"
  // table version cell come from src/version.js (window.YAPDP_VERSION), which
  // is generated from package.json by tools/sync-version.js.
  // No click handler here on purpose: the marker is the target of the 5-click
  // service-mode gesture (src/maintenance.js) and nothing else. Navigating to
  // the Info page is the job of the Info nav button.
  var versionMarker = document.getElementById('sidebar-version');
  var versionText = versionMarker &&
    versionMarker.querySelector('.sidebar-version-text');
  var aboutVersion = document.getElementById('about-version');
  var appVersion = window.YAPDP_VERSION || '';
  if (versionText && appVersion) versionText.textContent = 'v' + appVersion;
  if (aboutVersion && appVersion) aboutVersion.textContent = appVersion;

  // --- Power lock (OFF / POWER / LOCK) ---
  // The position labels are the hit targets: clicking a label selects that
  // state directly, mirroring the CCU LINE/OFF/LOCAL switch of the Model 33
  // teletype (click the states, not the switch itself). The lock key stays
  // decorative and rotates to point at the selected position.
  var powerStates = { off: -1, run: 0, lock: 1 };

  function setPowerState(state, skipAutoBoot) {
    if (!(state in powerStates) || typeof panel === 'undefined') return;
    var powerOn = powerStates[state] >= 0;
    var position = powerStates[state];
    if (typeof window.applyMachinePower === 'function') {
      // pdp11-app.js applies the power state (POWER LOCK key, CPU halt on
      // power-off, Config.powerOn sync and the auto-boot bootstrap on
      // power-on). skipAutoBoot suppresses the auto-bootstrap when the caller
      // already reboots (resetPanelControls inside doReboot).
      window.applyMachinePower(powerOn, !!skipAutoBoot);
    } else {
      // Fallback before pdp11-app.js has loaded (clicks only happen later).
      panel.powerSwitch = position;
      if (!powerOn) {
        if (window.yapdpMachineControl) window.yapdpMachineControl.halt();
        else CPU.runState = STATE_HALT;
      }
      if (window.Hum) window.Hum.update();
      if (typeof Config !== 'undefined') Config.set({ powerOn: powerOn });
    }
    // Always point the key at the exact selected position: applyMachinePower()
    // collapses every powered-on state to RUN (powerSwitch 0), which would
    // otherwise leave the key on POWER (ON) instead of LOCK and keep the
    // front-panel switches enabled while the panel is locked.
    panel.powerSwitch = position;
    var key = document.getElementById('key');
    if (key) key.style.transform = 'rotate(' + (position * 90 - 45) + 'deg)';
  }

  var lockPos = document.querySelectorAll('.lockPanelPos');
  for (var li = 0; li < lockPos.length; li++) {
    (function (btn) {
      btn.addEventListener('click', function () {
        // The POWER LOCK key clicks only when the state actually changes.
        if (typeof panel !== 'undefined' &&
            typeof window.playComputerButton === 'function' &&
            panel.powerSwitch !== powerStates[btn.getAttribute('data-power-state')]) {
          window.playComputerButton();
        }
        setPowerState(btn.getAttribute('data-power-state'));
      });
    })(lockPos[li]);
  }

  // Old Paul-emulator reaction: clicking the POWER LOCK key itself cycles the
  // state OFF -> POWER -> LOCK (plain click) or back (Shift+click), kept in
  // addition to the direct label clicks above so familiar users are not
  // surprised. setPowerState() restores the exact cycled key position.
  var lockEl = document.querySelector('.lock');
  if (lockEl) {
    lockEl.addEventListener('click', function (e) {
      if (typeof panel === 'undefined') return;
      // Never steal a direct label click (the labels may overlap the disc).
      if (e.target && e.target.closest && e.target.closest('.lockPanelPos')) return;
      if (typeof window.playComputerButton === 'function') window.playComputerButton();
      var next = panel.powerSwitch;
      next = e.shiftKey
        ? (next - 1 < -1 ? 1 : next - 1)
        : (next + 1 > 1 ? -1 : next + 1);
      setPowerState(next < 0 ? 'off' : (next === 0 ? 'run' : 'lock'));
    });
  }

  // --- Front-panel state (machine-state persistence) -------------------
  // The panel is the operator's side of the machine and nothing in the CPU can
  // recreate it, so a saved .state carries its six positions (see
  // StateFormat.capturePanel in src/state-format.js). Everything else on the
  // panel is derived: the lamp masks come from updateLights(), and the
  // address/data rockers follow CPU.switchRegister, which the CPU block of the
  // state already restores.
  function panelStateFormat() {
    return (typeof window !== 'undefined' && window.__yapdpStateFormat)
      ? window.__yapdpStateFormat : null;
  }

  function capturePanelState() {
    var format = panelStateFormat();
    return (format && typeof panel !== 'undefined') ? format.capturePanel(panel) : null;
  }

  // Put the physical controls where the state left them, then set the POWER
  // LOCK. The power step goes LAST and through setPowerState(): that keeps the
  // Config option, the ambient hum and the nav power lamp in step with the key,
  // and its skipAutoBoot argument stops the Boot ROM from starting a bootstrap
  // over the restored guest. `opts.profilePowerOn` is the state's recorded
  // Behaviour preference, used only when the state predates panel capture.
  function restorePanelState(saved, opts) {
    if (typeof panel === 'undefined' || typeof CPU === 'undefined') return false;
    var format = panelStateFormat();
    if (!format) return false;
    if (saved) format.applyPanelFields(panel, saved);
    panel.autoIncr = 0; // EXAM/DEPOSIT auto-increment is transient, never saved

    // Rotary switches: each knob points at its saved detent.
    var rotary0 = document.querySelector('.rotaryTopPanel .rotarySwitch');
    if (rotary0) rotary0.style.transform = 'rotate(' + (panel.rotary0 * 45 - 45) + 'deg)';
    var rotary1 = document.querySelector('.rotaryBottomPanel .rotarySwitch');
    if (rotary1) rotary1.style.transform = 'rotate(' + (panel.rotary1 * 45 - 45) + 'deg)';

    // The three toggles are ordinary two-position rockers.
    var lampTest = document.querySelector('.switch.white');
    if (lampTest) moveSwitch(lampTest, panel.lampTest ? 1 : 0);
    var enableHalt = document.querySelector('[data-action="enableHalt"]');
    if (enableHalt) moveSwitch(enableHalt, panel.halt ? 1 : 0);
    var stepSwitch = document.querySelector('[data-action="step"]');
    if (stepSwitch) moveSwitch(stepSwitch, panel.step ? 1 : 0);

    // Address/data switches: CPU.switchRegister is already back, so the rockers
    // follow the bits rather than the other way round.
    if (typeof CPU.switchRegister === 'number') {
      document.querySelectorAll('.switch[data-weight]').forEach(function (el) {
        var weight = parseInt(el.dataset.weight, 10);
        if (isNaN(weight)) return;
        moveSwitch(el, (CPU.switchRegister & (1 << weight)) ? -1 : 0);
      });
    }

    var plan = format.panelPowerOn(saved, CPU.runState, STATE_HALT,
      opts && opts.profilePowerOn);
    setPowerState(plan.position < 0 ? 'off' : (plan.position === 0 ? 'run' : 'lock'), true);

    // Repaint the lamps at once: the masks are a cache of what the DOM shows,
    // and the restored CPU/rotary state may differ from the ones on screen.
    if (typeof window.updateLights === 'function') window.updateLights();
    return true;
  }

  // The seam src/snapshots.js uses (same style as window.__yapdpStateFormat).
  window.__yapdpPanelState = {
    capture: capturePanelState,
    restore: restorePanelState
  };

  // The machine's power at load is decided in ONE place: applyMachinePower()
  // in src/pdp11-app.js, from the CONFIG option (docs: default is OFF). This
  // module must not switch it on: a deferred setPowerState('run') used to run
  // here "so the active label matches the initial panel state", but the POWER
  // LOCK labels have no lit state (see .lockPanelPos in css/pdp11.css) — its
  // only effect was applyMachinePower(true) + Config.set({powerOn:true}), i.e.
  // a machine powered on behind the operator's back. With the factory
  // bootDevice ('none') the CPU then executed zeroed memory and halted at
  // 000002, which raises the halt notice on every reload (a factory reset made
  // that state the normal one). Whether the panel timer or pdp11-app.js won
  // that race depended on how the parser yielded between scripts, so the
  // symptom came and went.

  // --- Rotary switch 0 (class="rotarySwitch" in rotaryTopPanel) ---
  var rotary0 = document.querySelector('.rotaryTopPanel .rotarySwitch');
  if (rotary0) {
    rotary0.addEventListener('click', function (e) {
      if (typeof window.playSwitchClick === 'function') window.playSwitchClick();
      if (e.shiftKey) {
        if (--panel.rotary0 < 0) panel.rotary0 = 7;
      } else {
        if (++panel.rotary0 > 7) panel.rotary0 = 0;
      }
      this.style.transform = 'rotate(' + (panel.rotary0 * 45 - 45) + 'deg)';
      panel.autoIncr = 0;
    });
  }

  // --- Rotary switch 1 (class="rotarySwitch" in rotaryBottomPanel) ---
  var rotary1 = document.querySelector('.rotaryBottomPanel .rotarySwitch');
  if (rotary1) {
    rotary1.addEventListener('click', function (e) {
      if (typeof window.playSwitchClick === 'function') window.playSwitchClick();
      if (e.shiftKey) {
        if (--panel.rotary1 < 0) panel.rotary1 = 3;
      } else {
        if (++panel.rotary1 > 3) panel.rotary1 = 0;
      }
      this.style.transform = 'rotate(' + (panel.rotary1 * 45 - 45) + 'deg)';
      panel.autoIncr = 0;
    });
  }

  // --- Data/address switches (data-weight attributes) ---
  document.querySelectorAll('.switch[data-weight]').forEach(function (el) {
    el.addEventListener('click', function () {
      setSwitch(this, parseInt(this.dataset.weight));
    });
  });

  // --- Lamp Test (class="switch white") ---
  var lampTest = document.querySelector('.switch.white');
  if (lampTest) {
    lampTest.addEventListener('click', function () {
      moveSwitch(this, panel.lampTest = 1 - panel.lampTest);
      if (typeof window.playPanelToggle === 'function') window.playPanelToggle();
      if (!panel.powerSwitch) {
        if (panel.lamp) panel.lamp = 1;
      }
    });
  }

  // --- LOAD ADRS (class="switch redBase" + data-action="loadAdrs") ---
  var loadAdrs = document.querySelector('[data-action="loadAdrs"]');
  if (loadAdrs) {
    loadAdrs.addEventListener('click', function () {
      toggleSwitch(this);
      CPU.displayAddress = CPU.switchRegister;
      panel.autoIncr = 0;
    });
  }

  // --- EXAM (class="switch purpleBase" + data-action="examine") ---
  var exam = document.querySelector('[data-action="examine"]');
  if (exam) {
    exam.addEventListener('click', function () {
      toggleSwitch(this);
      if (!panel.powerSwitch) {
        if (CPU.runState === STATE_HALT) examineDeposit(-1);
      }
    });
  }

  // --- DEP (class="switch redBase" + data-action="deposit") ---
  var dep = document.querySelector('[data-action="deposit"]');
  if (dep) {
    dep.addEventListener('click', function () {
      toggleSwitch(this);
      if (!panel.powerSwitch) {
        if (CPU.runState === STATE_HALT) examineDeposit(CPU.switchRegister);
      }
    });
  }

  // --- CONT (class="switch purpleBase" + data-action="cont") ---
  var cont = document.querySelector('[data-action="cont"]');
  if (cont) {
    cont.addEventListener('click', function () {
      toggleSwitch(this);
      if (!panel.powerSwitch && CPU.runState === STATE_HALT) {
        if (panel.halt) {
          if (window.yapdpMachineControl) window.yapdpMachineControl.step();
          else CPU.runState = STATE_STEP;
        } else {
          if (window.yapdpMachineControl) window.yapdpMachineControl.run();
          else CPU.runState = STATE_RUN;
        }
      }
    });
  }

  // --- ENABLE/HALT (class="switch redBase" + data-action="enableHalt") ---
  var enableHalt = document.querySelector('[data-action="enableHalt"]');
  if (enableHalt) {
    enableHalt.addEventListener('click', function () {
      moveSwitch(this, panel.halt = 1 - panel.halt);
      if (typeof window.playPanelToggle === 'function') window.playPanelToggle();
      if (!panel.powerSwitch) {
        if (panel.halt) {
          if (window.yapdpMachineControl) window.yapdpMachineControl.halt();
          else CPU.runState = STATE_HALT;
          // A halted machine must stop producing console output at once.
          flushG60Console();
        }
      }
      // Reflect the new RUN/HALT state in the ambient hum immediately.
      if (window.Hum) window.Hum.update();
    });
  }

  // --- S INST/S BUS (class="switch purpleBase" + data-action="step") ---
  var step = document.querySelector('[data-action="step"]');
  if (step) {
    step.addEventListener('click', function () {
      moveSwitch(this, panel.step = 1 - panel.step);
      if (typeof window.playPanelToggle === 'function') window.playPanelToggle();
    });
  }

  // --- START (class="switch redBase" + data-action="start") ---
  var start = document.querySelector('[data-action="start"]');
  if (start) {
    start.addEventListener('click', function () {
      toggleSwitch(this);
      if (!panel.powerSwitch) {
        if (CPU.runState === STATE_HALT) {
          iopage.reset();
          CPU.registerVal[7] = CPU.displayAddress & 0xffff;
          if (!panel.halt) {
            if (window.yapdpMachineControl) window.yapdpMachineControl.run();
            else CPU.runState = STATE_RUN;
          }
        }
      }
      // Starting the machine raises the hum back to full level at once.
      if (window.Hum) window.Hum.update();
    });
  }

  // --- REBOOT button (data-action="reboot") ---
  // A single floating button (top-left of the window) shown on the Panel,
  // teletype and VT52 (TTY 1) pages. Unless the user disabled the confirmation
  // on the CONFIG -> Behaviour tab, ask first so a stray click near the
  // console cannot wipe a running guest.
  // Reset the physical front-panel controls to their powered-on default state
  // so a reboot cannot leave the panel inconsistent with the machine — e.g.
  // the ENABLE/HALT switch still in HALT while the RUN light is lit.
  function resetPanelControls() {
    panel.halt = 0; // ENABLE/HALT switch -> ENABLE (run) position
    var enableHalt = document.querySelector('[data-action="enableHalt"]');
    if (enableHalt) moveSwitch(enableHalt, 0);

    panel.step = 0; // S INST/S BUS switch -> S INST position
    var step = document.querySelector('[data-action="step"]');
    if (step) moveSwitch(step, 0);

    panel.lampTest = 0; // LAMP TEST switch -> off
    var lampTest = document.querySelector('.switch.white');
    if (lampTest) moveSwitch(lampTest, 0);

    CPU.switchRegister = 0; // Data/address switches -> all cleared
    document.querySelectorAll('.switch[data-weight]').forEach(function (el) {
      moveSwitch(el, 0);
    });

    panel.rotary0 = 0; // Rotary switches -> position 0
    panel.rotary1 = 0;
    panel.autoIncr = 0;
    var rotary0 = document.querySelector('.rotaryTopPanel .rotarySwitch');
    if (rotary0) rotary0.style.transform = 'rotate(-45deg)';
    var rotary1 = document.querySelector('.rotaryBottomPanel .rotarySwitch');
    if (rotary1) rotary1.style.transform = 'rotate(-45deg)';

    // Processor state is reset by boot() itself, which performs a full
    // virtual power cycle (registers, PSW, MMU) while preserving main memory.
    // The panel only resets the switches and the power lock.

    // Power lock -> RUN position (powered on). skipAutoBoot: doReboot() starts
    // the bootstrap itself, so resetting the panel must not trigger the
    // auto-boot option again.
    setPowerState('run', true);

    // Reflect the powered-on RUN state in the ambient hum immediately.
    if (window.Hum) window.Hum.update();
  }

  function doReboot(forceBoot) {
    // A deliberate reboot is an explicit exit from host-level pause. Resume
    // first; the synchronous reset/boot below completes before its timer runs.
    if (typeof EmulationControl !== 'undefined') EmulationControl.resume();
    if (g60Console) g60Console.writeChar(10);
    // Stop any runaway teletype output backlog before restarting the CPU,
    // so the @ prompt is immediately visible and usable.
    flushG60Console();

    // Disks first: a controller reset must not keep serving blocks cached by
    // the previous boot (2.11 BSD / Unix V5 read a kernel in many blocks and
    // then stall silently; RT-11 reads one block and never noticed). The
    // flush runs on its own: boot() must NOT wait for it. flushDrive() talks
    // to IndexedDB, and gating the bootstrap on that promise left the machine
    // stranded whenever the store was slow or rejected — the panel was already
    // reset, boot() never ran, and the CPU sat at 0o2370 with psw 0o44 and no
    // "@" prompt. The cache is dropped inside the promise once the writes are
    // in; the guest's blocks are never lost because the cache is only cleared
    // after the flush resolves.
    if (typeof window !== 'undefined' &&
        typeof window.__yapdpFlushAndResetDisks === 'function') {
      window.__yapdpFlushAndResetDisks();
    }

    resetPanelControls();
    // The default bootstrap is started when the operator explicitly asks for
    // it (Bootstrap now! passes forceBoot) or when a Boot ROM is configured
    // (bootDevice is anything but 'none') — otherwise the machine reboots
    // into a halted state and the operator boots it manually. What the ROM
    // then does (interactive @ or replay the last medium) is decided inside
    // boot() itself.
    if (forceBoot ||
        (typeof Config !== 'undefined' && Config.get().bootDevice !== 'none')) {
      boot();
    } else if (typeof CPU !== 'undefined') {
      // No bootstrap: halt the CPU so the machine really rests. Without this,
      // a bootstrap already loaded in RAM (e.g. from an earlier boot) would
      // keep running and print its prompt again.
      if (window.yapdpMachineControl) window.yapdpMachineControl.halt();
      else CPU.runState = STATE_HALT;
    }
  }

  // The operator console page for the given config (the three video terminals
  // — VT52, 15IE-00-013 and VT100 — share the graphical page; the teletype has
  // its own).
  function consolePageFor(cfg) {
    var t = cfg && cfg.consoleType;
    return (t === 'vt52' || t === 'ie15' || t === 'vt100')
      ? 'vt52-console' : 'teletype';
  }

  // A Reboot / Bootstrap now! parked across the configuration-rollback reload
  // (see the dialog below): written before location.reload(), consumed on
  // DOMContentLoaded, so the operation is never lost.
  var PENDING_REBOOT_KEY = 'yapdp.pending-reboot';

  // The raw machine operation, no questions asked. "boot" is "Bootstrap now!"
  // — a reboot that starts the default bootstrap and switches to the operator
  // console; anything else is the plain REBOOT.
  function performMachineAction(action) {
    // A reboot can immediately halt the CPU or reload the page. Acknowledge
    // the confirmed operation before starting it, not when the dialog opens;
    // this function is also the post-reload continuation for a config rollback.
    if (typeof Toasts !== 'undefined' && Toasts.show) {
      Toasts.show({
        text: 'Rebooting…',
        category: 'info'
      });
    }
    if (action === 'boot') {
      doReboot(true);
      switchPage(consolePageFor(typeof Config !== 'undefined' ? Config.get() : null));
    } else {
      doReboot();
    }
  }

  // Ask before the operation when there is something to ask: the reboot
  // confirmation (CONFIG confirmReboot) and/or the configuration-rollback offer
  // (the machine runs a configuration imported from a saved state). Both live
  // in ONE dialog — a rollback prompt stacked on a reboot prompt was two modals
  // for a single decision.
  function requestMachineAction(action) {
    var cfg = (typeof Config !== 'undefined' && Config.get) ? Config.get() : null;
    var confirm = (action === 'reboot') && !!cfg && cfg.confirmReboot !== false;
    var rollback = (typeof SnapshotStore !== 'undefined' &&
        typeof SnapshotStore.configRollbackAvailable === 'function')
        ? SnapshotStore.configRollbackAvailable() : false;
    if (!confirm && !rollback) {
      performMachineAction(action);
      return;
    }
    showMachineDialog(action, confirm, rollback);
  }

  // Machine-action dialog (reuses the shared modal style, see css/pdp11.css).
  // It carries up to three optional parts: the Boot-device select and the
  // "Don't show this warning" tick (the reboot confirmation), and the
  // "Return my own configuration" choice (the rollback offer). Only the parts
  // that apply are shown, so a reboot on an imported configuration is a SINGLE
  // dialog, not two.
  var machineDialog = null;
  var machineDialogAction = 'reboot';
  var machineDialogConfirm = false;
  var machineDialogRollback = false;

  // Hide/show a dialog part without depending on a CSS class. An empty inline
  // display restores whatever the stylesheet says.
  function toggleDialogPart(id, show) {
    var el = document.getElementById(id);
    if (el) el.style.display = show ? '' : 'none';
  }

  function ensureMachineDialog() {
    if (machineDialog) return machineDialog;
    machineDialog = document.createElement('div');
    machineDialog.id = 'machine-action-overlay';
    machineDialog.className = 'modal-overlay';
    machineDialog.innerHTML =
      '<div class="modal-box">' +
        '<span class="modal-title" id="machine-action-title">Reboot the machine?</span>' +
        '<p class="modal-intro" id="machine-action-intro">This restarts the emulated ' +
        'PDP-11. Choose what the Boot ROM does after the reboot — nothing, the ' +
        'interactive loader (@), or reload the medium that was loaded last.</p>' +
        '<label class="modal-field" id="machine-action-bootDevice-row">Boot device' +
          '<select class="modal-select" id="machine-action-bootDevice">' +
            '<option value="none">None</option>' +
            '<option value="interactive@">Interactive loader (@)</option>' +
            '<option value="last">Last medium</option>' +
          '</select></label>' +
        '<label class="modal-dontask" id="machine-action-dontask-row">' +
          '<input type="checkbox" id="machine-action-dontask"> ' +
          'Don\'t show this warning anymore</label>' +
        '<label class="modal-dontask" id="machine-action-return-row">' +
          '<input type="checkbox" id="machine-action-return"> ' +
          'Return my own configuration</label>' +
        '<button type="button" class="modal-close" data-machine-action="cancel">Cancel</button>' +
        '<button type="button" class="modal-close" id="machine-action-primary" ' +
          'data-machine-action="confirm">Reboot</button>' +
      '</div>';
    // The select is a shortcut to the CONFIG Boot device option: persist it
    // immediately and keep the Config form select in sync so it never shows a
    // stale value (bootDevice is a live option, not part of isDirty()).
    var bootDeviceEl = machineDialog.querySelector('#machine-action-bootDevice');
    if (bootDeviceEl) {
      bootDeviceEl.addEventListener('change', function () {
        if (typeof Config !== 'undefined' && Config.set) {
          Config.set({ bootDevice: this.value });
        }
        var cfgEl = document.getElementById('config-bootDevice');
        if (cfgEl) cfgEl.value = this.value;
      });
    }
    machineDialog.addEventListener('click', function (e) {
      var action = e.target.getAttribute && e.target.getAttribute('data-machine-action');
      if (action === 'cancel' || e.target === machineDialog) {
        machineDialog.classList.remove('visible');
        return;
      }
      if (action !== 'confirm') return;
      // "Don't show this warning anymore" only exists in the reboot confirm.
      if (machineDialogConfirm) {
        var dontAsk = document.getElementById('machine-action-dontask');
        if (dontAsk && dontAsk.checked && typeof Config !== 'undefined') {
          Config.set({ confirmReboot: false });
          // Keep the CONFIG page checkbox in sync: confirmReboot is a live
          // setting that can be toggled from here, so the form must not show a
          // stale value (which would trip the uncommitted-changes warning).
          var confirmRebootEl = document.getElementById('config-confirmReboot');
          if (confirmRebootEl) confirmRebootEl.checked = false;
        }
      }
      var returnEl = document.getElementById('machine-action-return');
      var wantReturn = machineDialogRollback && returnEl && returnEl.checked;
      var actionToRun = machineDialogAction;
      machineDialog.classList.remove('visible');
      if (wantReturn) {
        // Return the viewer's configuration. A device-set change needs a page
        // reload: park the operation so it runs once the page is back.
        var result = (typeof SnapshotStore !== 'undefined' &&
            typeof SnapshotStore.rollbackToBaseline === 'function')
            ? SnapshotStore.rollbackToBaseline() : 'none';
        if (result === 'reload') {
          try { sessionStorage.setItem(PENDING_REBOOT_KEY, actionToRun); } catch (err) { /* ignore */ }
          if (typeof SnapshotStore !== 'undefined' && SnapshotStore.reloadForConfig) {
            SnapshotStore.reloadForConfig();
          }
          return;
        }
      } else if (machineDialogRollback && typeof SnapshotStore !== 'undefined' &&
                 SnapshotStore.clearConfigBaseline) {
        // Keep the state's configuration: this chain is over.
        SnapshotStore.clearConfigBaseline();
      }
      // The boot after the reboot follows the CONFIG Boot device option (the
      // dialog's select is a live mirror, persisted on change above).
      performMachineAction(actionToRun);
    });
    document.body.appendChild(machineDialog);
    return machineDialog;
  }

  function showMachineDialog(action, confirm, rollback) {
    var el = ensureMachineDialog();
    machineDialogAction = action;
    machineDialogConfirm = !!confirm;
    machineDialogRollback = !!rollback;
    // Never carry a stale tick across openings; prompt to return by default.
    var dontAsk = document.getElementById('machine-action-dontask');
    if (dontAsk) dontAsk.checked = false;
    var returnEl = document.getElementById('machine-action-return');
    if (returnEl) returnEl.checked = !!rollback;
    // Mirror the persisted Boot device choice every time the dialog opens, so
    // the select always reflects the config (it can change on the CONFIG page
    // or via a snapshot restore while the dialog exists).
    var bootDeviceEl = document.getElementById('machine-action-bootDevice');
    if (bootDeviceEl && typeof Config !== 'undefined' && Config.get) {
      bootDeviceEl.value = Config.get().bootDevice;
    }
    var titleEl = document.getElementById('machine-action-title');
    if (titleEl) titleEl.textContent = (action === 'boot') ? 'Bootstrap now?' : 'Reboot the machine?';
    var primary = document.getElementById('machine-action-primary');
    if (primary) primary.textContent = (action === 'boot') ? 'Bootstrap' : 'Reboot';
    toggleDialogPart('machine-action-bootDevice-row', true);
    toggleDialogPart('machine-action-dontask-row', confirm);
    toggleDialogPart('machine-action-return-row', rollback);
    el.classList.add('visible');
  }

  var pauseButton = document.getElementById('pause-btn');

  function updatePauseButton(paused) {
    if (!pauseButton) return;
    var use = pauseButton.querySelector('use');
    if (use) use.setAttribute('href', paused ? '#icon-play' : '#icon-pause');
    pauseButton.classList.toggle('paused', !!paused);
    pauseButton.setAttribute('aria-pressed', paused ? 'true' : 'false');
    pauseButton.setAttribute('aria-label', paused ? 'Resume emulation' : 'Pause emulation');
    pauseButton.title = paused ? 'Resume the entire emulated machine' :
      'Pause the entire emulated machine';
  }

  if (pauseButton) {
    pauseButton.addEventListener('click', function () {
      if (typeof EmulationControl === 'undefined') return;
      var changed = EmulationControl.toggle();
      // State changes initiated by this operator control deserve an explicit
      // acknowledgement: the icon is subtle and pause affects the whole
      // emulated machine. Do not toast for implicit resumes (e.g. reboot).
      if (changed && typeof Toasts !== 'undefined' && Toasts.show) {
        Toasts.show({
          text: EmulationControl.isPaused() ? 'Emulation paused' : 'Emulation resumed',
          category: 'info'
        });
      }
    });
    document.addEventListener('yapdp:emulation-state', function (event) {
      updatePauseButton(!!(event.detail && event.detail.paused));
    });
    updatePauseButton(typeof EmulationControl !== 'undefined' &&
      EmulationControl.isPaused());
  }

  document.querySelectorAll('[data-action="reboot"]').forEach(function (reboot) {
    reboot.addEventListener('click', function () {
      requestMachineAction('reboot');
    });
  });

  // --- Panel action buttons (Help Me! / Bootstrap now!) ------------------
  // "Help Me!" toggles the operator's sticky note; the choice is the
  // "panelSticker" CONFIG option (BEHAVIOUR tab), applied live by
  // pdp11-app.js and hidden by default on the very first start. "Boot now!"
  // reboots the machine and switches to the operator console (teletype or
  // VT52, per config).
  var stickerBtn = document.getElementById('panel-sticker-btn');
  var stickerEl = document.querySelector('.panel-sticker');
  if (stickerBtn && stickerEl) {
    stickerBtn.addEventListener('click', function () {
      // Toggle: a hidden sticker must be shown, a visible one hidden.
      var show = stickerEl.classList.contains('hidden');
      if (typeof Config !== 'undefined') Config.set({ panelSticker: show });
      if (typeof window.applyPanelSticker === 'function') {
        window.applyPanelSticker(show);
      } else {
        // Fallback before pdp11-app.js has loaded: keep the UI in sync.
        stickerEl.classList.toggle('hidden', !show);
        stickerBtn.classList.toggle('active', show);
        stickerBtn.setAttribute('aria-pressed', show ? 'true' : 'false');
      }
    });
  }

  // --- Bootstrap now! power-off guard ---------------------------------
  // The machine must be powered on to boot. If the POWER LOCK switch is OFF
  // (panel.powerSwitch < 0), show an onboarding-style dialog asking the
  // operator to power the machine on first, instead of silently halting.
  var powerOffOverlay = null;

  function ensurePowerOffDialog() {
    if (powerOffOverlay) return powerOffOverlay;
    powerOffOverlay = document.createElement('div');
    powerOffOverlay.id = 'power-off-overlay';
    powerOffOverlay.className = 'modal-overlay';
    powerOffOverlay.innerHTML =
      '<div class="modal-box">' +
        '<span class="modal-title">The machine is powered off</span>' +
        '<p class="modal-intro">Turn the <b>POWER LOCK</b> switch on the front ' +
          'panel to <b>POWER</b> (or click the POWER label) to power the machine ' +
          'on, then press <b>Bootstrap now!</b> again — or let the panel do it ' +
          'for you below.</p>' +
        '<label class="modal-field">Boot device' +
          '<select class="modal-select" id="power-off-bootDevice">' +
            '<option value="none">None</option>' +
            '<option value="interactive@">Interactive loader (@)</option>' +
            '<option value="last">Last medium</option>' +
          '</select></label>' +
        '<button type="button" class="modal-close" data-power-off-action="ok">Got it</button>' +
        '<button type="button" class="modal-close" data-power-off-action="power-on-boot">Power on & Bootstrap</button>' +
      '</div>';
    // The select is a shortcut to the CONFIG Boot device option: persist it
    // immediately and keep the Config form select in sync so it never shows a
    // stale value (bootDevice is a live option, not part of isDirty()).
    var powerOffBootDeviceEl = powerOffOverlay.querySelector('#power-off-bootDevice');
    if (powerOffBootDeviceEl) {
      powerOffBootDeviceEl.addEventListener('change', function () {
        if (typeof Config !== 'undefined' && Config.set) {
          Config.set({ bootDevice: this.value });
        }
        var cfgEl = document.getElementById('config-bootDevice');
        if (cfgEl) cfgEl.value = this.value;
      });
    }
    powerOffOverlay.addEventListener('click', function (e) {
      if (e.target === powerOffOverlay) {
        powerOffOverlay.classList.remove('visible');
        return;
      }
      var action = e.target.getAttribute && e.target.getAttribute('data-power-off-action');
      if (action === 'power-on-boot') {
        // Power the machine on and start the default bootstrap: the action
        // powers on via resetPanelControls and then boots with forceBoot.
        powerOffOverlay.classList.remove('visible');
        requestMachineAction('boot');
      } else if (action === 'ok') {
        powerOffOverlay.classList.remove('visible');
      }
    });
    document.body.appendChild(powerOffOverlay);
    return powerOffOverlay;
  }

  function showPowerOffDialog() {
    var el = ensurePowerOffDialog();
    // Mirror the persisted Boot device choice every time the dialog opens, so
    // the select always reflects the config (it can change on the CONFIG page
    // or via a snapshot restore while the dialog exists).
    var bootDeviceEl = el.querySelector('#power-off-bootDevice');
    if (bootDeviceEl && typeof Config !== 'undefined' && Config.get) {
      bootDeviceEl.value = Config.get().bootDevice;
    }
    el.classList.add('visible');
  }

  var panelBootBtn = document.getElementById('panel-boot-btn');
  if (panelBootBtn) {
    panelBootBtn.addEventListener('click', function () {
      if (typeof panel !== 'undefined' && panel.powerSwitch < 0) {
        showPowerOffDialog();
        return;
      }
      // Bootstrap now! always starts the default bootstrap (unlike the generic
      // REBOOT button, which does so only when the auto-boot option is set).
      requestMachineAction('boot');
    });
  }

  // A Reboot / Bootstrap now! parked across the configuration-rollback reload
  // (see the dialog above): run it now that the page is back with the viewer's
  // own configuration. The RAW action, not requestMachineAction — the operator
  // already confirmed before the reload, so no prompt again.
  document.addEventListener('DOMContentLoaded', function () {
    var pending = null;
    try {
      pending = sessionStorage.getItem(PENDING_REBOOT_KEY);
      sessionStorage.removeItem(PENDING_REBOOT_KEY);
    } catch (e) { /* ignore */ }
    if (pending === 'boot' || pending === 'reboot') {
      performMachineAction(pending);
    }
  });
})();
