#!/usr/bin/env node
/**
 * headless-machine.js — boot a guest OS on the NEW headless stack
 * (refactor stages 0-3), WITHOUT the browser adapter.
 *
 * The machine is assembled from the core base classes + devices:
 *
 *   Machine (core/machine.js)
 *     ├─ Bus        (core/bus.js)          — I/O page (register/access/poll)
 *     ├─ ConsoleDL11 (devices/dl11.js)      — console at 17777560, vec 060
 *     ├─ Rk11        (devices/rk11.js)      — disk controller at 17777400
 *     └─ DiskService (devices/disk-service.js)
 *          └─ mountDrive("rk0.dsk", { readBlock, writeBlock }) — FILE provider
 *
 * The real CPU (src/pdp11.js) is loaded into a VM sandbox exactly like
 * headless-boot.js, but instead of the browser adapter the sandbox gets a thin
 * `iopage` ADAPTER delegating to our Bus:
 *
 *   sandbox.iopage = {
 *       access, poll, reset, register,        → machine.bus
 *       scheduleCallback, processPendingCallbacks → shared pending queue
 *   }
 *
 * The CPU loop (pdp11Processor) calls iopage.processPendingCallbacks()
 * and iopage.poll() every instruction batch, so disk completions and
 * device interrupts run in CPU context — same contract as the browser adapter.
 *
 * CLI usage:  node tools/headless-machine.js [image.zst] [url-name] [boot-cmd] [prompt]
 * Programmatic: const { bootHeadless } = require("./headless-machine.js");
 */
"use strict";
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const { Machine } = require("../src/core/machine.js");
const { NodeIO } = require("../src/core/io.js");
const { createDeadlineQueue } = require("../src/core/deadline-queue.js");
const { ConsoleDL11 } = require("../src/devices/dl11.js");
const { Lp11 } = require("../src/devices/lp11.js");
const { Rk11 } = require("../src/devices/rk11.js");
const { Rl11 } = require("../src/devices/rl11.js");
const { Rp11 } = require("../src/devices/rp11.js");
const { Tm11 } = require("../src/devices/tm11.js");
const { Uda50 } = require("../src/devices/uda50.js");
const { CpuRegs } = require("../src/devices/cpu-regs.js");
const { MmuRegs } = require("../src/devices/mmu-regs.js");
const { PtrPtp } = require("../src/devices/ptr11.js");
const { Kw11 } = require("../src/devices/kw11.js");
const { IO_BLOCKSIZE } = require("../src/devices/disk-service.js");

const REPO = path.resolve(__dirname, "..");

