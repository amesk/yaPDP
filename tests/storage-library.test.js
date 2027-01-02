#!/usr/bin/env node
/**
 * Storage page after the Images / Drive Assignments refactor.
 *
 * src/dragdrop.js is a page script with no exports, so it is loaded into a VM
 * whose document is already "complete" (init() runs). Unlike the older storage
 * tests, the REAL storage modules are loaded into the same sandbox —
 *   src/dataloader.js, src/mountmap.js, src/drive-geometry.js, src/diskstore.js
 * — because this suite pins how the refactored UI uses them:
 *
 *   1. an import lands in the LIBRARY only (DataLoader stays empty) — the
 *      bytes enter the machine when a Drive Assignment row mounts the image;
 *   2. the library is rebuilt from persisted storage, so the image is back
 *      after a reload;
 *   3. the three assignment rows offer every library image and keep the
 *      operator's selection across rebuilds;
 *   4. Mount writes MountMap AND persists it;
 *   5. Unmount keeps the medium in the library and keeps the drive binding;
 *      the image can be mounted again from the row;
 *   6. Boot applies the row and calls window.boot({device});
 *   7. the changed-block count is DiskStore.changedBlockCount (saved PLUS
 *      not-yet-flushed blocks), which differs from dirtyBlockCount;
 *   8. "Download" exports through window.exportDiskImage, with pending and
 *      persisted guest writes visible in the label;
 *   9. Reset image / Reset all call DiskStore.clear / clearAll;
 *  10. Delete is withheld while the image is assigned, then erases the stored
 *      copy and the binding;
 *  11. after a restore (MountMap.applySnapshot + mounted payload) the list and
 *      the rows show the binding — refreshMountedList is the seam snapshots.js
 *      calls;
 *  12. a size/geometry mismatch disables Mount and is only passable through
 *      "Assign anyway";
 *  13. the refactored markup carries the new IDs and none of the removed ones.
 *
 * Run with:  node tests/storage-library.test.js
 * Exit code 0 = all checks passed, non-zero = failure.
 */
"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const SRC_DIR = path.join(__dirname, "..", "src");
const HTML = path.join(__dirname, "..", "pdp11.html");

// RK11 / RK05 geometry (mirrors DriveGeometry and src/devices/rk11.js).
const RK05 = 406 * 12 * 512;

// The static device list the page offers (an optgroup set in pdp11.html).
const DEVICES = [
    "rk0", "rk1", "rk2", "rk3", "rk4", "rk5", "rk6", "rk7",
    "rl0", "rl1", "rl2", "rl3",
    "rp0", "rp1", "rp2", "rp3", "rp4",
    "ra0", "ra1", "ra2", "ra3",
    "tm0", "tm1", "tm2"
];

const SELECT_IDS = [
    "mounted-select", "downLoadSelect", "ptr",
    "assign-image-1", "assign-image-2", "assign-image-3",
    "assign-device-1", "assign-device-2", "assign-device-3"
];

// --- fake IndexedDB --------------------------------------------------------
// `backends` maps a database name to a Map (key → value) and is shared between
// pages, which is exactly what "after a reload" means here: a new sandbox with
// the same stored data. Requests resolve on a microtask, the way the real API
// does, so the page's promise chains run in their normal order.
function makeIndexedDB(backends, options) {
    const opts = options || {};
    function queue(fn) { Promise.resolve().then(fn); }

    return {
        open(name) {
            if (!backends[name]) backends[name] = new Map();
            const store = backends[name];
            const db = {
                objectStoreNames: { contains: () => true },
                createObjectStore() {},
                close() {},
                transaction() {
                    let failed = false;
                    const tx = { oncomplete: null, onerror: null, error: null };
                    // Operations mutate the backing map synchronously; the
                    // transaction completes on a microtask, AFTER the caller
                    // assigned tx.oncomplete (the real API's contract). A
                    // transaction with no mutations must still complete —
                    // DiskStore.clear() on an image with no saved blocks
                    // awaits that completion.
                    queue(() => queue(() => {
                        if (failed) {
                            if (typeof tx.onerror === "function") tx.onerror();
                        } else if (typeof tx.oncomplete === "function") {
                            tx.oncomplete();
                        }
                    }));
                    const objectStore = {
                        put(value, key) {
                            if (typeof opts.failPut === "function" && opts.failPut(name, key, value)) {
                                failed = true;
                                tx.error = new Error("simulated IndexedDB put failure");
                                return {};
                            }
                            store.set(key, value);
                            return {};
                        },
                        get(key) {
                            const req = {};
                            queue(() => {
                                req.result = store.get(key);
                                if (typeof req.onsuccess === "function") req.onsuccess();
                            });
                            return req;
                        },
                        delete(key) { store.delete(key); return {}; },
                        clear() { store.clear(); return {}; },
                        getAllKeys() {
                            const req = {};
                            queue(() => {
                                req.result = Array.from(store.keys());
                                if (typeof req.onsuccess === "function") req.onsuccess();
                            });
                            return req;
                        }
                    };
                    tx.objectStore = () => objectStore;
                    return tx;
                }
            };
            const req = { result: db };
            queue(() => {
                if (typeof req.onupgradeneeded === "function") req.onupgradeneeded();
                if (typeof req.onsuccess === "function") req.onsuccess();
            });
            return req;
        }
    };
}

function makeStorage() {
    const map = new Map();
    return {
        getItem: (key) => (map.has(key) ? map.get(key) : null),
        setItem: (key, value) => { map.set(key, String(value)); },
        removeItem: (key) => { map.delete(key); }
    };
}

// --- DOM stubs -------------------------------------------------------------
function makeElement(tag) {
    const listeners = {};
    const classes = new Set();
    let html = "";
    const queryChildren = {};
    const el = {
        tagName: tag,
        id: "", value: "", textContent: "", title: "", hidden: false,
        disabled: false, className: "", href: "", download: "",
        files: [], children: [], options: [], style: {}, dataset: {},
        classList: {
            add: (c) => classes.add(c),
            remove: (c) => classes.delete(c),
            toggle: (c) => (classes.has(c) ? classes.delete(c) : classes.add(c)),
            contains: (c) => classes.has(c)
        },
        addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
        removeEventListener() {},
        appendChild(child) {
            el.children.push(child);
            if (tag === "select") {
                // A plain <option>, or an <optgroup> whose options the real DOM
                // exposes through select.options — flatten the group's children.
                if (child.tagName === "optgroup" && Array.isArray(child.children)) {
                    child.children.forEach((o) => el.options.push(o));
                } else {
                    el.options.push(child);
                }
                if (el.options.length === 1) el.value = el.options[0].value; // the DOM does this
            }
            return child;
        },
        append(...nodes) { nodes.forEach((n) => el.appendChild(n)); },
        // buildAssignDeviceLists() clones row 1's options into rows 2 and 3.
        cloneNode(deep) {
            const copy = makeElement(tag);
            copy.value = el.value;
            copy.textContent = el.textContent;
            copy.title = el.title;
            copy.className = el.className;
            if (deep) el.children.forEach((c) => copy.appendChild(c.cloneNode(true)));
            return copy;
        },
        removeChild(child) {
            const i = el.children.indexOf(child);
            if (i !== -1) el.children.splice(i, 1);
            const j = el.options.indexOf(child);
            if (j !== -1) {
                el.options.splice(j, 1);
                if (!el.options.length) el.value = "";
            }
            return child;
        },
        setAttribute(name, value) { el[name] = value; },
        getAttribute(name) { return el[name] === undefined ? null : el[name]; },
        querySelector(selector) {
            const match = /^#([\w-]+)$/.exec(String(selector || ""));
            if (!match || html.indexOf('id="' + match[1] + '"') === -1) return null;
            if (!queryChildren[match[1]]) queryChildren[match[1]] = makeElement("span");
            return queryChildren[match[1]];
        },
        querySelectorAll() { return []; },
        focus() {}, blur() {}, remove() {},
        click() { fire(el, "click"); },
        getBoundingClientRect() { return { width: 0, height: 0, left: 0, top: 0 }; },
        _listeners: listeners
    };
    Object.defineProperty(el, "innerHTML", {
        get() { return html; },
        set(v) {
            html = String(v || "");
            if (!v) {
                el.children.length = 0;
                el.options.length = 0;
                Object.keys(queryChildren).forEach((key) => delete queryChildren[key]);
                if (tag === "select") el.value = "";
            }
        }
    });
    return el;
}

function fire(el, type, evt) {
    (el._listeners[type] || []).forEach((fn) => fn(evt || { target: el }));
}

function settle(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms || 0));
}

/**
 * makePage(opts) — one copy of the Storage page.
 *
 * opts.backends — IndexedDB backing maps (share across pages = reload)
 * opts.storage  — localStorage stub (share across pages = persisted bindings)
 *
 * Returns the element map, the published seams, the real modules and the
 * recorded calls (boot / exportDiskImage / mount provider / image errors).
 */
