#!/usr/bin/env node
/**
 * VT52 zoom mode — contract tests.
 *
 * Zoom hides the cabinet artwork and grows the tube to the largest 4:3 box the
 * window allows, clearing the corner controls. The state is PER TERMINAL
 * (console TT0, TTY1, TTY2) and persists in Config.vt52Zoom, so each terminal
 * remembers its own zoom between sessions.
 *
 * This suite parses the production sources and pins the pieces that must agree:
 *   • the page <-> terminal mapping (src/vt52zoom.js) and the order
 *     initVT52Page uses (src/pdp11-app.js);
 *   • the config shape (src/config.js): a three-boolean array, defaulting off;
 *   • the three-layer styling: outer case, recessed bezel, tube — where the two
 *     hidden pieces of the old cabinet (top vent grille, right-hand "digital"
 *     panel) must NOT come back;
 *   • the fit arithmetic: the tube is inset by both walls, and the reserved
 *     gutters keep the box clear of the floating corner buttons.
 *
 * Run with:  node tests/vt52-zoom.test.js
 *
 * Exit code 0 = all tests passed, non-zero = failure.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const assert = require("assert");

const CSS_PATH = path.join(__dirname, "..", "css", "pdp11.css");
const ZOOM_PATH = path.join(__dirname, "..", "src", "vt52zoom.js");
const CONFIG_PATH = path.join(__dirname, "..", "src", "config.js");
const APP_PATH = path.join(__dirname, "..", "src", "pdp11-app.js");
const HTML_PATH = path.join(__dirname, "..", "pdp11.html");

// Extract a single top-level CSS rule body by selector (brace balancing).
function extractRule(css, selector) {
  const marker = selector + " {";
  const start = css.indexOf(marker);
  assert.ok(start !== -1, "rule not found: " + selector);
  const open = start + marker.length - 1;
  let depth = 0;
  for (let i = open; i < css.length; i++) {
    if (css[i] === "{") depth++;
    else if (css[i] === "}") {
      depth--;
      if (depth === 0) return css.slice(open, i + 1);
    }
  }
  throw new Error("unbalanced braces for: " + selector);
}

function run() {
  const css = fs.readFileSync(CSS_PATH, "utf8");
  const zoom = fs.readFileSync(ZOOM_PATH, "utf8");
  const config = fs.readFileSync(CONFIG_PATH, "utf8");
  const app = fs.readFileSync(APP_PATH, "utf8");
  const html = fs.readFileSync(HTML_PATH, "utf8");

  // --- 1. The page <-> terminal mapping -----------------------------------
  {
    // The zoom module must map exactly the three VT52 pages, in the same
    // terminal order initVT52Page() registers them.
    assert.ok(/PAGE_UNIT/.test(zoom), "vt52zoom.js must declare PAGE_UNIT");
    for (const [pageId, unit] of [
      ["page-vt52-console", 0],
      ["page-vt52", 1],
      ["page-vt52-2", 2]
    ]) {
      const re = new RegExp('"' + pageId + '"\\s*:\\s*' + unit);
      assert.ok(re.test(zoom),
        "PAGE_UNIT must map " + pageId + " to terminal " + unit);
    }
    // ... and the app must register the terminals in that same order, or the
    // flags would land on the wrong terminal.
    const reg = /initVT52Page\((\d),\s*'(page-vt52[^']*)'/g;
    const seen = {};
    let m;
    while ((m = reg.exec(app)) !== null) seen[m[2]] = Number(m[1]);
    assert.strictEqual(seen["page-vt52-console"], 0, "console must be terminal 0");
    assert.strictEqual(seen["page-vt52"], 1, "TTY1 must be terminal 1");
    assert.strictEqual(seen["page-vt52-2"], 2, "TTY2 must be terminal 2");
  }

  // --- 2. Config shape: three booleans, default off ------------------------
  {
    assert.ok(/vt52Zoom:\s*\[false,\s*false,\s*false\]/.test(config),
      "Config DEFAULTS must ship vt52Zoom as three false flags (per terminal)");
    assert.ok(/function normalizeVt52Zoom/.test(config),
      "Config must normalize the zoom flags");
    assert.ok(/vt52Zoom:\s*normalizeVt52Zoom\(o\.vt52Zoom\)/.test(config),
      "Config.validate must route vt52Zoom through the normalizer");
    // A missing/garbage value must not throw and must yield three flags.
    const norm = /function normalizeVt52Zoom\(value\)\s*\{([\s\S]*?)\n    \}/.exec(config);
    assert.ok(norm, "normalizeVt52Zoom body not found");
    const body = norm[1];
    assert.ok(/Array\.isArray/.test(body),
      "the normalizer must reject non-arrays (old configs keep the cabinet)");
    assert.ok(/\[false, false, false\]/.test(body),
      "the normalizer must fall back to three false flags");
  }

  // --- 3. Persistence: the flag survives through Config --------------------
  {
    assert.ok(/Config\.set\(\{\s*vt52Zoom:/.test(zoom),
      "the zoom state must be written back through Config.set");
    assert.ok(/Config\.get\(\)/.test(zoom),
      "the zoom state must be read back through Config.get");
    // It must copy the array rather than mutating the stored one (Config holds
    // a frozen set; writing into it would be lost or throw in strict mode).
    assert.ok(/\.slice\(\)/.test(zoom),
      "setZoomed must copy the flags array before editing it");
  }

  // --- 4. The button ------------------------------------------------------
  {
    assert.ok(/id="zoom-btn"/.test(html), "pdp11.html must carry the zoom button");
    assert.ok(/id="icon-zoom"/.test(html) && /id="icon-zoom-exit"/.test(html),
      "pdp11.html must carry both zoom icons");
    assert.ok(/src\/vt52zoom\.js/.test(html),
      "pdp11.html must load src/vt52zoom.js");
    // It must sit left of the fullscreen button, not on top of it.
    const fsRule = extractRule(css, ".fullscreen-btn");
    const zoomRule = extractRule(css, ".zoom-btn");
    assert.ok(/position\s*:\s*fixed/.test(zoomRule) && /position\s*:\s*fixed/.test(fsRule),
      "both floating buttons must be fixed");
    const fsRight = parseFloat(/right\s*:\s*([0-9.]+)px/.exec(fsRule)[1]);
    const zRight = parseFloat(/right\s*:\s*([0-9.]+)px/.exec(zoomRule)[1]);
    const fsWidth = parseFloat(/width\s*:\s*([0-9.]+)px/.exec(fsRule)[1]);
    assert.ok(zRight >= fsRight + fsWidth,
      "the zoom button must clear the fullscreen button (" + zRight + " vs " +
      (fsRight + fsWidth) + ")");
    // One active-state class, mirroring the fullscreen button.
    assert.ok(/\.zoom-btn\.zoom-on/.test(css),
      "the lit zoom state must be styled");
    // Off a VT52 page the button disappears — a greyed-out control would still
    // occupy the corner and invite a click that can do nothing. Same .hidden
    // convention as .quick-boot-btn / .console-reboot.
    assert.ok(/\.zoom-btn\.hidden\s*\{[^}]*display\s*:\s*none/.test(css),
      "the zoom button must be hidden (not merely disabled) where no VT52 is shown");
    assert.ok(/classList\.toggle\("hidden"/.test(zoom),
      "updateUI must toggle the .hidden class from the active terminal");
    assert.strictEqual(/\.zoom-btn:disabled/.test(css), false,
      "the zoom button must not be styled as disabled any more");
  }

  // --- 5. Page change keeps the button honest -----------------------------
  {
    assert.ok(/yapdp:pagechange/.test(zoom),
      "vt52zoom.js must follow the active page");
    const panel = fs.readFileSync(path.join(__dirname, "..", "src", "pdp11-panel.js"), "utf8");
    assert.ok(/yapdp:pagechange/.test(panel),
      "switchPage must announce the page change");
  }

  // --- 6. The three-layer zoom styling ------------------------------------
  {
    const backdrop = extractRule(css, ".vt52-zoomed .vt52-backdrop");
    assert.ok(/display\s*:\s*none/.test(backdrop),
      "zoom must hide the artwork backdrop");

    const outer = extractRule(css, ".vt52-zoomed");
    assert.ok(/gradient/.test(outer),
      "the DECscope case keeps its moulded-plastic gradient");
    assert.ok(/border-top-color\s*:\s*#ece6d8/.test(outer),
      "the DECscope case keeps the light top catch");
    assert.ok(/--vt52-case-wall\s*:/.test(outer) && /--vt52-bezel-wall\s*:/.test(outer),
      "both wall thicknesses must be published as variables");

    // The VT100's own plastic. Zoom builds the case in CSS rather than from the
    // artwork, so without these rules a maximised VT100 reads as a DECscope.
    // extractRule matches the FIRST occurrence of the marker, and the DECscope
    // rule `.vt52-zoomed {` is a prefix of this one — so slice the block
    // ourselves, starting at the VT100 selector.
    const vtIdx = css.indexOf(".vt52-rig[data-dialect=\"vt100\"].vt52-zoomed");
    assert.ok(vtIdx !== -1, "the VT100 zoom case rule must exist");
    const vtEnd = css.indexOf("\n}", vtIdx);
    // Strip the comments before asserting: the rule's own note explains that a
    // gradient was dropped, and that prose would satisfy a naive /gradient/ test.
    const vt100Case = css.slice(vtIdx, vtEnd + 2).replace(/\/\*[\s\S]*?\*\//g, "");
    assert.ok(/#f3d383/.test(vt100Case),
      "a rig showing the VT100 artwork must use the artist's hull colour");
    assert.ok(/#d4ab4a/.test(vt100Case),
      "and the artist's outline");
    assert.ok(!/gradient/.test(vt100Case),
      "flat too — the same glare applies");
    const vtBezIdx = css.indexOf(".vt52-rig[data-dialect=\"vt100\"].vt52-zoomed .vt52-bezel");
    assert.ok(vtBezIdx !== -1, "the VT100 bezel rule must exist");
    const vt100Bezel = css.slice(vtBezIdx, css.indexOf("\n}", vtBezIdx) + 2)
        .replace(/\/\*[\s\S]*?\*\//g, "");
    assert.ok(/background\s*:/.test(vt100Bezel),
      "the VT100 bezel takes its own shade, not the DECscope's");

    // The 15IE-00-013's dark cabinet. Zoom builds the case in CSS, so without
    // these rules a maximised 15IE fell through to the DECscope's off-white
    // moulding. The palette is the VT11's (#4a4438 / #3a352a / #2b2822 with the
    // #6a655a outline), and the block must sit AFTER the generic .vt52-zoomed
    // rule the way the VT100 override does.
    const decIdx = css.indexOf(".vt52-zoomed {");
    assert.ok(decIdx !== -1, "the generic DECscope zoom case rule must exist");
    const ieIdx = css.indexOf(".vt52-rig[data-dialect=\"ie15\"].vt52-zoomed {");
    assert.ok(ieIdx !== -1, "the 15IE zoom case rule must exist");
    assert.ok(ieIdx > decIdx,
      "the 15IE zoom block must come after the generic .vt52-zoomed rule");
    const ieEnd = css.indexOf("\n}", ieIdx);
    const ie15Case = css.slice(ieIdx, ieEnd + 2).replace(/\/\*[\s\S]*?\*\//g, "");
    assert.ok(/#4a4438/.test(ie15Case),
      "the 15IE zoom case must use the VT11 cabinet gradient (top stop #4a4438)");
    assert.ok(/#6a655a/.test(ie15Case),
      "the 15IE zoom case must use the VT11 outline (#6a655a)");
    assert.ok(/border-top-color\s*:\s*#7b756a/.test(ie15Case),
      "the 15IE zoom case must keep the VT11's light top catch");
    assert.ok(/position\s*:\s*relative/.test(ie15Case),
      "the 15IE zoom case must keep position: relative");

    const ieBezIdx = css.indexOf(
      ".vt52-rig[data-dialect=\"ie15\"].vt52-zoomed .vt52-bezel {");
    assert.ok(ieBezIdx !== -1, "the 15IE zoom bezel rule must exist");
    const ie15Bezel = css.slice(ieBezIdx, css.indexOf("\n}", ieBezIdx) + 2)
        .replace(/\/\*[\s\S]*?\*\//g, "");
    assert.ok(/#3a352a/.test(ie15Bezel) && /#2b2822/.test(ie15Bezel),
      "the 15IE bezel must take the VT11's dark shades, not the DECscope's");
    assert.ok(/border\s*:\s*1px solid #6a655a/.test(ie15Bezel),
      "the 15IE bezel must carry the VT11 outline");
    assert.ok(!/#e2dbc9|#d4ccb8|#c4bba5/.test(ie15Bezel),
      "the 15IE bezel must not keep the light DECscope plastic");

    const ieCrtIdx = css.indexOf(
      ".vt52-rig[data-dialect=\"ie15\"].vt52-zoomed .vt52-crt {");
    assert.ok(ieCrtIdx !== -1, "the 15IE zoom tube rule must exist");
    const ie15Crt = css.slice(ieCrtIdx, css.indexOf("\n}", ieCrtIdx) + 2)
        .replace(/\/\*[\s\S]*?\*\//g, "");
    assert.ok(/border-color\s*:\s*#1a1a1a/.test(ie15Crt),
      "the 15IE tube rim must match the VT11 CRT (#1a1a1a)");

    // The DECscope bezel: its own block, matched by the selector WITHOUT the
    // data-artwork part (which would otherwise pick up the VT100 rule above).
    const bezIdx = css.indexOf("\n.vt52-zoomed .vt52-bezel");
    assert.ok(bezIdx !== -1, "the DECscope bezel rule must exist");
    const bezel = css.slice(bezIdx, css.indexOf("\n}", bezIdx) + 2);
    assert.ok(/position\s*:\s*absolute/.test(bezel),
      "the bezel must be an absolute layer (not a flex child that steals space)");
    assert.ok(/inset\s+0\s+4px\s+12px/.test(bezel),
      "the bezel must be recessed by an inner shadow (the old .vt52-bezel trim)");
    assert.ok(/left\s*:\s*var\(--vt52-case-wall\)/.test(bezel) &&
      /right\s*:\s*var\(--vt52-case-wall\)/.test(bezel),
      "the bezel must fill the case inside the outer wall");

    const tube = extractRule(css, ".vt52-zoomed .vt52-crt");
    assert.ok(/left\s*:\s*var\(--vt52-tube-left\)/.test(tube),
      "the tube must be inset by both walls");
    assert.ok(/inset\s+0\s+0\s+90px/.test(tube),
      "the tube must keep its glass vignette");

    // The two pieces of the old cabinet that belong to hidden parts must stay
    // away: the vent grille and the "digital" side panel.
    assert.strictEqual(css.indexOf(".vt52-vents"), -1,
      "the top vent grille must NOT come back in zoom mode");
    assert.strictEqual(css.indexOf(".vt52-side-plastic"), -1,
      "the right-hand digital panel must NOT come back in zoom mode");
  }

  // --- 7. The fit arithmetic ----------------------------------------------
  {
    // The walls are a fraction of the tube's scale, so the frame keeps the same
    // proportion to the glass at any size. Measured before the change: 36px a
    // side on a 1440 window (4.2% of the tube) against the same 36px on a 393
    // window (12.6%) — the frame never grew, it failed to shrink with the
    // machine. The constants are therefore in SVG units, named, and the fit
    // multiplies them by the live u.
    assert.ok(/VT52_CASE_WALL_U\s*=\s*([\d.]+)/.test(app),
      "the outer wall thickness must be a named constant (in SVG units)");
    assert.ok(/VT52_BEZEL_WALL_U\s*=\s*([\d.]+)/.test(app),
      "the bezel wall thickness must be a named constant (in SVG units)");
    assert.ok(/VT52_REF_U\s*=\s*([\d.]+)/.test(app),
      "the reference scale the wall proportions were chosen at must be named, " +
      "or the fallback below cannot be checked against it");

    const caseWallU = Number(/VT52_CASE_WALL_U\s*=\s*([\d.]+)/.exec(app)[1]);
    const bezelWallU = Number(/VT52_BEZEL_WALL_U\s*=\s*([\d.]+)/.exec(app)[1]);
    const refU = Number(/VT52_REF_U\s*=\s*([\d.]+)/.exec(app)[1]);

    // The walls must actually be multiplied by u in the fit, or they are
    // constants in disguise and the phone frame goes thick again.
    assert.ok(/VT52_CASE_WALL_U\s*\*\s*u/.test(app) &&
      /VT52_BEZEL_WALL_U\s*\*\s*u/.test(app),
      "the walls must be scaled by u in the zoom fit, not used as pixels");

    // The tube's offset is published from the same two numbers, so the case,
    // its bezel and the glass cannot disagree about where the plastic ends.
    assert.ok(/--vt52-tube-left/.test(app) && /--vt52-tube-top/.test(app),
      "the tube offset must be published alongside the walls, so all three " +
      "layers come from one set of numbers");

    // The stylesheet keeps a fallback for the case where the script never runs.
    // It must equal the walls at the reference scale, or a page whose script
    // failed would show a frame of a different thickness than a scaled one.
    const cssCase = Number(/--vt52-case-wall\s*:\s*([\d.]+)px/.exec(
      extractRule(css, ".vt52-zoomed"))[1]);
    const cssBezel = Number(/--vt52-bezel-wall\s*:\s*([\d.]+)px/.exec(
      extractRule(css, ".vt52-zoomed"))[1]);
    assert.ok(Math.abs(cssCase - caseWallU * refU) < 0.6,
      "the CSS fallback outer wall (" + cssCase + "px) must match the formula " +
      "at the reference scale (" + (caseWallU * refU).toFixed(2) + "px)");
    assert.ok(Math.abs(cssBezel - bezelWallU * refU) < 0.6,
      "the CSS fallback bezel wall (" + cssBezel + "px) must match the formula " +
      "at the reference scale (" + (bezelWallU * refU).toFixed(2) + "px)");

    // The tube offset in the stylesheet is the sum of the fallback walls plus
    // their hairlines — the same sum the script writes when it runs.
    const tubeLeftRaw = /--vt52-tube-left\s*:\s*([^;]+);/.exec(
      extractRule(css, ".vt52-zoomed"))[1].trim();
    assert.ok(/calc\(/.test(tubeLeftRaw),
      "the fallback tube offset must be calced from the two fallback walls, " +
      "not written as a literal that can drift from them");
    assert.ok(tubeLeftRaw.indexOf("--vt52-case-wall") !== -1 &&
      tubeLeftRaw.indexOf("--vt52-bezel-wall") !== -1,
      "the fallback tube offset must be the sum of both walls");

    // The screen marker is the tube: its size must come from the artwork data.
    assert.ok(/VT52_SCREEN_W\s*=\s*112\.852/.test(app) &&
      /VT52_SCREEN_H\s*=\s*84\.639/.test(app),
      "the tube size must be the Screen marker dimensions");
    assert.ok(Math.abs((112.852 / 84.639) - (4 / 3)) < 1e-4,
      "the Screen marker must stay 4:3, or zoom would letterbox the canvas");

    // The fit must reserve the corner controls: a height-only or width-only
    // fit used to push the tube under the floating buttons.
    assert.ok(/VT52_GUTTER_SIDE/.test(app) && /VT52_GUTTER_TOP/.test(app) &&
      /VT52_GUTTER_BOTTOM/.test(app),
      "the fit must reserve gutters for the floating controls");
    assert.ok(/getBoundingClientRect\(\)\.top/.test(app),
      "the fit must measure the box's real top (the page centres its content)");
  }

  // --- 8. Leaving zoom re-fits the cabinet at once -------------------------
  {
    // Unzooming changes the TERMINAL's own size, not the page's box, so the
    // ResizeObserver in installVT52Scaling() (it watches the page) never fires.
    // Without an explicit re-fit the cabinet came back at its natural 1074x830
    // size, unscaled, and the page's overflow: hidden clipped its lower half
    // until the next window resize. The fit is therefore addressed per page id
    // through the registry installVT52Scaling() publishes.
    assert.ok(/var VT52_FIT = \{\};/.test(app),
      "installVT52Scaling must publish its per-page fit callbacks in VT52_FIT");
    assert.ok(/VT52_FIT\[pageId\] = apply;/.test(app),
      "installVT52Scaling must register each page's fit callback");
    assert.ok(/function vt52Rescale\(rig\)/.test(app),
      "the app must expose a vt52Rescale(rig) re-fit helper");
    assert.ok(/window\.vt52Rescale = vt52Rescale;/.test(app),
      "vt52Rescale must be published on window for the zoom module");
    // The old hook was never defined anywhere — a silent no-op, which is how
    // the stale (clipped) geometry survived. No CALL may come back.
    assert.strictEqual(/window\.__vt52Rescale\s*\(/.test(app), false,
      "the dead window.__vt52Rescale() call must be gone");

    const unzoom = /function vt52Unzoom\(rig\)\s*\{([\s\S]*?)\n\}/.exec(app);
    assert.ok(unzoom, "vt52Unzoom body not found");
    assert.ok(/window\.vt52Rescale\(rig\)/.test(unzoom[1]),
      "vt52Unzoom must re-fit the cabinet it just uncovered");

    // ... and it must be the rig's OWN page: TTY 1 must never be fitted with
    // the console page's callback.
    const rescale = /function vt52Rescale\(rig\)\s*\{([\s\S]*?)\n\}/.exec(app);
    assert.ok(rescale, "vt52Rescale body not found");
    assert.ok(/rig\.closest\('\.page'\)/.test(rescale[1]),
      "vt52Rescale must resolve the page that owns the rig");
    assert.ok(/VT52_FIT\[page\.id\]/.test(rescale[1]),
      "vt52Rescale must look the fit callback up by page id");
  }

  // --- 9. Entering zoom re-fits as well (the fit is not one-directional) ----
  {
    // The cabinet's scale and its reserved container height were computed for
    // the NATURAL cabinet. Zoom replaces the box with a window-sized one but
    // moves neither the page's box (so the ResizeObserver stays silent) nor the
    // stale scale: the maximised tube was drawn at the old cabinet scale (69% on
    // a 1400x800 window) and looked needlessly small until a window resize.
    const zoomBody = /function vt52Zoom\(rig\)\s*\{([\s\S]*?)\n\}/.exec(app);
    assert.ok(zoomBody, "vt52Zoom body not found");
    assert.ok(/window\.vt52Rescale\(rig\)/.test(zoomBody[1]),
      "vt52Zoom must re-fit after writing the zoomed geometry");

    // ... and a re-fit may only measure the NATURAL size: the reservation left
    // by the previous pass has to be cleared first, or statusPad reads it back
    // as the natural content height and the reservation drifts.
    const apply = /function apply\(\)\s*\{([\s\S]*?)\n    \}/.exec(app);
    assert.ok(apply, "installVT52Scaling's apply() body not found");
    const body = apply[1];
    assert.ok(/container\.style\.height = '';/.test(body),
      "apply() must clear the reserved height before measuring");
    assert.ok(body.indexOf("container.style.height = ''") <
      body.indexOf("container.offsetHeight"),
      "the reserved height must be cleared BEFORE statusPad is measured");
  }

  // --- 10. One physical click counts once, in either rendering path --------
  {
    // The counter is registered on BOTH the tube box (.vt52-crt) and the
    // textarea, and the textarea is a CHILD of that box. In text mode one
    // physical click is therefore delivered twice (the textarea's own handler,
    // then the same event bubbling to the box), so every single click was
    // counted as the second of a pair and the zoom flipped on each press.
    const click = /var onScreenClick = function \(ev\)\s*\{([\s\S]*?)\n  \};/.exec(app);
    assert.ok(click, "onScreenClick body not found");
    const body = click[1];
    assert.ok(/ev\.__yapdp/.test(body),
      "onScreenClick must stamp the event it counted, or the bubble from the " +
      "textarea's own handler is counted a second time");
    assert.ok(body.indexOf("ev.__yapdp") < body.indexOf("lastClickAt"),
      "the stamp must be tested BEFORE the click is counted");
    // Both delivery points must stay registered: in text mode the visible
    // textarea is the only hit area the user can reach.
    assert.ok(/crtBox\.addEventListener\('click', onScreenClick\)/.test(app),
      "the tube box must keep its click handler");
    assert.ok(/textarea\.addEventListener\('click', onScreenClick\)/.test(app),
      "the textarea must keep its click handler");
  }

  console.log("vt52-zoom: all tests passed");
}

run();
