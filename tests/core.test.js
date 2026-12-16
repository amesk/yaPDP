#!/usr/bin/env node
/**
 * Headless machine layer — core unit tests (stage 0 of the refactor).
 *
 * Covers the DOM-free base classes that devices will move onto:
 *   1. Bus: region registration, word/byte access dispatch, Unibus timeout
 *      trap on unmapped addresses, interrupt poll ordering (highest last),
 *      reset, L2 snapshot/restore hooks.
 *   2. Device: printf routing through the machine, install() from config
 *      regions.
 *   3. Machine: initDevices() from a JSON config, device registry,
 *      powerOn/powerOff lifecycle.
 *
 * Run with:  node tests/core.test.js
 * Exit code 0 = all tests passed, non-zero = failure.
 */
"use strict";

const assert = require("assert");
const path = require("path");

const { Bus } = require(path.join(__dirname, "..", "src", "core", "bus.js"));
const { Device } = require(path.join(__dirname, "..", "src", "core", "device.js"));
const { Machine } = require(path.join(__dirname, "..", "src", "core", "machine.js"));
const { IO, NodeIO, BrowserIO } = require(path.join(__dirname, "..", "src", "core", "io.js"));
const { ConsoleDL11 } = require(path.join(__dirname, "..", "src", "devices", "dl11.js"));
const { Rk11 } = require(path.join(__dirname, "..", "src", "devices", "rk11.js"));
const { PtrPtp } = require(path.join(__dirname, "..", "src", "devices", "ptr11.js"));
const { Lp11 } = require(path.join(__dirname, "..", "src", "devices", "lp11.js"));
const { DiskService, IO_BLOCKSIZE } = require(path.join(__dirname, "..", "src", "devices", "disk-service.js"));
const { MountMap } = require(path.join(__dirname, "..", "src", "mountmap.js"));

