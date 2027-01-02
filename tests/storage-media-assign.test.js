#!/usr/bin/env node
/**
 * Storage Drive Assignments — media metadata in the UI.
 *
 * media/manifest.json carries a third key, "media-metadata", describing every
 * medium this build ships (format, category, description). The Storage page is
 * expected to USE it instead of showing raw file names:
 *
 *   1. a shipped medium reads as what it IS — "Unix V5 · RK05" — while an
 *      import (or a shipped medium without metadata) reads as its bare file
 *      name ("/tmp/foo.dsk" -> "foo");
 *   2. the Shipped list is grouped by guest-OS family in a fixed order, with
 *      "Other" last for media whose metadata names no category;
 *   3. a chosen medium claims the first free drive of its controller family
 *      ("RK05" -> rk, "RL01/RL02" -> rl, "RP04/RP06" -> rp, "RA81" -> ra,
 *      "TM11" -> tm), respecting the drive the image is named after and the
 *      drives that are already taken; an import is never auto-assigned.
 *
 * src/dragdrop.js is a page script with no exports, so it is loaded into a VM
 * whose document is already "complete" (init() runs).
 *
 * Run with:  node tests/storage-media-assign.test.js
 * Exit code 0 = all checks passed, non-zero = failure.
 */
"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const SRC = path.join(__dirname, "..", "src", "dragdrop.js");
const DOT = "\u00b7";

const DEVICES = [
    "rk0", "rk1", "rk2", "rk3", "rk4", "rk5",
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

// --- DOM stubs -------------------------------------------------------------

function makeElement(tag) {
    const el = {
        tagName: tag, id: "", value: "", textContent: "", title: "", label: "",
        hidden: false, disabled: false, className: "",
        children: [], options: [], style: {}, dataset: {},
        _listeners: {},
        classList: {
            add() {}, remove() {}, toggle() {}, contains() { return false; }
        },
        addEventListener(type, fn) {
            (el._listeners[type] = el._listeners[type] || []).push(fn);
        },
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
            copy.label = el.label;
            copy.className = el.className;
            if (deep) el.children.forEach((c) => copy.appendChild(c.cloneNode(true)));
            return copy;
        },
        removeChild(child) {
            let i = el.children.indexOf(child);
            if (i !== -1) el.children.splice(i, 1);
            i = el.options.indexOf(child);
            if (i !== -1) {
                el.options.splice(i, 1);
                if (!el.options.length) el.value = "";
            }
            return child;
        },
        setAttribute(name, value) { el[name] = value; },
        getAttribute(name) { return el[name] === undefined ? null : el[name]; },
        querySelector() { return null; },
        querySelectorAll() { return []; },
        focus() {}, blur() {}, remove() {}, click() {},
        getBoundingClientRect() { return { width: 0, height: 0, left: 0, top: 0 }; }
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

function fire(el, type) {
    (el._listeners[type] || []).forEach((fn) => fn({ target: el }));
}

function settle() {
    return new Promise((resolve) => setTimeout(resolve, 0));
}

// The media inventory the test manifest advertises.
const MANIFEST = {
    media: ["rk0.dsk", "rk1.dsk", "rk2.dsk", "rl1.dsk", "tm0.tap", "ra0.dsk"],
    "media-metadata": {
        "rk0.dsk": { format: "RK05", bootable: true, category: "UNIX", description: "Unix V5" },
        "rk1.dsk": { format: "RK05", bootable: true, category: "RT-11", description: "RT-11 v4.0" },
        // No bootable attribute: the Assignments row must treat it as NOT bootable.
        "rk2.dsk": { format: "RK05", category: "RSTS", description: "RSTS V06C-03" },
        "rl1.dsk": { format: "RL01/RL02", bootable: false, category: "RSX", description: "RSX-11M v3.2" },
        "tm0.tap": { format: "TM11", bootable: true, category: "RSTS", description: "RSTS 4B-17" },
        "ra0.dsk": { format: "RA81", bootable: true }
    }
};

/**
 * makePage() — one copy of the Storage page with the manifest above. Returns
 * the element map and the published seam.
 */
function makePage() {
    const els = {};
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
        addEventListener() {},
        removeEventListener() {},
        querySelector() { return null; }
    };

    // Row 1 carries the single source of the device list (as in pdp11.html):
    // "— device —" first (detach), then every emulated drive.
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

    const window = {
        addEventListener() {},
        removeEventListener() {},
        localStorage: {
            getItem: () => null, setItem() {}, removeItem() {}
        },
        exportDiskImage: () => Promise.resolve(new Uint8Array([1, 2, 3])),
        // Mirror the production contract: manifest() resolves to the image-url
        // list, mediaManifest() to the whole document. Handing the document out
        // of manifest() used to hide the page reading m.media off an array.
        QuickBoot: {
            manifest: () => Promise.resolve(MANIFEST.media),
            mediaManifest: () => Promise.resolve(MANIFEST)
        }
    };
    window.window = window;
    window.document = document;

    const sandbox = {
        window: window,
        document: document,
        console: console,
        DataLoader: {
            list: () => [], has: () => false, get: () => null, unmount() {}
        },
        MountMap: {
            list: () => ({}), get: () => "", set() {}, save() {}, removeByUrl() {}
        },
        DiskStore: {
            listDirty: () => [],
            changedBlockCount: () => 0,
            dirtyBlockCount: () => 0,
            originOf: () => ""
        },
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
        Error: Error, RegExp: RegExp, isFinite: isFinite, parseInt: parseInt
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);

    vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "src", "media-lifecycle-lock.js"), "utf8"), sandbox,
        { filename: "src/media-lifecycle-lock.js" });
    vm.runInContext(fs.readFileSync(SRC, "utf8"), sandbox,
        { filename: "src/dragdrop.js" });

    return {
        api: sandbox.window.yapdpExportList,
        el: (id) => document.getElementById(id),
        fire: fire
    };
}