function makePage(opts) {
    const options = opts || {};
    const backends = options.backends || {};
    const storage = options.storage || makeStorage();
    const calls = {
        boot: [], exportDiskImage: [], provider: [], providerActive: new Set(),
        imageError: [], page: [], forget: []
    };
    const els = {};
    const documentListeners = {};

    const document = {
        readyState: "complete",          // init() runs
        body: makeElement("div"),
        documentElement: makeElement("div"),
        createElement: (tag) => makeElement(tag),
        getElementById(id) {
            if (!els[id]) {
                els[id] = makeElement(SELECT_IDS.indexOf(id) !== -1 ? "select" : "div");
            }
            return els[id];
        },
        addEventListener(type, fn) {
            (documentListeners[type] = documentListeners[type] || []).push(fn);
        },
        removeEventListener() {},
        querySelector() { return null; }
    };
    // The full-window drop overlay is gated on the Storage page being active.
    document.getElementById("page-storage").classList.add("active");

    // Row 1 carries the single source of the device list; init() clones it into
    // rows 2 and 3 (buildAssignDeviceLists), exactly like the real page. The
    // "— device —" entry comes first, as in pdp11.html (it means "detach").
    const emptyDevice = makeElement("option");
    emptyDevice.value = "";
    emptyDevice.textContent = "\u2014 device \u2014";
    document.getElementById("assign-device-1").appendChild(emptyDevice);
    DEVICES.forEach((d) => {
        const opt = makeElement("option");
        opt.value = d;
        opt.textContent = d;
        document.getElementById("assign-device-1").appendChild(opt);
    });

    let sandbox = null;
    const window = {
        addEventListener() {},
        removeEventListener() {},
        localStorage: storage,
        boot: (o) => { calls.boot.push(o); },
        switchPage: (p) => { calls.page.push(p); },
        QuickBoot: { consolePageFor: () => "console" },
        exportDiskImage: (url) => {
            calls.exportDiskImage.push({
                url: url,
                // Read the SANDBOX's DataLoader (the page's own), not a
                // test-scope binding: the exporter needs mounted base bytes.
                mountedAtCall: !!(sandbox && sandbox.DataLoader &&
                    sandbox.DataLoader.has(url))
            });
            return Promise.resolve(new Uint8Array([1, 2, 3]));
        },
        reportImageLoadError: (url, reason) => { calls.imageError.push({ url, reason }); },
        __yapdpMountProvider: (url) => {
            calls.provider.push(url);
            calls.providerActive.add(String(url));
        },
        __yapdpPrepareDiskImageReplacement: options.prepareDiskImageReplacement ||
            (() => Promise.resolve(null)),
        __yapdpReplaceMountProvider: options.replaceMountProvider || ((url) => {
            calls.provider.push(url);
            calls.providerActive.add(String(url));
        }),
        // The invalidation seam browser-machine.js publishes: without it a
        // drive keeps serving the medium cached by an earlier boot.
        __yapdpForgetDriveMounts: (drive) => { calls.forget.push(String(drive)); },
        // Model the browser-machine async pause/quiesce/retire lease. The unit
        // harness has no live DiskService; make lease acquisition/release visible.
        __yapdpRetireDiskImage: (url) => {
            calls.retire = (calls.retire || []).concat([String(url)]);
            return Promise.resolve(() => {
                calls.retireRelease = (calls.retireRelease || []).concat([String(url)]);
            });
        },
        // Shipped inventory the row dropdowns merge (media/manifest.json stand-in
        // for this unit test): a pristine bundled disk never imported by hand.
        __yapdpShippedMedia: ["rk1.dsk"]
    };
    window.window = window;
    window.document = document;

    sandbox = {
        window: window,
        document: document,
        console: console,
        indexedDB: makeIndexedDB(backends, options),
        setTimeout: setTimeout,
        clearTimeout: clearTimeout,
        setInterval: () => 0,            // must not keep the process alive
        clearInterval: () => {},
        Promise: Promise,
        Uint8Array: Uint8Array,
        Uint16Array: Uint16Array,
        ArrayBuffer: ArrayBuffer,
        Map: Map, Set: Set,
        Object: Object, Array: Array, JSON: JSON,
        String: String, Number: Number, Math: Math, Date: Date,
        Error: Error, RegExp: RegExp, isFinite: isFinite, parseInt: parseInt,
        Blob: function Blob(parts, config) { this.parts = parts; this.type = config && config.type; },
        URL: { createObjectURL: () => "blob:test", revokeObjectURL() {} }
    };
    sandbox.globalThis = sandbox;
    // Optional: the page's identity hasher. Real hosts provide
    // src/imagefingerprint.js; a suite that wants to drive the ASYNC mount path
    // (mountStoredImage) injects its own.
    if (options.imageFingerprint) sandbox.ImageFingerprint = options.imageFingerprint;
    vm.createContext(sandbox);

    // The real storage layer, in the page's own load order.
    ["dataloader.js", "mountmap.js", "drive-geometry.js", "diskstore.js", "media-lifecycle-lock.js", "dragdrop.js"]
        .forEach((file) => {
            vm.runInContext(fs.readFileSync(path.join(SRC_DIR, file), "utf8"), sandbox,
                { filename: "src/" + file });
        });
    if (options.failDiskClear) {
        sandbox.DiskStore.clear = () => Promise.reject(new Error("simulated overlay deletion failure"));
    }

    const page = {
        sandbox: sandbox,
        api: sandbox.window.yapdpExportList,
        calls: calls,
        backends: backends,
        storage: storage,
        el: (id) => document.getElementById(id),
        fire: fire,
        documentListeners: documentListeners,
        settle: () => settle(),
        loader: () => sandbox.DataLoader,
        mountMap: () => sandbox.MountMap,
        mountProvider: (url) => sandbox.window.__yapdpMountProvider(url),
        diskStore: () => sandbox.DiskStore,
        geometry: () => sandbox.DriveGeometry,
        libraryUrls() {
            // The empty "--mounted images--" placeholder is not an image.
            return page.el("mounted-select").options
                .map((o) => o.value).filter((v) => v !== "");
        },
        libraryLabels() {
            return page.el("mounted-select").options.map((o) => String(o.textContent));
        },
        selectLibrary(url) {
            const sel = page.el("mounted-select");
            sel.value = url;
            fire(sel, "change");
        },
        row(n) {
            return {
                image: page.el("assign-image-" + n),
                device: page.el("assign-device-" + n),
                toggle: page.el("assign-toggle-" + n),
                boot: page.el("assign-boot-" + n),
                anyway: page.el(n === 1 ? "assign-anyway-btn" : "assign-anyway-btn-" + n),
                warning: page.el(n === 1 ? "assign-warning" : "assign-warning-" + n)
            };
        },
        pick(n, url, drive) {
            const row = page.row(n);
            row.image.value = url;
            fire(row.image, "change");
            row.device.value = drive;
            fire(row.device, "change");
            return row;
        },
        importFiles(files) {
            const input = page.el("drop-file-input");
            input.files = files;
            fire(input, "change");
            input.value = "";
        },
        importTapeFiles(files) {
            // The Paper Tapes zone has its own input, but it feeds the SAME
            // processFiles() pipeline — the test pins that equivalence.
            const input = page.el("drop-file-input-ptap");
            input.files = files;
            fire(input, "change");
            input.value = "";
        }
    };
    return page;
}

function importFile(name, size, firstByte) {
    const bytes = new Uint8Array(size);
    bytes[0] = firstByte === undefined ? 0x42 : firstByte;
    return {
        name: name,
        arrayBuffer: () => Promise.resolve(bytes.buffer.slice(0))
    };
}

async function settlePage(page, rounds) {
    const n = rounds || 5;
    for (let i = 0; i < n; i++) await page.settle();
}

// --- the suite -------------------------------------------------------------

