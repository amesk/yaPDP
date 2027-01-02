#!/usr/bin/env node
/**
 * STORAGE | IMAGES — create a new empty disk / tape image (VM integration).
 *
 * Loads the REAL storage modules into a VM sandbox (src/dataloader.js,
 * src/mountmap.js, src/drive-geometry.js, src/image-factory.js,
 * src/diskstore.js, src/dragdrop.js) with a fake IndexedDB and pins:
 *
 *   1. creation persists a flat zero-filled RK05 in IndexedDB, lists it in
 *      the library and selects it, WITHOUT mounting it into DataLoader
 *      and WITHOUT writing MountMap;
 *   2. DiskStore.clear(url) is called on creation (blank disks share a SHA-256);
 *   3. a reload restores the image from IndexedDB into the library;
 *   4. duplicate / shipped / invalid names and unknown types are refused;
 *   5. a failed strict put leaves no library entry;
 *   6. the image can then be mounted through a Drive Assignments row and
 *      passes DriveGeometry.check by construction;
 *   7. the inline form (New image… / type / geometry / name / Create / Cancel)
 *      wires through the same createEmptyImage path.
 *
 * Run with:  node tests/storage-create-empty.test.js
 * Exit code 0 = all checks passed, non-zero = failure.
 */
"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const SRC_DIR = path.join(__dirname, "..", "src");
const RK05 = 406 * 12 * 512;

const DEVICES = [
    "rk0", "rk1", "rk2", "rk3", "rk4", "rk5", "rk6", "rk7",
    "rl0", "rl1", "rl2", "rl3",
    "rp0", "rp1", "rp2", "rp3", "rp4",
    "ra0", "ra1", "ra2", "ra3",
    "tm0", "tm1", "tm2"
];

const SELECT_IDS = [
    "mounted-select", "downLoadSelect", "ptr", "create-image-type",
    "assign-image-1", "assign-image-2", "assign-image-3",
    "assign-device-1", "assign-device-2", "assign-device-3"
];

