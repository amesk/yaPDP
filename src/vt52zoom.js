/**
 * yaPDP — VT52 zoom toggle.
 *
 * The floating zoom button hides the VT52 cabinet and grows the tube to the
 * largest 4:3 box the window allows, clearing the corner controls. The state is
 * PER TERMINAL (console TT0, TTY1, TTY2 — one flag each) and lives in
 * Config.vt52Zoom, so each terminal remembers its own zoom between sessions.
 *
 * The button acts on the VT52 page currently on screen (the .page.active one);
 * pressing it while no VT52 page is shown does nothing. The page <-> terminal
 * mapping is the same one initVT52Page() uses in src/pdp11-app.js.
 *
 * The module is DOM-light and exposes its pure decisions for testing; the
 * actual class toggling and scaling are delegated to the app (window.vt52Zoom
 * / window.vt52Unzoom), which owns the geometry.
 */
"use strict";

var Vt52Zoom = (function () {
    "use strict";

    // page id -> terminal index (the order initVT52Page uses).
    var PAGE_UNIT = {
        "page-vt52-console": 0,
        "page-vt52": 1,
        "page-vt52-2": 2
    };

    // The terminal index of the VT52 page currently on screen, or -1 when the
    // visible page is not a VT52 one (teletype, printer, panel, config, …).
    function activeUnit(doc) {
        doc = doc || (typeof document !== "undefined" ? document : null);
        if (!doc) return -1;
        var page = doc.querySelector(".page.active");
        if (!page || !page.id) return -1;
        return Object.prototype.hasOwnProperty.call(PAGE_UNIT, page.id)
            ? PAGE_UNIT[page.id]
            : -1;
    }

    // Is this terminal zoomed? Reads the live config when available, falling
    // back to the persisted value. Always a boolean.
    function isZoomed(unit) {
        if (typeof Config === "undefined") return false;
        var cfg = Config.get ? Config.get() : null;
        var flags = (cfg && cfg.vt52Zoom) || [];
        return !!flags[unit];
    }

    // Persist a new zoom flag for one terminal. The whole array is written back
    // (Config stores a scalar set, so the array is copied, not mutated in place).
    function setZoomed(unit, value) {
        if (typeof Config === "undefined" || !Config.set) return;
        var cfg = Config.get ? Config.get() : null;
        var flags = ((cfg && cfg.vt52Zoom) || [false, false, false]).slice();
        while (flags.length < 3) flags.push(false);
        flags[unit] = !!value;
        Config.set({ vt52Zoom: flags });
    }

    // Refresh the button icon/label for the terminal currently on screen.
    function updateUI() {
        var btn = (typeof document !== "undefined")
            ? document.getElementById("zoom-btn")
            : null;
        if (!btn) return false;
        var unit = activeUnit();
        var on = unit >= 0 && isZoomed(unit);
        var use = btn.querySelector("use");
        btn.classList.toggle("zoom-on", on);
        // Hidden, not disabled, where there is no VT52 terminal: a greyed-out
        // button still claims a corner and invites a click that can do nothing.
        // The other floating controls use the same .hidden convention.
        btn.classList.toggle("hidden", unit < 0);
        if (use) use.setAttribute("href", on ? "#icon-zoom-exit" : "#icon-zoom");
        btn.disabled = false;
        btn.setAttribute("aria-label", on ? "Restore the VT52 cabinet" : "Zoom the VT52 screen");
        btn.title = on ? "Restore the VT52 cabinet" : "Zoom the VT52 screen";
        return on;
    }

    // Apply the stored flag to the terminal on screen. Called on startup and
    // whenever the visible page changes, so a terminal comes back zoomed.
    function applyActive() {
        var unit = activeUnit();
        if (unit < 0) return;
        var page = document.querySelector(".page.active");
        if (!page) return;
        var rig = page.querySelector(".vt52-rig");
        if (!rig) return;
        if (isZoomed(unit)) {
            if (typeof window.vt52Zoom === "function") window.vt52Zoom(rig);
        } else if (typeof window.vt52Unzoom === "function") {
            window.vt52Unzoom(rig);
        }
    }

    function toggle() {
        var unit = activeUnit();
        if (unit < 0) return Promise.resolve(false);
        return toggleUnit(unit);
    }

    /**
     * toggleUnit(unit) — flip one terminal's zoom, whatever page is on screen.
     *
     * The button acts on the terminal you are looking at, so it goes through
     * activeUnit(); a double click on a screen names its own terminal instead
     * and must not be redirected to whichever page happens to be active.
     */
    function toggleUnit(unit) {
        if (typeof unit !== "number" || unit < 0) return Promise.resolve(false);
        var next = !isZoomed(unit);
        setZoomed(unit, next);
        // Apply to the rig of that unit if it is on screen — a rig on a hidden
        // page is laid out at zero size, so zooming it there would measure
        // nothing; applyActive() on the next page change picks it up instead.
        var rig = rigForUnit(unit);
        if (rig) {
            if (next && typeof window.vt52Zoom === "function") window.vt52Zoom(rig);
            else if (!next && typeof window.vt52Unzoom === "function") window.vt52Unzoom(rig);
        }
        updateUI();
        return Promise.resolve(next);
    }

    /** The rig element belonging to a terminal unit, or null if not on screen. */
    function rigForUnit(unit) {
        if (typeof document === "undefined") return null;
        var pageId = null;
        for (var id in PAGE_UNIT) {
            if (PAGE_UNIT[id] === unit) pageId = id;
        }
        if (!pageId) return null;
        var page = document.getElementById(pageId);
        if (!page || !page.classList.contains("active")) return null;
        return page.querySelector(".vt52-rig");
    }

    /**
     * applyReverseVideo() — stamp the DECscope's reverse-video class on the rigs
     * that should carry it.
     *
     * The class is per rig, not on <body>: a body class repainted every tube,
     * VT100 included, and the VT100 has no reverse-video switch of its own. A rig
     * on a hidden page cannot be measured or found when the operator flips the
     * switch, so this runs again whenever the visible page changes.
     */
    function applyReverseVideo() {
        if (typeof document === "undefined") return;
        // The switch is per terminal: the rig carries the applied flag, with
        // the Config array as a fallback for a rig not yet stamped by the host.
        var cfg = (typeof Config !== "undefined" && Config.get) ? Config.get() : null;
        var flags = (cfg && Array.isArray(cfg.vt52ReverseVideo))
            ? cfg.vt52ReverseVideo : null;
        var rigs = document.querySelectorAll(".vt52-rig");
        for (var i = 0; i < rigs.length; i++) {
            // Only the VT52-family rigs take the switch. Keyed off the rig's
            // stated dialect rather than "has a non-VT52 artwork": the
            // 15IE-00-013 is a VT52-class tube (it borrows the DECscope
            // artwork for now) and must keep the switch, while the VT100 is
            // the only terminal that has none.
            var rig = rigs[i];
            if (rig.dataset && rig.dataset.dialect === "vt100") continue;
            var on = false;
            if (rig.dataset && typeof rig.dataset.reverseVideo !== "undefined") {
                on = rig.dataset.reverseVideo === "1";
            } else if (flags && rig.dataset && typeof rig.dataset.unit !== "undefined") {
                on = !!flags[Number(rig.dataset.unit)];
            }
            rig.classList.toggle("reverse-video", on);
        }
    }

    function init() {
        if (typeof document === "undefined" || typeof window === "undefined") return;
        var btn = document.getElementById("zoom-btn");
        if (!btn) return;

        btn.addEventListener("click", function () {
            toggle();
        });

        // The zoom flag is per terminal, so the button follows the page: it
        // re-reads the active terminal whenever navigation happens.
        document.addEventListener("yapdp:pagechange", function () {
            applyActive();
            applyReverseVideo();
            updateUI();
        });

        applyActive();
        updateUI();
    }

    return {
        PAGE_UNIT: PAGE_UNIT,
        activeUnit: activeUnit,
        isZoomed: isZoomed,
        setZoomed: setZoomed,
        applyActive: applyActive,
        updateUI: updateUI,
        toggle: toggle,
        toggleUnit: toggleUnit,
        applyReverseVideo: applyReverseVideo,
        rigForUnit: rigForUnit,
        init: init
    };
})();

if (typeof window !== "undefined") {
    window.Vt52Zoom = Vt52Zoom;
}