async function run() {
    const backends = {};
    const storage = makeStorage();

    // =====================================================================
    // 1. Import lands in the library, NOT in the machine
    // =====================================================================
    const page = makePage({ backends: backends, storage: storage });
    await settlePage(page);

    assert.strictEqual(page.libraryUrls().length, 0,
        "a fresh page starts with an empty library");

    page.importFiles([
        importFile("mine.dsk", RK05),
        importFile("rk5.dsk", RK05),
        importFile("tape.ptap", 64)
    ]);
    await settlePage(page);

    assert.deepStrictEqual(page.libraryUrls(), ["mine.dsk", "rk5.dsk"],
        "an imported disk image is listed in the library");
    assert.deepStrictEqual(page.loader().list(), ["tape.ptap"],
        "import must NOT auto-mount a disk image into DataLoader (the bytes " +
        "enter the machine when a Drive Assignment row mounts it); a .ptap " +
        "keeps the eager mount the PTR11 reader depends on");
    assert.strictEqual(page.el("mounted-count").textContent, "2 images",
        "the counter follows the library, not DataLoader");
    assert.strictEqual(page.api.userImages["mine.dsk"], true,
        "an imported image is marked as the operator's own file");
    assert.ok(backends["yapdp-images"] && backends["yapdp-images"].has("mine.dsk"),
        "the imported bytes are persisted to IndexedDB, which is what makes " +
        "the image survive a reload");

    page.selectLibrary("mine.dsk");
    const info = String(page.el("image-info").textContent);
    assert.ok(info.indexOf("mine") === 0,
        "the library selection shows the image name (extension dropped): " + info);
    assert.ok(/imported/.test(info),
        "and its provenance (an image that can be deleted says 'imported'): " + info);
    assert.ok(/0 changed blocks/.test(info),
        "and its changed-block count: " + info);
    assert.strictEqual(page.el("image-info").hidden, false,
        "the info line is visible while an image is selected");
    console.log("PASS 1: an import is listed in the library without being mounted");

    // =====================================================================
    // 2. The three assignment rows follow the library
    // =====================================================================
    for (let n = 1; n <= 3; n++) {
        const opts = page.el("assign-image-" + n).options.map((o) => o.value);
        assert.strictEqual(opts[0], "",
            "row " + n + " starts with the empty entry");
        for (const u of page.libraryUrls()) {
            assert.ok(opts.indexOf(u) !== -1,
                "row " + n + " offers every library image (" + u + "): " +
                JSON.stringify(opts));
        }
        assert.ok(opts.indexOf("rk1.dsk") !== -1,
            "row " + n + " also offers the shipped image (Shipped group): " +
            JSON.stringify(opts));
        assert.ok(page.el("assign-device-" + n).options.length > 1,
            "row " + n + " offers the emulated devices (rows 2/3 are cloned " +
            "from row 1 — one source of truth)");
    }
    // The operator's own images sit in one group above the shipped ones; the
    // label covers imported files AND locally changed (dirty) images.
    const ownGroup = page.el("assign-image-1").children
        .filter((c) => c.tagName === "optgroup")
        .map((c) => c.label);
    assert.strictEqual(ownGroup[0], "Imported/Changed",
        "the library images are grouped as Imported/Changed: " +
        JSON.stringify(ownGroup));

    page.pick(2, "rk5.dsk", "rk5");
    page.pick(3, "mine.dsk", "rk1");
    page.api.refreshMountedList();          // a rebuild must keep selections
    assert.strictEqual(page.row(2).image.value, "rk5.dsk",
        "row 2 keeps the selected image across a library rebuild");
    assert.strictEqual(page.row(2).device.value, "rk5",
        "and its device");
    assert.strictEqual(page.row(3).image.value, "mine.dsk",
        "row 3 keeps the selected image too");
    console.log("PASS 2: each of the three assignment slots can select a library image");

    // =====================================================================
    // 12. Geometry: a mismatch is refused unless "Assign anyway"
    // =====================================================================
    page.importFiles([importFile("big.dsk", 4096)]);
    await settlePage(page);

    let row = page.pick(3, "big.dsk", "rk0");
    const reason = page.geometry().check("rk0", 4096);
    assert.strictEqual(reason.ok, false,
        "a 4 KB image cannot fit an RK05 (geometry check says so)");
    assert.strictEqual(row.toggle.disabled, true,
        "Mount is withheld when the image does not fit the controller");
    assert.ok(String(row.warning.textContent).length > 0,
        "and the row explains why: " + row.warning.textContent);
    assert.strictEqual(row.anyway.hidden, false,
        "'Assign anyway' is offered for a size mismatch");
    assert.strictEqual(row.anyway.disabled, false,
        "and is pressable");

    fire(row.anyway, "click");
    await settlePage(page);
    assert.strictEqual(page.mountMap().get("rk0"), "big.dsk",
        "'Assign anyway' applies the binding the geometry check refused");

    // A persisted override must not be re-offered after a rebuild/reload: the
    // row holds the binding, so it is not "Assign anyway" again, and the row
    // stays actionable instead of being blocked by the geometry check again.
    page.api.refreshMountedList();
    assert.strictEqual(page.row(3).anyway.hidden, true,
        "a persisted Assign-anyway binding is not re-offered after a rebuild");
    assert.strictEqual(page.row(3).toggle.disabled, false,
        "and its row is actionable, not re-blocked by the geometry check");

    // Detach it again ("— device —" is the detach action).
    page.pick(3, "big.dsk", "");
    fire(page.row(3).toggle, "click");
    await settlePage(page);
    assert.strictEqual(page.mountMap().get("rk0"), undefined,
        "detaching through the row drops the binding");

    // A name that is not a drive's name (mine.dsk) is free to take any drive;
    // rk5.dsk would additionally clash with the drive it is named after, which
    // is covered on its own in section 16.
    row = page.pick(3, "mine.dsk", "rk0");
    assert.strictEqual(row.toggle.disabled, false,
        "an image whose size matches the controller can be mounted");
    assert.strictEqual(String(row.warning.textContent), "",
        "no warning for a matching image");
    assert.strictEqual(row.anyway.hidden, true,
        "'Assign anyway' stays hidden when there is nothing to override");
    console.log("PASS 12: incompatible drive geometry is refused, overridable by 'Assign anyway'");

    // =====================================================================
    // 4. Mount writes MountMap and persists it (slot 1: RK05 image → rk4)
    // =====================================================================
    // Boot must stay disabled until a real device is chosen: "— device —" is
    // not a target the machine can boot from.
    {
        const empty = page.pick(1, "mine.dsk", "");
        assert.strictEqual(empty.boot.disabled, true,
            "Boot is disabled while the device is \u2014 device \u2014");
    }
    row = page.pick(1, "mine.dsk", "rk4");
    assert.strictEqual(row.boot.disabled, false,
        "Boot is enabled once a real device is chosen");
    assert.strictEqual(row.toggle.disabled, false, "the row can be mounted");
    assert.strictEqual(row.toggle.textContent, "Mount",
        "an unbound image offers Mount");
    fire(row.toggle, "click");
    await settlePage(page);

    assert.strictEqual(page.mountMap().get("rk4"), "mine.dsk",
        "Mount writes the drive → image binding into MountMap");
    const persisted = JSON.parse(storage.getItem("yapdp.mountmap.v1") || "{}");
    assert.strictEqual(persisted.rk4, "mine.dsk",
        "and MountMap.save() persists the table");
    assert.strictEqual(page.loader().has("mine.dsk"), true,
        "Mounting an imported image pulls its stored bytes into DataLoader " +
        "(ensureMounted), although the import itself did not");
    assert.ok(page.libraryLabels().some((l) => l.indexOf("mine") === 0 &&
        l.indexOf("\u2192  RK4") !== -1),
        "the library label shows the drive binding: " + JSON.stringify(page.libraryLabels()));
    assert.strictEqual(page.row(1).image.disabled, true,
        "a bound row locks its image selector until Unmount");
    assert.strictEqual(page.row(1).device.disabled, true,
        "a bound row locks its device selector until Unmount");
    const boundOption = Array.from(page.row(2).image.options)
        .find((o) => o.value === "mine.dsk");
    assert.ok(boundOption && boundOption.disabled,
        "an image bound in another row cannot be selected again");
    console.log("PASS 4: assigning an image to a device writes and persists MountMap");

    // =====================================================================
    // 5. Unmount (from the Drive Assignment row) releases the drive, keeps
    //    the medium, and re-mounts on demand
    // =====================================================================
    // The library no longer carries a standalone Unmount button: the row's
    // toggle releases the drive (drops the MountMap binding) and takes the
    // bytes out of the machine, while the image stays in the library.
    row = page.pick(1, "mine.dsk", "rk4");
    assert.strictEqual(row.toggle.textContent, "Unmount",
        "an assigned and mounted image offers Unmount on its row");
    const unmountLock = page.sandbox.window.__yapdpMediaLifecycleLock;
    const releaseUnmount = await unmountLock.acquire();
    fire(row.toggle, "click");
    await settlePage(page, 4);
    assert.strictEqual(page.loader().has("mine.dsk"), true,
        "Unmount waits while a concurrent media lifecycle operation owns the lock");
    releaseUnmount();
    await settlePage(page, 8);

    assert.strictEqual(page.loader().has("mine.dsk"), false,
        "Unmount takes the medium out of the machine");
    assert.ok(page.libraryUrls().indexOf("mine.dsk") !== -1,
        "but the image stays in the library, selectable and mountable again");
    assert.strictEqual(page.mountMap().get("rk4"), undefined,
        "Unmount releases the drive (the MountMap binding is gone)");
    assert.strictEqual(page.api.userImages["mine.dsk"], true,
        "the stored copy and its ownership mark survive Unmount");
    assert.strictEqual(page.row(1).image.disabled, false,
        "Unmount unlocks the row's selectors again");
    assert.strictEqual(page.row(1).device.value, "",
        "Unmount clears the row's device back to \u2014 device \u2014");
    assert.strictEqual(page.row(1).boot.disabled, true,
        "Boot is disabled while the released row shows \u2014 device \u2014");

    // Re-mount from the row: the image is in the library, not in DataLoader.
    row = page.pick(1, "mine.dsk", "rk4");
    fire(row.toggle, "click");
    await settlePage(page);
    assert.strictEqual(page.loader().has("mine.dsk"), true,
        "an unmounted image is re-mounted on demand from the stored catalog");
    assert.strictEqual(page.mountMap().get("rk4"), "mine.dsk",
        "Mount re-binds the drive after Unmount released it");
    console.log("PASS 5: Unmount releases the drive, keeps the image and can be reused");

    // =====================================================================
    // 6. Boot from an assigned device calls boot({device})
    // =====================================================================
    row = page.pick(2, "rk5.dsk", "rk5");
    assert.strictEqual(row.boot.disabled, false, "Boot is offered for a valid row");
    assert.strictEqual(row.boot.title.indexOf("RK5") !== -1, true,
        "the Boot tooltip names the device it will use");
    fire(row.boot, "click");
    await settlePage(page);

    assert.strictEqual(page.calls.boot.length, 1,
        "pressing Boot starts the machine exactly once");
    assert.strictEqual(page.calls.boot[0].device, "rk5",
        "Boot passes the selected device to window.boot (the new optional " +
        "boot({device}) parameter)");
    assert.strictEqual(Object.keys(page.calls.boot[0]).length, 1,
        "and nothing else (the boot token is the only thing the page decides)");
    assert.deepStrictEqual(page.calls.page, ["console"],
        "Boot switches to the console page so the operator watches it boot");
    assert.strictEqual(page.mountMap().get("rk5"), "rk5.dsk",
        "and the row is applied before the machine restarts");

    // A machine standing switched OFF must come up with the panel: the row
    // boot powers the machine on BEFORE boot({device}), the same contract as
    // the Quick Boot wizard (skipAutoBoot: boot({device}) is this start).
    // A machine already powered (or LOCKed) keeps its key position.
    {
        const order = [];
        const hostBoot = page.sandbox.window.boot;
        page.sandbox.panel = { powerSwitch: -1 };
        page.sandbox.window.applyMachinePower = (on, skip) => {
            order.push(["power", on, skip]);
            page.sandbox.panel.powerSwitch = on ? 0 : -1;
        };
        page.sandbox.window.boot = (o) => {
            order.push(["boot", o.device]);
            hostBoot(o);
        };
        fire(page.row(2).boot, "click");
        await settlePage(page);
        assert.deepStrictEqual(order, [["power", true, true], ["boot", "rk5"]],
            "a powered-off machine is powered on (with skipAutoBoot) before boot({device})");

        order.length = 0;
        page.sandbox.panel.powerSwitch = 1; // LOCK: already powered
        fire(page.row(2).boot, "click");
        await settlePage(page);
        assert.deepStrictEqual(order, [["boot", "rk5"]],
            "an already powered or LOCKed machine keeps its key position");
        page.sandbox.window.boot = hostBoot;
    }
    console.log("PASS 6: Boot applies the row and calls boot({device})");

    // =====================================================================
    // 7. Changed-block stats use changedBlockCount (saved + pending)
    // =====================================================================
    const DiskStore = page.diskStore();
    const block = (n) => {
        const words = new Uint16Array(8);
        words[0] = n;                       // distinct payload per block
        return words;
    };
    const controlBlock = { url: "rk5.dsk", cache: [block(1), block(2), block(3)] };
    DiskStore.markDirty(controlBlock, 0);
    DiskStore.markDirty(controlBlock, 1);

    assert.strictEqual(DiskStore.dirtyBlockCount("rk5.dsk"), 0,
        "nothing has been FLUSHED yet, so the saved-only count is still 0");
    assert.strictEqual(DiskStore.changedBlockCount("rk5.dsk"), 2,
        "but the Storage stat counts the blocks that CHANGED, including the " +
        "ones still pending in memory — that is why it must not use " +
        "dirtyBlockCount");
    page.selectLibrary("rk5.dsk");
    assert.ok(/2 changed blocks/.test(String(page.el("image-info").textContent)),
        "the info line shows the changed-block count: " +
        page.el("image-info").textContent);

    await DiskStore.flush("rk5.dsk");
    DiskStore.markDirty(controlBlock, 2);

    assert.strictEqual(DiskStore.dirtyBlockCount("rk5.dsk"), 2,
        "after the flush two blocks are persisted...");
    assert.strictEqual(DiskStore.changedBlockCount("rk5.dsk"), 3,
        "...and the union with the third (pending) block is 3");
    page.selectLibrary("rk5.dsk");
    assert.ok(/3 changed blocks/.test(String(page.el("image-info").textContent)),
        "the stat reports the union, so it stays truthful between a write and " +
        "the next flush: " + page.el("image-info").textContent);
    console.log("PASS 7: changed-block stats use changedBlockCount, not dirtyBlockCount");

    // =====================================================================
    // 8. Export with pending AND persisted changes goes through
    //    window.exportDiskImage
    // =====================================================================
    page.api.refreshExportList();
    const exportOpts = page.el("downLoadSelect").options
        .filter((o) => o.value === "rk5.dsk");
    assert.strictEqual(exportOpts.length, 1,
        "an image with changes is offered for export");
    // The drive marker stays in the export label too (imageLabel), so the row
    // says both WHAT it is bound to and WHY it can be saved.
    assert.strictEqual(exportOpts[0].textContent,
        "rk5  \u2192  RK5  (3 blocks changed)",
        "the export label counts the same union (pending + persisted)");

    page.selectLibrary("rk5.dsk");
    assert.strictEqual(page.el("download-btn").disabled, false,
        "Download is enabled for an image with something to save");
    fire(page.el("download-btn"), "click");
    await settlePage(page);

    assert.strictEqual(page.calls.exportDiskImage.length, 1,
        "Download exports exactly one image");
    assert.strictEqual(page.calls.exportDiskImage[0].url, "rk5.dsk",
        "through window.exportDiskImage with the library selection");
    assert.strictEqual(page.calls.exportDiskImage[0].mountedAtCall, true,
        "the base image is mounted before the export (an imported image may " +
        "live in the library only)");
    console.log("PASS 8: exporting an image with pending and persisted changes " +
        "uses window.exportDiskImage");

    // =====================================================================
    // 9. Reset image / Reset all clear the saved changes
    // =====================================================================
    page.selectLibrary("rk5.dsk");
    assert.strictEqual(page.el("persist-reset").disabled, false,
        "Reset image is offered for the library selection");
    fire(page.el("persist-reset"), "click");
    await settlePage(page);

    assert.strictEqual(DiskStore.changedBlockCount("rk5.dsk"), 0,
        "Reset image discards every saved and pending block of that image");
    assert.ok(/0 changed blocks/.test(String(page.el("image-info").textContent)),
        "the info line follows the reset");

    DiskStore.markDirty(controlBlock, 0);
    assert.strictEqual(DiskStore.changedBlockCount("rk5.dsk"), 1,
        "a new guest write is pending again");
    fire(page.el("persist-reset-all"), "click");
    await settlePage(page);

    assert.strictEqual(DiskStore.changedBlockCount("rk5.dsk"), 0,
        "Reset all discards the changes of every image (DiskStore.clearAll)");
    assert.strictEqual(page.el("persist-count").textContent, "",
        "and the counter clears");

    // Reset owns the shared lifecycle lock across flush/cache-drop and overlay
    // clear. While another lifecycle operation holds the lock, neither clear
    // operation may begin.
    {
        const lock = page.sandbox.window.__yapdpMediaLifecycleLock;
        const release = await lock.acquire();
        const originalClear = DiskStore.clear;
        let clearCalls = 0;
        DiskStore.clear = function (url) {
            clearCalls++;
            return originalClear.call(DiskStore, url);
        };
        page.selectLibrary("rk5.dsk");
        fire(page.el("persist-reset"), "click");
        await settlePage(page, 4);
        assert.strictEqual(clearCalls, 0,
            "Reset image waits for the lifecycle lock before clearing its overlay");
        release();
        await settlePage(page, 8);
        assert.strictEqual(clearCalls, 1,
            "Reset image clears after it acquires the lifecycle lock");
        DiskStore.clear = originalClear;

        const releaseAll = await lock.acquire();
        const originalClearAll = DiskStore.clearAll;
        let clearAllCalls = 0;
        DiskStore.clearAll = function () {
            clearAllCalls++;
            return originalClearAll.call(DiskStore);
        };
        fire(page.el("persist-reset-all"), "click");
        await settlePage(page, 4);
        assert.strictEqual(clearAllCalls, 0,
            "Reset all waits for the lifecycle lock before clearing overlays");
        releaseAll();
        await settlePage(page, 8);
        assert.strictEqual(clearAllCalls, 1,
            "Reset all clears after it acquires the lifecycle lock");
        DiskStore.clearAll = originalClearAll;
    }
    console.log("PASS 9b: Reset image and Reset all serialize with media deletion");

    // =====================================================================
    // 14. An auto-loaded image with saved writes is selectable for Reset
    // =====================================================================
    // 2.11BSD can auto-load (and write to) a bundled image like rp2.dsk without
    // the operator importing or mounting it. Its saved blocks must keep it in
    // the library so Reset image / Download still reach it.
    {
        const auto = { url: "rp2.dsk", cache: [block(9)] };
        DiskStore.markDirty(auto, 0);
        await DiskStore.flush("rp2.dsk");
        page.api.refreshMountedList();
        assert.ok(page.libraryUrls().indexOf("rp2.dsk") !== -1,
            "an image with saved guest writes is listed even when it was " +
            "auto-loaded and never imported");
        page.selectLibrary("rp2.dsk");
        assert.strictEqual(page.el("persist-reset").disabled, false,
            "Reset image is offered for the auto-loaded image");
        fire(page.el("persist-reset"), "click");
        await settlePage(page);
        assert.strictEqual(DiskStore.changedBlockCount("rp2.dsk"), 0,
            "Reset cleared the saved write-back blocks of the auto-loaded image");
        assert.ok(page.libraryUrls().indexOf("rp2.dsk") === -1,
            "the clean, unimported image leaves the library again");
    }
    console.log("PASS 14: an auto-loaded image with saved writes is reset " +
        "from the library");

    // =====================================================================
    // 15. A pristine shipped image is offered in the row, library untouched
    // =====================================================================
    {
        const img1 = page.row(1).image;
        const shippedOpt = Array.from(img1.options).find((o) => o.value === "rk1.dsk");
        assert.ok(shippedOpt,
            "a shipped bundle image (rk1.dsk) is offered in the row's image list");
        assert.ok(page.libraryUrls().indexOf("rk1.dsk") === -1,
            "the library is unchanged: rk1.dsk appears only in Shipped");
        const picked = page.pick(1, "rk1.dsk", "rk1");
        assert.strictEqual(picked.image.value, "rk1.dsk",
            "the shipped image can be selected for an assignment");
        // Leave no residue for the following sections.
        page.row(1).image.value = "";
        page.row(1).device.value = "";
        page.api.refreshMountedList();
    }
    console.log("PASS 15: a pristine shipped image is assignable from the row");

    // =====================================================================
    // 10. Delete: withheld while assigned, then the explicit erase
    // =====================================================================
    page.selectLibrary("mine.dsk");
    assert.strictEqual(page.el("mounted-delete").disabled, true,
        "Delete is withheld while the image is assigned to a drive " +
        "(detaching it is the operator's decision, not a silent side effect)");
    assert.ok(/Assigned to RK4/.test(String(page.el("mounted-delete").title)),
        "and the reason names the drive: " + page.el("mounted-delete").title);

    page.pick(1, "mine.dsk", "");
    fire(page.row(1).toggle, "click");
    await settlePage(page);
    assert.strictEqual(page.mountMap().get("rk4"), undefined,
        "detaching from the row removes the binding");

    page.selectLibrary("mine.dsk");
    assert.strictEqual(page.el("mounted-delete").disabled, false,
        "once detached, Delete is offered again");
    fire(page.el("mounted-delete"), "click");
    await settlePage(page);

    const dialog = page.sandbox.document.body.children
        .filter((c) => c.id === "imagedelete-overlay")[0];
    assert.ok(dialog, "Delete opens a confirmation dialog");
    assert.strictEqual(dialog.classList.contains("visible"), true,
        "and the dialog is visible");
    fire(dialog, "click", { target: { getAttribute: () => "delete" } });
    await settlePage(page, 8);

    assert.deepStrictEqual(page.calls.retire, ["mine.dsk"],
        "Delete first retires and quiesces the detached disk provider");
    assert.deepStrictEqual(page.calls.retireRelease, ["mine.dsk"],
        "the emulation pause lease is released after persistent deletion");
    assert.ok(page.libraryUrls().indexOf("mine.dsk") === -1,
        "the deleted image leaves the library");
    assert.strictEqual(page.api.userImages["mine.dsk"], undefined,
        "its ownership mark is dropped");
    assert.strictEqual(backends["yapdp-images"].has("mine.dsk"), false,
        "its stored bytes are erased from IndexedDB");
    assert.strictEqual(page.loader().has("mine.dsk"), false,
        "and it is no longer mounted");

    // A bundled/network image has no stored copy: Delete stays disabled.
    page.loader().mount("rk1.dsk", new Uint8Array(1024), "network");
    page.api.refreshMountedList();
    page.selectLibrary("rk1.dsk");
    assert.strictEqual(page.el("mounted-delete").disabled, true,
        "a bundled image cannot be deleted (there is nothing of the " +
        "operator's to erase)");
    assert.ok(/Only an image you imported/.test(String(page.el("mounted-delete").title)),
        "and the tooltip says why: " + page.el("mounted-delete").title);
    console.log("PASS 10: Delete is gated while assigned and erases the stored copy");

    // =====================================================================
    // 11. Delete failure: dialog stays open, catalogue is retained, lease released
    // =====================================================================
    const failurePage = makePage();
    await settlePage(failurePage);
    failurePage.importFiles([importFile("failure.dsk", RK05)]);
    await settlePage(failurePage);
    // Let import's intentional stale-overlay cleanup succeed. Inject the
    // failure only for the subsequent explicit Delete operation.
    let overlayClearAttempts = 0;
    failurePage.sandbox.DiskStore.clear = () => {
        overlayClearAttempts++;
        return overlayClearAttempts === 1
            ? Promise.reject(new Error("simulated overlay deletion failure"))
            : Promise.resolve();
    };
    failurePage.selectLibrary("failure.dsk");
    fire(failurePage.el("mounted-delete"), "click");
    await settlePage(failurePage);
    const failureDialog = failurePage.sandbox.document.body.children
        .filter((c) => c.id === "imagedelete-overlay")[0];
    assert.ok(failureDialog, "failure case opens the delete dialog");
    fire(failureDialog, "click", { target: { getAttribute: () => "delete" } });
    await settlePage(failurePage, 8);
    assert.strictEqual(failureDialog.classList.contains("visible"), true,
        "the dialog remains open when persistent overlay deletion fails");
    assert.ok(/Could not delete failure\.dsk/.test(String(
        failureDialog.querySelector("#imagedelete-warn").textContent)),
        "the dialog presents the deletion failure");
    assert.ok(failurePage.libraryUrls().indexOf("failure.dsk") !== -1,
        "failed deletion keeps the image in the library");
    assert.strictEqual(failurePage.backends["yapdp-images"].has("failure.dsk"), true,
        "the base image is restored when overlay deletion fails");
    assert.deepStrictEqual(failurePage.calls.retireRelease, ["failure.dsk"],
        "the emulation pause lease is released after a failed delete");
    assert.strictEqual(failureDialog.querySelector("#imagedelete-confirm").disabled, false,
        "the operator can retry after the error");

    // The failed attempt must be recoverable: a later successful retry removes
    // both stores and the catalogue entry rather than getting stuck half-deleted.
    fire(failureDialog, "click", { target: { getAttribute: () => "delete" } });
    await settlePage(failurePage, 8);
    assert.strictEqual(failureDialog.classList.contains("visible"), false,
        "a successful retry closes the confirmation dialog");
    assert.strictEqual(failurePage.backends["yapdp-images"].has("failure.dsk"), false,
        "the successful retry deletes the restored base image");
    assert.strictEqual(failurePage.libraryUrls().indexOf("failure.dsk"), -1,
        "the successful retry removes the image from the library");
    assert.deepStrictEqual(failurePage.calls.retireRelease, ["failure.dsk", "failure.dsk"],
        "each attempt releases its pause lease exactly once");
    console.log("PASS 11: failed Delete restores bytes and a retry completes deletion");

    // =====================================================================
    // 11a. Delete compensation snapshots bytes after queued imports finish
    // =====================================================================
    {
        const queuedPage = makePage();
        await settlePage(queuedPage);
        queuedPage.importFiles([importFile("queued-reimport.dsk", RK05, 0x42)]);
        await settlePage(queuedPage, 8);

        let finishReimportClear;
        let clearAttempts = 0;
        queuedPage.sandbox.DiskStore.clear = () => {
            clearAttempts++;
            if (clearAttempts === 1) {
                return new Promise((resolve) => { finishReimportClear = resolve; });
            }
            if (clearAttempts === 2) {
                return Promise.reject(new Error("simulated delete overlay failure"));
            }
            return Promise.resolve();
        };
        queuedPage.importFiles([importFile("queued-reimport.dsk", RK05, 0x99)]);
        await settlePage(queuedPage, 5);
        assert.strictEqual(typeof finishReimportClear, "function",
            "the replacement import owns the lifecycle lock while clearing its prior overlay");

        queuedPage.selectLibrary("queued-reimport.dsk");
        fire(queuedPage.el("mounted-delete"), "click");
        await settlePage(queuedPage);
        const queuedDialog = queuedPage.sandbox.document.body.children
            .filter((c) => c.id === "imagedelete-overlay")[0];
        fire(queuedDialog, "click", { target: { getAttribute: () => "delete" } });
        await settlePage(queuedPage, 4);
        assert.deepStrictEqual(queuedPage.calls.retire || [], [],
            "delete cannot retire the image before the earlier import releases the lock");

        finishReimportClear();
        await settlePage(queuedPage, 12);
        const restoredBytes = new Uint8Array(
            queuedPage.backends["yapdp-images"].get("queued-reimport.dsk"));
        assert.strictEqual(restoredBytes[0], 0x99,
            "if overlay deletion then fails, compensation restores the latest imported bytes, not the pre-import copy");
        assert.strictEqual(queuedDialog.classList.contains("visible"), true,
            "the failed delete remains retryable after compensation");
        assert.deepStrictEqual(queuedPage.calls.retireRelease, ["queued-reimport.dsk"],
            "the delete pause lease is released after the failed compensation path");
        console.log("PASS 11a: queued import completes before delete captures compensation bytes");
    }

    // =====================================================================
    // 11b. Snapshot media mutation waits until destructive deletion completes
    // =====================================================================
    {
        const racePage = makePage();
        await settlePage(racePage);
        racePage.importFiles([importFile("racing-delete.dsk", RK05)]);
        await settlePage(racePage);
        let finishOverlayClear;
        racePage.sandbox.DiskStore.clear = () => new Promise((resolve) => {
            finishOverlayClear = resolve;
        });
        racePage.selectLibrary("racing-delete.dsk");
        fire(racePage.el("mounted-delete"), "click");
        await settlePage(racePage);
        const raceDialog = racePage.sandbox.document.body.children
            .filter((c) => c.id === "imagedelete-overlay")[0];
        fire(raceDialog, "click", { target: { getAttribute: () => "delete" } });
        await settlePage(racePage);
        assert.strictEqual(typeof finishOverlayClear, "function",
            "deletion holds the shared lifecycle lock while asynchronous persistence is pending");

        // Snapshot restore acquires the SAME lock before preflight and retains
        // it through MountMap/provider application. Its media mutation must
        // queue rather than interleave with the in-flight delete.
        let restoreEntered = false;
        const restore = racePage.sandbox.window.__yapdpMediaLifecycleLock.acquire()
            .then((release) => {
                restoreEntered = true;
                racePage.mountMap().set("rk3", "racing-delete.dsk");
                racePage.mountMap().save(racePage.storage);
                racePage.mountProvider("racing-delete.dsk");
                release();
            });
        await Promise.resolve();
        assert.strictEqual(restoreEntered, false,
            "restore cannot register a provider while deletion owns the lifecycle lock");
        assert.strictEqual(racePage.calls.providerActive.has("racing-delete.dsk"), false,
            "no concurrent restore provider is visible during the delete transaction");

        finishOverlayClear();
        await settlePage(racePage, 8);
        await restore;
        assert.strictEqual(restoreEntered, true,
            "restore proceeds after deletion releases the lifecycle lock");
        assert.strictEqual(racePage.mountMap().get("rk3"), "racing-delete.dsk",
            "the later restore wins in the serialized delete-then-restore order");
        assert.strictEqual(racePage.calls.providerActive.has("racing-delete.dsk"), true,
            "the provider is registered by the later restore, not during deletion");
        assert.deepStrictEqual(racePage.calls.forget, [],
            "delete sees no raced binding to invalidate; restore applies its own binding afterward");
        assert.strictEqual(racePage.libraryUrls().indexOf("racing-delete.dsk"), -1,
            "the persistent library deletion completes before the later restore operation");
        assert.deepStrictEqual(racePage.calls.retireRelease, ["racing-delete.dsk"],
            "the browser pause lease is released before the queued restore enters");
        console.log("PASS 11b: snapshot media mutation serializes after destructive deletion");
    }

    // =====================================================================
    // 12. Import must not replace an image when stale-overlay retirement fails
    // =====================================================================
    const importFailurePage = makePage({ failDiskClear: true });
    await settlePage(importFailurePage);
    importFailurePage.importFiles([importFile("blocked-import.dsk", RK05)]);
    await settlePage(importFailurePage, 8);
    assert.ok(importFailurePage.libraryUrls().indexOf("blocked-import.dsk") === -1,
        "an import is not published to the library when old overlay retirement fails");
    assert.strictEqual(importFailurePage.api.userImages["blocked-import.dsk"], undefined,
        "the failed replacement is not marked as an operator-owned image");
    assert.strictEqual(importFailurePage.loader().has("blocked-import.dsk"), false,
        "the replacement bytes are not mounted after overlay retirement fails");
    assert.strictEqual(
        (importFailurePage.backends["yapdp-images"] || new Map()).has("blocked-import.dsk"),
        false,
        "the replacement bytes are not persisted after overlay retirement fails");
    assert.deepStrictEqual(importFailurePage.calls.imageError.map((item) => item.url),
        ["blocked-import.dsk"],
        "the import failure is reported through the image error seam");
    console.log("PASS 12: failed overlay retirement prevents an unsafe image replacement");

    // =====================================================================
    // 13. Import waits for the shared media lifecycle lock
    // =====================================================================
    {
        const importPage = makePage();
        await settlePage(importPage);
        const releaseLifecycle = await importPage.sandbox.window
            .__yapdpMediaLifecycleLock.acquire();
        importPage.importFiles([importFile("serialized-import.dsk", RK05)]);
        await settlePage(importPage, 8);
        assert.strictEqual(importPage.libraryUrls().indexOf("serialized-import.dsk"), -1,
            "an import cannot publish its library entry while another lifecycle operation owns the lock");
        assert.strictEqual(
            (importPage.backends["yapdp-images"] || new Map()).has("serialized-import.dsk"),
            false,
            "an import cannot persist bytes before it acquires the shared lock");

        // Model the restore that currently owns the lock: it mounts the URL
        // and registers the provider before the queued import can enter.
        importPage.loader().mount("serialized-import.dsk",
            new Uint8Array(RK05).fill(0x11), "embedded");
        importPage.mountProvider("serialized-import.dsk");
        const providerCallsAfterRestore = importPage.calls.provider.length;
        releaseLifecycle();
        await settlePage(importPage, 8);
        assert.ok(importPage.libraryUrls().indexOf("serialized-import.dsk") !== -1,
            "the queued import completes after the lifecycle lock is released");
        assert.strictEqual(importPage.calls.provider.length, providerCallsAfterRestore + 1,
            "the import observes the restore-mounted URL and registers/replaces its provider under the lock");
        assert.strictEqual(importPage.loader().get("serialized-import.dsk")[0], 0x42,
            "the import replaces the bytes mounted by the earlier restore, rather than leaving stale DataLoader bytes");
        console.log("PASS 13: media import serializes after restore and rechecks residency inside the lock");
    }

    // =====================================================================
    // 14. Same-URL import waits for the old provider flush/lease before replacement
    // =====================================================================
    {
        const events = [];
        let finishPreparation;
        const replacementPage = makePage({
            prepareDiskImageReplacement: (url) => {
                events.push("prepare:" + url);
                return new Promise((resolve) => {
                    finishPreparation = () => resolve(() => events.push("release:" + url));
                });
            },
            replaceMountProvider: (url) => {
                events.push("replace:" + url);
                replacementPagePlaceholder.calls.provider.push(url);
            }
        });
        // The callback above is invoked only after the new base bytes have
        // been persisted. Capture the page through a stable outer reference.
        const replacementPagePlaceholder = replacementPage;
        await settlePage(replacementPage);
        replacementPage.loader().mount("same-image.dsk", new Uint8Array(RK05).fill(0x11));
        replacementPage.importFiles([importFile("same-image.dsk", RK05, 0x42)]);
        await settlePage(replacementPage, 3);

        assert.deepStrictEqual(events, ["prepare:same-image.dsk"],
            "the import must wait for the old-provider preparation before clearing/persisting/replacing");
        assert.strictEqual(
            (replacementPage.backends["yapdp-images"] || new Map()).has("same-image.dsk"),
            false,
            "the new base image is not persisted while the old provider flush is unresolved");
        assert.strictEqual(replacementPage.loader().get("same-image.dsk")[0], 0x11,
            "the old mounted bytes remain visible until the replacement handshake completes");

        finishPreparation();
        await settlePage(replacementPage, 10);
        assert.strictEqual(replacementPage.loader().get("same-image.dsk")[0], 0x42,
            "the new base bytes become visible after the old provider flush and overlay cleanup");
        assert.ok(events.indexOf("replace:same-image.dsk") > events.indexOf("prepare:same-image.dsk"),
            "the new provider is installed after preparation");
        assert.ok(events.indexOf("release:same-image.dsk") > events.indexOf("replace:same-image.dsk"),
            "the guest pause lease is released only after provider replacement");
        console.log("PASS 14: Storage import waits for old-provider flush before replacing same-URL media");
    }

    // =====================================================================
    // 15. Same-URL replacement: provider-install failure splits persisted and live state
    // =====================================================================
    {
        const failedBackends = {};
        const failedPage = makePage({
            backends: failedBackends,
            replaceMountProvider: () => {
                throw new Error("simulated provider installation failure");
            }
        });
        await settlePage(failedPage);
        failedPage.importFiles([importFile("replace-failure.dsk", RK05, 0x11)]);
        await settlePage(failedPage, 8);
        const oldBytes = new Uint8Array(RK05).fill(0x11);
        failedPage.loader().mount("replace-failure.dsk", oldBytes);
        failedPage.importFiles([importFile("replace-failure.dsk", RK05, 0x42)]);
        await settlePage(failedPage, 12);

        const persisted = new Uint8Array(failedBackends["yapdp-images"].get("replace-failure.dsk"));
        assert.strictEqual(persisted[0], 0x42,
            "the base-image write commits before provider installation is attempted");
        assert.strictEqual(failedPage.loader().get("replace-failure.dsk")[0], 0x11,
            "a provider-install failure leaves the old DataLoader medium live");
        assert.ok(failedPage.calls.imageError.some(item =>
            String(item.reason).indexOf("provider installation failure") !== -1),
            "the import reports the provider-install failure");
        console.log("PASS 15: characterize partial same-URL replacement when provider installation fails");
    }

    // =====================================================================
    // 16. Same-URL replacement: ordinary dbPut swallows a transaction failure
    // =====================================================================
    {
        const failedBackends = {};
        let failWrites = false;
        const failedPage = makePage({
            backends: failedBackends,
            failPut: (database, key) =>
                failWrites && database === "yapdp-images" && key === "put-failure.dsk"
        });
        await settlePage(failedPage);
        failedPage.importFiles([importFile("put-failure.dsk", RK05, 0x11)]);
        await settlePage(failedPage, 8);
        failedPage.loader().mount("put-failure.dsk", new Uint8Array(RK05).fill(0x11));
        failWrites = true;
        failedPage.importFiles([importFile("put-failure.dsk", RK05, 0x42)]);
        await settlePage(failedPage, 12);

        const persisted = new Uint8Array(failedBackends["yapdp-images"].get("put-failure.dsk"));
        assert.strictEqual(persisted[0], 0x11,
            "the injected IndexedDB transaction failure leaves the old persisted base bytes");
        assert.strictEqual(failedPage.loader().get("put-failure.dsk")[0], 0x42,
            "the current import path still mounts the new bytes in memory");
        assert.strictEqual(failedPage.calls.imageError.length, 0,
            "dbPut resolves on transaction error, so the import does not report the persistence failure");
        console.log("PASS 16: characterize swallowed base-image persistence failure during replacement");
    }

    
    // =====================================================================
    // 17. Same-URL replacement: old-provider preparation failure is fail-closed
    // =====================================================================
    {
        const failedBackends = {};
        const events = [];
        let failPreparation = false;
        const failedPage = makePage({
            backends: failedBackends,
            prepareDiskImageReplacement: (url) => {
                events.push("prepare:" + url);
                return failPreparation
                    ? Promise.reject(new Error("simulated old-provider flush failure"))
                    : Promise.resolve(null);
            },
            replaceMountProvider: (url) => events.push("replace:" + url)
        });
        await settlePage(failedPage);
        failedPage.importFiles([importFile("prepare-failure.dsk", RK05, 0x11)]);
        await settlePage(failedPage, 8);
        failedPage.loader().mount("prepare-failure.dsk", new Uint8Array(RK05).fill(0x11));

        // Preparation is requested for every import. Fail only the second,
        // same-URL import so the fixture really starts with a persisted image.
        failPreparation = true;
        events.length = 0;
        failedPage.importFiles([importFile("prepare-failure.dsk", RK05, 0x42)]);
        await settlePage(failedPage, 12);

        const persisted = new Uint8Array(
            failedBackends["yapdp-images"].get("prepare-failure.dsk")
        );
        assert.strictEqual(persisted[0], 0x11,
            "a failed old-provider preparation leaves the persisted base image unchanged");
        assert.strictEqual(failedPage.loader().get("prepare-failure.dsk")[0], 0x11,
            "a failed old-provider preparation leaves the live DataLoader medium unchanged");
        assert.deepStrictEqual(events, ["prepare:prepare-failure.dsk"],
            "overlay clearing and provider replacement are not attempted after preparation fails");
        assert.ok(failedPage.calls.imageError.some(item =>
            String(item.reason).indexOf("old-provider flush failure") !== -1),
            "the import reports the preparation failure");
        console.log("PASS 17: fail closed when old-provider preparation fails");
    }

    // =====================================================================
    // 2. Reload: the library is rebuilt from persisted storage
    // =====================================================================
    const reloaded = makePage({ backends: backends, storage: storage });
    await settlePage(reloaded);

    assert.ok(reloaded.libraryUrls().indexOf("rk5.dsk") !== -1,
        "the imported image is back in the library after a reload");
    assert.ok(reloaded.libraryUrls().indexOf("mine.dsk") === -1,
        "a deleted image does not come back");
    assert.strictEqual(reloaded.loader().has("rk5.dsk"), true,
        "init() re-mounts the persisted catalog (docs/manual/storage.md: an " +
        "image is back in the machine on the next launch)");
    assert.ok(reloaded.libraryLabels().some((l) => l.indexOf("rk5") === 0 &&
        l.indexOf("\u2192  RK5") !== -1),
        "the drive binding persisted with MountMap and is shown again: " +
        JSON.stringify(reloaded.libraryLabels()));
    assert.strictEqual(reloaded.row(1).image.value, "rk5.dsk",
        "and the assignment row is pre-filled from the restored table");
    assert.strictEqual(reloaded.row(1).device.value, "rk5",
        "with the drive it is bound to");
    console.log("PASS 2: the library survives a page reload");

    // =====================================================================
    // 11. Restore: refreshMountedList is the seam snapshots.js calls
    // =====================================================================
    // A state carries its own mount table and its own image payload. The
    // snapshot layer applies the table (state-mountmap.test.js pins the order
    // relative to restoreDevices) and then asks Storage to rebuild the lists.
    const restored = makePage({ backends: {}, storage: makeStorage() });
    await settlePage(restored);
    assert.strictEqual(typeof restored.api.refreshMountedList, "function",
        "window.yapdpExportList.refreshMountedList is the post-restore seam");

    restored.mountMap().applySnapshot({ rp1: "mine.dsk" });
    restored.loader().mount("mine.dsk", new Uint8Array(RK05), "embedded");
    restored.api.refreshMountedList();

    assert.ok(restored.libraryUrls().indexOf("mine.dsk") !== -1,
        "the image a state mounted is listed on Storage");
    assert.ok(restored.libraryLabels().some((l) => l.indexOf("mine") === 0 &&
        l.indexOf("\u2192  RP1") !== -1),
        "with the binding the state carried: " + JSON.stringify(restored.libraryLabels()));
    assert.strictEqual(restored.row(1).image.value, "mine.dsk",
        "and the assignment row shows the restored drive → image pair");
    assert.strictEqual(restored.row(1).device.value, "rp1",
        "so the operator sees the machine the state describes");
    console.log("PASS 11: after a restore, refreshMountedList rebuilds the " +
        "library and the assignment rows");

    // =====================================================================
    // 16. A device-named image clashes with its home drive unless confirmed
    // =====================================================================
    // rk0.dsk / rk2.dsk are the media their drives read BY FILE NAME, even
    // with an empty MountMap (MountMap.urlFor falls back to the historical
    // template). Mounting such an image on another drive means one cartridge
    // behind two devices — one shared cache and one shared write-back set. It
    // must never happen silently, but an operator may still want it (a
    // hand-made rk0.dsk used as a spare RK1 pack), so it is an "Assign anyway"
    // decision, exactly like a geometry mismatch.
    {
        page.importFiles([importFile("rk2.dsk", RK05)]);
        await settlePage(page);

        const clash = page.pick(3, "rk2.dsk", "rk1");
        assert.strictEqual(clash.toggle.disabled, true,
            "rk2.dsk is not mounted on rk1 without a word: its file name makes " +
            "it the medium RK2 reads, so RK0/RK2 would share the same bytes");
        assert.ok(/RK2/.test(String(clash.warning.textContent)) &&
            /RK1/.test(String(clash.warning.textContent)),
            "the row names both drives in the warning: " + clash.warning.textContent);
        assert.strictEqual(clash.anyway.hidden, false,
            "'Assign anyway' is the explicit way to accept the shared medium");
        assert.strictEqual(page.mountMap().get("rk1"), undefined,
            "nothing is bound while the operator has not confirmed");

        fire(clash.anyway, "click");
        await settlePage(page);
        assert.strictEqual(page.mountMap().get("rk1"), "rk2.dsk",
            "'Assign anyway' applies the deliberate drive-name override");

        // Detach the override first: one image cannot sit on two drives.
        page.pick(3, "rk2.dsk", "");
        fire(page.row(3).toggle, "click");
        await settlePage(page);
        assert.strictEqual(page.mountMap().get("rk1"), undefined,
            "the override is released like any other binding");

        const home = page.pick(1, "rk2.dsk", "rk2");
        assert.strictEqual(home.toggle.disabled, false,
            "the same image on the drive it is named after needs no override");
        assert.strictEqual(home.anyway.hidden, true,
            "and offers no warning there");
    }
    console.log("PASS 16: a device-named image is warned about on a foreign drive");

    // =====================================================================
    // 17. Both .ptap import zones are the same pipeline, and a tape reveals
    //     the Paper Tapes tab (a disk still reveals Images)
    // =====================================================================
    {
        // The same tape through #drop-file-input (Images tab) and through
        // #drop-file-input-ptap (Paper Tapes tab): identical machine state,
        // identical storage, identical reader list.
        const tape = importFile("tape.ptap", 64);
        const viaImages = makePage({ backends: {}, storage: makeStorage() });
        const viaTapes = makePage({ backends: {}, storage: makeStorage() });
        await settlePage(viaImages);
        await settlePage(viaTapes);

        // The page reveals the landing tab by clicking it; nothing in this
        // sandbox wires the tab bar, so a listener counts the calls instead.
        const tabClicks = { images: 0, tapes: 0 };
        viaImages.el("storage-tab-images").addEventListener("click",
            () => { tabClicks.images++; });
        viaImages.el("storage-tab-tapes").addEventListener("click",
            () => { tabClicks.tapes++; });

        viaImages.importFiles([tape]);
        viaTapes.importTapeFiles([tape]);
        await settlePage(viaImages);
        await settlePage(viaTapes);

        assert.deepStrictEqual(viaImages.loader().list(), ["tape.ptap"],
            "a .ptap dropped on the Images tab keeps the eager DataLoader " +
            "mount the PTR11 reader depends on");
        assert.deepStrictEqual(viaImages.loader().list(), viaTapes.loader().list(),
            "the Paper Tapes zone and the Images zone import a .ptap the same " +
            "way (one processFiles pipeline, no separate storage semantics)");

        const storedImages = (p) => {
            const map = p.backends["yapdp-images"] || new Map();
            return Array.from(map.entries())
                .map(([k, v]) => [k, Buffer.from(new Uint8Array(v)).toString("hex")]);
        };
        assert.deepStrictEqual(storedImages(viaImages), storedImages(viaTapes),
            "both zones persist the same bytes under the same key in IndexedDB");
        assert.deepStrictEqual(storedImages(viaImages).map(([k]) => k), ["tape.ptap"],
            "the imported tape is stored once, under its canonical name");

        const droppedPtrOptions = (p) => p.el("ptr").options
            .filter((o) => o.getAttribute("data-drop") === "1")
            .map((o) => o.value);
        assert.deepStrictEqual(droppedPtrOptions(viaImages), ["tape.ptap"],
            "the imported tape is offered in the reader file selector (#ptr) " +
            "as a dynamic option");
        assert.deepStrictEqual(droppedPtrOptions(viaImages), droppedPtrOptions(viaTapes),
            "both zones offer the identical reader-list entry");

        const inLibrary = (p) => p.el("mounted-select").options
            .some((o) => o.value === "tape.ptap");
        assert.strictEqual(inLibrary(viaImages), false,
            "a .ptap is not listed in the Images library (isPtap filter)");
        assert.strictEqual(inLibrary(viaTapes), false,
            "the Paper Tapes zone does not change where a tape is stored");

        // UX: a tape-only import lands on the Paper Tapes tab, not Images.
        assert.strictEqual(tabClicks.tapes, 1,
            "importing a .ptap reveals the Paper Tapes tab");
        assert.strictEqual(tabClicks.images, 0,
            "and does not throw the operator onto the empty Images tab");

        // A disk-only batch still reveals the Images library.
        viaImages.importFiles([importFile("disk.dsk", RK05)]);
        await settlePage(viaImages);
        assert.strictEqual(tabClicks.images, 1,
            "a disk-only import still reveals the Images tab");
        assert.strictEqual(tabClicks.tapes, 1,
            "a disk-only import never switches to Paper Tapes");

        // A mixed batch has at least one non-.ptap file: the library wins.
        viaImages.importFiles([importFile("mix.dsk", RK05), importFile("mix.ptap", 32)]);
        await settlePage(viaImages);
        assert.strictEqual(tabClicks.images, 2,
            "a mixed batch reveals the Images tab (a disk landed in the library)");
        assert.strictEqual(tabClicks.tapes, 1,
            "a mixed batch does not switch to Paper Tapes");
    }
    console.log("PASS 17: both .ptap zones import identically and a tape " +
        "import reveals the Paper Tapes tab");

    // =====================================================================
    // 18. A re-import cannot lose to an older payload
    // =====================================================================
    // The identity is asynchronous now (platform SHA-256, see
    // mountStoredImage), so two imports of one url could settle out of order
    // and leave the OLDER bytes mounted — a race the synchronous mount this
    // replaced could not lose. The page serialises mounts per url; this drives
    // the digest by hand to prove the ordering.
    const hashes = (function () {
        const pending = [];
        return {
            pending,
            asyncOfBytes() {
                return new Promise((resolve) => { pending.push(resolve); });
            },
            next() {
                const resolve = pending.shift();
                if (resolve) resolve("f".repeat(64));
                return !!resolve;
            }
        };
    })();
    const racePage = makePage({ imageFingerprint: hashes });
    await settlePage(racePage);

    // A .ptap is mounted eagerly, so both imports take the mount path.
    racePage.importFiles([importFile("race.ptap", 8, 0x41)]);
    await settlePage(racePage);
    racePage.importFiles([importFile("race.ptap", 8, 0x42)]);
    await settlePage(racePage);

    assert.strictEqual(hashes.pending.length, 1,
        "mounts of one url are serialised: only the first digest is in flight");
    hashes.next();
    await settlePage(racePage);
    assert.strictEqual(hashes.pending.length, 1,
        "the second import starts its digest only after the first mount landed");
    hashes.next();
    await settlePage(racePage);

    const finalBytes = racePage.loader().get("race.ptap");
    assert.ok(finalBytes, "the re-imported paper tape is mounted in DataLoader");
    assert.strictEqual(finalBytes[0], 0x42,
        "the NEWEST payload is served, not the one whose digest settled last");
    assert.strictEqual(racePage.api.userImages["race.ptap"], true,
        "and the import finished only after its mount (the library owns it)");
    console.log("PASS 18: a re-import of the same file keeps the newest bytes");

    // =====================================================================
    // 19. A Drive Assignment invalidates the drive's cached mounts
    // =====================================================================
    // Reported bug: a drive ALREADY used in the session (the onboarding
    // `boot rk0` resolved and cached media/rk0.dsk in the controller control
    // block, src/devices/rk11.js _controlBlockFor) was assigned another image
    // on the Storage page. applyAssignment updated only the MountMap table, so
    // the typed `boot rk0` after a Reboot kept loading the cached default.
    // A table change must call the SAME window.__yapdpForgetDriveMounts seam
    // QuickBoot uses; dropping the block makes the next I/O re-resolve the url
    // (tests/core.test.js pins that restore(null) semantics).
    {
        const swapPage = makePage({ backends: {}, storage: makeStorage() });
        await settlePage(swapPage);
        swapPage.importFiles([importFile("fafos.dsk", RK05)]);
        await settlePage(swapPage);

        // The drive was used before: the table still points at its default
        // medium, and the controller holds a control block for that url.
        swapPage.mountMap().set("rk0", "rk0.dsk");
        await settlePage(swapPage);
        swapPage.calls.forget.length = 0;

        const swapRow = swapPage.pick(1, "fafos.dsk", "rk0");
        assert.strictEqual(swapRow.toggle.textContent, "Mount",
            "the row offers Mount for the new image");
        fire(swapRow.toggle, "click");
        await settlePage(swapPage);

        assert.strictEqual(swapPage.mountMap().get("rk0"), "fafos.dsk",
            "the new assignment replaces the drive binding in MountMap");
        assert.deepStrictEqual(swapPage.calls.forget, ["rk0"],
            "and the drive's cached mounts are dropped through " +
            "window.__yapdpForgetDriveMounts, so the next I/O (typed " +
            "'boot rk0' after REBOOT) resolves the NEW image");

        // Detaching ("— device —") changes the table too: the drives that
        // were bound to the url must be invalidated, although the binding is
        // already gone when the invalidation runs.
        swapPage.calls.forget.length = 0;
        swapPage.pick(1, "fafos.dsk", "");
        fire(swapPage.row(1).toggle, "click");
        await settlePage(swapPage);

        assert.strictEqual(swapPage.mountMap().get("rk0"), undefined,
            "detaching through the row drops the binding");
        assert.deepStrictEqual(swapPage.calls.forget, ["rk0"],
            "and the released drive is invalidated as well (read before the " +
            "binding was dropped)");
        console.log("PASS 19: an assignment invalidates the drive's cached mounts");
    }

    // =====================================================================
    // 20. Paper-tape images: Download and Delete in STORAGE | PAPER TAPES
    // =====================================================================
    // A paper-tape image is the whole .ptap file (shipped or imported), not
    // the punch buffer. Shipped tapes are download-only; an imported tape is
    // owned by the operator (userImages) and can be deleted after confirming.
    {
        const tapeBackends = {};
        const page = makePage({ backends: tapeBackends, storage: makeStorage() });
        await settlePage(page);

        const ptr = page.el("ptr");
        const addStatic = (value, text) => {
            const opt = makeElement("option");
            opt.value = value;
            opt.textContent = text;
            ptr.appendChild(opt);
        };
        addStatic("", "--none--");
        addStatic("lander", "Lunar Lander");
        addStatic("bootcode", "Bootcode");

        const removedCalls = [];
        const remountCalls = [];
        page.sandbox.window.__yapdpTapeRemoved = (u) => {
            removedCalls.push(String(u));
        };
        page.sandbox.window.__yapdpRemountBundled = (u) => {
            remountCalls.push(String(u));
        };

        const selectTape = (value) => {
            ptr.value = value;
            fire(ptr, "change");
        };

        // --- pure helpers ------------------------------------------------
        assert.strictEqual(page.api.tapeUrlForValue("lander"), "lander.ptap",
            "a static base name resolves to its logical .ptap url");
        assert.strictEqual(page.api.tapeUrlForValue("tape.ptap"), "tape.ptap",
            "an imported url is already canonical and stays unchanged");
        assert.strictEqual(page.api.tapeUrlForValue(""), "",
            "no selection yields no url");
        assert.strictEqual(page.api.canDeleteTape("lander.ptap"), false,
            "a shipped tape is not owned by the operator and cannot be deleted");

        // --- button states ------------------------------------------------
        selectTape("lander");
        const downloadBtn = page.el("ptr-download");
        const deleteBtn = page.el("ptr-delete");
        assert.strictEqual(downloadBtn.disabled, false,
            "Download is enabled for a shipped tape (it is still downloadable)");
        assert.ok(downloadBtn.title.indexOf("lander.ptap") !== -1,
            "the tooltip names the resolved tape image: " + downloadBtn.title);
        assert.strictEqual(deleteBtn.disabled, true,
            "Delete is disabled for a shipped tape");
        assert.ok(deleteBtn.title.indexOf("ships with the emulator") !== -1,
            "the tooltip explains why a shipped tape cannot be deleted: " +
            deleteBtn.title);

        selectTape("");
        assert.strictEqual(downloadBtn.disabled, true,
            "Download is disabled while --none-- is selected");
        assert.strictEqual(deleteBtn.disabled, true,
            "both tape actions wait for a selection");

        // Import an operator tape: it becomes a dynamic option and owned.
        page.importTapeFiles([importFile("tape.ptap", 64)]);
        await settlePage(page);
        const importedOpt = ptr.options.filter((o) => o.value === "tape.ptap")[0];
        assert.ok(importedOpt && importedOpt.getAttribute("data-drop") === "1",
            "an imported tape is added to #ptr as a dynamic option");

        selectTape("tape.ptap");
        assert.strictEqual(downloadBtn.disabled, false,
            "Download is enabled for an imported tape");
        assert.strictEqual(deleteBtn.disabled, false,
            "Delete is enabled for an imported tape");
        assert.ok(deleteBtn.title.indexOf("Erase tape.ptap") !== -1,
            "the tooltip names the tape it will erase: " + deleteBtn.title);

        // --- download goes through exportDiskImage -------------------------
        const anchors = [];
        const doc = page.sandbox.document;
        const origCreate = doc.createElement;
        doc.createElement = function (tag) {
            const el = origCreate(tag);
            if (tag === "a") anchors.push(el);
            return el;
        };

        page.calls.exportDiskImage.length = 0;
        selectTape("lander");
        fire(downloadBtn, "click");
        await settlePage(page, 8);
        assert.strictEqual(page.calls.exportDiskImage.length, 1,
            "Download tape exports exactly one image");
        assert.strictEqual(page.calls.exportDiskImage[0].url, "lander.ptap",
            "a shipped tape maps from its base name to lander.ptap");
        assert.ok(anchors.some((a) => a.download === "lander.ptap"),
            "the download anchor is named after the tape image");

        page.calls.exportDiskImage.length = 0;
        anchors.length = 0;
        selectTape("tape.ptap");
        fire(downloadBtn, "click");
        await settlePage(page, 8);
        assert.strictEqual(page.calls.exportDiskImage[0].url, "tape.ptap",
            "an imported tape downloads under its logical url");

        // --- delete: confirmation, Export first, then erase ----------------
        selectTape("tape.ptap");
        page.calls.exportDiskImage.length = 0;
        fire(deleteBtn, "click");
        const dialog = page.sandbox.document.body.children
            .filter((c) => c.id === "imagedelete-overlay")[0];
        assert.ok(dialog && dialog.classList.contains("visible"),
            "Delete tape opens the confirmation dialog");

        fire(dialog, "click", { target: { getAttribute: () => "export" } });
        await settlePage(page, 8);
        assert.strictEqual(page.calls.exportDiskImage[0].url, "tape.ptap",
            "Export first saves the tape image before it goes");
        assert.strictEqual(page.api.userImages["tape.ptap"], true,
            "Export first keeps the tape until the operator confirms Delete");
        assert.strictEqual(tapeBackends["yapdp-images"].has("tape.ptap"), true,
            "the stored tape is still in IndexedDB after Export first");

        fire(dialog, "click", { target: { getAttribute: () => "delete" } });
        await settlePage(page, 10);
        assert.strictEqual(dialog.classList.contains("visible"), false,
            "the dialog closes after the confirmed delete");
        assert.strictEqual(tapeBackends["yapdp-images"].has("tape.ptap"), false,
            "the deleted tape is erased from IndexedDB");
        assert.strictEqual(page.api.userImages["tape.ptap"], undefined,
            "its ownership mark is dropped");
        assert.strictEqual(page.loader().has("tape.ptap"), false,
            "and its bytes are removed from DataLoader");
        assert.strictEqual(ptr.options.filter((o) => o.value === "tape.ptap").length, 0,
            "the dynamic option is gone from the reader list");
        assert.strictEqual(ptr.value, "",
            "the reader selection resets when its tape was deleted");
        assert.deepStrictEqual(removedCalls, ["tape.ptap"],
            "the reader seam is told about the removed tape");
        assert.ok(remountCalls.indexOf("tape.ptap") === -1,
            "an imported tape is not a shipped resource: no desktop remount");
        assert.strictEqual(downloadBtn.disabled, true,
            "Download is disabled again after the selection reset");
        assert.strictEqual(deleteBtn.disabled, true,
            "and Delete is disabled as well");

        // --- bundled protection --------------------------------------------
        selectTape("lander");
        fire(deleteBtn, "click");
        assert.strictEqual(dialog.classList.contains("visible"), false,
            "the Delete handler refuses a shipped tape even when fired directly");
        await page.api.deleteTape("lander.ptap");
        assert.strictEqual(tapeBackends["yapdp-images"].has("lander.ptap"), false,
            "deleteTape on a shipped url is a no-op: nothing is in IndexedDB");
        assert.deepStrictEqual(removedCalls, ["tape.ptap"],
            "and the reader seam is not called for a shipped tape");

        // --- a shadowing import of a shipped name is deletable --------------
        page.importTapeFiles([importFile("lander.ptap", 64)]);
        await settlePage(page);
        selectTape("lander");
        assert.strictEqual(deleteBtn.disabled, false,
            "an imported lander.ptap shadows the shipped tape and is deletable");
        fire(deleteBtn, "click");
        fire(dialog, "click", { target: { getAttribute: () => "delete" } });
        await settlePage(page, 10);
        assert.strictEqual(page.api.userImages["lander.ptap"], undefined,
            "the shadowing import is erased");
        assert.ok(ptr.options.some((o) => o.value === "lander"),
            "the static shipped option survives the delete");
        assert.ok(remountCalls.indexOf("lander.ptap") !== -1,
            "the desktop bundle remount seam restores the shadowed shipped tape");
        assert.ok(removedCalls.indexOf("lander.ptap") !== -1,
            "the reader seam ejects the shadowed tape as well");

        // --- a fresh page on the same storage does not list the tapes ------
        assert.strictEqual((tapeBackends["yapdp-images"] || new Map()).size, 0,
            "both deleted tapes left IndexedDB empty");
        const reloadedTape = makePage({ backends: tapeBackends, storage: makeStorage() });
        await settlePage(reloadedTape);
        assert.strictEqual(reloadedTape.api.userImages["tape.ptap"], undefined,
            "a reloaded page does not restore a deleted tape");
        assert.strictEqual(reloadedTape.loader().has("tape.ptap"), false,
            "nor re-mount its bytes");
        assert.strictEqual(
            reloadedTape.el("ptr").options.filter((o) => o.value === "tape.ptap").length, 0,
            "the deleted tape is not offered in #ptr after a reload");

        // --- clear-all drops imported tapes and resets the reader -----------
        const clearBackends = {};
        const clearPage = makePage({ backends: clearBackends, storage: makeStorage() });
        await settlePage(clearPage);
        const cptr = clearPage.el("ptr");
        const addClearStatic = (value, text) => {
            const opt = makeElement("option");
            opt.value = value;
            opt.textContent = text;
            cptr.appendChild(opt);
        };
        addClearStatic("", "--none--");
        addClearStatic("lander", "Lunar Lander");
        clearPage.importTapeFiles([importFile("clear.ptap", 64)]);
        await settlePage(clearPage);
        cptr.value = "clear.ptap";
        fire(cptr, "change");
        assert.strictEqual(clearPage.el("ptr-delete").disabled, false,
            "the imported tape is deletable before the reset");
        const clearRemoved = [];
        clearPage.sandbox.window.__yapdpTapeRemoved = (u) => {
            clearRemoved.push(String(u));
        };
        const cleared = await clearPage.api.clearAll();
        await settlePage(clearPage, 8);
        assert.strictEqual(cleared, 1,
            "clear-all reports the one stored tape it removed");
        assert.strictEqual((clearBackends["yapdp-images"] || new Map()).size, 0,
            "clear-all empties the IndexedDB image store");
        assert.strictEqual(clearPage.api.userImages["clear.ptap"], undefined,
            "the ownership mark is dropped");
        assert.strictEqual(clearPage.loader().has("clear.ptap"), false,
            "the tape leaves DataLoader");
        assert.strictEqual(cptr.value, "",
            "the reader selection resets when its tape was cleared");
        assert.strictEqual(cptr.options.filter((o) => o.value === "clear.ptap").length, 0,
            "the dynamic tape option is gone");
        assert.ok(cptr.options.some((o) => o.value === "lander"),
            "shipped static options are kept by clear-all");
        assert.deepStrictEqual(clearRemoved, ["clear.ptap"],
            "clear-all runs the reader seam for every removed tape");
        assert.strictEqual(clearPage.el("ptr-download").disabled, true,
            "tape actions return to disabled after clear-all");
        assert.strictEqual(clearPage.el("ptr-delete").disabled, true,
            "including Delete");
    }
    console.log("PASS 20: paper-tape images can be downloaded, and imported " +
        "tapes deleted with confirmation");

    // =====================================================================
    // 13. The refactored markup: new IDs present, removed IDs gone
    // =====================================================================
    const html = fs.readFileSync(HTML, "utf8");
    for (const id of ["mounted-select", "mounted-delete",
        "mounted-count", "download-btn", "persist-reset",
        "persist-reset-all", "persist-count", "drop-zone", "drop-file-input",
        "image-info"]) {
        assert.ok(html.indexOf('id="' + id + '"') !== -1,
            "pdp11.html must carry #" + id + " in the Images panel");
    }
    for (let n = 1; n <= 3; n++) {
        for (const prefix of ["assign-image-", "assign-device-",
            "assign-toggle-", "assign-boot-"]) {
            assert.ok(html.indexOf('id="' + prefix + n + '"') !== -1,
                "pdp11.html must carry #" + prefix + n);
        }
    }
    assert.ok(/<div class="assign-row" data-slot="3">/.test(html),
        "the Drive Assignments section holds three rows");
    for (const removed of ["assign-drive", "assign-btn", "persist-select",
        "mounted-remove"]) {
        assert.ok(html.indexOf('id="' + removed + '"') === -1,
            "#" + removed + " was removed by the refactor and must not come back");
    }
    assert.ok(/<select id="downLoadSelect" hidden aria-hidden="true">/.test(html),
        "#downLoadSelect survives only as a hidden compatibility seam, never " +
        "as a user-facing selector");
    console.log("PASS 13: the Storage markup carries the new IDs and none of the removed ones");

    console.log("storage-library: all checks passed");
}

run().catch((err) => {
    console.error(err && err.stack ? err.stack : String(err));
    process.exit(1);
});
