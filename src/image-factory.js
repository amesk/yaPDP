/*
 * image-factory.js — pure builder for blank disk images.
 *
 * STORAGE | IMAGES lets the operator create an empty disk of a chosen type
 * instead of importing a file. This module owns the policy of that action:
 * which types exist (DriveGeometry.MODELS), how big the blank bytes are, what
 * a valid logical name is and which default name to suggest. It is DOM-free
 * and side-effect free so the UI (src/dragdrop.js) and the tests share one
 * implementation.
 *
 * Format (see plans/storage-create-new-empty.md):
 *   - disk: flat, zero-filled raw file of exactly the geometry size. The
 *     controllers address disks linearly and the guest formats a blank pack
 *     itself; no boot block or bad-sector map is pre-built.
 *
 * TM11 magtape is not offered: the emulated TM11 implements no guest write
 * command, so a "blank" tape would be unusable as a writable medium.
 *
 * UMD-ish: exports to window in the browser, module.exports in Node (tests).
 */
"use strict";

var ImageFactory = (() => {
    "use strict";

    // Resolve DriveGeometry: a global in the browser/VM pages, or the sibling
    // module when this file is required directly by Node tests.
    var DG = (typeof DriveGeometry !== "undefined") ? DriveGeometry : null;
    if (!DG && typeof require === "function") {
        try { DG = require("./drive-geometry.js").DriveGeometry; } catch (err) { DG = null; }
    }

    // The extension is not cosmetic: MountMap.urlFor and the boot commands key
    // off .dsk, so every disk family keeps the same extension.
    var FAMILY_EXT = { rk: "dsk", rl: "dsk", rp: "dsk", ra: "dsk" };

    // The static device list offered by Drive Assignments (pdp11.html):
    // rk0-rk7, rl0-rl3, rp0-rp4, ra0-ra3. Used ONLY to pick the suggested
    // default name; the operator may enter any valid name.
    var FAMILY_UNITS = {
        rk: [0, 1, 2, 3, 4, 5, 6, 7],
        rl: [0, 1, 2, 3],
        rp: [0, 1, 2, 3, 4],
        ra: [0, 1, 2, 3]
    };

    var NAME_RE = /^[a-z0-9][a-z0-9._-]*\.dsk$/;

    function modelFor(typeId) {
        if (!DG || typeof DG.modelOf !== "function") return null;
        return DG.modelOf(typeId);
    }

    function normalizeName(name) {
        var s = String(name == null ? "" : name).trim().toLowerCase();
        if (s.endsWith(".zst")) s = s.slice(0, -4);
        return s;
    }

    function isTaken(taken, url) {
        if (!taken || !url) return false;
        if (Array.isArray(taken)) return taken.indexOf(url) !== -1;
        if (typeof taken.has === "function") {
            try { return taken.has(url) === true; } catch (err) { return false; }
        }
        if (typeof taken === "object") {
            return Object.prototype.hasOwnProperty.call(taken, url) && !!taken[url];
        }
        return false;
    }

    /** models() -> ordered model list for the UI (copy). */
    function models() {
        if (!DG || typeof DG.models !== "function") return [];
        return DG.models();
    }

    /** sizeOf(typeId) -> byte size of the blank medium, or null if unknown. */
    function sizeOf(typeId) {
        var model = modelFor(typeId);
        return model ? model.bytes : null;
    }

    /**
     * buildBytes(typeId, ctor) -> zero-filled byte array for the medium, or
     * null for an unknown type. `ctor` lets Node tests substitute a small
     * recording constructor instead of allocating a 456 MB RA81 buffer.
     */
    function buildBytes(typeId, ctor) {
        var model = modelFor(typeId);
        if (!model) return null;
        var Ctor = (typeof ctor === "function") ? ctor : Uint8Array;
        return new Ctor(model.bytes);
    }

    /**
     * validateName(name, typeId) -> { ok, url, reason }.
     * The logical URL is lowercase and carries the extension of its family.
     */
    function validateName(name, typeId) {
        var model = modelFor(typeId);
        if (!model) {
            return {
                ok: false,
                url: "",
                reason: "Unknown image type: " + String(typeId == null ? "" : typeId) + "."
            };
        }
        var url = normalizeName(name);
        if (!url) {
            return { ok: false, url: "", reason: "Enter an image name." };
        }
        var ext = FAMILY_EXT[model.family] || "dsk";
        if (url.slice(-(ext.length + 1)) !== "." + ext) {
            return {
                ok: false,
                url: url,
                reason: "Name must end with ." + ext + " for " + model.label + "."
            };
        }
        if (!NAME_RE.test(url)) {
            return {
                ok: false,
                url: url,
                reason: "Name may contain only lowercase letters, digits, dots, dashes and " +
                    "underscores, and must start with a letter or digit."
            };
        }
        return { ok: true, url: url, reason: "" };
    }

    /**
     * defaultName(typeId, taken) -> first free "<prefix><unit>.<ext>", skipping
     * names present in `taken` (array, Set or object map). "" for unknown type.
     */
    function defaultName(typeId, taken) {
        var model = modelFor(typeId);
        if (!model) return "";
        var ext = FAMILY_EXT[model.family] || "dsk";
        var prefix = model.family;
        var units = FAMILY_UNITS[prefix] || [];
        var i, name;
        for (i = 0; i < units.length; i++) {
            name = prefix + units[i] + "." + ext;
            if (!isTaken(taken, name)) return name;
        }
        var start = units.length ? units[units.length - 1] + 1 : 0;
        for (i = start; i < start + 1000; i++) {
            name = prefix + i + "." + ext;
            if (!isTaken(taken, name)) return name;
        }
        return "";
    }

    /**
     * plan({ typeId, name, taken }) ->
     * { ok, typeId, url, size, geometry, reason }.
     * A missing name is filled from defaultName(); an explicitly empty name is
     * refused by the validator.
     */
    function plan(options) {
        var opts = options || {};
        var typeId = String(opts.typeId == null ? "" : opts.typeId).toLowerCase();
        var model = modelFor(typeId);
        if (!model) {
            return {
                ok: false,
                typeId: typeId,
                url: "",
                size: null,
                geometry: "",
                reason: "Unknown image type: " + String(opts.typeId == null ? "" : opts.typeId) + "."
            };
        }
        var rawName = opts.name;
        if (rawName === undefined || rawName === null) {
            rawName = defaultName(typeId, opts.taken);
        }
        var check = validateName(rawName, typeId);
        if (!check.ok) {
            return {
                ok: false,
                typeId: typeId,
                url: check.url || "",
                size: model.bytes,
                geometry: model.geometry,
                reason: check.reason
            };
        }
        if (isTaken(opts.taken, check.url)) {
            return {
                ok: false,
                typeId: typeId,
                url: check.url,
                size: model.bytes,
                geometry: model.geometry,
                reason: "An image named " + check.url + " already exists."
            };
        }
        return {
            ok: true,
            typeId: typeId,
            url: check.url,
            size: model.bytes,
            geometry: model.geometry,
            reason: ""
        };
    }

    return {
        models,
        sizeOf,
        buildBytes,
        validateName,
        defaultName,
        plan
    };
})();

if (typeof module !== "undefined" && module.exports) module.exports = { ImageFactory };
if (typeof window !== "undefined") window.ImageFactory = ImageFactory;
