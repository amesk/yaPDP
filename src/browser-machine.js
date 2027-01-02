/*
 * browser-machine.js — the machine layer in the browser.
 *
 * Builds the machine from the core base classes and devices and exposes
 * the global contract the rest of the UI expects:
 *
 *   - a global `iopage` ADAPTER (access/poll/reset/register/
 *     scheduleCallback/processPendingCallbacks/processPendingTimers/
 *     snapshotDevices/restoreDevices) delegating to the machine's Bus — the
 *     CPU (pdp11.js)
 *     and snapshots.js keep working unchanged;
 *   - the window bridge (dlReceiveQueue/dlReceiveQueueN/dlConsoleBreak/
 *     __consoleOutputHook/onConsoleInputDrained) wired to the ConsoleDL11
 *     device — quickboot, pasteutil, pdp11-app keyboard and reader.js
 *     keep working unchanged;
 *   - Storage-page punch hooks (downloadPunchTape/clearPunchTape/
 *     ptrRewindTape) and the tape-state/punch-size DOM indicators wired
 *     to the PtrPtp device.
 *
 * Disk/tape bytes come from DataLoader (in-memory images, drag & drop,
 * fetch) exactly like the iopage path; guest writes are accepted but not
 * yet persisted (write-back to IndexedDB lands in a later step).
 *
 * The browser build has top-level const/let visible across scripts, so
 * CPU/MAX_MEMORY/readPSW/writePSW/trap/readWordByPhysical are reachable
 * here without any changes to pdp11.js.
 */
