#!/usr/bin/env node
/**
 * CONFIG page collapsed parameter hints.
 *
 * Long parameter notes in CONFIG live in .config-hint--tip and open from a
 * small .config-info button (hover/focus on desktop, tap on touch). Short
 * critical notes stay visible as plain .config-hint spans.
 *
 * What this test pins:
 *   1. Every .config-info button points at an existing tooltip span via
 *      aria-describedby, and every tooltip has exactly one trigger.
 *   2. Tooltip ids are unique and cover the expected set of CONFIG fields.
 *   3. Critical notes remain visible (not converted to tooltips).
 *   4. CSS hides the tooltip by default, shows it on .is-open, positions it
 *      absolutely on desktop and inline on narrow/touch screens.
 *   5. initConfigHints() is wired at bootstrap and handles hover, focus,
 *      click, Escape and outside taps.
 *
 * Run with:  node tests/config-hints.test.js
 *
 * Exit code 0 = all checks passed, non-zero = failure.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const assert = require("assert");

const ROOT = path.join(__dirname, "..");
const HTML_PATH = path.join(ROOT, "pdp11.html");
const CSS_PATH = path.join(ROOT, "css", "pdp11.css");
const APP_PATH = path.join(ROOT, "src", "pdp11-app.js");

function read(p) {
  return fs.readFileSync(p, "utf8").replace(/\r\n/g, "\n");
}

function countOf(haystack, needle) {
  return haystack.split(needle).length - 1;
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const EXPECTED_TIP_IDS = [
  "config-hint-serialBaud0",
  "config-hint-vt100Phosphor0",
  "config-hint-vt52ReverseVideo0",
  "config-hint-ie15N2",
  "config-hint-printWidth",
  "config-hint-teletypeSpeed",
  "config-hint-upperCaseOnly",
  "config-hint-forceUpperCaseOut",
  "config-hint-serialBaud1",
  "config-hint-ie15N2_1",
  "config-hint-vt100Phosphor1",
  "config-hint-vt52ReverseVideo1",
  "config-hint-serialBaud2",
  "config-hint-ie15N2_2",
  "config-hint-vt100Phosphor2",
  "config-hint-vt52ReverseVideo2",
  "config-hint-crtEffects",
  "config-hint-hum",
  "config-hint-panelSticker",
  "config-hint-bootDevice",
  "config-hint-showFirstRunHint",
  "config-hint-vt52TextMode",
  "config-hint-actions"
];

const CRITICAL_VISIBLE_PHRASES = [
  "Switching it rewires tty0",
  "Applied on the next Apply (it rewires a DL11)",
  "It needs TT1",
  "REBOOT button restarts the machine",
  "POWER LOCK",
  "Installing or removing the LP11 rewires the machine",
  "DEC VT11 vector graphics terminal on its own Display page",
  "Applied on the next Apply (it restarts the machine)"
];

function run() {
  const html = read(HTML_PATH);
  const css = read(CSS_PATH);
  const app = read(APP_PATH);

  const configAt = html.indexOf('id="page-config"');
  const storageAt = html.indexOf('id="page-storage"');
  assert.ok(configAt !== -1 && storageAt > configAt,
    "pdp11.html must keep the CONFIG and Storage pages");
  const configPage = html.slice(configAt, storageAt);

  // ---- 1. Markup wiring ---------------------------------------------------
  {
    const buttons = [];
    const buttonRe = /<button[^>]*class="config-info"[^>]*>/g;
    let m;
    while ((m = buttonRe.exec(configPage)) !== null) {
      const tag = m[0];
      const desc = /aria-describedby="([^"]+)"/.exec(tag);
      assert.ok(desc, "every .config-info button needs aria-describedby");
      assert.ok(tag.indexOf('aria-label="More info"') !== -1,
        "every .config-info button needs an accessible label");
      assert.ok(tag.indexOf('aria-expanded="false"') !== -1,
        "every .config-info button starts collapsed (aria-expanded=false)");
      buttons.push(desc[1]);
    }
    assert.ok(buttons.length > 0,
      "CONFIG must have .config-info triggers for collapsed hints");

    const tipIds = [];
    const tipRe = /<span[^>]*class="config-hint config-hint--tip"[^>]*id="([^"]+)"[^>]*>/g;
    while ((m = tipRe.exec(configPage)) !== null) {
      const tag = m[0];
      const id = m[1];
      assert.ok(tag.indexOf('role="tooltip"') !== -1,
        id + " must carry role=tooltip");
      tipIds.push(id);
    }

    assert.strictEqual(new Set(tipIds).size, tipIds.length,
      "tooltip hint ids must be unique");
    assert.strictEqual(new Set(buttons).size, buttons.length,
      "each tooltip must have exactly one .config-info trigger");

    const sortedExpected = EXPECTED_TIP_IDS.slice().sort();
    assert.deepStrictEqual(tipIds.slice().sort(), sortedExpected,
      "the collapsed hint set must match the expected CONFIG fields");
    assert.deepStrictEqual(buttons.slice().sort(), sortedExpected,
      "aria-describedby targets must match the tooltip ids");

    // Each tooltip must resolve to a real span with the expected attributes.
    for (const id of EXPECTED_TIP_IDS) {
      const re = new RegExp(
        '<span[^>]*class="config-hint config-hint--tip"[^>]*id="' +
        escapeRegExp(id) + '"[^>]*>');
      assert.ok(re.test(configPage),
        "missing tooltip span for " + id);
    }

    // No orphaned tooltip class occurrences outside the expected ids.
    assert.strictEqual(
      countOf(configPage, 'class="config-hint config-hint--tip"'),
      EXPECTED_TIP_IDS.length,
      "unexpected extra .config-hint--tip spans");
  }

  // ---- 2. Critical notes stay visible ------------------------------------
  {
    const visible = [];
    const visibleRe = /<span class="config-hint">([\s\S]*?)<\/span>/g;
    let m;
    while ((m = visibleRe.exec(configPage)) !== null) {
      visible.push(m[1].replace(/\s+/g, " ").trim());
    }
    const joined = visible.join(" ");
    for (const phrase of CRITICAL_VISIBLE_PHRASES) {
      assert.ok(joined.indexOf(phrase) !== -1,
        "critical hint must remain visible: " + phrase);
    }
    // The trivial repeated hints were removed rather than converted.
    assert.strictEqual(
      countOf(configPage, '<span class="config-hint">Applied immediately.</span>'),
      0,
      "trivial 'Applied immediately.' hints should be gone");

    // Restore defaults and Apply share one row and one combined tooltip.
    assert.strictEqual(
      configPage.indexOf('<span class="config-label">Defaults</span>'), -1,
      "the old Defaults label row must be gone");
    assert.strictEqual(
      configPage.indexOf('<span class="config-label">Apply changes</span>'), -1,
      "the old Apply changes label row must be gone");
    const actionsHint = /<span[^>]*id="config-hint-actions"[^>]*>([\s\S]*?)<\/span>/
      .exec(configPage);
    assert.ok(actionsHint, "the actions tooltip must exist");
    const actionsText = actionsHint[1].replace(/\s+/g, " ").trim();
    for (const phrase of [
      "Fills the form with factory values",
      "Commits all pending changes at once",
      "Structural changes (console, terminals, printer) restart the machine"
    ]) {
      assert.ok(actionsText.indexOf(phrase) !== -1,
        "the actions tooltip must combine: " + phrase);
    }
    assert.ok(/class="config-control config-actions-row"[\s\S]*?class="config-actions-buttons"[\s\S]*?id="config-reset"[\s\S]*?id="config-apply"[\s\S]*?class="config-info"/.test(configPage),
      "Restore defaults, Apply and the info trigger must share one centered row");

    // Both structural device switches (LP11 and VT11) keep their reload note
    // visible instead of hiding it behind an info trigger.
    assert.strictEqual(
      configPage.indexOf('id="config-hint-vt11"'), -1,
      "VT11 must use a visible hint, not an info tooltip");
  }

  // ---- 3. CSS contract ----------------------------------------------------
  {
    assert.ok(/\.config-control\s*\{[^}]*position:\s*relative/.test(css),
      ".config-control must anchor the absolute desktop tooltip");
    assert.ok(/\.config-control button\.config-info\s*\{[^}]*display:\s*inline-flex/.test(css),
      ".config-info must be styled as a compact inline trigger");
    assert.ok(/\.config-control button\.config-info\s*\{[^}]*border-radius:\s*50%/.test(css),
      "the info trigger must be a perfect circle");
    assert.ok(/\.config-control button\.config-info\s*\{[^}]*text-transform:\s*none/.test(css),
      "the info glyph must not be uppercased by the shared button recipe");
    assert.ok(/\.config-control label\s*\{[^}]*display:\s*inline;/.test(css),
      "checkbox labels flow inline so a wrapped label keeps the info trigger on its last line");
    assert.ok(/\.config-control:not\(\.config-segmented\) label\+\.config-info\s*\{[^}]*margin-left:\s*-12px/.test(css),
      "the trigger sits next to a wrapping label instead of after its full margin");
    assert.ok(/\.config-control button\.config-info\[aria-expanded="true"\]\s*\{/.test(css),
      "an expanded trigger must have its own state style");
    assert.ok(/\.config-actions-row\s*\{[^}]*display:\s*flex[^}]*justify-content:\s*center/.test(css),
      "the merged actions row must be a centered flex line");
    assert.ok(/\.config-actions-buttons\s*\{[^}]*position:\s*relative[^}]*display:\s*flex[^}]*justify-content:\s*center/.test(css),
      "the three actions controls must be grouped and centered");
    assert.ok(/\.config-actions-buttons \.config-hint--tip\.is-open\s*\{[^}]*right:\s*0/.test(css),
      "the actions tooltip must anchor to the right edge of the button group");
    assert.ok(/\.config-hint--tip\s*\{[^}]*display:\s*none/.test(css),
      ".config-hint--tip must be hidden by default");
    assert.ok(
      /\.config-hint--tip\.is-open\s*\{[^}]*display:\s*block[^}]*position:\s*absolute/.test(css),
      "an open tooltip must display as an absolute popover on desktop");
    assert.ok(
      /@media\s*\(hover:\s*none\)\s+and\s*\(pointer:\s*coarse\)\s*\{[\s\S]*?\.config-hint--tip\.is-open\s*\{[^}]*position:\s*static/.test(css),
      "coarse-pointer devices must reveal the open hint inline (position: static)");
    assert.ok(
      /@media\s*\(max-width:\s*768px\)\s*\{[\s\S]*?\.config-hint--tip\.is-open\s*\{[^}]*position:\s*static/.test(css),
      "narrow screens must reveal the open hint inline (position: static)");
    // The base visible hint style is shared with Storage and must survive.
    assert.ok(/\.config-hint\s*\{[^}]*display:\s*block/.test(css),
      "the shared .config-hint base style must remain");
    // CONFIG fields rely on tabs and labels instead of a divider per row;
    // the shared .config-field rule keeps its divider for Storage.
    assert.ok(/#page-config \.config-field\s*\{[^}]*border-bottom:\s*none/.test(css),
      "CONFIG fields must drop the per-row divider");
    assert.ok(/\.config-field\s*\{[^}]*border-bottom:\s*1px/.test(css),
      "Storage fields must keep their own divider");
  }

  // ---- 4. JS behaviour wiring --------------------------------------------
  {
    assert.ok(app.indexOf("function initConfigHints()") !== -1,
      "src/pdp11-app.js must define initConfigHints()");
    const callAt = app.indexOf("initConfigHints();");
    assert.ok(callAt !== -1, "initConfigHints() must be called at bootstrap");
    const tabsAt = app.indexOf("initConfigTabs();");
    assert.ok(tabsAt !== -1 && callAt > tabsAt,
      "hints are wired after the tab sets are initialised");

    const fnStart = app.indexOf("function initConfigHints()");
    const fnEnd = app.indexOf("// ---- Help Me! sticker", fnStart);
    assert.ok(fnEnd > fnStart, "initConfigHints() block must be bounded");
    const fn = app.slice(fnStart, fnEnd);

    for (const token of [
      "pointerover", "pointerout", "focusin", "focusout",
      "Escape", "aria-expanded", "aria-describedby", "is-open"
    ]) {
      assert.ok(fn.indexOf(token) !== -1,
        "initConfigHints() must handle " + token);
    }
  }

  console.log("config-hints: all tests passed");
}

run();