// ----------------------------------------------------------------------
// Test helpers for devices
// ----------------------------------------------------------------------
function makeMachine(io) {
    const cpu = { interruptRequested: 0, runState: 0 };
    const host = { cpu, trap: () => -1, psw: 0, pir: 0, priorityMask: 0o340 };
    return new Machine({}, host, io || { setTimer: setTimeout, clearTimer: clearTimeout });
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// ----------------------------------------------------------------------
// Test helpers
// ----------------------------------------------------------------------
function makeHost() {
    const traps = [];
    return {
        traps,
        trap: (vector, errorCode) => { traps.push([vector, errorCode]); return -1; },
        psw: 0,
        pir: 0,
        priorityMask: 0o340,
        pswAddress: 0o177776,
        pc: 0o1000,
    };
}

// A tiny device: one register at a known address.
function makeRegDevice(addr, initial = 0) {
    let reg = initial;
    return {
        access(pa, data) {
            if (data < 0) return reg;
            reg = data & 0xFFFF;
            return reg;
        },
        get value() { return reg; },
    };
}

let passed = 0;
function ok(name) { passed++; console.log("PASS: " + name); }

// ----------------------------------------------------------------------
// 1. Bus
// ----------------------------------------------------------------------
{
    const host = makeHost();
    const bus = new Bus(host);

    const devA = makeRegDevice(0o17770000, 0x1234);
    bus.register(0o17770000, 4, devA);
    ok("bus: register installs a 4-byte region");

    // Word read
    assert.strictEqual(bus.access(0o17770000, -1, 0), 0x1234);
    ok("bus: word read returns the register value");

    // Word write
    bus.access(0o17770000, 0xABCD, 0);
    assert.strictEqual(devA.value, 0xABCD);
    ok("bus: word write updates the register");

    // Byte read — even address = low byte
    assert.strictEqual(bus.access(0o17770000, -1, 1), 0xCD);
    // Byte read — odd address = high byte
    assert.strictEqual(bus.access(0o17770001, -1, 1), 0xAB);
    ok("bus: byte reads extract low/high halves by address parity");

    // Unmapped address → Unibus timeout trap
    const r = bus.access(0o17770220, -1, 0);
    assert.strictEqual(r, -1);
    assert.deepStrictEqual(host.traps[0], [0o4, 0x10]);
    ok("bus: unmapped access raises the Unibus timeout trap (vector 4, code 0x10)");

    // 8-byte region spanning two slots
    const devB = makeRegDevice(0o17770100, 0x55);
    bus.register(0o17770100, 8, devB);
    assert.strictEqual(bus.access(0o17770104, -1, 0), 0x55);
    ok("bus: a region wider than 4 bytes maps every 4-byte slot");
}

// ----------------------------------------------------------------------
// 2. Bus interrupts (poll ordering)
// ----------------------------------------------------------------------
{
    const host = makeHost();
    const bus = new Bus(host);

    const taken = [];
    const mkDev = (name, priority, pending) => ({
        access: () => 0, // bus.register requires an access handler
        poll(which) {
            if (which === 0) return (priority & 0o340) | (pending ? 1 : 0);
            if (which === 1) return 0o300; // interrupt vector
            return 0;
        },
        name,
    });

    // Register in arbitrary order; poll must scan highest priority LAST.
    bus.register(0o17770200, 4, mkDev("low", 0o100, true));
    bus.register(0o17770210, 4, mkDev("high", 0o300, true));
    bus.register(0o17770220, 4, mkDev("mid", 0o200, false));

    // PSW priority 0 → high device (0o300) wins.
    assert.strictEqual(bus.poll(), true);
    assert.deepStrictEqual(host.traps[0], [0o300, 0x00]);
    ok("bus: poll takes the highest-priority pending interrupt");

    // With PSW priority 0o300, the high device is masked → no interrupt.
    host.psw = 0o300;
    const before = host.traps.length;
    assert.strictEqual(bus.poll(), false);
    assert.strictEqual(host.traps.length, before);
    ok("bus: poll respects the PSW priority mask");

    // PIR above PSW → PIR interrupt.
    host.pir = 0o340;
    assert.strictEqual(bus.poll(), true);
    assert.deepStrictEqual(host.traps[host.traps.length - 1], [0o240, 0x00]);
    ok("bus: PIR above PSW raises the PIR interrupt");
}

// ----------------------------------------------------------------------
// 3. Bus reset + L2 snapshot/restore
// ----------------------------------------------------------------------
{
    const bus = new Bus(makeHost());
    let resets = 0;
    const snap = { reg: 0x1111 };
    bus.register(0o17770300, 4, {
        access: () => 0,
        reset: () => { resets++; },
        snapshot: () => ({ ...snap }),
        restore: (s) => { snap.reg = s.reg; },
    });
    bus.reset();
    assert.strictEqual(resets, 1);
    ok("bus: reset() calls every device reset handler");

    const state = bus.snapshotDevices();
    assert.deepStrictEqual(state["17770300"], { reg: 0x1111 });
    bus.restoreDevices({ "17770300": { reg: 0x2222 } });
    assert.strictEqual(snap.reg, 0x2222);
    ok("bus: L2 snapshot/restore round-trips device state by address");
}

// ----------------------------------------------------------------------
// 4. Device base
// ----------------------------------------------------------------------
{
    const lines = [];
    const machine = new Machine({}, {}, { print: (s) => lines.push(s) });
    const dev = new Device(machine, "test-dev", {
        regions: [{ address: 0o17776000, count: 4 }],
    });
    dev.access = () => 0x77; // handler must exist before install() registers
    dev.install();
    assert.strictEqual(dev.bus, machine.bus);
    dev.printf("hello %s", "world");
    assert.ok(lines.some((l) => l.includes("hello world")));
    ok("device: printf routes through the machine I/O adapter");

    // install() from config regions registers the device on the bus.
    const read = machine.bus.access(0o17776000, -1, 0);
    assert.strictEqual(read, 0x77);
    ok("device: install() registers config regions on the bus");
}

// ----------------------------------------------------------------------
// 5. Machine assembly from config
// ----------------------------------------------------------------------
{
    class FakeConsole extends Device {
        access() { return 0x40; } // console receiver buffer
    }
    class FakeDisk extends Device {
        access() { return 0x41; }
    }

    const machine = new Machine({
        devices: [
            { type: "FakeConsole", id: "console", regions: [{ address: 0o17775600, count: 8 }] },
            { type: "FakeDisk", id: "rk1", regions: [{ address: 0o17774000, count: 16 }] },
        ],
    }, makeHost());
    machine.initDevices({ FakeConsole, FakeDisk });

    assert.ok(machine.findDevice("console") instanceof FakeConsole);
    assert.ok(machine.findDevice("rk1") instanceof FakeDisk);
    assert.strictEqual(machine.bus.access(0o17775600, -1, 0), 0x40);
    assert.strictEqual(machine.bus.access(0o17774000, -1, 0), 0x41);
    ok("machine: initDevices() assembles devices from a JSON config");

    let powered = 0;
    machine.findDevice("console").powerOn = () => { powered++; };
    machine.powerOn();
    assert.strictEqual(powered, 1);
    assert.strictEqual(machine.powered, true);
    machine.powerOff();
    assert.strictEqual(machine.powered, false);
    ok("machine: powerOn/powerOff lifecycle");

    // Unknown device type is tolerated (logged, skipped).
    const m2 = new Machine({ devices: [{ type: "Nope", id: "x" }] }, makeHost());
    m2.initDevices({});
    assert.strictEqual(m2.findDevice("x"), null);
    ok("machine: unknown device type is skipped without throwing");
}

// ----------------------------------------------------------------------
// 6. IO adapters (stage 1)
// ----------------------------------------------------------------------
const p6 = (async () => {
    // NodeIO: print/error to injected streams, readFile via fs, timers.
    const out = [];
    const err = [];
    const io = new NodeIO({
        stdout: { write: (s) => out.push(s) },
        stderr: { write: (s) => err.push(s) },
        stdin: null, // no interactive input in tests
    });
    io.print("hello");
    io.error("oops");
    assert.deepStrictEqual(out, ["hello\n"]);
    assert.deepStrictEqual(err, ["oops\n"]);
    ok("io: NodeIO print/error route to stdout/stderr");

    const buf = await io.readFile(path.join(__dirname, "..", "package.json"));
    assert.ok(buf instanceof Uint8Array && buf.length > 100);
    ok("io: NodeIO readFile returns file bytes");

    // Machine wired to a NodeIO adapter.
    const lines = [];
    const m = new Machine({}, {}, new NodeIO({
        stdout: { write: (s) => lines.push(s) },
        stderr: { write: () => {} },
        stdin: null,
    }));
    m.printf("machine says %s", "hi");
    assert.ok(lines.join("").includes("machine says hi"));
    ok("io: Machine.printf routes through the NodeIO adapter");
})();

// ----------------------------------------------------------------------
// 7. BrowserIO (injected window/console)
// ----------------------------------------------------------------------
const p7 = (async () => {
    const logs = [];
    let prompted = null;
    const io = new BrowserIO({
        win: {
            prompt: (p) => { prompted = p; return "typed"; },
            fetch: async () => ({
                ok: true,
                arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
            }),
        },
        console: { log: (s) => logs.push(s), error: (s) => logs.push("E:" + s) },
    });
    io.print("boot");
    io.error("nxm");
    assert.deepStrictEqual(logs, ["boot", "E:nxm"]);
    ok("io: BrowserIO print/error route to console");

    const line = await io.input("login:");
    assert.strictEqual(line, "typed");
    assert.strictEqual(prompted, "login:");
    const bytes = await io.readFile("/media/rk1.dsk");
    assert.deepStrictEqual(Array.from(bytes), [1, 2, 3]);
    ok("io: BrowserIO input/readFile via window.prompt/fetch");
})();

// ----------------------------------------------------------------------
// 8. ConsoleDL11 device (refactor stage 2)
// ----------------------------------------------------------------------
const p8 = (async () => {
    const out = [];
    const drained = [];
    let flushed = 0;
    const m = makeMachine();
    const dev = new ConsoleDL11(m, "console", {
        unit: 0,
        vector: 0o60,
        regions: [{ address: 0o17775600, count: 4 }],
        onOutput: (ch) => out.push(ch),
        onDrained: () => drained.push(1),
        onFlush: () => flushed++,
    });
    m.addDevice(dev);
    dev.install();
    m.powerOn();

    // reset state: transmitter ready, receiver idle
    assert.strictEqual(dev.xcsr, 0x80); // XCSR DONE
    assert.strictEqual(dev.access(0o17775600, -1, 0), 0); // RCSR
    ok("dl11: reset leaves transmitter ready, receiver idle");

    // receive: byte → RCSR DONE + RBUF, no interrupt without IE
    dev.receive([0x41]); // 'A'
    await sleep(20); // let the pump deliver
    assert.strictEqual(dev.access(0o17775600, -1, 0) & 0x80, 0x80); // DONE
    assert.strictEqual(dev.access(0o17775602, -1, 0), 0x41); // RBUF (clears DONE)
    assert.strictEqual(dev.poll(0) & 1, 0); // no interrupt pending
    ok("dl11: received byte lands in RBUF with DONE, no IE → no interrupt");

    // enable receive interrupts; next byte requests one; poll takes vector
    dev.access(0o17775600, 0x40, 0); // RCSR IE
    dev.receive([0x42]);
    await sleep(20);
    assert.strictEqual(dev.poll(0) & 1, 1); // interrupt pending
    assert.strictEqual(dev.poll(1), 0o60); // console vector
    assert.strictEqual(m.host.cpu.interruptRequested, 1);
    assert.strictEqual(dev.access(0o17775602, -1, 0), 0x42); // RBUF (clears DONE)
    ok("dl11: receive interrupt requested and taken at the console vector");

    // output: XBUF write emits through the output channel. The transmitter is
    // a shift register plus a holding register: a write that lands while the
    // previous character is still on the line waits for its turn, so give the
    // line one character time before the next write.
    dev.access(0x17775606, 0x48, 0); // 'H' → XBUF
    await sleep(5);                  // one 9600-baud character time
    dev.access(0x17775606, 0x49, 0); // 'I'
    assert.deepStrictEqual(out, [0x48, 0x49]);
    assert.strictEqual(dev.xcsr & 0x80, 0); // DONE cleared by 'I'
    ok("dl11: XBUF writes emit through the output channel");

    // output hook: chains, fire-and-forget on throw
    const hooked = [];
    dev.installOutputHook((ch) => hooked.push(ch));
    const throwing = dev.installOutputHook(() => { throw new Error("hook"); });
    await sleep(5);                  // let 'I' leave the line first
    dev.access(0x17775606, 0x58, 0); // 'X'
    assert.deepStrictEqual(hooked, [0x58]);
    dev.clearOutputHook();
    ok("dl11: output hook chains and a throwing hook is swallowed");

    // ^C flush + drained signal (drained fired once at 0x42, again here)
    dev.receive([3]);
    await sleep(20);
    assert.strictEqual(flushed, 1);
    assert.strictEqual(dev.access(0o17775602, -1, 0), 3); // ^C in RBUF
    dev.receive([0x43]); // 'C'
    await sleep(20);
    assert.strictEqual(dev.access(0o17775602, -1, 0), 0x43);
    assert.strictEqual(drained.length, 4); // once per emptied typeahead
    ok("dl11: ^C flushes output, drained signal fires when typeahead empties");

    // L2 snapshot/restore round-trip
    const snap = dev.snapshot();
    dev.restore({ ...snap, rbuf: 0x5A });
    assert.strictEqual(dev.rbuf, 0x5A);
    ok("dl11: snapshot/restore round-trips register state");

    // install() from config regions puts it on the bus
    assert.strictEqual(m.bus.access(0o17775600, -1, 0), dev.rcsr);
    ok("dl11: install() registers the console region on the bus");
})();

// ----------------------------------------------------------------------
// 9. DiskService (refactor stage 3)
// ----------------------------------------------------------------------
const p9 = (async () => {
    // Fake guest memory + synchronous callback scheduling.
    const mem = new Uint16Array(4096);
    const completed = [];
    const host = {
        busReadWord: (a) => (a >>> 1 < mem.length ? mem[a >>> 1] : -1),
        busWriteWord: (a, d) => { mem[a >>> 1] = d; return d; },
        writeByteByPhysical: (a, d) => { mem[a >>> 1] = d; return d; },
        mapUnibus: (a) => a,
        scheduleCallback: (fn, ...args) => { fn(...args); }, // CPU-context stub
    };
    const disk = new DiskService(host);
    const cb = { url: "rk0.dsk", callback: (c, code) => completed.push(code) };

    // Provider: one 128KB block with two known words at the start.
    const image = new Uint8Array(IO_BLOCKSIZE);
    image[0] = 0x34; image[1] = 0x12; // word 0x1234
    image[2] = 0x78; image[3] = 0x56; // word 0x5678
    const writes = [];
    disk.mountDrive("rk0.dsk", {
        readBlock: async (n) => (n === 0 ? image : new Uint8Array(0)),
        writeBlock: async (n, bytes) => writes.push({ n, bytes: Array.from(bytes.slice(0, 8)) }),
    });

    // OP_READ: cache → memory, completion code 0.
    await disk.io(cb, 2, 0, 0, 4, null);
    assert.strictEqual(mem[0], 0x1234);
    assert.strictEqual(mem[1], 0x5678);
    assert.deepStrictEqual(completed, [0]);
    ok("disk: OP_READ transfers cache words into guest memory");

    // OP_WRITE: memory → cache, marks dirty, flush pushes bytes to provider.
    mem[0] = 0xABCD;
    await disk.io(cb, 1, 0, 0, 4, null);
    assert.strictEqual(disk.dirtyBlockCount("rk0.dsk"), 1);
    await disk.flushDrive("rk0.dsk");
    assert.strictEqual(writes.length, 1);
    assert.strictEqual(writes[0].n, 0);
    assert.strictEqual(writes[0].bytes[0], 0xCD); // little-endian
    assert.strictEqual(writes[0].bytes[1], 0xAB);
    assert.strictEqual(disk.dirtyBlockCount("rk0.dsk"), 0);
    ok("disk: OP_WRITE marks dirty and flushDrive writes back little-endian");

    // OP_READ spanning a cache-block boundary continues across blocks.
    mem.fill(0);
    completed.length = 0;
    const image2 = new Uint8Array(IO_BLOCKSIZE);
    image2[0] = 0x11; image2[1] = 0x22;
    disk.mountDrive("rk1.dsk", {
        readBlock: async (n) => (n === 0 ? image2 : new Uint8Array(0)),
        writeBlock: async () => {},
    });
    const cb1 = { url: "rk1.dsk", callback: (c, code) => completed.push(code) };
    await disk.io(cb1, 2, 0, 0, 2, null);
    assert.strictEqual(mem[0], 0x2211);
    assert.deepStrictEqual(completed, [0]);
    ok("disk: a fresh drive url resolves to its own provider");
})();

// ----------------------------------------------------------------------
// 10. Rk11 controller (refactor stage 3)
// ----------------------------------------------------------------------
const p10 = (async () => {
    const mem = new Uint16Array(4096);
    const host = {
        cpu: { interruptRequested: 0, runState: 0 },
        trap: (v, e) => { host.lastTrap = [v, e]; return -1; },
        busReadWord: (a) => (a >>> 1 < mem.length ? mem[a >>> 1] : -1),
        busWriteWord: (a, d) => { mem[a >>> 1] = d; return d; },
        writeByteByPhysical: (a, d) => { mem[a >>> 1] = d; return d; },
        mapUnibus: (a) => a,
        scheduleCallback: (fn, ...args) => { fn(...args); },
    };
    const m = new Machine({}, host);
    const rk = new Rk11(m, "rk0", {
        regions: [{ address: 0o17777400, count: 8 }],
    });
    m.addDevice(rk);
    rk.install();

    // reset state
    assert.strictEqual(rk.access(0o17777404, -1, 0) & 0x80, 0x80); // RKCS RDY
    assert.strictEqual(rk.access(0o17777400, -1, 0) & 0x0800, 0x0800); // RK05 present
    ok("rk11: reset leaves controller ready with RK05 present");

    // Read command: sector 0 → memory, completion + interrupt.
    const image = new Uint8Array(IO_BLOCKSIZE);
    image[0] = 0x34; image[1] = 0x12;
    m.mountDrive("rk0.dsk", {
        readBlock: async (n) => (n === 0 ? image : new Uint8Array(0)),
        writeBlock: async () => {},
    });
    rk.access(0o17777410, 0, 0);   // RKBA = 0
    rk.access(0o17777406, 0xFFFC, 0); // RKWC = -4 words? (0x10000-4)
    rk.access(0o17777412, 0, 0);   // RKDA = drive 0, cyl 0, sect 0
    rk.access(0o17777404, 0x80 | 0x40 | 4 | 1, 0); // RDY|IE|FUN=read|GO
    await sleep(20); // disk.io completes on a microtask (async provider)
    assert.strictEqual(mem[0], 0x1234);
    assert.strictEqual(rk.access(0o17777404, -1, 0) & 0x80, 0x80); // RDY again
    assert.strictEqual(rk.poll(1), 0o220); // command-complete vector
    ok("rk11: read command transfers a sector into memory and interrupts");

    // Write command: memory → provider via flush.
    mem[0] = 0xBEEF;
    const writes = [];
    m.mountDrive("rk1.dsk", {
        readBlock: async () => new Uint8Array(0),
        writeBlock: async (n, bytes) => writes.push({ n, b: bytes[0] }),
    });
    const rk1 = new Rk11(m, "rk1", { regions: [{ address: 0o17777500, count: 8 }] });
    m.addDevice(rk1);
    rk1.install();
    rk1.access(0o17777510, 0, 0);       // RKBA
    rk1.access(0o17777506, 0xFFFC, 0);  // RKWC
    rk1.access(0o17777512, 1 << 13, 0); // RKDA drive 1 (url rk1.dsk)
    rk1.access(0o17777504, 0x80 | 2 | 1, 0); // RDY|FUN=write(2)|GO (no IE)
    await sleep(20); // let the async write land in the cache
    await m.disk.flushDrive("rk1.dsk");
    assert.strictEqual(writes.length, 1);
    assert.strictEqual(writes[0].b, 0xEF);
    ok("rk11: write command lands in the provider via write-back flush");

    // Error paths: nonexistent drive/cylinder/sector.
    rk.access(0o17777412, 7 << 13, 0); // drive 7 (idle)
    rk.access(0o17777404, 0x80 | 4 | 1, 0);
    assert.ok(rk.access(0o17777402, -1, 0) & 0x80); // RKER NXD
    rk.access(0o17777412, 0 | (999 << 4), 0); // cylinder 999
    rk.access(0o17777404, 0x80 | 4 | 1, 0);
    assert.ok(rk.access(0o17777402, -1, 0) & 0x40); // RKER NXC
    ok("rk11: nonexistent drive/cylinder set the error register");

    // snapshot/restore
    const snap = rk.snapshot();
    rk.restore({ ...snap, rkba: 0x1234 });
    assert.strictEqual(rk.rkba, 0x1234);
    ok("rk11: snapshot/restore round-trips controller state");

    // MountMap override: a controller asks the drive→url table instead of
    // building rk<unit>.dsk, so a remapped drive reads the bound image.
    MountMap.clear();
    MountMap.set("rk2", "custom.dsk");
    const rk2 = new Rk11(m, "rk2", { regions: [{ address: 0o17777600, count: 8 }] });
    assert.strictEqual(rk2._controlBlockFor(2).url, "custom.dsk");
    assert.strictEqual(new Rk11(m, "rk3")._controlBlockFor(3).url, "rk3.dsk");
    MountMap.clear();
    ok("rk11: control block url follows a MountMap override");

    // A control block caches the url it was created with, and a state never
    // carries control blocks. Dropping a .state over a live page must therefore
    // resolve the drive again — otherwise the guest keeps reading the image the
    // page was opened with.
    MountMap.clear();
    MountMap.set("rk4", "old.dsk");
    const remapped = new Rk11(m, "rk4", { regions: [{ address: 0o17777700, count: 8 }] });
    assert.strictEqual(remapped._controlBlockFor(4).url, "old.dsk");
    MountMap.applySnapshot({ rk4: "new.dsk" });
    remapped.restore(remapped.snapshot());
    assert.strictEqual(remapped._controlBlockFor(4).url, "new.dsk",
        "restore() drops the cached control blocks");
    MountMap.clear();
    ok("rk11: restore() drops the control blocks so a restored mountmap url wins");

    // A controller reset must drop the drive block caches. Keeping them meant
    // the guest kept reading blocks cached by the PREVIOUS boot: RT-11 reads
    // one block and never noticed, but a kernel that reads and validates many
    // blocks (2.11 BSD, Unix V5) stalled silently after a Reboot.
    let cacheReads = 0;
    const cacheImage = new Uint8Array(IO_BLOCKSIZE * 4);
    cacheImage[0] = 0x5A; cacheImage[1] = 0xA5;
    m.mountDrive("rk4.dsk", {
        readBlock: async (n) => { cacheReads++; return n < 4 ? cacheImage : new Uint8Array(0); },
        writeBlock: async () => {},
    });
    const cbCache = { url: "rk4.dsk", callback: () => {} };
    await m.disk.io(cbCache, 2, 0, 0, 2, null); // read block 0 → cache
    assert.strictEqual(cacheReads, 1, "first read pulled the block from the provider");

    m.disk.resetAllDrives(); // the Reboot step
    await m.disk.io(cbCache, 2, 0, 0, 2, null);
    assert.strictEqual(cacheReads, 2, "after resetAllDrives the block is read from the image again");
    ok("disk: resetAllDrives drops the caches so a reboot re-reads the image");

    // ...and the guest's writes must survive it: flush first, then reset.
    const savedWrites = [];
    m.mountDrive("rk5.dsk", {
        readBlock: async () => new Uint8Array(IO_BLOCKSIZE),
        writeBlock: async (n, bytes) => savedWrites.push({ n, hi: bytes[1] }),
    });
    const cbWrite = { url: "rk5.dsk", callback: () => {} };
    mem[0] = 0xBEEF;
    await m.disk.io(cbWrite, 1, 0, 0, 2, null); // guest writes block 0
    assert.strictEqual(m.disk.dirtyBlockCount("rk5.dsk"), 1, "guest write marked the block dirty");
    await m.disk.flushDrive("rk5.dsk");
    m.disk.resetAllDrives();
    assert.strictEqual(savedWrites.length, 1, "flush before the reset kept the guest write");
    assert.strictEqual(savedWrites[0].hi, 0xBE, "the written bytes reached the provider");
    assert.strictEqual(m.disk.dirtyBlockCount("rk5.dsk"), 0, "no dirty block is left after the flush");
    ok("disk: flush-then-reset preserves the guest's writes");
})();

// ----------------------------------------------------------------------
// 11. PTR11/PTP11 paper tape (refactor stage 3d)
// ----------------------------------------------------------------------
const p11 = (async () => {
    const mem = new Uint16Array(512);
    const host = {
        cpu: { interruptRequested: 0, runState: 0 },
        trap: (v, e) => { host.lastTrap = [v, e]; return -1; },
        busReadWord: (a) => (a >>> 1 < mem.length ? mem[a >>> 1] : -1),
        busWriteWord: (a, d) => { mem[a >>> 1] = d; return d; },
        writeByteByPhysical: (a, d) => { mem[a >>> 1] = d; return d; },
        mapUnibus: (a) => a,
        scheduleCallback: (fn, ...args) => { fn(...args); },
    };
    const states = [];
    const sizes = [];
    const m = new Machine({}, host);
    const ptr = new PtrPtp(m, "ptr", {
        regions: [{ address: 0o17777550, count: 4 }],
        onTapeState: (s) => states.push(s),
        onPunchSize: (n) => sizes.push(n),
    });
    m.addDevice(ptr);
    ptr.install();

    // Tape bytes "AB" (0o101, 0o102), end-of-tape after.
    const tape = new Uint8Array([0x41, 0x42]);
    m.mountDrive("boot.ptap", {
        readBlock: async (n) => (n === 0 ? tape : new Uint8Array(0)),
        writeBlock: async () => {},
        length: tape.length,
    });

    // Mount tape, GO → first byte lands in PTRDB.
    ptr.loadTape("boot.ptap");
    ptr.access(0o17777550, 0x41, 0); // IE|GO
    await sleep(20); // OP_BYTE completes on a microtask
    assert.strictEqual(ptr.access(0o17777552, -1, 0), 0x41); // PTRDB = 'A'
    assert.ok(states.includes("partially-read"));
    ok("ptr: GO reads the first tape byte into PTRDB");

    // Next GO → second byte; then end-of-tape → ERR|DONE, consumed.
    ptr.access(0o17777550, 0x41, 0);
    await sleep(20);
    assert.strictEqual(ptr.access(0o17777552, -1, 0), 0x42);
    ptr.access(0o17777550, 0x41, 0);
    const csr = ptr.access(0o17777550, -1, 0);
    assert.ok(csr & 0x8000, "end-of-tape sets PTR_ERR (csr=" + csr.toString(8) + ")");
    assert.ok(states.includes("consumed"));
    ok("ptr: end-of-tape raises ERR/DONE and reports consumed");

    // Punch: PTPDB write punches, buffer accumulates; vector 074.
    ptr.access(0o17777556, 0x58, 0); // 'X' → PTPDB
    assert.strictEqual(ptr.punchBytes().length, 1);
    assert.strictEqual(ptr.punchBytes()[0], 0x58);
    ptr.access(0o17777554, 0x40, 0); // PTPCS IE
    ptr.access(0o17777556, 0x59, 0); // 'Y'
    assert.deepStrictEqual(ptr.punchBytes(), [0x58, 0x59]);
    assert.strictEqual(ptr.poll(1), 0o70); // pending PTR interrupt first
    assert.strictEqual(ptr.poll(1), 0o74); // punch vector
    assert.ok(sizes.length >= 1);
    ok("ptr: PTPDB writes punch bytes and interrupt at vector 074");

    // reset + snapshot/restore
    ptr.reset();
    assert.strictEqual(ptr.ptrcs, 0);
    assert.strictEqual(ptr.ptpcs, 0x80); // punch DONE
    const snap = ptr.snapshot();
    ptr.restore({ ...snap, ptrdb: 0x41 });
    assert.strictEqual(ptr.ptrdb, 0x41);
    ok("ptr: reset clears reader, snapshot/restore round-trips state");

    // --- The tape is a physical medium: a machine reset must not eject it ---
    // The regression this pins: reset() (called from boot()/power-cycle via
    // iopage.reset()) used to clear ptControlblock and report "none", so the
    // reader looked empty while the Storage select still named a tape — and a
    // guest that booted after a reset read a tape the device no longer had
    // (the BASIC-11 paper-tape hang, reported 2026-10-02).
    {
        const states2 = [];
        const m2 = new Machine({}, host);
        const p2 = new PtrPtp(m2, "ptr", {
            regions: [{ address: 0o17777550, count: 4 }],
            onTapeState: (s) => states2.push(s),
        });
        m2.addDevice(p2);
        p2.install();
        const tape2 = new Uint8Array([0x41, 0x42, 0x43]);
        m2.mountDrive("t.ptap", {
            readBlock: async (n) => (n === 0 ? tape2 : new Uint8Array(0)),
            writeBlock: async () => {},
            length: tape2.length,
        });

        p2.loadTape("t.ptap");
        assert.strictEqual(p2.tapeState, "at-start");

        // Read one byte, then reset (as REBOOT does).
        p2.access(0o17777550, 0x41, 0);
        await sleep(20);
        assert.strictEqual(p2.access(0o17777552, -1, 0), 0x41);
        assert.strictEqual(p2.tapeState, "partially-read");
        const posBefore = p2.ptControlblock.position;

        p2.reset();
        assert.strictEqual(p2.ptrcs, 0, "reset clears the CSR");
        assert.ok(p2.ptControlblock, "reset must NOT eject the tape");
        assert.strictEqual(p2.ptControlblock.position, posBefore,
            "reset must NOT rewind the tape");
        assert.strictEqual(p2.tapeState, "partially-read",
            "the label describes the medium and stays true after a reset");
        ok("ptr: a machine reset leaves the tape loaded, position and label intact");

        // REWIND: back to the first frame, tape STAYS in.
        states2.length = 0;
        p2.rewind();
        assert.ok(p2.ptControlblock, "rewind must NOT eject the tape");
        assert.strictEqual(p2.ptControlblock.position, 0, "rewind goes back to frame 0");
        assert.strictEqual(p2.tapeState, "at-start");
        ok("ptr: REWIND returns to the first frame and keeps the tape loaded");

        // The guest can read it again from the start.
        p2.access(0o17777550, 0x41, 0);
        await sleep(20);
        assert.strictEqual(p2.access(0o17777552, -1, 0), 0x41,
            "after a rewind the guest reads the tape again from the first byte");
        ok("ptr: after REWIND the guest reads the tape from the beginning");

        // EJECT (choosing None): the only path that empties the reader.
        p2.eject();
        assert.strictEqual(p2.ptControlblock, undefined, "eject drops the tape");
        assert.strictEqual(p2.tapeState, "none");
        ok("ptr: EJECT (None) is the only path that leaves the reader empty");
    }

    // --- A browser-shaped provider exposes its size as a numeric getter ---
    // Regression: browser-machine.js dataLoaderProvider used to expose length
    // as a method, DiskService.tapeLength() saw a function and returned
    // undefined, so the PC11 never raised ERR at the end of the tape: the
    // guest read zeros forever and `cat /dev/pc` never returned to the shell.
    {
        const states3 = [];
        const m3 = new Machine({}, host);
        const p3 = new PtrPtp(m3, "ptr", {
            regions: [{ address: 0o17777550, count: 4 }],
            onTapeState: (s) => states3.push(s),
        });
        m3.addDevice(p3);
        p3.install();
        const tape3 = new Uint8Array([0x41, 0x42]);
        const provider3 = {
            readBlock: async (n) => (n === 0 ? tape3 : new Uint8Array(0)),
            writeBlock: async () => {},
            get length() { return tape3.length; },
        };
        m3.mountDrive("browser.ptap", provider3);
        assert.strictEqual(typeof provider3.length, "number",
            "the provider size must read as a number");
        assert.strictEqual(m3.disk.tapeLength("browser.ptap"), tape3.length);
        p3.loadTape("browser.ptap");

        // Read both bytes, then the third GO must hit end-of-tape.
        p3.access(0o17777550, 0x41, 0);
        await sleep(20);
        assert.strictEqual(p3.access(0o17777552, -1, 0), 0x41);
        p3.access(0o17777550, 0x41, 0);
        await sleep(20);
        assert.strictEqual(p3.access(0o17777552, -1, 0), 0x42);
        p3.access(0o17777550, 0x41, 0);
        const csr3 = p3.access(0o17777550, -1, 0);
        assert.ok(csr3 & 0x8000,
            "end-of-tape sets PTR_ERR for a getter-length provider");
        assert.strictEqual(p3.tapeState, "consumed");
        assert.strictEqual(p3.ptControlblock.position, tape3.length);
        ok("ptr: a getter-length provider (browser provider shape) reaches EOT");
    }

    // --- Enabling IE while the reader is BUSY must not raise an interrupt ---
    // Regression: V5's PC11 driver pcopen() arms the reader with IE|GO and
    // sleeps; pcrint() treats any interrupt as a completed byte. An interrupt
    // raised merely because IE was set arrived before the first byte was read,
    // so the driver pushed the reset-value PTRDB (0) into the input queue:
    // `cat /dev/pc > file` gained a leading NUL byte and the V5 C compiler
    // (NUL ends its input) saw an empty source, leaving `un: _main` at link.
    {
        const m4 = new Machine({}, host);
        const p4 = new PtrPtp(m4, "ptr", {
            regions: [{ address: 0o17777550, count: 4 }],
        });
        m4.addDevice(p4);
        p4.install();
        const tape4 = new Uint8Array([0x2f, 0x2a]); // "/*"
        m4.mountDrive("v5.ptap", {
            readBlock: async (n) => (n === 0 ? tape4 : new Uint8Array(0)),
            writeBlock: async () => {},
            length: tape4.length,
        });
        p4.loadTape("v5.ptap");
        p4.access(0o17777550, 0x41, 0); // V5 pcopen: PCRCS = IE|RDRENB
        assert.strictEqual(p4.iMask, 0,
            "enabling IE while BUSY must not request the reader interrupt");
        await sleep(20);
        assert.ok(p4.ptrcs & 0x80, "DONE is set when the byte has arrived");
        assert.strictEqual(p4.iMask, 1,
            "the completion raises the reader interrupt when IE is set");
        assert.strictEqual(p4.access(0o17777552, -1, 0), 0x2f);
        ok("ptr: IE while BUSY defers the interrupt until DONE (V5 pcopen)");
    }
})();

// ----------------------------------------------------------------------
// 12. LP11 line printer (refactor stage 3e)
// ----------------------------------------------------------------------
const p12 = (async () => {
    const host = {
        cpu: { interruptRequested: 0, runState: 0 },
        trap: () => -1,
    };
    const m = new Machine({}, host);
    const lp = new Lp11(m, "lp11", { regions: [{ address: 0o17777510, count: 2 }] });
    m.addDevice(lp);
    lp.install();

    // reset: DONE set, no error
    assert.strictEqual(lp.access(0o17777514, -1, 0) & 0x80, 0x80);
    assert.strictEqual(lp.access(0o17777514, -1, 0) & 0x20, 0);
    ok("lp11: reset leaves DONE set and no error");

    // LPDB write accumulates the plain-text job copy.
    "HELLO\n".split("").forEach((ch) => lp.access(0o17777516, ch.charCodeAt(0), 0));
    assert.ok(lp.getText().indexOf("HELLO") !== -1);
    lp.access(0o17777516, 0x0C, 0); // FF → real page break (0x0C sentinel)
    assert.ok(lp.getText().indexOf("\f") !== -1,
        "FF must leave a real 0x0C page sentinel in the job copy");
    assert.strictEqual(lp.getText().indexOf("\\f"), -1,
        "FF must not leave a literal backslash-f marker (the old Device bug)");
    ok("lp11: LPDB writes accumulate the text job (LF/FF handled)");

    // OFF LINE: bytes consumed with sticky ERROR, no job text.
    lp.onLine();
    assert.strictEqual(lp.lp11Online, false);
    const before = lp.getText();
    lp.access(0o17777516, 0x58, 0); // 'X' while offline
    assert.ok(lp.access(0o17777514, -1, 0) & 0x20); // ERROR latched
    assert.strictEqual(lp.getText(), before); // not added to the job
    lp.onLine();
    assert.ok(!(lp.access(0o17777514, -1, 0) & 0x20)); // error cleared on read
    ok("lp11: OFF LINE consumes bytes with sticky ERROR, no job text");

    // vector + snapshot
    lp.access(0o17777514, 0x40, 0); // IE
    lp.access(0o17777516, 0x59, 0);
    assert.strictEqual(lp.poll(1), 0o200);
    const snap = lp.snapshot();
    lp.restore({ ...snap, lpdb: 0x41 });
    assert.strictEqual(lp.lpdb, 0x41);
    ok("lp11: interrupt at vector 0200, snapshot/restore round-trips");

    // Style runs survive a snapshot round-trip: a struck-twice glyph prints
    // bold after a restore exactly as it did before it.
    {
        const s = lp.snapshot();
        lp.restore({ ...s, lp11Buffer: ["A"], lp11BufferRuns: [[{ at: 0, len: 1, kind: "bold" }]],
            lp11CurrentLine: "BC", lp11LineRuns: [{ at: 0, len: 1, kind: "underline" }] });
        assert.deepStrictEqual(lp.lp11BufferRuns,
            [[{ at: 0, len: 1, kind: "bold" }]], "bold runs come back");
        assert.deepStrictEqual(lp.lp11LineRuns,
            [{ at: 0, len: 1, kind: "underline" }], "the live line keeps its runs");

        // A state written before the print fix has no run streams at all: the
        // buffers must still line up (an empty stream per line, not a shift).
        lp.restore({ ...s, lp11Buffer: ["X", "Y"], lp11CurrentLine: "Z" });
        assert.strictEqual(lp.lp11BufferRuns.length, 2,
            "a legacy state restores an aligned, empty run stream");
        assert.deepStrictEqual(lp.lp11BufferRuns, [[], []], "no styling invented");
        assert.deepStrictEqual(lp.lp11LineRuns, [], "the live line is unstyled too");
        ok("lp11: style runs survive a snapshot and old states still line up");
    }
})();

Promise.all([p6, p7, p8, p9, p10, p11, p12]).then(() => {
    console.log(passed + " core test(s) passed");
    process.exit(passed >= 11 ? 0 : 1);
}).catch((e) => {
    console.error("core test error:", e);
    process.exit(1);
});
