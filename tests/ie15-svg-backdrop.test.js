#!/usr/bin/env node
/**
 * 15IE-00-013 SVG art layer — geometry contract tests.
 *
 * assets/15ie-00-013.svg is the 15IE's OWN cabinet, and its Screen marker sits
 * somewhere else inside its viewBox than the DECscope's. The non-zoomed tube is
 * positioned in PRE-MULTIPLIED px by css/pdp11.css (a calc() over the marker
 * variables resolves to 0 while the artwork is still being fetched), so the
 * stylesheet is the tube's geometry and a nudge of the marker in Inkscape has
 * to be carried over there. This test pins the two together: it recomputes the
 * marker arithmetic from the artwork and fails the moment they drift, which is
 * exactly the "canvas sits down and to the left of the drawn glass" bug the
 * second version of this artwork shipped with.
 *
 * The tube keeps the VT52's 4:3 picture even though this marker is not 4:3: the
 * checked box is the LARGEST 4:3 rectangle that fits inside the marker, centred
 * on it. The artwork is inlined with preserveAspectRatio="none" into the shared
 * 1074.24 x 830.20 rig box, so the two axes scale independently; the suite also
 * warns (without failing) when the artwork's page aspect stops matching the rig
 * box, because then the whole cabinet is stretched and the fix is in Inkscape.
 *
 * It also guards the loader scoping: the DECscope cabinet is the DEFAULT file
 * and may only fill rigs that named no artwork of their own, otherwise it
 * overpaints this terminal's rig whenever its own (larger) file arrives first.
 *
 * Run with:  node tests/ie15-svg-backdrop.test.js
 *
 * Exit code 0 = all tests passed, non-zero = failure.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const assert = require("assert");

const SVG_PATH = path.join(__dirname, "..", "assets", "15ie-00-013.svg");
const CSS_PATH = path.join(__dirname, "..", "css", "pdp11.css");
const JS_PATH = path.join(__dirname, "..", "src", "terminal-core.js");

const CANVAS_W = 672;
const CANVAS_H = 504;

// The tube box literals are written with four decimals; 0.02px is generous
// compared with a visible pixel and still catches a moved marker.
const PX_EPS = 0.02;

// The rule that pins the 15IE tube onto its own artwork.
const TUBE_SELECTOR = '.vt52-rig[data-dialect="ie15"]:not(.vt52-zoomed) .vt52-crt';

function close(actual, expected, message) {
  assert.ok(Number.isFinite(actual) && Math.abs(actual - expected) < PX_EPS,
    message + " (expected " + expected + ", got " + actual + ")");
}

// The Screen marker rect, found through its Inkscape label (the artwork does
// not promise an id for it beyond id="Screen").
function screenRect(svg) {
  const m = /<rect[^>]*inkscape:label="Screen"[^>]*\/>/.exec(svg);
  assert.ok(m, 'the artwork must declare a rect with inkscape:label="Screen"');
  return m[0];
}

function attr(rectText, name) {
  const m = new RegExp(name + '="([-0-9.eE]+)"').exec(rectText);
  assert.ok(m, "the Screen marker must carry a numeric " + name);
  return parseFloat(m[1]);
}

// The Markers layer's own translate(): the Screen rect sits INSIDE that layer,
// so the layer shift is part of where the tube lands.
function markersTranslate(svg) {
  const m = /inkscape:label="Markers"[\s\S]{0,300}?transform="translate\(([-0-9.eE]+)[, ]+([-0-9.eE]+)\)"/.exec(svg);
  assert.ok(m, "the Markers layer must carry a translate(): the Screen rect is " +
    "placed inside it and the tube's px offsets include that shift");
  return { x: parseFloat(m[1]), y: parseFloat(m[2]) };
}

// The declarations of a TOP-LEVEL rule whose selector starts its own line. A
// rule that merely CONTAINS the selector as a descendant must not be picked up.
function ruleBody(css, selector) {
  let idx = -1;
  for (let at = css.indexOf(selector + " {"); at !== -1; at = css.indexOf(selector + " {", at + 1)) {
    const lineStart = css.lastIndexOf("\n", at) + 1;
    if (css.slice(lineStart, at).trim() === "") idx = at;
  }
  assert.ok(idx !== -1, "css/pdp11.css must define the " + selector + " rule");
  const open = css.indexOf("{", idx);
  let depth = 0;
  for (let i = open; i < css.length; i++) {
    if (css[i] === "{") depth++;
    else if (css[i] === "}") {
      depth--;
      if (depth === 0) return css.slice(open + 1, i);
    }
  }
  throw new Error("unbalanced braces in the " + selector + " rule");
}

// A numeric px declaration out of a rule body, comments stripped first (they
// name the same properties).
function pxValue(body, name) {
  const clean = body.replace(/\/\*[\s\S]*?\*\//g, " ");
  const m = new RegExp("(?:^|;)\\s*" + name + "\\s*:\\s*([-0-9.eE]+)px").exec(clean);
  assert.ok(m, "the rule must carry a numeric " + name + " in px:\n" + clean);
  return parseFloat(m[1]);
}

function run() {
  const svg = fs.readFileSync(SVG_PATH, "utf8");
  const css = fs.readFileSync(CSS_PATH, "utf8");
  const js = fs.readFileSync(JS_PATH, "utf8");

  // --- The artwork must stay valid XML -------------------------------------
  {
    const comments = svg.match(/<!--[\s\S]*?-->/g) || [];
    for (const comment of comments) {
      assert.ok(comment.slice(4, -3).indexOf("--") === -1,
        "an XML comment must not contain '--' (the artwork would fail to parse):\n" +
        comment.slice(0, 240));
    }
    assert.ok(/<\/svg>\s*$/.test(svg), "the artwork must close with </svg>");
  }

  // --- The drawing layers the cabinet is built from ------------------------
  // The 15IE artwork names the parts it shares with the DECscope cabinet with
  // an "IE" prefix (IE Hull, IE Monitor, IE Monitor Stand) so the two files can
  // be opened side by side in one Inkscape session without label collisions;
  // the structural ROLES are still the ones this list pins — case shell, bezel,
  // glass plate, keyboard and the support the cabinet stands on.
  for (const layer of ["IE Hull", "Bezel", "Glass", "Keyboard", "IE Monitor Stand"]) {
    assert.ok(new RegExp('inkscape:label="' + layer + '"').test(svg),
      'the artwork must keep its "' + layer + '" layer');
  }

  // --- The Screen marker keeps its contract with the engine ----------------
  {
    assert.ok(svg.indexOf('inkscape:label="Markers"') !== -1,
      "the artwork must declare the Markers layer");
    const rect = screenRect(svg);
    assert.ok(!/transform=/.test(rect),
      "the Screen marker must stay a PLAIN rect (x/y/w/h only): the runtime " +
      "parser reads the untransformed numbers:\n" + rect);
    assert.ok(/id="Screen"/.test(rect),
      'the Screen marker must keep id="Screen":\n' + rect);
    assert.ok(attr(rect, "width") > 0 && attr(rect, "height") > 0,
      "the Screen marker must have a positive size");
    assert.ok(attr(rect, "height") > 20 && attr(rect, "height") < 200,
      "the marker height must stay in SVG user units (mm-ish), got " + attr(rect, "height"));
  }

  // --- The rig box is the fit; its aspect must match the artwork's page ----
  // The artwork is inlined with preserveAspectRatio="none" into the rig box, so
  // the two axes scale independently. A viewBox with another aspect stretches
  // the whole cabinet (circles become ellipses). That is a property of the
  // artwork's page, not of the stylesheet, so say it loudly instead of failing:
  // the fix belongs in Inkscape (the DECscope's 284.22635 x 219.6577 mm page).
  const rigBody = ruleBody(css, ".vt52-rig");
  const rigW = pxValue(rigBody, "width");
  const rigH = pxValue(rigBody, "height");
  const vb = /viewBox="0 0 ([-0-9.eE]+) ([-0-9.eE]+)"/.exec(svg);
  assert.ok(vb, "the artwork must declare a viewBox");
  const vbW = parseFloat(vb[1]);
  const vbH = parseFloat(vb[2]);
  assert.ok(vbW > 0 && vbH > 0 && rigW > 0 && rigH > 0,
    "the viewBox and the rig box must be positive");
  {
    const stretch = (rigW / vbW) / (rigH / vbH);
    if (Math.abs(stretch - 1) > 0.005) {
      console.log("warning: the artwork's viewBox is " + (vbW / vbH).toFixed(4) +
        ":1 against the rig box's " + (rigW / rigH).toFixed(4) + ":1, so the " +
        "cabinet is stretched " + stretch.toFixed(4) + "x horizontally — give " +
        "the drawing the DECscope's 284.22635 x 219.6577 mm page in Inkscape " +
        "to make the fit uniform again");
    }
  }

  // --- ... and the TUBE follows THIS artwork's marker, 4:3 -----------------
  // (marker + Markers-layer translate) times the rig's own px-per-unit. The
  // tube keeps the VT52's 4:3 picture, so when the marker is not 4:3 (this
  // artwork's marker is 1.4095:1 in units) the box is the largest 4:3
  // rectangle that fits inside it, centred.
  {
    const rect = screenRect(svg);
    const layer = markersTranslate(svg);
    const uX = rigW / vbW;
    const uY = rigH / vbH;
    const body = ruleBody(css, TUBE_SELECTOR);
    const markerLeft = (attr(rect, "x") + layer.x) * uX;
    const markerTop = (attr(rect, "y") + layer.y) * uY;
    const markerW = attr(rect, "width") * uX;
    const markerH = attr(rect, "height") * uY;
    const RATIO = CANVAS_W / CANVAS_H;
    let tubeW = markerW;
    let tubeH = markerW / RATIO;
    if (tubeH > markerH) { tubeH = markerH; tubeW = markerH * RATIO; }
    const tubeLeft = markerLeft + (markerW - tubeW) / 2;
    const tubeTop = markerTop + (markerH - tubeH) / 2;
    close(pxValue(body, "left"), tubeLeft,
      "the 15IE tube's left must be the largest 4:3 box centred in the Screen marker (x plus its layer's translate) at the artwork's px-per-unit");
    close(pxValue(body, "top"), tubeTop,
      "the 15IE tube's top must be the largest 4:3 box centred in the Screen marker (y plus its layer's translate) at the artwork's px-per-unit");
    close(pxValue(body, "width"), tubeW,
      "the 15IE tube's width must be the 4:3 box inside the Screen marker");
    close(pxValue(body, "height"), tubeH,
      "the 15IE tube's height must be the 4:3 box inside the Screen marker");

    // The picture itself must stay 4:3 — the VT52's tube shape. The marker's
    // own aspect is what Inkscape has to fix, so it is only reported.
    const tubeAspect = pxValue(body, "width") / pxValue(body, "height");
    assert.ok(Math.abs(tubeAspect - RATIO) < 0.005,
      "the 15IE tube must stay 4:3 like the VT52's, got " +
      tubeAspect.toFixed(4) + ":1");
    const markerAspect = markerW / markerH;
    if (Math.abs(markerAspect - RATIO) > 0.005) {
      console.log("note: the Screen marker is " + markerAspect.toFixed(4) +
        ":1 on screen against the canvas' " + RATIO.toFixed(4) +
        ":1, so the canvas is centred in it instead of filling it — make the " +
        "marker 4:3 in Inkscape to remove the margins");
    }

    // A tube parked on the DECscope's numbers is the original bug: refuse it.
    assert.ok(Math.abs(pxValue(body, "left") - 152.2896) > 1,
      "the 15IE tube must not fall back to the DECscope's marker offset");
  }

  // --- The DECscope cabinet may only fill rigs that named none ------------
  // loadVt52Artwork() fetches the DECscope artwork unconditionally (it is the
  // default) and then fills the rigs that named no artwork of their own. Any
  // other scoping lets it overpaint THIS terminal's rig, so the console shows
  // the DECscope cabinet instead of the 15IE one at random.
  {
    assert.ok(js.indexOf("'.vt52-rig:not([data-artwork])'") !== -1,
      "the default cabinet must fill only the rigs that named no artwork " +
      "(.vt52-rig:not([data-artwork]))");
    assert.ok(js.indexOf("'.vt52-rig:not([data-dialect=\"vt100\"])'") === -1 ||
      !/url === VT52_ART_URL[\s\S]{0,200}?not\(\[data-dialect/.test(js),
      "the default cabinet must not be scoped by dialect: that overpaints an " +
      "15IE-00-013 rig whenever its own artwork arrives first");
  }

  console.log("ie15-svg-backdrop: all checks passed");
}

try {
  run();
} catch (err) {
  console.error("ie15-svg-backdrop: FAILED");
  console.error(err && err.message ? err.message : err);
  process.exit(1);
}