// The grouping result is built in the sandbox realm; copy it before comparing
// (deepStrictEqual compares prototypes).
function copyGroups(groups) {
    return Array.from(groups, (g) => ({ label: g.label, urls: Array.from(g.urls) }));
}

function optionOf(select, value) {
    return Array.from(select.options).filter((o) => o.value === value)[0];
}

async function run() {
    const page = makePage();
    const api = page.api;
    assert.ok(api && typeof api.mediaDisplayName === "function",
        "src/dragdrop.js must publish the label policy on window.yapdpExportList");

    // =====================================================================
    // 1. Label policy: what it IS vs. what the file is called
    // =====================================================================
    {
        const label = api.mediaDisplayName;

        assert.strictEqual(
            label("rk0.dsk", { format: "RK05", category: "UNIX", description: "Unix V5" }),
            "Unix V5 " + DOT + " RK05",
            "a shipped medium with metadata reads as its description and format");

        assert.strictEqual(label("ra0.dsk", { format: "RA81" }), "RA81",
            "without a description the format alone is the label");

        assert.strictEqual(label("rk5.dsk", { format: "RK05", category: "RT-11" }), "RK05",
            "a category is not part of the label: it only groups the menu");

        assert.strictEqual(label("rk5.dsk", null), "rk5",
            "a shipped medium without metadata reads as its bare file name");

        assert.strictEqual(label("mine.dsk", null), "mine",
            "an imported image loses its extension");

        assert.strictEqual(label("/tmp/foo.dsk", null), "foo",
            "an imported path loses the directory part as well");

        assert.strictEqual(label("foo.dsk.zst", null), "foo",
            "the .zst container suffix goes with the image suffix");

        assert.strictEqual(label("DEC-11-AJPB-PB.ptap", null), "DEC-11-AJPB-PB",
            "a paper tape is labelled the same way (name only)");
    }

    // =====================================================================
    // 2. Shipped media grouped by category, in a fixed order
    // =====================================================================
    {
        const groups = copyGroups(api.groupShippedByCategory(
            ["tm0.tap", "rk3.dsk", "rk0.dsk", "ra0.dsk", "tm1.tap", "rl1.dsk", "rk4.dsk"],
            {
                "rk0.dsk": { category: "UNIX" },
                "rk4.dsk": { category: "RT-11" },
                "rl1.dsk": { category: "RSX" },
                "tm0.tap": { category: "RSTS" },
                "rk3.dsk": { category: "XXDP" }
            }));

        assert.deepStrictEqual(groups.map((g) => g.label),
            ["UNIX", "RT-11", "RSX", "RSTS", "XXDP", "Other"],
            "groups follow UNIX, RT-11, RSX, RSTS, XXDP, Paper tapes, Other");
        const by = {};
        groups.forEach((g) => { by[g.label] = g.urls; });
        assert.deepStrictEqual(by.UNIX, ["rk0.dsk"])
        assert.deepStrictEqual(by.Other, ["ra0.dsk", "tm1.tap"],
            "media with no (or an unknown) category land in Other, in input order");

        assert.deepStrictEqual(
            copyGroups(api.groupShippedByCategory(["rk0.dsk"],
                { "rk0.dsk": { category: "UNIX" } })).map((g) => g.label),
            ["UNIX"],
            "empty groups are dropped");
    }

    // =====================================================================
    // 3. Automatic drive: format → controller slot
    // =====================================================================
    {
        const known = {
            rk0: true, rk1: true, rk2: true, rk3: true, rk4: true, rk5: true,
            rl0: true, rl1: true, rp0: true, ra0: true, tm0: true, tm1: true
        };

        assert.strictEqual(api.drivePrefixForFormat("RK05"), "rk");
        assert.strictEqual(api.drivePrefixForFormat("RL01/RL02"), "rl");
        assert.strictEqual(api.drivePrefixForFormat("RP04/RP06"), "rp");
        assert.strictEqual(api.drivePrefixForFormat("RA81"), "ra");
        assert.strictEqual(api.drivePrefixForFormat("TM11"), "tm");
        assert.strictEqual(api.drivePrefixForFormat("PTR11"), "",
            "the paper-tape reader has no disk slot");
        assert.strictEqual(api.drivePrefixForFormat(undefined), "",
            "an unknown model is not assigned a drive");

        assert.strictEqual(api.pickAutoDrive("unix5.dsk", { format: "RK05" }, {}, known),
            "rk0", "the lowest free drive of the family is taken");
        assert.strictEqual(
            api.pickAutoDrive("unix5.dsk", { format: "RK05" }, { rk0: true, rk1: true }, known),
            "rk2", "occupied drives are skipped, so the next free unit wins");
        assert.strictEqual(api.pickAutoDrive("rk3.dsk", { format: "RK05" }, {}, known),
            "rk3", "a medium named after a drive takes THAT drive, not rk0");
        assert.strictEqual(api.pickAutoDrive("rk0.dsk", { format: "RK05" }, { rk0: true }, known),
            "", "a busy home drive is not replaced by a foreign one");
        assert.strictEqual(api.pickAutoDrive("unix5.dsk", { format: "RK05" },
            { rk0: true, rk1: true, rk2: true, rk3: true, rk4: true, rk5: true }, known),
            "", "no free drive of that family means no assignment at all");
        assert.strictEqual(api.pickAutoDrive("mine.dsk", null, {}, known), "",
            "an import has no format, so it is never auto-assigned");
        assert.strictEqual(api.pickAutoDrive("DEC-11-AJPB-PB.ptap", { format: "PTR11" }, {}, known),
            "", "a paper tape is never assigned to a disk slot");
    }

    // =====================================================================
    // 4. The page uses the manifest: labels, groups and the auto drive
    // =====================================================================
    await settle();                     // QuickBoot.manifest() resolves
    page.api.refreshMountedList();

    {
        const image1 = page.el("assign-image-1");

        const rk0 = optionOf(image1, "rk0.dsk");
        assert.ok(rk0, "the shipped inventory is offered in the row: " +
            JSON.stringify(Array.from(image1.options).map((o) => o.value)));
        assert.strictEqual(rk0.textContent, "Unix V5 " + DOT + " RK05",
            "the option reads as the medium, not as the file name");
        assert.strictEqual(rk0.title, "Unix V5 " + DOT + " RK05",
            "and its title carries the same untruncated label");
        assert.strictEqual(optionOf(image1, "ra0.dsk").textContent, "RA81",
            "media without a description fall back to their format");

        // The Shipped section is split by category, in the fixed order; the
        // empty placeholder stays outside any group.
        const groups = Array.from(image1.children)
            .filter((c) => c.tagName === "optgroup")
            .map((c) => c.label);
        assert.deepStrictEqual(groups, ["UNIX", "RT-11", "RSX", "RSTS", "Other"],
            "the Shipped list is grouped by category: " + JSON.stringify(groups));
        assert.strictEqual(image1.children[0].value, "",
            "the empty entry stays the first, ungrouped option");
    }

    {
        // Choosing a medium with a known format claims its free drive.
        const row2 = {
            image: page.el("assign-image-2"),
            device: page.el("assign-device-2")
        };
        row2.image.value = "rk0.dsk";
        fire(row2.image, "change");
        assert.strictEqual(row2.device.value, "rk0",
            "selecting Unix V5 · RK05 assigns the free RK05 drive rk0");

        const row3 = {
            image: page.el("assign-image-3"),
            device: page.el("assign-device-3")
        };
        row3.image.value = "rl1.dsk";
        fire(row3.image, "change");
        assert.strictEqual(row3.device.value, "rl1",
            "RL01/RL02 media land on an RL drive");
        assert.strictEqual(optionOf(row3.image, "rl1.dsk").textContent,
            "RSX-11M v3.2 " + DOT + " RL01/RL02",
            "the RSX medium is labelled by its description and format");

        // rk0 is taken, so the next RK05 medium takes its home drive.
        const row1 = {
            image: page.el("assign-image-1"),
            device: page.el("assign-device-1")
        };
        row1.image.value = "rk1.dsk";
        fire(row1.image, "change");
        assert.strictEqual(row1.device.value, "rk1",
            "a second RK05 medium does not reuse rk0");
    }

    // =====================================================================
    // 5. BOOT is gated by the selected medium's "bootable" attribute
    // =====================================================================
    {
        assert.strictEqual(api.isBootableImage("rk0.dsk"), true,
            "bootable: true allows BOOT");
        assert.strictEqual(api.isBootableImage("rk2.dsk"), false,
            "a metadata entry without bootable blocks BOOT");
        assert.strictEqual(api.isBootableImage("rl1.dsk"), false,
            "bootable: false blocks BOOT");
        assert.strictEqual(api.isBootableImage("mine.dsk"), true,
            "an operator's own import (no metadata entry) keeps BOOT");

        // Clear the rows left by section 4 so no device clash masks the gate.
        for (let n = 1; n <= 3; n++) {
            page.el("assign-image-" + n).value = "";
            page.el("assign-device-" + n).value = "";
        }
        page.api.refreshMountedList();

        const image = page.el("assign-image-1");
        const device = page.el("assign-device-1");
        const boot = page.el("assign-boot-1");

        // bootable: true -> BOOT allowed.
        image.value = "rk0.dsk";
        fire(image, "change");
        device.value = "rk0";
        fire(device, "change");
        assert.strictEqual(boot.disabled, false,
            "bootable: true keeps the BOOT button enabled");
        assert.ok(boot.title.indexOf("RK0") !== -1,
            "the enabled BOOT tooltip names the device: " + boot.title);

        // Missing bootable -> BOOT blocked.
        image.value = "rk2.dsk";
        fire(image, "change");
        device.value = "rk2";
        fire(device, "change");
        assert.strictEqual(boot.disabled, true,
            "a medium without bootable must block BOOT");
        assert.ok(boot.title.indexOf("not bootable") !== -1,
            "the blocked BOOT tooltip explains why: " + boot.title);

        // bootable: false -> BOOT blocked.
        image.value = "rl1.dsk";
        fire(image, "change");
        device.value = "rl1";
        fire(device, "change");
        assert.strictEqual(boot.disabled, true,
            "bootable: false must block BOOT");
        assert.ok(boot.title.indexOf("not bootable") !== -1,
            "the tooltip explains the false bootable value: " + boot.title);

        // An operator's own import has no metadata entry: still bootable.
        image.value = "mine.dsk";
        fire(image, "change");
        device.value = "rk4";
        fire(device, "change");
        assert.strictEqual(boot.disabled, false,
            "an imported image with no metadata entry keeps BOOT enabled");
    }

    console.log("storage-media-assign: all checks passed");
}

run().catch((err) => {
    console.error(err && err.stack ? err.stack : String(err));
    process.exit(1);
});