// ----------------------------------------------------------------------
// Minimal DOM/UI stubs — only what pdp11-panel.js / pdp11.js touch at
// module top-level (same set as headless-boot.js).
// ----------------------------------------------------------------------
function makeStubs() {
  const noop = () => {};
  const el = () => ({
    style: {}, classList: { add: noop, remove: noop, toggle: noop },
    appendChild: noop, addEventListener: noop, removeEventListener: noop,
    getContext: () => ({ fillRect: noop, drawImage: noop, clearRect: noop,
      measureText: () => ({ width: 0 }), fillText: noop, setTransform: noop,
      scale: noop, save: noop, restore: noop, beginPath: noop, moveTo: noop,
      lineTo: noop, stroke: noop, arc: noop, fill: noop, translate: noop,
      createLinearGradient: () => ({ addColorStop: noop }),
      putImageData: noop, getImageData: () => ({ data: [] }),
      canvas: { width: 0, height: 0 } }),
    getBoundingClientRect: () => ({ width: 0, height: 0, left: 0, top: 0 }),
    offsetWidth: 0, offsetHeight: 0, clientWidth: 0, clientHeight: 0,
    focus: noop, blur: noop, setAttribute: noop, remove: noop,
    value: "", textContent: "", innerHTML: "", checked: false,
    append: noop, removeChild: noop, querySelector: () => null,
    querySelectorAll: () => [], scrollTop: 0, scrollHeight: 0,
    width: 0, height: 0, dataset: {},
  });
  const document = {
    getElementById: () => null, querySelector: () => null,
    querySelectorAll: () => [], createElement: el, createElementNS: el,
    addEventListener: noop, removeEventListener: noop,
    body: el(), documentElement: el(), title: "", hidden: false,
  };
  const window = {
    addEventListener: noop, removeEventListener: noop,
    localStorage: { getItem: () => null, setItem: noop, removeItem: noop },
    sessionStorage: { getItem: () => null, setItem: noop },
    navigator: { userAgent: "node-headless", platform: "node" },
    location: { href: "http://localhost:1170/pdp11.html", search: "", protocol: "http:" },
    Audio: function () {}, AudioContext: function () {},
    devicePixelRatio: 1, innerWidth: 1024, innerHeight: 768,
    requestAnimationFrame: (cb) => setTimeout(cb, 16),
    setInterval, clearInterval, setTimeout, clearTimeout,
    fetch: async () => ({ ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) }),
    URL: { createObjectURL: () => "blob:headless", revokeObjectURL: noop },
    matchMedia: () => ({ matches: false, addListener: noop, removeListener: noop }),
    FileReader: function () {}, Blob: function () {},
    CustomEvent: function () {}, Event: function () {},
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    ResizeObserver: function () { this.observe = noop; this.disconnect = noop; },
    MutationObserver: function () { this.observe = noop; this.disconnect = noop; },
  };
  window.window = window; window.document = document; window.self = window;
  return { window, document };
}