(function () {
    "use strict";

    // Global helper the pre-refactor I/O page used to provide; device modules
    // (vt11.js) call it from their access handlers.
    function insertData(currentWord, physicalAddress, data, byteFlag) {
        if (data < 0) return currentWord; // read
        if (byteFlag) {
            if (physicalAddress & 1) {
                return (currentWord & 0xFF) | ((data & 0xFF) << 8);
            }
            return (currentWord & 0xFF00) | (data & 0xFF);
        }
        return data & 0xFFFF;
    }
    window.insertData = insertData;

    // ------------------------------------------------------------------
    // Host glue (CPU side) — mirrors tools/headless-machine.js
    // ------------------------------------------------------------------
    var IOBASE_22BIT = 0o17760000;

    function mapUnibus(ba) {
        var index = (ba >>> 13) & 0x1f;
        if (index < 31) {
            if (CPU.MMR3 & 0x20) {
                ba = (CPU.unibusMap[index] + (ba & 0x1fff)) & 0x3fffff;
            }
        } else {
            ba |= IOBASE_22BIT;
        }
        return ba;
    }

    var pendingCallbacks = [];
    // Last physical track (or logical block for UDA50) accessed per drive.
    // This is presentation-only state and is reset whenever a drive is rebound.
    var diskAudioPositions = Object.create(null);
    // Logical image currently associated with each physical drive motor.
    var diskAudioMediaByDrive = Object.create(null);
    var diskAudioManifestRequests = Object.create(null);
    var driveMechanics = null;

    function applyDriveMechanicsTransition(transition, force) {
        if (!transition || (!transition.motorChanged && !force)) return;
        var audio = window.yapdpAudio;
        if (audio && typeof audio.setDriveMotor === "function") {
            audio.setDriveMotor(transition.driveId, transition.motorRunning);
        }
    }

    var host = {
        cpu: CPU,
        get psw() { return CPU.PSW; },
        get pir() { return CPU.PIR; },
        priorityMask: 0o340,
        pswAddress: 0o17777776,
        // MAX_MEMORY is a const in pdp11.js; derive it from the memory
        // array (words) so CpuRegs can report the size register.
        maxMemory: CPU.memory.length << 1,
        readPSW: function () { return readPSW(); },
        writePSW: function (v) { writePSW(v); },
        trap: function (v, e) { return trap(v, e); },
        // MMR3 writes re-apply the MMU mode through the CPU's own setMMUmode.
        setMMUmode: function (m) { setMMUmode(m); },
        busReadWord: function (ba) { return readWordByPhysical(mapUnibus(ba)); },
        busWriteWord: function (ba, data) { return writeWordByPhysical(mapUnibus(ba), data & 0xFFFF); },
        writeByteByPhysical: function (a, d) { return writeByteByPhysical(a, d); },
        mapUnibus: function (ba) { return mapUnibus(ba); },
        // The core reports domain activity; only this browser adapter knows Web Audio.
        onDiskActivity: function (controlBlock, operation, position, count) {
            var url = String(controlBlock && controlBlock.url || "");
            if (!/\.dsk$/i.test(url)) return; // exclude .tap and .ptap transports
            var driveId = String(controlBlock.driveId || url).toLowerCase();
            // The first real guest transfer requests the spindle. A lazy medium
            // may not be confirmed yet; keep the access pending until its bytes
            // or manifest establish that the same image is physically present.
            if (driveMechanics) {
                var access = driveMechanics.access(driveId, url);
                applyDriveMechanicsTransition(access);
                // Confirm a lazy medium only until its physical presence is
                // known. Once confirmed, access() owns the motor transition;
                // re-running media reconciliation on every I/O can race with
                // cache refreshes and transient byte availability.
                if (access && !access.mediaPresent) syncDriveMotor(driveId);
            }
            var audio = window.yapdpAudio;
            if (!audio || typeof audio.play !== "function") return;
            // RK/RP/RL controllers expose the real byte span of one physical
            // track. UDA50 exposes logical blocks only, so it deliberately
            // falls back to 512-byte LBN steps instead of inventing geometry.
            var seekUnitBytes = Number(controlBlock.trackBytes);
            if (!(seekUnitBytes > 0)) seekUnitBytes = 512;
            var currentTrack = Math.floor(position / seekUnitBytes);
            var previousTrack = diskAudioPositions[driveId];
            var trackDelta = previousTrack == null ? 0 : currentTrack - previousTrack;
            diskAudioPositions[driveId] = currentTrack;
            var distance = Math.min(3, Math.floor(Math.log2(Math.abs(trackDelta) + 1)));
            var write = operation === 1; // DiskService.OP_WRITE
            if (typeof audio.playDriveActivity === "function") {
                audio.playDriveActivity({
                    driveId: driveId,
                    write: write,
                    distance: distance,
                    trackDelta: trackDelta,
                    byteCount: count
                });
            }
        },
        scheduleCallback: function (fn) {
            pendingCallbacks.push({ fn: fn, args: Array.prototype.slice.call(arguments, 1) });
        },
    };

    // VT11 (src/vt11.js) is not yet refactored into a Device class and
    // still calls the global requestInterrupt() the machine must expose.
    // Provide the same contract here so the VT11 works in this stack.
    window.requestInterrupt = function () {
        CPU.interruptRequested = 1;
        if (CPU.runState === 2) CPU.runState = 0; // STATE_WAIT → STATE_RUN
    };

    var core = window.yapdpCore;
    if (core && typeof core.DriveMechanics === "function") {
        driveMechanics = new core.DriveMechanics();
    }

    // Give the core Machine a real I/O adapter so devices and the deadline
    // queue share one seam. Its timer methods still fall through to the host
    // globals (IO base class), so device timing is unchanged this step.
    var machineIO = (typeof core.BrowserIO === "function")
        ? new core.BrowserIO({ win: window })
        : null;

    // One monotonic clock for the queue, io.now() and every device deadline:
    // BrowserIO.now() is performance.now() with a Date.now() fallback.
    var monotonicNow = function () {
        return machineIO ? machineIO.now() : Date.now();
    };

    // Shared device-deadline queue — drained from the CPU loop through
    // iopage.processPendingTimers(). ConsoleDL11 uses it for receive-feed and
    // transmit-completion pacing; other device timer paths are migrated separately.
    var deadlineQueue = (core && typeof core.createDeadlineQueue === "function")
        ? core.createDeadlineQueue(monotonicNow)
        : null;
    if (machineIO) machineIO.deadlines = deadlineQueue;

    var machine = new core.Machine({}, host, machineIO);

    // Adapter-owned output observers are deliberately separate from the
    // synchronous legacy outputHook slot. Observers are delivered in FIFO
    // microtask batches so prompt processing cannot extend the DL11 callback.
    function createOutputObserverRegistry(schedule) {
        var observers = [];
        var pending = [];
        var scheduled = false;
        var disposed = false;
        var nextId = 1;

        if (typeof schedule !== "function") {
            schedule = function (callback) {
                if (typeof queueMicrotask === "function") queueMicrotask(callback);
                else Promise.resolve().then(callback);
            };
        }

        function drain() {
            scheduled = false;
            if (disposed) {
                pending.length = 0;
                return;
            }
            var batch = pending;
            pending = [];
            batch.forEach(function (record) {
                observers.slice().forEach(function (entry) {
                    if (!entry.active || entry.unit !== record.unit) return;
                    try { entry.callback(record.byte, record.unit); }
                    catch (e) { /* isolate observers */ }
                });
            });
            if (pending.length && !scheduled && !disposed) {
                scheduled = true;
                schedule(drain);
            }
        }

        return {
            subscribe: function (callback, unit) {
                if (typeof callback !== "function") {
                    throw new TypeError("output observer must be a function");
                }
                var entry = {
                    id: nextId++,
                    callback: callback,
                    unit: unit === undefined ? 0 : unit,
                    active: true
                };
                observers.push(entry);
                var released = false;
                return function () {
                    if (released) return;
                    released = true;
                    entry.active = false;
                    var index = observers.indexOf(entry);
                    if (index !== -1) observers.splice(index, 1);
                };
            },
            publish: function (unit, byte) {
                if (disposed) return;
                pending.push({ unit: unit, byte: byte & 0x7F });
                if (scheduled) return;
                scheduled = true;
                schedule(drain);
            },
            dispose: function () {
                if (disposed) return;
                disposed = true;
                pending.length = 0;
                observers.forEach(function (entry) { entry.active = false; });
                observers.length = 0;
            }
        };
    }

    var outputObservers = createOutputObserverRegistry();

    // Input queue-drained notifications form a separate observer lane. They
    // identify the DL11 unit whose typeAhead queue emptied after the final
    // byte entered RBUF; they do not imply guest consumption.
    function createInputQueueDrainedObserverRegistry(schedule) {
        var observers = [];
        var pending = [];
        var scheduled = false;

        if (typeof schedule !== "function") {
            schedule = function (callback) {
                if (typeof queueMicrotask === "function") queueMicrotask(callback);
                else Promise.resolve().then(callback);
            };
        }

        function drain() {
            scheduled = false;
            var batch = pending;
            pending = [];
            batch.forEach(function (record) {
                observers.slice().forEach(function (entry) {
                    if (!entry.active || entry.unit !== record.unit) return;
                    try { entry.callback(record.unit); }
                    catch (e) { /* isolate observers */ }
                });
            });
            if (pending.length && !scheduled) {
                scheduled = true;
                schedule(drain);
            }
        }

        return {
            subscribe: function (callback, unit) {
                if (typeof callback !== "function") {
                    throw new TypeError("input queue-drained observer must be a function");
                }
                var entry = {
                    callback: callback,
                    unit: unit === undefined ? 0 : unit,
                    active: true
                };
                observers.push(entry);
                var released = false;
                return function () {
                    if (released) return;
                    released = true;
                    entry.active = false;
                    var index = observers.indexOf(entry);
                    if (index !== -1) observers.splice(index, 1);
                };
            },
            publish: function (unit) {
                pending.push({ unit: unit });
                if (scheduled) return;
                scheduled = true;
                schedule(drain);
            }
        };
    }

    var inputQueueDrainedObservers = createInputQueueDrainedObserverRegistry();

    // ------------------------------------------------------------------
    // Console DL11 (tty0) + user terminals (tty1/tty2)
    // ------------------------------------------------------------------
    function consoleOutput(unit, cfg, ch) {
        if (unit === 0) {
            // Every video console (DECscope VT52, 15IE-00-013, VT100) takes
            // the byte through its own writer; a teletype prints it on the
            // Model 33 paper instead. Keep rendering synchronous for legacy
            // presentation behavior, but isolate it from other consumers.
            try {
                if (cfg && (cfg.consoleType === 'vt52' ||
                            cfg.consoleType === 'ie15' ||
                            cfg.consoleType === 'vt100')) {
                    vt52Write(0, ch);
                } else if (typeof g60ConsoleWrite !== 'undefined') {
                    g60ConsoleWrite(ch);
                }
            } catch (e) { /* isolate renderer */ }

            // Public legacy hook keeps its historical same-stack timing and
            // replacement semantics. It is intentionally not the observer API.
            if (outputHook) {
                try { outputHook(ch); } catch (e) { /* fire-and-forget */ }
            }

            // Adapter-owned observers are queued and cannot block DL11 output.
            outputObservers.publish(0, ch);

            if (typeof NavActivity !== 'undefined') {
                try { NavActivity.pulseConsole(cfg && cfg.consoleType); }
                catch (e) { /* isolate activity indication */ }
            }
        } else {
            try { vt52Write(unit, ch); } catch (e) { /* isolate renderer */ }
            outputObservers.publish(unit, ch);
            if (typeof NavActivity !== 'undefined') {
                try { NavActivity.pulseTerminal(unit); }
                catch (e) { /* isolate activity indication */ }
            }
        }
    }

    var cfg = (typeof Config !== 'undefined') ? Config.get() : null;
    var userTerminals = cfg && cfg.userTerminals ? cfg.userTerminals : 0;

    // Internal console-output hook slot — same contract as the original adapter:
    // set through __yapdpBridge.setOutputHook (in-page features) or the
    // legacy window.__consoleOutputHook shim (?bridge=1 mode).
    var outputHook = null;

    function makeConsole(unit, vector, address) {
        var dev = new core.ConsoleDL11(machine, unit === 0 ? "console" : "tty" + unit, {
            unit: unit,
            vector: vector,
            // Per-channel DL11 line rate: cfg.serialBaud is
            // [console, tty1, tty2] and the unit index is the slot.
            baud: cfg && cfg.serialBaud ? cfg.serialBaud[unit] : undefined,
            regions: [{ address: address, count: 4 }],
            onOutput: function (ch) { consoleOutput(unit, cfg, ch); },
            onDrained: function () {
                if (unit === 0 && window.onConsoleInputDrained) {
                    try { window.onConsoleInputDrained(); } catch (e) { /* ignore */ }
                }
            },
            onQueueDrained: function (drainedUnit) {
                inputQueueDrainedObservers.publish(drainedUnit);
            },
            onFlush: function () {
                if (typeof flushG60Console === 'function') flushG60Console();
            },
        });
        machine.addDevice(dev);
        dev.install();
        return dev;
    }

    var consoleDev = makeConsole(0, 0o60, 0o17777560);

    // Internal bridge — always exposed, same contract as the original adapter
    // (__yapdpBridge.dlReceiveQueue / dlConsoleBreak / setOutputHook).
    // The legacy window.dlReceiveQueue / dlConsoleBreak /
    // __consoleOutputHook surface is ?bridge=1-gated (external tooling).
    var bridgeEnabled = /[?&]bridge=1/.test(location.search);
    function bridgeReceive(unit, bytes, owner) {
        var dev = unit === 0 ? consoleDev : machine.findDevice("tty" + unit);
        if (dev) dev.receive(bytes, owner);
    }
    // Installed DL11 units in console/tty1/tty2 order; a missing terminal is
    // skipped so the index still names the unit (TT2 cannot exist without TT1).
    function serialUnits() {
        var out = [consoleDev, machine.findDevice("tty1"), machine.findDevice("tty2")];
        return out.filter(function (d) { return !!d; });
    }
    window.__yapdpBridge = {
        dlReceiveQueue: bridgeReceive,
        // Cancel only the pending bytes belonging to one host producer. Bytes
        // already accepted into RBUF and unrelated input sources are untouched.
        cancelInput: function (unit, owner) {
            if (!Number.isInteger(unit) || unit < 0 || unit > 2) {
                throw new RangeError("serial unit must be 0, 1 or 2");
            }
            var dev = unit === 0 ? consoleDev : machine.findDevice("tty" + unit);
            if (!dev) throw new RangeError("serial unit is not configured");
            return dev.cancelReceive(owner);
        },
        dlConsoleBreak: function () { consoleDev.breakSignal(); },
        setOutputHook: function (fn) {
            var prev = outputHook;
            outputHook = fn;
            return prev; // chain: caller can re-install the old hook
        },
        // Adapter-owned observers have independent lifetime and queued delivery.
        // This does not change the legacy setOutputHook single-slot contract.
        subscribeOutput: function (fn, unit) {
            return outputObservers.subscribe(fn, unit);
        },
        // Independent input backpressure signal; PaperTape AUTO retains the
        // legacy unit-0 onConsoleInputDrained callback above.
        subscribeInputQueueDrained: function (fn, unit) {
            unit = unit === undefined ? 0 : unit;
            if (!Number.isInteger(unit) || unit < 0 || unit > 2) {
                throw new RangeError("serial unit must be 0, 1 or 2");
            }
            var dev = unit === 0 ? consoleDev : machine.findDevice("tty" + unit);
            if (!dev) throw new RangeError("serial unit is not configured");
            return inputQueueDrainedObservers.subscribe(fn, unit);
        },
        // Per-channel line speed bridge (contract of dlReceiveQueue).
        setSerialBauds: function (list) {
            if (!Array.isArray(list)) return false;
            var units = serialUnits();
            var ok = true;
            for (var i = 0; i < units.length; i++) {
                if (list[i] === undefined) continue;
                ok = units[i].setBaud(list[i]) && ok;
            }
            return ok;
        },
        getSerialBauds: function () {
            return serialUnits().map(function (d) { return d.getBaud(); });
        },
        setUnitBaud: function (unit, baud) {
            var dev = unit === 0 ? consoleDev : machine.findDevice("tty" + unit);
            return dev ? dev.setBaud(baud) : false;
        },
    };
    // Convenience for tooling that drives one rate everywhere.
    window.__yapdpBridge.setSerialBaud = function (baud) {
        return window.__yapdpBridge.setSerialBauds([baud, baud, baud]);
    };
    if (bridgeEnabled) {
        window.dlReceiveQueue = bridgeReceive;
        window.dlConsoleBreak = function () { consoleDev.breakSignal(); };
        Object.defineProperty(window, "__consoleOutputHook", {
            get: function () { return outputHook; },
            set: function (fn) { outputHook = fn; },
            configurable: true,
        });
        if (userTerminals >= 1) {
            window["dlReceiveQueue1"] = function (unit, bytes) { machine.findDevice("tty1").receive(bytes); };
        }
        if (userTerminals >= 2) {
            window["dlReceiveQueue2"] = function (unit, bytes) { machine.findDevice("tty2").receive(bytes); };
        }
    }
    if (userTerminals >= 1) {
        var tty1 = makeConsole(1, 0o310, 0o17776500);
    }
    if (userTerminals >= 2) {
        var tty2 = makeConsole(2, 0o320, 0o17776510);
    }

    // ------------------------------------------------------------------
    // KW11 line clock + core CPU registers
    // ------------------------------------------------------------------
    var kw = new core.Kw11(machine, "kw11", {
        regions: [{ address: 0o17777546, count: 4 }],
    });
    machine.addDevice(kw);
    kw.install();

    var cpuRegs = new core.CpuRegs(machine, "cpu-regs", {
        cpuType: 70,
        regions: [
            { address: 0o17777770, count: 4 },
            { address: 0o17777760, count: 4 },
        ],
    });
    machine.addDevice(cpuRegs);
    cpuRegs.install();

    // MMU registers (PDR/PAR kernel/super/user + 11/70 Unibus map) — the
    // The MMU register file; required by MMU-using guests (V5/BSD).
    var mmuRegs = new core.MmuRegs(machine, "mmu-regs", { cpuType: 70 });
    machine.addDevice(mmuRegs);
    mmuRegs.install();

    // ------------------------------------------------------------------
    // RK11 disks — bytes from DataLoader (in-memory images)
    // ------------------------------------------------------------------
    var rk = new core.Rk11(machine, "rk0", {
        regions: [{ address: 0o17777400, count: 8 }],
    });
    machine.addDevice(rk);
    rk.install();

    // --- RP11 (RP04/RP06) — BSD 2.11, RSTS/E, RSX-11M on rp0-rp4 ---
    var rp = new core.Rp11(machine, "rp1", {
        regions: [{ address: 0o17776700, count: 20 }],
    });
    machine.addDevice(rp);
    rp.install();

    // --- RL11 (RL01/RL02) — BSD 2.9, RSX-11M, RSTS/E, XXDP on rl0-rl3 ---
    var rl = new core.Rl11(machine, "rl0", {
        regions: [{ address: 0o17774400, count: 4 }],
    });
    machine.addDevice(rl);
    rl.install();

    // --- TM11 (TU10) — RSTS/E rollin tapes on tm0-tm2 ---
    var tm = new core.Tm11(machine, "tm0", {
        regions: [{ address: 0o17772520, count: 6 }],
    });
    machine.addDevice(tm);
    tm.install();

    // --- UDA50 (MSCP, RA81) — BSD 2.11/RSTS "ra" drives on ra0-ra2 ---
    var uda = new core.Uda50(machine, "ra0", {
        regions: [{ address: 0o17772150, count: 2 }],
    });
    machine.addDevice(uda);
    uda.install();

    // loadBaseBytes(url) — the pristine image bytes: DataLoader when mounted,
    // otherwise the network (media/<url>.zst, then the raw file). On success
    // the bytes are mounted into DataLoader, so the disk provider and the
    // exporter share ONE fetch path. Resolves undefined when unavailable.
    async function loadBaseBytes(url, versionInfo) {
        if (typeof DataLoader === "undefined") return undefined;
        // Snapshot restore may require an immutable registry version. It must
        // bypass a same-named drag/drop or cached image and verify the payload
        // before making it visible to the machine.
        if (versionInfo && versionInfo.version != null) {
            if (typeof VersionedMedia === "undefined" ||
                typeof VersionedMedia.load !== "function") {
                throw new Error("Versioned media support is unavailable");
            }
            return VersionedMedia.load(url, versionInfo.version, versionInfo.sha256);
        }
        var local = DataLoader.get(url);
        if (local !== undefined) return local;
        // Desktop bundle: images are mounted asynchronously by
        // tauri-bundled.js. Do NOT fall through to a network fetch (the desktop
        // build ships media/ as Tauri resources, not as static files, so
        // 'media/<url>' would 404). Wait for the bundle, then re-check.
        if (window.__yapdpBundledReady && typeof window.__yapdpBundledReady.then === "function") {
            try { await window.__yapdpBundledReady; } catch (e) { /* keep going */ }
            var afterBundle = DataLoader.get(url);
            if (afterBundle !== undefined) return afterBundle;
        }
        if (typeof fetch !== "function" || typeof fzstd === "undefined") return undefined;
        var progress = (typeof window !== "undefined" && window.__yapdpMediaProgress &&
                        typeof window.__yapdpMediaProgress.fetchBytes === "function")
            ? window.__yapdpMediaProgress.fetchBytes
            : function (u) {
                return fetch(u).then(function (r) {
                    return r.arrayBuffer().then(function (b) {
                        return { bytes: new Uint8Array(b), response: r };                    });
                });
            };
        var isPaperTape = /\.ptap$/i.test(url);
        if (isPaperTape) {
            // Paper tapes: try the raw file first, then .zst as fallback.
            // Some paper tapes ship compressed (.ptap.zst) and some are raw
            // (.ptap), so the order that avoids a spurious 404 is raw first.
            try {
                var rawGot = await progress("media/" + url);
                if (rawGot.response.ok) {
                    await mountWithIdentity(url, rawGot.bytes, "network");
                    return rawGot.bytes;
                }
            } catch (e) { /* fall through to .zst */ }
            try {
                var got = await progress("media/" + url + ".zst");
                if (got.response.ok) {
                    var raw = fzstd.decompress(got.bytes);
                    await mountWithIdentity(url, raw, "network");
                    return raw;
                }
            } catch (e) { /* .zst also missing */ }
            return undefined;
        }
        // Fresh boot: prefer the newest registered version of this logical
        // image (rk0.dsk -> media/rk0-v2.dsk.zst). Only the manifest lookup is
        // guarded — once a registered version is found, a load failure (404 or
        // SHA mismatch) must stay loud, otherwise a fresh start would silently
        // fall back to the unversioned v1 payload.
        var registered = null;
        if (typeof VersionedMedia !== "undefined" &&
            typeof VersionedMedia.resolve === "function") {
            try {
                registered = await VersionedMedia.resolve(url);
            } catch (e) {
                registered = null; // registry unavailable -> legacy path below
            }
        }
        if (registered && registered.version != null &&
            typeof VersionedMedia !== "undefined" &&
            typeof VersionedMedia.load === "function") {
            return await VersionedMedia.load(url, registered.version, registered.sha256);
        }
        // Disk/tape images: always ship as .zst, so try compressed first.
        try {
            var got = await progress("media/" + url + ".zst");
            if (got.response.ok) {
                var raw = fzstd.decompress(got.bytes);
                await mountWithIdentity(url, raw, "network");
                return raw;
            }
        } catch (e) {
            // Network error on .zst — fall through to the raw file probe.
        }
        try {
            var rawGot = await progress("media/" + url);
            if (!rawGot.response.ok) return undefined;
            await mountWithIdentity(url, rawGot.bytes, "network");
            return rawGot.bytes;
        } catch (e) {
            return undefined;
        }
    }

    // mountWithIdentity(url, raw, source) — mount image bytes and record their
    // canonical identity in one step. The digest is computed with the platform
    // hasher when the host has one (ImageFingerprint.asyncOfBytes): a JS SHA-256
    // over a 166 MiB RP image blocks the page for seconds, and this path runs
    // before the machine can resume. Hosts without WebCrypto keep the old
    // synchronous DataLoader.mount() route.
    async function mountWithIdentity(url, raw, source) {
        var fp = null;
        if (typeof ImageFingerprint !== "undefined" && ImageFingerprint &&
            typeof ImageFingerprint.asyncOfBytes === "function") {
            try { fp = await ImageFingerprint.asyncOfBytes(raw); } catch (e) { fp = null; }
        }
        if (fp != null) DataLoader.mount(url, raw, source, fp);
        else DataLoader.mount(url, raw, source);
        // Only disk images can affect disk spindle state. Paper tapes (.ptap)
        // use the same byte loader, but are independent of every disk drive;
        // reconciling all motors after a tape fetch can spuriously stop a
        // running disk during a paper-tape boot.
        if (/\.dsk$/i.test(url) &&
            typeof syncAllDriveMotors === "function") {
            syncAllDriveMotors();
        }
    }

    // Reported image load failures, one modal per url and session: a guest
    // that keeps reading an absent medium would otherwise stack a dialog on
    // every cache miss. Cleared when the image finally loads.
    var reportedImageLoads = Object.create(null);

    function reportMissingImage(url) {
        if (reportedImageLoads[url]) return;
        reportedImageLoads[url] = true;
        // The boot ROM does not check the controller error bits: a failed
        // read leaves it jumping to address 0, so the operator sees only a
        // halted CPU. The dialog is the only honest signal left (imgerror.js).
        if (typeof window !== "undefined" &&
            typeof window.reportImageLoadError === "function") {
            window.reportImageLoadError(url, "network");
        }
    }

    function dataLoaderProvider(url) {
        // LAZY provider: DataLoader is filled by dragdrop.js / quickboot
        // / tauri-bundled.js at various times, so every readBlock re-reads
        // the current mounted bytes instead of closing over a snapshot.
        // If the image is not mounted yet, fall back to the network path
        // (media/<url>.zst) exactly like fetchBlock() did.
        //
        // Write-back: DiskStore (src/diskstore.js) is the shared
        // persistent overlay — the same IndexedDB layer the browser stack uses.
        // Guest writes land in the provider's control-block cache and are
        // reported via markDirty(); flush() (periodic + pagehide) persists
        // them to IDB, and readBlock() consults DiskStore BEFORE the
        // base-image path so a saved block always wins. Snapshot
        // capture/restore (snapshots.js) works through the same overlay.
        // `fetched` means "the network attempt FAILED" in this session, not
        // "an attempt was made": a successful load mounts the bytes into
        // DataLoader, and Unmount can take them away again — the next read
        // must be allowed to re-stream the image. Latching on success served
        // an all-zero block for the rest of the session, the boot ROM jumped
        // to address 0 and the machine halted ("HALT at 2 PSW: 4").
        var fetched = false;
        // One network attempt at a time: parallel cache misses share it.
        var inflight = null;
        // controlBlock mirrors the contract DiskStore expects:
        // { url, cache: [Uint16Array words] }.
        var controlBlock = { url: url, cache: [] };

        function packWords(bytes) {
            var u16 = new Uint16Array(bytes.length >>> 1);
            for (var i = 0; i < u16.length; i++) {
                u16[i] = bytes[i * 2] | (bytes[i * 2 + 1] << 8);
            }
            return u16;
        }

        function unpackBytes(u16) {
            var bytes = new Uint8Array(u16.length * 2);
            for (var i = 0; i < u16.length; i++) {
                bytes[i * 2] = u16[i] & 0xFF;
                bytes[i * 2 + 1] = (u16[i] >>> 8) & 0xFF;
            }
            return bytes;
        }

        async function baseBytes() {
            var local = (typeof DataLoader !== "undefined") ? DataLoader.get(url) : undefined;
            if (local !== undefined) return local;
            // One network attempt at a time: an unreachable image must not
            // make every cache miss re-fetch. loadBaseBytes() is shared with
            // the exporter (window.exportDiskImage).
            if (inflight) return inflight;
            if (fetched) return undefined;
            inflight = loadBaseBytes(url).then(function (bytes) {
                inflight = null;
                // Reached the image: release the latch, so dropping it from
                // DataLoader (Unmount) is undone by the next read instead of
                // serving zeros forever. Only a FAILED load stays latched.
                fetched = bytes === undefined;
                if (fetched) reportMissingImage(url);
                else {
                    delete reportedImageLoads[url];
                }
                return bytes;
            }, function (err) {
                inflight = null;
                fetched = true;
                throw err;
            });
            return inflight;
        }

        return {
            readBlock: async function (n) {
                // 1. Session write-back cache (written this run, not yet
                //    necessarily flushed to IDB).
                if (controlBlock.cache[n] !== undefined) {
                    return unpackBytes(controlBlock.cache[n]);
                }
                // 2. Persistent overlay: saved blocks win over the base.
                if (typeof DiskStore !== 'undefined' && DiskStore.getBlock) {
                    var saved = await DiskStore.getBlock(url, n);
                    if (saved !== undefined) return saved;
                }
                // 3. Base image (DataLoader or network).
                var local = await baseBytes();
                if (local === undefined) return new Uint8Array(0);
                var start = n * 131072;
                if (start >= local.length) return new Uint8Array(0);
                return local.subarray(start, Math.min(start + 131072, local.length));
            },
            writeBlock: async function (n, bytes) {
                controlBlock.cache[n] = packWords(bytes);
                if (typeof DiskStore !== 'undefined' && DiskStore.markDirty) {
                    DiskStore.markDirty(controlBlock, n);                }
            },
            // Numeric size exposed as a getter: DiskService.tapeLength()
            // reads provider.length as a number for the paper-tape EOT check.
            get length() {
                if (typeof DataLoader === 'undefined') return undefined;
                var local = DataLoader.get(url);
                return local ? local.length : undefined;
            },
        };
    }

    // ensureProvider(url) — attach the lazy DataLoader provider only when
    // the DiskService has no record yet. Ordinary Eject/Unmount only removes
    // DataLoader residency; the provider is lazy and survives that operation.
    // Replacing an existing record here would silently discard its dirty cache.
    function ensureProvider(url) {
        if (!url || machine.disk.hasDrive(url)) return;
        machine.mountDrive(url, dataLoaderProvider(url));
    }
    window.__yapdpMountProvider = ensureProvider;

    // Prepare an intentional same-URL content replacement. Unlike ordinary
    // remount, replacement must persist the old dirty cache before its overlay
    // is cleared. Keep guest execution paused until Storage has committed the
    // new base bytes and installed the replacement provider.
    window.__yapdpPrepareDiskImageReplacement = async function (url) {
        if (!url || !machine.disk || !machine.disk.hasDrive(url)) return null;
        if (typeof EmulationControl === "undefined" ||
            !EmulationControl || typeof EmulationControl.acquirePause !== "function") {
            throw new Error("Cannot safely replace disk image without an emulation pause lease");
        }
        var release = EmulationControl.acquirePause();
        try {
            await iopage.quiesceDiskIO();
            await machine.disk.flushDrive(url);
            await machine.disk.waitForIdle();
            return release;
        } catch (error) {
            release();
            throw error;
        }
    };

    // Called only after Storage has retired the old overlay and persisted the
    // replacement bytes. The caller still owns the pause lease at this point.
    window.__yapdpReplaceMountProvider = function (url) {
        if (!url) return;
        machine.mountDrive(url, dataLoaderProvider(url));
    };

    // forgetDriveMounts(drive) — drop the cached control blocks of the
    // controller serving this drive, so the next I/O re-resolves the image url
    // from MountMap. A control block caches the url resolved when it was
    // created and never refreshes it, so a MountMap change made AFTER the
    // drive was used (a Drive Assignment, a quick-boot scenario of its own)
    // would otherwise keep serving the previous medium. restore(null) is
    // exactly "forget the mounts, keep the device state" in every disk
    // controller (see the L2 persistence section of each device module).
    function driveImageUrl(drive) {
        var key = String(drive || "").toLowerCase();
        var family = key.slice(0, 2);
        var unit = key.slice(2);
        return (typeof MountMap !== "undefined" && MountMap &&
            typeof MountMap.urlFor === "function")
            ? MountMap.urlFor(family, unit, ".dsk")
            : key + ".dsk";
    }

    function syncDriveMotor(drive) {
        var key = String(drive || "").toLowerCase();
        if (!/^(rk|rp|rl|ra)[0-7]$/.test(key) || !driveMechanics) return false;
        var url = driveImageUrl(key);
        var bytes = (typeof DataLoader !== "undefined" &&
            typeof DataLoader.get === "function") ? DataLoader.get(url) : undefined;
        var hasBytes = bytes !== undefined;
        var explicitlyMounted = typeof MountMap !== "undefined" && MountMap &&
            typeof MountMap.has === "function" && MountMap.has(key);
        var previous = diskAudioMediaByDrive[key];
        var state = driveMechanics.getState(key);
        // The byte cache may refresh the same URL with a new Uint8Array
        // while the physical medium remains assigned. Object identity is not
        // media identity: only an explicit binding change (which calls
        // forgetDriveMounts) or a different URL retires the current medium.
        var mediaChanged = previous && previous.url !== url;

        if (mediaChanged) {
            // onDiskActivity may have recorded a pending access to this new URL
            // before its lazy fetch completed. Preserve that latch; otherwise
            // retire the old medium before accepting the replacement.
            var pendingCurrentAccess = state.mediaId === url &&
                state.accessed && !state.mediaPresent;
            if (!pendingCurrentAccess) {
                applyDriveMechanicsTransition(driveMechanics.unmount(key));
            }
        }

        if (hasBytes) {
            delete diskAudioManifestRequests[key];
            diskAudioMediaByDrive[key] = { url: url, bytes: bytes };
            var mountedState = driveMechanics.mount(key, url);
            applyDriveMechanicsTransition(mountedState, true);
            return mountedState.motorRunning;
        }

        // DataLoader is a byte cache, not the physical media-presence model.
        // Keep a confirmed medium across temporary cache misses (DiskStore may
        // satisfy the current read without resident base bytes).
        if (previous && previous.url === url && !mediaChanged) {
            state = driveMechanics.getState(key);
            applyDriveMechanicsTransition(state, true);
            return state.motorRunning;
        }

        // Shipped images are lazy-loaded. A manifest can confirm presence
        // before the first fetch, but assignment alone must not start a motor.
        // The callback rechecks both the binding and the current media state.
        if (explicitlyMounted && typeof QuickBoot !== "undefined" &&
            QuickBoot && typeof QuickBoot.manifest === "function") {
            if (!diskAudioManifestRequests[key]) {
                var requestToken = {};
                diskAudioManifestRequests[key] = requestToken;
                Promise.resolve(QuickBoot.manifest()).then(function (manifest) {
                    if (diskAudioManifestRequests[key] !== requestToken) return;
                    delete diskAudioManifestRequests[key];
                    var stillAssigned = typeof MountMap !== "undefined" && MountMap &&
                        typeof MountMap.has === "function" && MountMap.has(key) &&
                        driveImageUrl(key) === url;
                    if (!stillAssigned) return;

                    var bytesNow = (typeof DataLoader !== "undefined" &&
                        typeof DataLoader.get === "function")
                        ? DataLoader.get(url) : undefined;
                    var known = diskAudioMediaByDrive[key];
                    var found = Array.isArray(manifest) && manifest.indexOf(url) !== -1;
                    if (found || bytesNow !== undefined ||
                        (known && known.url === url)) {
                        diskAudioMediaByDrive[key] = { url: url, bytes: bytesNow };
                        applyDriveMechanicsTransition(driveMechanics.mount(key, url), true);
                    } else if (Array.isArray(manifest)) {
                        diskAudioMediaByDrive[key] = null;
                        applyDriveMechanicsTransition(driveMechanics.unmount(key));
                    }
                    // An unavailable manifest is not proof that the medium is
                    // absent; the first successful lazy fetch will confirm it.
                }, function () {
                    if (diskAudioManifestRequests[key] !== requestToken) return;
                    delete diskAudioManifestRequests[key];
                });
            }
            return false;
        }

        delete diskAudioManifestRequests[key];
        state = driveMechanics.getState(key);
        // A first guest read can precede the lazy image fetch. Keep its access
        // pending until mountWithIdentity() confirms the fetched medium.
        if (state.mediaId === url && state.accessed && !state.mediaPresent) return false;
        diskAudioMediaByDrive[key] = null;
        applyDriveMechanicsTransition(driveMechanics.unmount(key));
        return false;
    }

    function syncAllDriveMotors() {
        ["rk0", "rk1", "rk2", "rk3", "rk4", "rk5", "rk6", "rk7",
         "rp0", "rp1", "rp2", "rp3", "rp4",
         "rl0", "rl1", "rl2", "rl3",
         "ra0", "ra1", "ra2", "ra3"].forEach(syncDriveMotor);
    }
    window.__yapdpSyncDriveMotors = syncAllDriveMotors;

    function resetDriveMechanics() {
        if (!driveMechanics) return false;
        var reset = driveMechanics.resetConfiguration();
        Object.keys(diskAudioPositions).forEach(function (key) {
            delete diskAudioPositions[key];
        });
        Object.keys(diskAudioManifestRequests).forEach(function (key) {
            delete diskAudioManifestRequests[key];
        });
        reset.changes.forEach(function (transition) {
            applyDriveMechanicsTransition(transition);
        });
        return reset.generation;
    }
    window.__yapdpResetDriveMechanics = resetDriveMechanics;

    function forgetDriveMounts(drive) {
        var key = String(drive || "").toLowerCase();
        if (!/^(rk|rp|rl|tm|ra)[0-7]?$/.test(key)) return;
        // A newly assigned/ejected medium must not inherit the previous
        // medium's seek origin or motor-presence identity, even when it occupies
        // the same physical drive. Clearing this before sync is what makes an
        // explicit Unmount authoritative despite the default drive URL fallback.
        delete diskAudioPositions[key];
        if (driveMechanics) {
            applyDriveMechanicsTransition(driveMechanics.unmount(key));
        }
        // Invalidate any manifest lookup started for the previous binding.
        // Object tokens prevent its eventual response from affecting a newer
        // assignment to the same drive (including the same URL).
        delete diskAudioManifestRequests[key];
        diskAudioMediaByDrive[key] = null;
        var family = key.slice(0, 2);
        Object.keys(machine.devices).forEach(function (id) {
            var dev = machine.devices[id];
            if (!dev || String(dev.id || "").toLowerCase().slice(0, 2) !== family) return;
            if (typeof dev.restore === "function") dev.restore(null);
        });
        // MountMap has already been updated by the caller. Confirm the new
        // medium when its bytes are present, but keep the motor stopped until
        // the guest makes its first real read or write.
        syncDriveMotor(key);
    }
    window.__yapdpForgetDriveMounts = forgetDriveMounts;

    // Mount every well-known drive up front; the lazy provider resolves the
    // bytes from DataLoader whenever the guest actually reads them. Any url
    // referenced by a MountMap override is mounted too, so a remapped drive
    // (e.g. rl0 -> mybsd.dsk) reads its image instead of implicit zeros.
    function mountDrives() {
        for (var d = 0; d < 8; d++) {
            ensureProvider("rk" + d + ".dsk");
        }
        for (var p = 0; p < 5; p++) {
            ensureProvider("rp" + p + ".dsk");
        }
        for (var l = 0; l < 4; l++) {            ensureProvider("rl" + l + ".dsk");
        }
        for (var a = 0; a < 4; a++) {
            ensureProvider("ra" + a + ".dsk");
        }
        for (var t = 0; t < 3; t++) {
            ensureProvider("tm" + t + ".tap");
        }
        if (typeof MountMap !== "undefined" && MountMap &&
            typeof MountMap.list === "function") {
            var overrides = MountMap.list();
            Object.keys(overrides).forEach(function (key) {
                ensureProvider(overrides[key]);
            });
        }
    }
    mountDrives();

    // Persist guest writes (refactor): DiskService keeps written blocks in its
    // per-drive cache and marks them dirty, but nothing pushed them to the
    // provider on its own — so DiskStore/IndexedDB never saw a guest write in
    // the core stack (the old diskIO path called DiskStore.markDirty
    // directly). Drain the dirty drives into the provider (dataLoaderProvider
    // -> DiskStore) on a short timer and on page hide, the "flush on a cadence
    // + pagehide" contract the old path already used. Cheap: flushDrive()
    // returns immediately for a drive with no dirty blocks.
    function flushDirtyDrives() {
        var drives = machine.disk.drives || {};
        Object.keys(drives).forEach(function (url) {
            var d = drives[url];
            if (d && d.dirty && d.dirty.size > 0) {
                try { machine.disk.flushDrive(url); } catch (e) { /* keep going */ }
            }
        });
    }
    setInterval(flushDirtyDrives, 1000);
    if (typeof window !== "undefined" && window.addEventListener) {
        window.addEventListener("pagehide", flushDirtyDrives);
    }

    // flushAndResetDisks() — the Reboot sequence for disk state.
    //
    // A controller reset clears the device registers but used to keep serving
    // blocks cached by the PREVIOUS boot, so a kernel that reads and validates
    // many blocks (2.11 BSD, Unix V5) stalled silently after a Reboot while
    // RT-11 — one block and go — never noticed. Two steps, in this order:
    //
    //   1. flushDirtyDrives() — push the guest's writes into the provider
    //      (DiskStore/IndexedDB) BEFORE anything is dropped. Skipping this, or
    //      flushing afterwards, loses writes the real hardware would have kept.
    //   2. resetAllDrives() — drop the caches so the next read comes from the
    //      image again.
    //
    // Returns a promise so the Reboot path can await it; the periodic timer
    // keeps using the bare flushDirtyDrives() above.
    function flushAndResetDisks() {
        var drives = machine.disk.drives || {};
        var pending = [];
        Object.keys(drives).forEach(function (url) {
            var d = drives[url];
            if (d && d.dirty && d.dirty.size > 0) {
                try { pending.push(machine.disk.flushDrive(url)); } catch (e) { /* keep going */ }
            }
        });
        return Promise.all(pending).then(function () {
            machine.disk.resetAllDrives();
        }, function () {
            // A failed write must still not leave the stale cache in place:
            // the next boot has to read the image, not yesterday's blocks.
            machine.disk.resetAllDrives();
        });
    }
    window.__yapdpFlushAndResetDisks = flushAndResetDisks;

    // exportDiskImage(url) -> Promise<Uint8Array|null> — assemble the CURRENT
    // image for download: the pristine base bytes (DataLoader) overlaid with
    // the guest's writes — the session cache (freshest) first, then the blocks
    // persisted in DiskStore (from an earlier session). Returns null when the
    // image is not mounted. There was no exporter before, so the
    // Storage "Export image" control was dead; this is its implementation.
    async function diskImageBytes(url) {
        // The base may be missing when the image is not mounted (an exportable
        // image with saved changes but no live mount): fetch it the same way
        // the disk provider would. Export is cancelled (null) when unavailable.
        var base = await loadBaseBytes(url);
        if (!base) return null;
        var BLOCK = 131072; // IO_BLOCKSIZE
        var out = base.slice();

        // 1. Session overlay — blocks in DiskService's per-drive cache.
        var drive = machine.disk.drives[url];
        var cache = drive ? drive.cache : null;
        if (cache) {
            for (var b = 0; b < cache.length; b++) {
                var block = cache[b];
                if (!block) continue;
                var off = b * BLOCK;
                if (off >= out.length) continue;
                for (var w = 0; w < block.length; w++) {
                    var o = off + w * 2;
                    if (o + 1 >= out.length) break;
                    out[o] = block[w] & 0xFF;
                    out[o + 1] = (block[w] >>> 8) & 0xFF;
                }
            }
        }

        // 2. Persisted overlay — write-back blocks saved by DiskStore.
        if (typeof DiskStore !== "undefined" && typeof DiskStore.blocksFor === "function") {
            var saved = DiskStore.blocksFor(url);
            for (var i = 0; i < saved.length; i++) {
                var bytes = await DiskStore.getBlock(url, saved[i]);
                if (!bytes) continue;
                var off2 = saved[i] * BLOCK;
                if (off2 >= out.length) continue;
                out.set(bytes.subarray(0, Math.min(bytes.length, out.length - off2)), off2);
            }
        }
        return out;
    }
    window.exportDiskImage = diskImageBytes;

    // loadImage(url) -> Promise<boolean> — fetch an image ON DEMAND and mount
    // it, without waiting for the guest to read a block.
    //
    // Why this exists: images are fetched LAZILY, on the first block read. A
    // restored state usually wakes up in WAIT with the disk still on the
    // network, and the read that would pull it comes from the GUEST — which is
    // waiting for an operator keystroke. With the input gate closed while we
    // wait, the operator cannot type, so the guest cannot read, so the image is
    // never requested: a deadlock (found 2026-10-02, the first "preparing"
    // toast waited forever). Asking for the image OURSELVES breaks the circle:
    // the fetch starts, the toast tracks it, and the gate opens when it lands.
    async function loadImage(url, versionInfo) {
        if (!url) return false;
        if (!versionInfo && typeof DataLoader !== "undefined" &&
            typeof DataLoader.has === "function" && DataLoader.has(url)) {
            return true;   // already here: nothing to wait for
        }
        // A pinned version is asked for TWICE during a shared-state restore:
        // once by the compatibility preflight in SnapshotStore.restoreApply(),
        // once more by the toast that keeps input gated while the disk lands.
        // When the mounted payload already carries that identity (recorded at
        // mount time, see DiskStore.registerImage) there is nothing left to
        // fetch or verify — answering here is what keeps the second ask free.
        if (versionInfo && versionInfo.sha256 &&
            typeof DataLoader !== "undefined" && typeof DataLoader.has === "function" &&
            DataLoader.has(url) && typeof DiskStore !== "undefined" &&
            typeof DiskStore.fingerprintOf === "function") {
            var known = DiskStore.fingerprintOf(url);
            if (known != null &&
                String(known).toLowerCase() === String(versionInfo.sha256).toLowerCase()) {
                return true;
            }
        }
        try {
            var bytes = await loadBaseBytes(url, versionInfo);
            return !!bytes;
        } catch (e) {
            // A pinned version is part of the snapshot contract: do not turn
            // a missing image or hash mismatch into a permissive cache hit.
            if (versionInfo) throw e;
            return false;
        }
    }
    window.__yapdpLoadImage = loadImage;

    // ------------------------------------------------------------------
    // PTR11/PTP11 paper tape — bytes from DataLoader; punch hooks
    // ------------------------------------------------------------------
    var ptr = new core.PtrPtp(machine, "ptr", {
        regions: [{ address: 0o17777550, count: 4 }],
        onTapeState: function (state) {
            var el = document.getElementById("ptr-state");
            if (!el) return;
            var label = {
                "none": "No tape", "at-start": "At start",
                "partially-read": "Partially read", "consumed": "Consumed (end)"
            };
            el.textContent = label[state] || state;
            el.className = "tape-state " + state;
        },
        onPunchSize: function (n) {
            var el = document.getElementById("punch-size");
            if (el) el.textContent = n + " bytes";
        },
    });
    machine.addDevice(ptr);
    ptr.install();

    function ptrUrlFor(name) {
        return /\.ptap$/i.test(name) ? name : name + ".ptap";
    }
    function mountSelectedTape() {
        var sel = document.getElementById("ptr");
        var name = sel ? sel.value : "";
        // Choosing None is the operator pulling the tape OUT; it is not a
        // rewind. The two were the same call before, which is why REWIND TAPE
        // left the reader empty ("No tape") instead of back at the first frame.
        if (name === "") { ptr.eject(); return; }        var url = ptrUrlFor(name);
        // Idempotent on purpose. This runs after every reset() (REBOOT, power
        // cycle) AND at cold start, and the two need different things:
        //
        //   - the tape is already in the reader and it is the selected one:
        //     leave it ALONE. A machine reset does not rewind the tape — the
        //     guest keeps reading where it stopped. Re-mounting here is what
        //     used to undo the fix (every Reboot rewound the tape).
        //   - the reader is empty (cold start, or QuickBoot set select.value
        //     programmatically with no change event and then called boot()):
        //     mount it, or the boot ROM's first PTR GO hits ERR and a
        //     paper-tape boot (BASIC-11) hangs.
        if (ptr.ptControlblock && ptr.ptControlblock.url === url) return;
        machine.mountDrive(url, dataLoaderProvider(url));
        ptr.loadTape(url);
    }
    // REWIND TAPE: back to the first frame, the tape stays in the reader.
    window.ptrRewindTape = function () { ptr.rewind(); };
    window.downloadPunchTape = function () {
        var out = ptr.punchBytes();
        if (!out.length) return;
        var blob = new Blob([new Uint8Array(out)], { type: "application/octet-stream" });
        var url = URL.createObjectURL(blob);
        var a = document.createElement("a");
        a.href = url;
        a.download = "punch.ptap";
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
    };
    window.clearPunchTape = function () { ptr.clearPunch(); };
    var ptrSelect = document.getElementById("ptr");
    if (ptrSelect) {
        ptrSelect.addEventListener("change", mountSelectedTape);
    }

    // Called by the Storage delete path after the bytes are gone: take the
    // tape out of the reader when it is the deleted one and forget the
    // DiskService drive record (the provider closure and its cached block).
    window.__yapdpTapeRemoved = function (url) {
        if (!url) return;
        if (ptr.ptControlblock && ptr.ptControlblock.url === url) ptr.eject();
        if (ptrSelect && ptrSelect.value &&
            ptrUrlFor(ptrSelect.value) === url) {
            ptrSelect.value = "";
            ptr.eject();
        }
        if (machine.disk && typeof machine.disk.unmountDrive === "function") {
            machine.disk.unmountDrive(url);
        }
    };

    // DataLoader (dragdrop.js) loads after this script: mount drives and
    // the initially selected tape once the DOM is ready.
    function initDataSources() {
        mountDrives();
        if (ptrSelect) mountSelectedTape();
    }
    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", initDataSources);
    } else {
        initDataSources();
    }

    // ------------------------------------------------------------------
    // LP11 line printer (only when the CONFIG enables it)
    // ------------------------------------------------------------------
    var lp11 = null;
    if (cfg && cfg.printer) {
        lp11 = new core.Lp11(machine, "lp11", {
            regions: [{ address: 0o17777510, count: 2 }],
            printerWidth: (typeof Config !== 'undefined') ? Config.get().printerWidth : 132,
        });
        machine.addDevice(lp11);
        lp11.install();
        window.lp11Print = function () { lp11.print(); };
        window.lp11Save = function () { lp11.save(); };
        window.lp11GetText = function () { return lp11.getText(); };
        window.lp11PaperFeed = function () { lp11.paperFeed(); };
        window.lp11TopOfForm = function () { lp11.topOfForm(); };
        window.lp11TearPaper = function () { lp11.tearPaper(); };
        window.lp11OnLine = function () { lp11.onLine(); };
    }

    // The LP11 READY LED and sidebar lamp are browser presentation state,
    // not guest-device timing. The device creates its optional G60 renderer
    // above; this adapter owns the host polling lifecycle.
    var lp11ReadyPresentation = null;
    if (lp11 && core && typeof core.Lp11ReadyPresentation === "function") {
        lp11ReadyPresentation = new core.Lp11ReadyPresentation({
            printer: lp11.lp11Printer,
            led: document.getElementById("lp11-ready-led"),
            navActivity: window.NavActivity,
            setInterval: machineIO.setInterval.bind(machineIO),
            clearInterval: machineIO.clearInterval.bind(machineIO),
            intervalMs: 120
        }).start();
        // Explicit teardown seam for a future browser-machine replacement.
        window.__yapdpDisposeLp11ReadyPresentation = function () {
            lp11ReadyPresentation.dispose();
        };
    }

    // ------------------------------------------------------------------
    // The global iopage adapter — the CPU's only view of the I/O page
    // ------------------------------------------------------------------
    window.iopage = {
        access: function (pa, d, b) { return machine.bus.access(pa, d, b); },
        // CPU scheduler and device deadlines share this host monotonic clock.
        now: function () { return monotonicNow(); },
        poll: function () { return machine.bus.poll(); },
        reset: function () {
            var result = machine.bus.reset();
            // mountSelectedTape() is idempotent now: it leaves a tape that is
            // already in the reader alone (so a Reboot keeps the tape and its
            // position — the whole point of the fix) and mounts only when the
            // reader is EMPTY. That second case is the cold start, and QuickBoot
            // setting select.value programmatically with no change event before
            // calling boot(): without the mount the boot ROM's first PTR GO
            // hits ERR and the BASIC-11 paper-tape boot hangs.
            if (ptrSelect) mountSelectedTape();
            // Disks: an explicit Reboot must not keep serving blocks cached
            // by the previous boot (2.11 BSD / Unix V5 read a kernel in many
            // blocks and stall silently; RT-11 never noticed). The Reboot
            // path awaits flushAndResetDisks() BEFORE calling this reset, so
            // the dirty blocks are already in the image by now; drop the
            // caches here so the next read comes from the image again. When
            // reset() is reached from anywhere else (panel reset, guest HALT
            // recovery) the flush is still safe because flushDirtyDrives()
            // only QUEUES the writes before the caches are dropped — see
            // window.__yapdpFlushAndResetDisks for the awaited variant.
            machine.disk.resetAllDrives();
            return result;
        },
        register: function (address, count, device) {
            // External modules (vt11.js) register their devices through the
            // same iopage.register contract — delegate to the bus.
            return machine.bus.register(address, count, device);
        },
        scheduleCallback: function (fn) {
            pendingCallbacks.push({ fn: fn, args: Array.prototype.slice.call(arguments, 1) });
        },
        processPendingCallbacks: function () {
            while (pendingCallbacks.length) {
                var item = pendingCallbacks.shift();
                item.fn.apply(null, item.args);
            }
        },
        // Freeze the callback side of disk I/O while SnapshotStore holds its
        // host-pause lease. A provider read only queues a CPU-context callback;
        // the callback may itself start another cache miss, so repeat until
        // both the DiskService continuation set and callback queue are empty.
        quiesceDiskIO: async function () {
            while (true) {
                await machine.disk.waitForIdle();
                iopage.processPendingCallbacks();
                if (machine.disk.pendingIOCount() === 0 && pendingCallbacks.length === 0) {
                    return;
                }
            }
        },
        // Move every dirty DiskService cache block through its provider into
        // DiskStore before SnapshotStore captures the persistent overlay.
        flushDirtyDisks: function () {
            var drives = machine.disk.drives || {};
            var pending = [];
            Object.keys(drives).forEach(function (url) {
                var drive = drives[url];
                if (drive && drive.dirty && drive.dirty.size > 0) {
                    pending.push(machine.disk.flushDrive(url));
                }
            });
            return Promise.all(pending).then(function () {});
        },
        processPendingTimers: function () {
            // Due device deadlines run here, in CPU context. drain() returns
            // immediately without reading the clock while the queue is empty.
            if (deadlineQueue) deadlineQueue.drain();
        },
        nextTimerDelay: function () {
            // Time to the next device deadline (Infinity when none is armed).
            // The CPU loop wakes on it instead of its fixed idle tick.
            if (!deadlineQueue) return Infinity;
            return Math.max(0, deadlineQueue.nextDue - monotonicNow());
        },
        snapshotDevices: function () { return machine.bus.snapshotDevices(); },
        restoreDevices: function (state) {
            var result = machine.bus.restoreDevices(state);
            // Device state does not include the PTR tape control block, so a
            // RESTORED snapshot has no tape in the reader while the Storage
            // select may still name one. Re-apply the selected tape so the
            // next PTR GO reads it from the start instead of raising ERR —
            // this is a restore, not a reset, so a fresh mount is right here.
            if (ptrSelect) mountSelectedTape();
            return result;
        },
    };

    // Retire a detached disk image before its persistent bytes/overlay are
    // erased. The pause lease prevents new guest I/O; quiesceDiskIO drains
    // provider continuations and their CPU-context callbacks (including
    // writes already in flight) before the provider/cache record is dropped.
    // Dirty cache contents are intentionally discarded here: this operation
    // is called only after the operator confirms destructive image deletion.
    window.__yapdpRetireDiskImage = async function (url) {
        if (!url || !machine.disk || typeof machine.disk.unmountDrive !== "function") {
            return false;
        }
        if (typeof EmulationControl === "undefined" ||
            !EmulationControl || typeof EmulationControl.acquirePause !== "function") {
            throw new Error("Cannot safely delete disk image without an emulation pause lease");
        }
        var release = EmulationControl.acquirePause();
        try {
            await iopage.quiesceDiskIO();
            var bindings = (typeof MountMap !== "undefined" && MountMap &&
                typeof MountMap.list === "function") ? MountMap.list() : {};
            if (Object.keys(bindings || {}).some(function (drive) {
                return bindings[drive] === url;
            })) {
                release();
                return null;
            }
            machine.disk.unmountDrive(url);
            // The caller owns the lease through persistent overlay/base-byte
            // deletion, so no guest operation can recreate the deleted data.
            return release;
        } catch (error) {
            release();
            throw error;
        }
    };

    window.__coreMachine = machine; // diagnostics / future tools
})();