// --- fake IndexedDB --------------------------------------------------------
function makeIndexedDB(backends, opts) {
    const failPut = !!(opts && opts.failPut);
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
                    const tx = { oncomplete: null, onerror: null, onabort: null, error: null };
                    let failed = false;
                    const objectStore = {
                        put(value, key) {
                            if (failPut) {
                                failed = true;
                                queue(() => queue(() => {
                                    tx.error = new Error("QuotaExceededError");
                                    if (typeof tx.onerror === "function") tx.onerror();
                                }));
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
                    queue(() => queue(() => {
                        if (!failed && typeof tx.oncomplete === "function") tx.oncomplete();
                    }));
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
    const el = {
        tagName: tag,
        id: "", value: "", textContent: "", title: "", hidden: false,
        disabled: false, className: "", href: "", download: "", label: "",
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
                if (child.tagName === "optgroup" && Array.isArray(child.children)) {
                    child.children.forEach((o) => el.options.push(o));
                } else {
                    el.options.push(child);
                }
                if (el.options.length === 1) el.value = el.options[0].value;
            }
            return child;
        },
        append(...nodes) { nodes.forEach((n) => el.appendChild(n)); },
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
        querySelector() { return null; },
        querySelectorAll() { return []; },
        focus() {}, blur() {}, remove() {},
        click() { fire(el, "click"); },
        getBoundingClientRect() { return { width: 0, height: 0, left: 0, top: 0 }; },
        _listeners: listeners
    };
    Object.defineProperty(el, "innerHTML", {
        get() { return ""; },
        set(v) {
            if (!v) {
                el.children.length = 0;
                el.options.length = 0;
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

function makePage(opts) {
    const options = opts || {};
    const backends = options.backends || {};
    const storage = options.storage || makeStorage();
    const calls = { boot: [], exportDiskImage: [], provider: [], imageError: [], page: [], forget: [] };
    const els = {};
    const documentListeners = {};

    const document = {
        readyState: "complete",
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
    document.getElementById("page-storage").classList.add("active");
    // The inline create form starts collapsed (pdp11.html: hidden).
    document.getElementById("create-image-form").hidden = true;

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
            calls.exportDiskImage.push({ url: url });
            return Promise.resolve(new Uint8Array([1, 2, 3]));
        },
        reportImageLoadError: (url, reason) => { calls.imageError.push({ url, reason }); },
        __yapdpMountProvider: (url) => { calls.provider.push(url); },
        __yapdpForgetDriveMounts: (drive) => { calls.forget.push(String(drive)); }
    };
    if (options.deferredShippedMedia) {
        // Inventory arrives only when the test resolves this promise, proving
        // that creation waits for the manifest instead of racing it.
        let resolveManifest = null;
        const manifestPromise = new Promise((resolve) => { resolveManifest = resolve; });
        calls.resolveManifest = (doc) => { resolveManifest(doc); };
        window.QuickBoot.manifest = () => manifestPromise;
        window.QuickBoot.mediaManifest = () => manifestPromise;
    } else {
        // A shipped inventory with rk1.dsk: creating rk0.dsk is free, creating
        // rk1.dsk must be refused as shadowing a published resource.
        window.__yapdpShippedMedia = ["rk1.dsk"];
    }
    window.window = window;
    window.document = document;

    sandbox = {
        window: window,
        document: document,
        console: console,
        indexedDB: makeIndexedDB(backends, { failPut: !!options.failPut }),
        setTimeout: setTimeout,
        clearTimeout: clearTimeout,
        setInterval: () => 0,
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
    if (options.imageFingerprint) sandbox.ImageFingerprint = options.imageFingerprint;
    vm.createContext(sandbox);

    ["dataloader.js", "mountmap.js", "drive-geometry.js", "image-factory.js",
        "diskstore.js", "media-lifecycle-lock.js", "dragdrop.js"]
        .forEach((file) => {
            vm.runInContext(fs.readFileSync(path.join(SRC_DIR, file), "utf8"), sandbox,
                { filename: "src/" + file });
        });

    const page = {
        sandbox: sandbox,
        api: sandbox.window.yapdpExportList,
        calls: calls,
        backends: backends,
        storage: storage,
        el: (id) => document.getElementById(id),
        fire: fire,
        settle: () => settle(),
        loader: () => sandbox.DataLoader,
        mountMap: () => sandbox.MountMap,
        diskStore: () => sandbox.DiskStore,
        geometry: () => sandbox.DriveGeometry,
        create: (opts) => sandbox.window.__yapdpCreateEmptyImage(opts),
        libraryUrls() {
            return page.el("mounted-select").options
                .map((o) => o.value).filter((v) => v !== "");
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
        }
    };
    return page;
}

async function settlePage(page, rounds) {
    const n = rounds || 6;
    for (let i = 0; i < n; i++) await page.settle();
}

async function run() {
    // =====================================================================
    // 1. Create an RK05: library only, persisted, not mounted, no MountMap
    // =====================================================================
    const backends = {};
    const storage = makeStorage();
    const page = makePage({ backends: backends, storage: storage });
    await settlePage(page);

    assert.strictEqual(typeof page.create, "function",
        "window.__yapdpCreateEmptyImage is published for harnesses");
    assert.strictEqual(page.libraryUrls().length, 0, "a fresh page has an empty library");
    assert.strictEqual(page.loader().list().length, 0, "DataLoader starts empty");
    assert.strictEqual(Object.keys(page.mountMap().list()).length, 0, "MountMap starts empty");

    // Spy on DiskStore.clear: a created blank disk must drop any stale overlay.
    const cleared = [];
    const ds = page.diskStore();
    const realClear = ds.clear;
    ds.clear = function (url) {
        cleared.push(url);
        return realClear.call(ds, url);
    };

    const created = await page.create({ typeId: "rk05", name: "rk0.dsk" });
    await settlePage(page);

    assert.strictEqual(created.ok, true, "creation succeeds: " + JSON.stringify(created));
    assert.strictEqual(created.url, "rk0.dsk", "creation reports the logical URL");
    assert.strictEqual(created.size, RK05, "creation reports the exact RK05 size");
    assert.strictEqual(page.libraryUrls().join(","), "rk0.dsk",
        "the created image is listed in the library");
    assert.strictEqual(page.api.userImages["rk0.dsk"], true,
        "the created image is owned by the operator (deletable/downloadable)");
    assert.strictEqual(page.el("mounted-select").value, "rk0.dsk",
        "the new image is selected in the library list");
    assert.strictEqual(page.el("mounted-count").textContent, "1 image",
        "the library counter follows the list");

    assert.strictEqual(backends["yapdp-images"].has("rk0.dsk"), true,
        "the bytes are persisted in IndexedDB under yapdp-images");
    const stored = backends["yapdp-images"].get("rk0.dsk");
    const storedBytes = new Uint8Array(stored);
    assert.strictEqual(storedBytes.length, RK05,
        "the stored PAYLOAD is exactly the geometry size (no header)");
    assert.strictEqual(storedBytes[0], 0, "the blank pack is zero-filled");
    assert.strictEqual(storedBytes[RK05 - 1], 0, "to its very last byte");

    assert.strictEqual(page.loader().list().length, 0,
        "creation does NOT mount the image into DataLoader");
    assert.strictEqual(Object.keys(page.mountMap().list()).length, 0,
        "creation does NOT write MountMap (no drive is bound)");
    assert.strictEqual(storage.getItem("yapdp.mountmap.v1"), null,
        "and no mount table is persisted");
    assert.ok(cleared.indexOf("rk0.dsk") !== -1,
        "DiskStore.clear(url) is called on creation (blank disks share a SHA-256)");

    const row1Images = page.el("assign-image-1").options.map((o) => o.value);
    assert.ok(row1Images.indexOf("rk0.dsk") !== -1,
        "the created image appears in the Drive Assignments image selector: " +
        JSON.stringify(row1Images));
    assert.strictEqual(page.geometry().check("rk0", RK05).ok, true,
        "the created size matches the RK05 controller geometry by construction");
    console.log("PASS 1: creation stores a blank RK05 in the library only");

    // =====================================================================
    // 2. Reload: the library is rebuilt from IndexedDB
    // =====================================================================
    {
        const reloaded = makePage({ backends: backends, storage: storage });
        await settlePage(reloaded);
        assert.ok(reloaded.libraryUrls().indexOf("rk0.dsk") !== -1,
            "the created image is back in the library after a reload");
        assert.strictEqual(reloaded.loader().has("rk0.dsk"), true,
            "init() re-mounts the persisted catalog on the next launch");
        assert.strictEqual(Object.keys(reloaded.mountMap().list()).length, 0,
            "no binding was invented by the reload");
    }
    console.log("PASS 2: the created image survives a reload");

    // =====================================================================
    // 3. Refusals: duplicate, shipped, invalid name, unknown type
    // =====================================================================
    {
        const dup = await page.create({ typeId: "rk05", name: "rk0.dsk" });
        assert.strictEqual(dup.ok, false, "an existing library name is refused");
        assert.ok(/already exists/.test(dup.reason), dup.reason);

        const shipped = await page.create({ typeId: "rk05", name: "rk1.dsk" });
        assert.strictEqual(shipped.ok, false,
            "a shipped medium name (rk1.dsk) is refused: a local copy must not " +
            "shadow a published resource");
        assert.ok(/already exists/.test(shipped.reason), shipped.reason);

        const badChars = await page.create({ typeId: "rk05", name: "bad name.dsk" });
        assert.strictEqual(badChars.ok, false, "bad characters are refused");
        assert.ok(badChars.reason.length > 0, "with a specific reason");

        const wrongExt = await page.create({ typeId: "rk05", name: "rk2.tap" });
        assert.strictEqual(wrongExt.ok, false, "a wrong extension is refused");

        const empty = await page.create({ typeId: "rk05", name: "" });
        assert.strictEqual(empty.ok, false, "an empty name is refused");

        const unknown = await page.create({ typeId: "ra80", name: "ra0.dsk" });
        assert.strictEqual(unknown.ok, false,
            "an unsupported type (RA80) is refused by the factory whitelist");

        const tape = await page.create({ typeId: "tm11", name: "tm0.tap" });
        assert.strictEqual(tape.ok, false,
            "TM11 is not a blank-image target (magtape has no guest write command)");

        assert.strictEqual(page.libraryUrls().join(","), "rk0.dsk",
            "no refused request changed the library");
        assert.strictEqual(backends["yapdp-images"].size, 1,
            "no refused request persisted bytes");
    }
    console.log("PASS 3: duplicate, shipped, invalid and unknown names are refused");

    // =====================================================================
    // 4. Mount the created image from a Drive Assignments row
    // =====================================================================
    {
        const row = page.pick(1, "rk0.dsk", "rk0");
        assert.strictEqual(row.toggle.disabled, false,
            "the geometry check passes, so the row offers Mount");
        assert.strictEqual(String(row.warning.textContent), "",
            "no geometry warning for a created image");
        assert.strictEqual(row.anyway.hidden, true,
            "'Assign anyway' stays hidden (nothing to override)");
        fire(row.toggle, "click");
        await settlePage(page);

        assert.strictEqual(page.mountMap().get("rk0"), "rk0.dsk",
            "Mount through the row writes MountMap");
        assert.strictEqual(page.loader().has("rk0.dsk"), true,
            "and pulls the stored bytes into DataLoader");
        const persisted = JSON.parse(storage.getItem("yapdp.mountmap.v1") || "{}");
        assert.strictEqual(persisted.rk0, "rk0.dsk",
            "MountMap.save persists the binding");
    }
    console.log("PASS 4: the created image mounts through a Drive Assignments row");

    // =====================================================================
    // 5. A failed strict put leaves no library entry
    // =====================================================================
    {
        const failedBackends = {};
        const failed = makePage({ backends: failedBackends, storage: makeStorage(), failPut: true });
        await settlePage(failed);

        const res = await failed.create({ typeId: "rk05", name: "rk0.dsk" });
        await settlePage(failed);
        assert.strictEqual(res.ok, false, "a failed store is reported, not swallowed");
        assert.ok(/Could not store/.test(res.reason), res.reason);
        assert.strictEqual(failed.libraryUrls().length, 0,
            "a failed put leaves NO half-created library entry");
        assert.strictEqual(failed.api.userImages["rk0.dsk"], undefined,
            "and no ownership mark");
        assert.strictEqual((failedBackends["yapdp-images"] || new Map()).has("rk0.dsk"), false,
            "and nothing persisted");
    }
    console.log("PASS 5: a failed store leaves no library entry");

  // =====================================================================
  // 5b. Creation waits for stale-overlay retirement before publishing bytes
  // =====================================================================
  {
      const queuedBackends = {};
      const queued = makePage({ backends: queuedBackends, storage: makeStorage() });
      await settlePage(queued);
      let finishClear;
      queued.diskStore().clear = () => new Promise((resolve) => { finishClear = resolve; });

      const creating = queued.create({ typeId: "rk05", name: "queued.dsk" });
      await settle(10);
      assert.strictEqual(typeof finishClear, "function",
          "creation starts stale-overlay retirement");
      assert.strictEqual((queuedBackends["yapdp-images"] || new Map()).has("queued.dsk"), false,
          "base bytes must not be persisted before stale overlay retirement completes");
      assert.strictEqual(queued.libraryUrls().indexOf("queued.dsk"), -1,
          "the image must not be published in the library while overlay retirement is pending");

      finishClear();
      const result = await creating;
      assert.strictEqual(result.ok, true, "creation completes after overlay retirement");
      assert.strictEqual((queuedBackends["yapdp-images"] || new Map()).has("queued.dsk"), true,
          "base bytes are persisted after overlay retirement");
      assert.ok(queued.libraryUrls().indexOf("queued.dsk") !== -1,
          "the image is published after the base bytes are committed");
  }
  console.log("PASS 5b: empty-image creation waits for stale-overlay retirement");


  // =====================================================================
  // 5c. A failed stale-overlay retirement must not publish the new base image
  // =====================================================================
  {
      const failedCleanupBackends = {};
      const failedCleanup = makePage({
          backends: failedCleanupBackends,
          storage: makeStorage()
      });
      await settlePage(failedCleanup);
      failedCleanup.diskStore().clear = () =>
          Promise.reject(new Error("simulated stale overlay cleanup failure"));
      const result = await failedCleanup.create({
          typeId: "rk05",
          name: "cleanup-failed.dsk"
      });
      assert.strictEqual(result.ok, false,
          "a failed overlay cleanup must refuse empty-image creation");
      assert.ok(/Could not prepare/.test(result.reason), result.reason);
      assert.strictEqual((failedCleanupBackends["yapdp-images"] || new Map())
          .has("cleanup-failed.dsk"), false,
          "base bytes must not be persisted when stale overlay cleanup fails");
      assert.strictEqual(failedCleanup.libraryUrls().indexOf("cleanup-failed.dsk"), -1,
          "failed creation must not publish a library entry");
  }
  console.log("PASS 5c: failed overlay cleanup prevents empty-image publication");

    // =====================================================================
    // 6. The inline form wires through createEmptyImage
    // =====================================================================
    {
        const ui = makePage({ backends: {}, storage: makeStorage() });
        await settlePage(ui);

        const btn = ui.el("create-image-btn");
        const form = ui.el("create-image-form");
        const typeSelect = ui.el("create-image-type");
        const geom = ui.el("create-image-geometry");
        const nameInput = ui.el("create-image-name");
        const okBtn = ui.el("create-image-ok");
        const cancelBtn = ui.el("create-image-cancel");
        const warning = ui.el("create-image-warning");

        assert.strictEqual(form.hidden, true, "the form starts collapsed");
        assert.strictEqual(typeSelect.options.length, 6,
            "the Type selector offers every supported disk model (6 types)");

        fire(btn, "click");
        assert.strictEqual(form.hidden, false, "New image… expands the form");
        assert.strictEqual(typeSelect.value, "rk05", "Type defaults to RK05");
        assert.ok(/RK05/.test(String(geom.textContent)) &&
            /2\.4 MB/.test(String(geom.textContent)),
            "the geometry line names the model and capacity: " + geom.textContent);
        assert.strictEqual(nameInput.value, "rk0.dsk",
            "Name is pre-filled with the first free family name");

        // Changing Type updates geometry + warning and re-suggests the name
        // while the operator has not edited it by hand.
        typeSelect.value = "rl02";
        fire(typeSelect, "change");
        assert.ok(/RL02/.test(String(geom.textContent)),
            "the geometry line follows Type: " + geom.textContent);
        assert.strictEqual(nameInput.value, "rl0.dsk",
            "and the suggested name follows the family extension");

        typeSelect.value = "rp06";
        fire(typeSelect, "change");
        assert.ok(/not sparse/.test(String(warning.textContent)),
            "images above 100 MB carry the storage warning: " + warning.textContent);
        assert.strictEqual(nameInput.value, "rp0.dsk");

        // A hand-edited name is preserved when Type changes.
        nameInput.value = "my.disk.dsk";
        fire(nameInput, "input");
        typeSelect.value = "rk05";
        fire(typeSelect, "change");
        assert.strictEqual(nameInput.value, "my.disk.dsk",
            "a name edited by hand is not overwritten by Type changes");

        // Create through the form.
        nameInput.value = "rk0.dsk";
        fire(okBtn, "click");
        await settlePage(ui, 12);
        assert.ok(ui.libraryUrls().indexOf("rk0.dsk") !== -1,
            "Create stores the image in the library");
        assert.strictEqual(form.hidden, true, "and collapses the form");

        // A duplicate name is shown in the warning and the form stays open.
        fire(btn, "click");
        typeSelect.value = "rk05";
        fire(typeSelect, "change");
        nameInput.value = "rk0.dsk";
        fire(okBtn, "click");
        await settlePage(ui, 12);
        assert.strictEqual(form.hidden, false,
            "a refusal keeps the form open so the operator can correct the name");
        assert.ok(/already exists/.test(String(warning.textContent)),
            "the refusal is shown inline: " + warning.textContent);

        fire(cancelBtn, "click");
        assert.strictEqual(form.hidden, true, "Cancel collapses the form");
        assert.strictEqual(String(warning.textContent), "",
            "Cancel clears the warning with no side effects");
        assert.strictEqual(ui.loader().list().length, 0,
            "the form never mounts anything");
    }
    console.log("PASS 6: the inline form creates an image and shows refusals");

    // =====================================================================
    // 7. Creation waits for a still-loading shipped inventory
    // =====================================================================
    {
        const pending = makePage({
            backends: {},
            storage: makeStorage(),
            deferredShippedMedia: true
        });
        await settlePage(pending);

        let result = null;
        const creating = pending.create({ typeId: "rk05", name: "rk1.dsk" })
            .then((r) => { result = r; return r; });
        await settlePage(pending, 12);
        assert.strictEqual(result, null,
            "creation is pending until the shipped inventory settles");

        pending.calls.resolveManifest({
            media: ["rk1.dsk"],
            "media-metadata": {}
        });
        await creating;
        await settlePage(pending);
        assert.ok(result && result.ok === false,
            "a name claimed by the late manifest is refused: " + JSON.stringify(result));
        assert.ok(/already exists/.test(result.reason), result.reason);
        assert.strictEqual(pending.libraryUrls().length, 0,
            "no local copy shadowed the shipped resource");

        const free = await pending.create({ typeId: "rk05", name: "rk0.dsk" });
        assert.strictEqual(free.ok, true,
            "a free name still creates after the inventory resolved: " + JSON.stringify(free));
    }
    console.log("PASS 7: creation waits for the shipped inventory");

    // =====================================================================
    // 8. The form locks while a create is in flight (no double buffer alloc)
    // =====================================================================
    {
        const locked = makePage({
            backends: {},
            storage: makeStorage(),
            deferredShippedMedia: true
        });
        await settlePage(locked);

        const btn = locked.el("create-image-btn");
        const form = locked.el("create-image-form");
        const typeSelect = locked.el("create-image-type");
        const nameInput = locked.el("create-image-name");
        const okBtn = locked.el("create-image-ok");
        const cancelBtn = locked.el("create-image-cancel");
        const warning = locked.el("create-image-warning");

        fire(btn, "click");
        nameInput.value = "rk0.dsk";
        fire(okBtn, "click");
        fire(okBtn, "click");
        fire(okBtn, "click");
        assert.strictEqual(okBtn.disabled, true, "Create is locked while creating");
        assert.strictEqual(typeSelect.disabled, true, "Type is locked while creating");
        assert.strictEqual(nameInput.disabled, true, "Name is locked while creating");
        assert.strictEqual(cancelBtn.disabled, true, "Cancel is locked while creating");
        fire(btn, "click");
        fire(cancelBtn, "click");
        assert.strictEqual(form.hidden, false,
            "the in-flight form cannot be collapsed and reopened");
        assert.strictEqual(locked.libraryUrls().length, 0,
            "no image exists before the inventory settles");

        locked.calls.resolveManifest({ media: [], "media-metadata": {} });
        await settlePage(locked, 20);
        assert.strictEqual(locked.libraryUrls().join(","), "rk0.dsk",
            "a triple click creates exactly one image");
        assert.strictEqual(form.hidden, true, "the form collapses after success");
        assert.strictEqual(okBtn.disabled, false, "Create is restored after success");
        assert.strictEqual(typeSelect.disabled, false, "Type is restored after success");
        assert.strictEqual(nameInput.disabled, false, "Name is restored after success");
        assert.strictEqual(cancelBtn.disabled, false, "Cancel is restored after success");

        // A refused create must restore the controls too and keep the form open.
        fire(btn, "click");
        nameInput.value = "rk0.dsk";
        fire(okBtn, "click");
        await settlePage(locked, 20);
        assert.strictEqual(form.hidden, false, "a refusal keeps the form open");
        assert.ok(/already exists/.test(String(warning.textContent)), warning.textContent);
        assert.strictEqual(okBtn.disabled, false, "Create is restored after refusal");
        assert.strictEqual(typeSelect.disabled, false, "Type is restored after refusal");
        assert.strictEqual(nameInput.disabled, false, "Name is restored after refusal");
    }
    console.log("PASS 8: the create form locks while a create is in flight");

    console.log("storage-create-empty: all checks passed");
}

run().catch((err) => {
    console.error(err && err.stack ? err.stack : String(err));
    process.exit(1);
});