function buildSandbox() {
  const { window, document } = makeStubs();
  const sandbox = {
    console, Uint8Array, Uint16Array, Uint32Array, Int8Array, Int16Array,
    Int32Array, Float32Array, Float64Array, ArrayBuffer, DataView, Map, Set,
    WeakMap, Promise, Math, Date, performance, JSON, RegExp, Error, TypeError,
    RangeError, parseInt, parseFloat, isNaN, isFinite, String, Number, Boolean,
    Array, Object, Symbol, BigInt, Proxy, Reflect, decodeURIComponent,
    encodeURIComponent, setTimeout, clearTimeout, setInterval, clearInterval,
    window, document,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  return sandbox;
}

function load(sb, relPath) {
  vm.runInContext(fs.readFileSync(path.join(REPO, relPath), "utf8"), sb,
    { filename: relPath });
}

function bytes(s) { return Array.from(s).map((c) => c.charCodeAt(0)); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

/**
 * mapUnibus — 1:1 copy of the original helper. The CPU object is passed
 * in (const declarations in a vm context are not sandbox properties, so
 * sb.CPU would be undefined).
 */
function mapUnibus(CPU, ba) {
  const IOBASE_22BIT = 0o17760000;
  let index = (ba >>> 13) & 0x1f;
  if (index < 31) {
    if (CPU.MMR3 & 0x20) {
      ba = (CPU.unibusMap[index] + (ba & 0x1fff)) & 0x3fffff;
    }
  } else {
    ba |= IOBASE_22BIT;
  }
  return ba;
}

/**
 * bootHeadless — boot a guest OS on the new headless stack.
 *
 * @param {object} opts
 *   image     path to the (optionally .zst) image, default media/rk1.dsk.zst
 *   urlName   logical disk url, default rk0.dsk (RK11 drive 0)
 *   bootCmd   command typed at the bootloader prompt, default "BOOT RK0\r"
 *   userTerminals  0-2 extra DL11 user terminals (tty1/tty2) to install
 *   printer   true installs the LP11 line printer (CSR 0o17777510)
 *   waitFor   prompt marker regexp, default "."
 *   preset    true = a device-specific PROM (bootDevice 'last') boots its
 *             medium on its own: no '@' prompt and no typed command, so the
 *             readiness marker is waited for directly.
 *   onSandbox (sb) => void — a caller may preset sandbox globals (Config /
 *             LastBoot / OSBoot for bootDevice 'last') before the machine runs.
 *   steps     [{send, waitFor}] multi-step boot: send each line after the
 *             bootloader prompt and wait for its marker in the output
 *             produced after the send (Unix V5, RSTS, ...)
 *   stableMs  (optional) wait-for-silence: instead of matching a readiness
 *             marker, consider boot ready once console output has NOT grown
 *             for stableMs ms. For unknown/under-exploration images where no
 *             marker is known yet (see waitForMode doc).
 *   waitForMode "line" | "substring" — how waitFor is matched (see
 *             bootHeadless). Default "line".
 *   timeoutMs overall budget, default 90000
 * @returns {Promise<{out, stats, halt, evalIn}>}
 */
async function bootHeadless(opts = {}) {
  const image = opts.image || "media/rk1.dsk.zst";
  const urlName = opts.urlName || "rk0.dsk";
  // An EMPTY string is a deliberate "send nothing": a caller that drives the
  // console itself (tools/export-state.js replays the scenario steps) must be
  // able to say so. Only an ABSENT value falls back to the default.
  const bootCmd = opts.bootCmd !== undefined ? opts.bootCmd : "BOOT RK0\r";
  const waitFor = opts.waitFor || ".";
  // How the readiness marker is matched against console output:
  //   "line"      — the marker must be an entire line (optionally with
  //                 trailing whitespace). Safe default for short/noisy
  //                 anchors like RT-11's "." or Unix/BSD "#", which occur
  //                 mid-text long before the real prompt.
  //   "substring" — the marker may appear anywhere in the console stream.
  //                 For long, specific markers (XXDP "ENTER DATE", RSTS
  //                 "Today's date?", "login:", "Option:") that never occur
  //                 by chance. Matches the `--step`/core e2e behaviour.
  const waitForMode = opts.waitForMode || "line";
  const stableMs = opts.stableMs || 0;
  const timeoutMs = opts.timeoutMs || 90000;

  const sb = buildSandbox();

  // CPU + panel + bootcode + FPU (everything except the browser adapter).
  load(sb, "assets/vendor/fzstd.js");
  load(sb, "src/pdp11-panel.js");
  load(sb, "src/bootcode.js");
  load(sb, "src/core/host-scheduler.js");
  load(sb, "src/core/cpu-runtime-driver.js");
  load(sb, "src/core/machine-control.js");
  load(sb, "src/panel/panel-state.js");
  load(sb, "src/panel/panel-controller.js");
  load(sb, "src/panel/panel-telemetry.js");
  load(sb, "src/core/front-panel-memory.js");
  load(sb, "src/pdp11.js");
  load(sb, "src/fpp.js");

  // const/let declarations in a vm context are not sandbox properties;
  // reach the CPU object through runInContext instead.
  const CPU = vm.runInContext("CPU", sb);
  const pendingCallbacks = [];
  // One monotonic clock for the queue and io.now(): performance.now() in
  // Node with a Date.now() fallback. The same source is forwarded into the
  // sandbox above, so the adapter reads it too.
  const monotonicNow = () => (typeof performance !== "undefined" &&
    typeof performance.now === "function") ? performance.now() : Date.now();
  // Shared device-deadline queue (refactor step 1). Devices keep their host
  // timers; the CPU loop drains this queue through the adapter below and
  // gets an immediate 0 while it is empty.
  const deadlineQueue = createDeadlineQueue(monotonicNow);

  // Optional instruction trace windows (debug aid; see pdp11.js __tracePC).
  if (opts.tracePC) {
    sb.window.__tracePC = opts.tracePC;
  }

  // Optional CPU trap trace (debug aid; see pdp11.js __trapTrace).
  if (opts.trapTrace) {
    sb.window.__trapTrace = opts.trapTrace;
  }

  // --- Host glue: CPU-side services for Bus / devices / DiskService ---
  const host = {
    cpu: CPU,
    get psw() { return CPU.PSW; },
    get pir() { return CPU.PIR; },
    priorityMask: 0o340,
    pswAddress: 0o17777776,
    maxMemory: vm.runInContext("MAX_MEMORY", sb),
    readPSW: () => sb.readPSW(),
    writePSW: (v) => sb.writePSW(v),
    trap: (v, e) => {
      if (process.env.DEBUG_TRAP) {
        console.log("TRAP vector=" + v.toString(8) + " code=" + e.toString(8) +
          " pc=" + (typeof CPU !== "undefined" && CPU.registerVal ? CPU.registerVal[7].toString(8) : "?") +
          " depth=" + (CPU.trapDepth || 0));
      }
      return (typeof sb.trap === "function" ? sb.trap(v, e) : -1);
    },
    // MMR3 writes re-apply the MMU mode through the CPU's own setMMUmode.
    setMMUmode: (m) => vm.runInContext("setMMUmode(" + m + ")", sb),
    // Memory access for disk DMA (mapUnibus + physical access; I/O
    // addresses route through iopage.access → our bus adapter).
    busReadWord: (ba) => sb.readWordByPhysical(mapUnibus(CPU, ba)),
    busWriteWord: (ba, data) => sb.writeWordByPhysical(mapUnibus(CPU, ba), data & 0xFFFF),
    writeByteByPhysical: (a, d) => sb.writeByteByPhysical(a, d),
    mapUnibus: (ba) => mapUnibus(CPU, ba),
    // Callback scheduling: same queue the sandbox iopage adapter drains
    // from the CPU loop (processPendingCallbacks), so disk completions
    // run in CPU context.
    scheduleCallback: (fn, ...args) => pendingCallbacks.push({ fn, args }),
  };

  const machine = new Machine({}, host, new NodeIO({}));
  const io = machine.io;
  io.deadlines = deadlineQueue; // device timer seam for the next refactor step

  // --- Console DL11: output collector + bridge hook ---
  //
  // ONE console device, unit 0. The scenarios that ask for a VT52/VT100
  // console PROFILE still write their output through this device in the
  // headless stack (measured: rp1, a VT100-profile guest, boots to its
  // kernel banner here with no second terminal installed), so a tty1 was
  // added on a wrong guess and removed again — an unused device in the
  // harness is a cost with no benefit.
  let out = "";
  const prevHook = sb.window.__consoleOutputHook;
  const consoleDev = new ConsoleDL11(machine, "console", {
    unit: 0,
    vector: 0o60,
    // Single console unit: a scalar line rate, default handled by the device.
    baud: opts.baud,
    regions: [{ address: 0o17777560, count: 4 }],
    onOutput: (ch) => {
      out += String.fromCharCode(ch & 0x7f);
    },
  });
  machine.addDevice(consoleDev);
  consoleDev.install();
  // The bridge contract: window.dlReceiveQueue feeds the console device,
  // window.__consoleOutputHook chains to the previous hook (if any).
  sb.window.dlReceiveQueue = (unit, byteArray) => consoleDev.receive(byteArray);
  consoleDev.installOutputHook((ch) => {
    if (typeof prevHook === "function") prevHook(ch);
  });

  // --- Extra DL11 user terminals (Config.userTerminals, 0-2) ---------------
  // Same addresses/vectors as the browser machine: tty1 at 0o176500 (vector
  // 0o310), tty2 at 0o176510 (vector 0o320). Guests whose /etc/ttys opens
  // getty on those lines (ULTRIX-11, Unix V5 with 2dl) trap on a missing CSR.
  // Each terminal gets its own output collector so a test can read it.
  const ttys = {};
  const userTerminals = Math.max(0, Math.min(2, Number(opts.userTerminals) || 0));
  for (let unit = 1; unit <= userTerminals; unit++) {
    let ttyOut = "";
    const tty = new ConsoleDL11(machine, "tty" + unit, {
      unit: unit,
      vector: (unit === 1) ? 0o310 : 0o320,
      baud: opts.baud,
      regions: [{ address: (unit === 1) ? 0o17776500 : 0o17776510, count: 4 }],
      onOutput: (ch) => {
        ttyOut += String.fromCharCode(ch & 0x7f);
      },
    });
    machine.addDevice(tty);
    tty.install();
    ttys[unit] = { device: tty, getOut: () => ttyOut };
  }

  // --- LP11 line printer (Config.printer) ----------------------------------
  // Some guests (Unix V5 with lp, RT-11) probe the printer CSR; installing the
  // device only when asked mirrors Config.printer in the browser machine.
  if (opts.printer) {
    const lp11 = new Lp11(machine, "lp11", {
      regions: [{ address: 0o17777510, count: 2 }],
    });
    machine.addDevice(lp11);
    lp11.install();
  }

  // --- RK11 with a FILE provider (the "get the bytes" layer in Node) ---
  const rk = new Rk11(machine, "rk0", {
    regions: [{ address: 0o17777400, count: 8 }],
  });
  machine.addDevice(rk);
  rk.install();

  // --- RP11 (RP04/RP06) — BSD 2.11, RSTS/E, RSX-11M on rp0-rp4 ---
  const rp = new Rp11(machine, "rp1", {
    regions: [{ address: 0o17776700, count: 20 }],
  });
  machine.addDevice(rp);
  rp.install();

  // --- RL11 (RL01/RL02) — BSD 2.9, RSX-11M, RSTS/E, XXDP on rl0-rl3 ---
  const rl = new Rl11(machine, "rl0", {
    regions: [{ address: 0o17774400, count: 4 }],
  });
  machine.addDevice(rl);
  rl.install();

  // --- TM11 (TU10) — RSTS/E rollin tapes on tm0-tm2 ---
  const tm = new Tm11(machine, "tm0", {
    regions: [{ address: 0o17772520, count: 6 }],
  });
  machine.addDevice(tm);
  tm.install();

  // --- UDA50 (MSCP, RA81) — BSD 2.11/RSTS "ra" drives on ra0-ra2 ---
  const uda = new Uda50(machine, "ra0", {
    regions: [{ address: 0o17772150, count: 2 }],
  });
  machine.addDevice(uda);
  uda.install();

  // --- Core CPU registers (PIR/PSW/stack limit, 11/70 size regs) ---
  const cpuRegs = new CpuRegs(machine, "cpu-regs", {
    cpuType: 70,
    regions: [
      { address: 0o17777770, count: 4 },
      { address: 0o17777760, count: 4 },
    ],
  });
  machine.addDevice(cpuRegs);
  cpuRegs.install();

  // --- MMU registers (PDR/PAR kernel/super/user + 11/70 Unibus map) ---
  // Required by MMU-using guests (Unix V5, BSD); without them the I/O
  // page answers NXM to MMU setup and the guest traps on its first PAR
  // write (stalled at PC=400 with PSW=0340 — trap 4).
  const mmuRegs = new MmuRegs(machine, "mmu-regs", {
    cpuType: 70,
  });
  machine.addDevice(mmuRegs);
  mmuRegs.install();

  // --- KW11-P line clock (50 Hz) — the boot ROM WAITs on its tickle ---
  const kw = new Kw11(machine, "kw11", {
    regions: [{ address: 0o17777546, count: 4 }],
  });
  machine.addDevice(kw);
  kw.install();

  // --- PTR11/PTP11 paper tape (reader vector 070, punch 074) ---
  const ptr = new PtrPtp(machine, "ptr", {
    regions: [{ address: 0o17777550, count: 4 }],
  });
  machine.addDevice(ptr);
  ptr.install();

  const zst = fs.readFileSync(path.join(REPO, image));
  // imageBytes lets callers continue from a previous (written-back) image
  // instead of re-reading the pristine .zst — the write-back overlay is
  // kept in memory and exposed back as r.imageBytes.
  const raw = opts.imageBytes || sb.fzstd.decompress(new Uint8Array(zst));
  machine.mountDrive(urlName, {
    readBlock: async (n) => {
      const start = n * IO_BLOCKSIZE;
      if (start >= raw.length) return new Uint8Array(0);
      return raw.subarray(start, Math.min(start + IO_BLOCKSIZE, raw.length));
    },
    writeBlock: async (n, bytes) => {
      // Write-back into the in-memory image (overlay). The provider's
      // readBlock then sees guest writes — same image, next boot included
      // (pass r.imageBytes to bootHeadless to continue from it).
      const start = n * IO_BLOCKSIZE;
      if (start + bytes.length <= raw.length) raw.set(bytes, start);
    },
  });

  // --- UDA50 RA drives (ra0-ra2): LAZY decompress on first read, so
  // non-RA boots (RT-11, V5, BSD-from-rp) never pay for the ~170MB of
  // RA images. Matches the original fetch-on-demand behaviour. ---
  for (const ra of [0, 1, 2]) {
    const raUrl = `ra${ra}.dsk`;
    let raRaw = null;
    const raEnsure = () => {
      if (!raRaw) {
        const z = fs.readFileSync(path.join(REPO, `media/${raUrl}.zst`));
        raRaw = sb.fzstd.decompress(new Uint8Array(z));
      }
      return raRaw;
    };
    machine.mountDrive(raUrl, {
      readBlock: async (n) => {
        const r = raEnsure();
        const start = n * IO_BLOCKSIZE;
        if (start >= r.length) return new Uint8Array(0);
        return r.subarray(start, Math.min(start + IO_BLOCKSIZE, r.length));
      },
      writeBlock: async (n, bytes) => {
        const r = raEnsure();
        const start = n * IO_BLOCKSIZE;
        if (start + bytes.length <= r.length) r.set(bytes, start);
      },
    });
  }

  // --- RL11 drives (rl0-rl3): LAZY decompress on first read. ---
  for (const rl of [0, 1, 2, 3]) {
    const rlUrl = `rl${rl}.dsk`;
    let rlRaw = null;
    const rlEnsure = () => {
      if (!rlRaw) {
        const z = fs.readFileSync(path.join(REPO, `media/${rlUrl}.zst`));
        rlRaw = sb.fzstd.decompress(new Uint8Array(z));
      }
      return rlRaw;
    };
    machine.mountDrive(rlUrl, {
      readBlock: async (n) => {
        const r = rlEnsure();
        const start = n * IO_BLOCKSIZE;
        if (start >= r.length) return new Uint8Array(0);
        return r.subarray(start, Math.min(start + IO_BLOCKSIZE, r.length));
      },
      writeBlock: async (n, bytes) => {
        const r = rlEnsure();
        const start = n * IO_BLOCKSIZE;
        if (start + bytes.length <= r.length) r.set(bytes, start);
      },
    });
  }

  // --- TM11 tapes (tm0-tm2): LAZY decompress on first read. ---
  for (const tm of [0, 1, 2]) {
    const tmUrl = `tm${tm}.tap`;
    let tmRaw = null;
    const tmEnsure = () => {
      if (!tmRaw) {
        const z = fs.readFileSync(path.join(REPO, `media/${tmUrl}.zst`));
        tmRaw = sb.fzstd.decompress(new Uint8Array(z));
      }
      return tmRaw;
    };
    machine.mountDrive(tmUrl, {
      readBlock: async (n) => {
        const r = tmEnsure();
        const start = n * IO_BLOCKSIZE;
        if (start >= r.length) return new Uint8Array(0);
        return r.subarray(start, Math.min(start + IO_BLOCKSIZE, r.length));
      },
      writeBlock: async (n, bytes) => {
        const r = tmEnsure();
        const start = n * IO_BLOCKSIZE;
        if (start + bytes.length <= r.length) r.set(bytes, start);
      },
    });
  }

  // --- sandbox iopage adapter: the CPU's only view of the I/O page ---
  sb.iopage = {
    // CPU scheduler and device deadlines share the machine IO clock.
    now: () => io.now(),
    access: (pa, d, b) => machine.bus.access(pa, d, b),
    poll: () => machine.bus.poll(),
    reset: () => machine.bus.reset(),
    register: (addr, count, dev) => machine.bus.register(addr, count, dev),
    scheduleCallback: (fn, ...args) => pendingCallbacks.push({ fn, args }),
    processPendingCallbacks: () => {
      while (pendingCallbacks.length) {
        const { fn, args } = pendingCallbacks.shift();
        fn(...args);
      }
    },
    processPendingTimers: () => {
      deadlineQueue.drain();
    },
    nextTimerDelay: () => Math.max(0, deadlineQueue.nextDue - monotonicNow()),
  };

  // The Boot ROM records the device it boots in the mailbox register; the
  // module self-registers through the adapter above (its register() delegates
  // to the bus). Without it the ROM's I/O write would trap.
  load(sb, "src/boot-mailbox.js");

  // A caller may preset sandbox globals before the machine starts — e.g. the
  // Config/LastBoot/OSBoot the emulated Boot ROM reads for bootDevice 'last'.
  if (typeof opts.onSandbox === "function") opts.onSandbox(sb);

  // --- Start: load bootcode, PC=BOOTBASE, run (pdp11.js boot()) ---
  const t0 = Date.now();
  let bootPromptMs = -1;
  let readyMs = -1;
  sb.boot();
  let lastTick = 0;

  if (opts.preset) {
    // A device-specific PROM boots the preset medium on its own: there is
    // no '@' prompt and nothing is typed, so readiness is waited for now.
    bootPromptMs = Date.now() - t0;
  } else {
    while (out.indexOf("@") === -1) {
      if (Date.now() - t0 > timeoutMs) throw new Error("timeout waiting for bootloader prompt\n" + out);
      // Optional diagnostics: sample the CPU while waiting.
      const tickInterval = opts.debugTickInterval || 500;
      if (typeof opts.debugTick === "function" && Date.now() - lastTick > tickInterval) {
        lastTick = Date.now();
        const pc = vm.runInContext("CPU.registerVal[7].toString(8)", sb);
        const rs = vm.runInContext("CPU.runState", sb);
        opts.debugTick({ out, pc, runState: rs, evalIn: (c) => vm.runInContext(c, sb) });
      }
      await sleep(50);
    }
    bootPromptMs = Date.now() - t0;
  }

  if (!opts.preset && opts.steps && opts.steps.length) {
    // Multi-step boot (Unix V5, RSTS, ...): send each line and wait for its
    // marker to appear in the output produced AFTER the send — so a marker
    // already present in the boot output (e.g. the bootloader's "@") does
    // not match instantly.
    for (const step of opts.steps) {
      const fromLen = out.length;
      sb.window.dlReceiveQueue(0, bytes(step.send + "\r"));
      let seen = false;
      while (Date.now() - t0 < timeoutMs) {
        const tail = out.slice(fromLen);
        if (step.waitFor && tail.includes(step.waitFor)) {
          seen = true;
          break;
        }
        const tickInterval = opts.debugTickInterval || 500;
        if (typeof opts.debugTick === "function" && Date.now() - lastTick > tickInterval) {
          lastTick = Date.now();
          const pc = vm.runInContext("CPU.registerVal[7].toString(8)", sb);
          const rs = vm.runInContext("CPU.runState", sb);
          opts.debugTick({ out, pc, runState: rs, evalIn: (c) => vm.runInContext(c, sb) });
        }
        await sleep(100);
      }
      if (!seen) {
        throw new Error("timeout waiting for '" + step.waitFor +
          "' after '" + step.send + "'\n" + out.slice(fromLen));
      }
    }
  } else {
    if (!opts.preset) sb.window.dlReceiveQueue(0, bytes(bootCmd));

    // Readiness: either a quiet period (stableMs set — wait until the
    // console has not grown for stableMs, marker-free; used to explore an
    // unknown image before its prompts are known), or a marker match
    // (waitFor, matched whole-line or as a substring per waitForMode).
    let lastLen = out.length;
    let lastGrow = Date.now();
    const matched = waitForMode === "substring"
      ? () => out.includes(waitFor)
      : (() => {
          const re = new RegExp("^" + waitFor.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "[\\s]*$", "m");
          return () => re.test(out);
        })();
    while (true) {
      const quiet = stableMs > 0 && out.length === lastLen &&
        Date.now() - lastGrow >= stableMs;
      if (quiet || matched()) break;
      if (Date.now() - t0 > timeoutMs) {
        // Carry the accumulated guest output out with the error so the
        // caller can show where boot stalled instead of losing it.
        const err = new Error("timeout " + (stableMs > 0
          ? "waiting for the console to go quiet (stableMs=" + stableMs + ")"
          : "waiting for prompt '" + waitFor + "'") + "\n" + out);
        err.partialOut = out;
        throw err;
      }
      const tickInterval = opts.debugTickInterval || 500;
      if (typeof opts.debugTick === "function" && Date.now() - lastTick > tickInterval) {
        lastTick = Date.now();
        const pc = vm.runInContext("CPU.registerVal[7].toString(8)", sb);
        const rs = vm.runInContext("CPU.runState", sb);
        opts.debugTick({ out, pc, runState: rs, evalIn: (c) => vm.runInContext(c, sb) });
      }
      await sleep(100);
      if (out.length !== lastLen) {
        lastLen = out.length;
        lastGrow = Date.now();
      }
    }
  }
  readyMs = Date.now() - t0;

  return {
      out, stats: { bootPromptMs, readyMs }, getOut: () => out,
      // Output of an extra DL11 user terminal (unit 1/2), when installed.
      getTtyOut: (unit) => (ttys[unit] ? ttys[unit].getOut() : ""),
      evalIn: (code) => vm.runInContext(code, sb),
      machine,
      // Guest CPU commands, independent of the browser panel adapter.
      machineControl: sb.window.yapdpMachineControl,
    // The CPU VM context — tests that preset Boot ROM globals after a boot
    // (a manual BOOT replayed by 'last') assign them here.
    sandbox: sb,
    // The (possibly written-back) boot image — pass to a later
    // bootHeadless({ imageBytes }) to continue from guest writes.
    imageBytes: raw,
    // Preserve the convenience helper as an alias of the shared guest command contract.
    halt: sb.window.yapdpMachineControl.halt,
  };
}

// ----------------------------------------------------------------------
// CLI entry
// ----------------------------------------------------------------------
if (require.main === module) {
  const [image, urlName, bootCmd, waitFor] = process.argv.slice(2);
  bootHeadless({
    image: image || undefined,
    urlName: urlName || undefined,
    bootCmd: bootCmd ? bootCmd + "\r" : undefined,
    waitFor: waitFor || undefined,
  }).then(({ out, stats }) => {
    console.log("bootloader @ prompt: " + stats.bootPromptMs + "ms");
    console.log("guest prompt:        " + stats.readyMs + "ms");
    console.log("--- console output ---\n" + out);
    process.exit(0);
  }).catch((e) => {
    console.error("FAIL:", e.message);
    process.exit(1);
  });
}

module.exports = { bootHeadless };
