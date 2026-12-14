#!/usr/bin/env node
/**
 * CONFIG -> Equipment nested device tabs.
 *
 * The Equipment panel used to be one long form in which the parameters of
 * terminals that were not selected stayed visible but dimmed. It is now split
 * into five nested tabs (Console, TTY1, TTY2, Printer, Vector display), each
 * holding the fields of one device, and the fields that do not apply to the
 * selected terminal TYPE are hidden (not dimmed).
 *
 * What this test pins:
 *   1. Markup: five #equipment-tab-* buttons with role=tab, aria-controls,
 *      aria-labelledby back-references and data-config-tab, plus exactly one
 *      default tab/panel pair (Console).
 *   2. The type <select> lives inside Console / TTY1 / TTY2; the Printer and
 *      Vector display tabs have none. The user-terminal selects still offer
 *      None / VT52 / 15IE-00-013 / VT100 and never the Model 33 ASR.
 *   3. Every control and field id the tests and tools address is still present
 *      exactly once (nothing was renamed or dropped by the regrouping).
 *   4. The production visibility predicate equipmentVisibleFields() maps a
 *      terminal type to the fields it owns, and readForm() ignores a hidden
 *      control so an invisible field cannot carry a stale value.
 *   5. initConfigTabs() takes only its OWN tab bar, so the nested set and the
 *      page-level set no longer toggle each other's panels.
 *
 * Run with:  node tests/config-equipment-tabs.test.js
 *
 * Exit code 0 = all checks passed, non-zero = failure.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const ROOT = path.join(__dirname, "..");
const HTML_PATH = path.join(ROOT, "pdp11.html");
const APP_PATH = path.join(ROOT, "src", "pdp11-app.js");
const CSS_PATH = path.join(ROOT, "css", "pdp11.css");

function read(p) {
  return fs.readFileSync(p, "utf8").replace(/\r\n/g, "\n");
}

// Brace-balancing extractor for a single function declaration.
function extractBlock(src, startMarker) {
  const start = src.indexOf(startMarker);
  if (start === -1) throw new Error("marker not found: " + startMarker);
  const braceOpen = src.indexOf("{", start);
  if (braceOpen === -1) throw new Error("no opening brace for: " + startMarker);
  let depth = 0;
  for (let i = braceOpen; i < src.length; i++) {
    const c = src[i];
    if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error("unbalanced braces for: " + startMarker);
}

const TABS = [
  { key: "console", tab: "equipment-tab-console", panel: "equipment-panel-console" },
  { key: "tty1", tab: "equipment-tab-tty1", panel: "equipment-panel-tty1" },
  { key: "tty2", tab: "equipment-tab-tty2", panel: "equipment-panel-tty2" },
  { key: "printer", tab: "equipment-tab-printer", panel: "equipment-panel-printer" },
  { key: "vectordisplay", tab: "equipment-tab-vectordisplay", panel: "equipment-panel-vectordisplay" }
];

// Slice of the markup that belongs to one panel: from its opening tag up to
// the next panel of the set (or the end of the Equipment slice).
function panelSlice(equip, panelId) {
  const at = equip.indexOf('id="' + panelId + '"');
  assert.ok(at !== -1, "panel not found: " + panelId);
  let end = equip.length;
  for (const t of TABS) {
    if (t.panel === panelId) continue;
    const e = equip.indexOf('id="' + t.panel + '"', at + 1);
    if (e !== -1 && e < end) end = e;
  }
  return equip.slice(at, end);
}

function countOf(html, needle) {
  return html.split(needle).length - 1;
}

function loadVisibleFields(app) {
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(
    extractBlock(app, "function equipmentVisibleFields") +
    "\nthis.equipmentVisibleFields = equipmentVisibleFields;",
    sandbox);
  return sandbox.equipmentVisibleFields;
}

function run() {
  const html = read(HTML_PATH);
  const app = read(APP_PATH);

  const equipAt = html.indexOf('id="config-panel-equipment"');
  const visualAt = html.indexOf('id="config-panel-visual"');
  assert.ok(equipAt !== -1 && visualAt > equipAt,
    "pdp11.html must keep the Equipment and Look & sound panels");
  const equip = html.slice(equipAt, visualAt);

  // ---- 1. Tabs and ARIA wiring ------------------------------------------
  {
    assert.ok(equip.indexOf('class="config-tab-bar" role="tablist" aria-label="Equipment devices"') !== -1,
      "Equipment must carry its own nested tab bar");

    for (const t of TABS) {
      const btn = new RegExp('<button[^>]*id="' + t.tab + '"[^>]*>').exec(equip);
      assert.ok(btn, "missing tab button: " + t.tab);
      const tag = btn[0];
      assert.ok(/role="tab"/.test(tag), t.tab + " must have role=tab");
      assert.ok(tag.indexOf('aria-controls="' + t.panel + '"') !== -1,
        t.tab + " must point aria-controls at " + t.panel);
      assert.ok(tag.indexOf('data-config-tab="' + t.key + '"') !== -1,
        t.tab + " must carry data-config-tab=" + t.key);

      // The panel must exist and point back at its tab.
      const panelAt = equip.indexOf('id="' + t.panel + '"');
      assert.ok(panelAt !== -1, "missing panel: " + t.panel);
      const panelTag = equip.slice(equip.lastIndexOf("<div", panelAt), panelAt + 200);
      assert.ok(/role="tabpanel"/.test(panelTag), t.panel + " must have role=tabpanel");
      assert.ok(panelTag.indexOf('aria-labelledby="' + t.tab + '"') !== -1,
        t.panel + " must be labelled by " + t.tab);
    }

    // Nested ids must not collide with the page-level config-tab-* set.
    assert.strictEqual(countOf(html, 'id="config-tab-equipment"'), 1,
      "the page-level Equipment tab id must stay unique");
    assert.strictEqual((equip.match(/class="config-tab active"/g) || []).length, 1,
      "exactly one nested tab starts active");
    assert.ok(/class="config-tab active" id="equipment-tab-console"/.test(equip),
      "the nested Equipment tabs must start on Console");
    assert.ok(equip.indexOf('class="config-tab-panel active" id="equipment-panel-console"') !== -1,
      "the Console panel must start active");
  }

  // ---- 2. Type selects live in the right tabs ----------------------------
  {
    const consolePanel = panelSlice(equip, "equipment-panel-console");
    const tty1 = panelSlice(equip, "equipment-panel-tty1");
    const tty2 = panelSlice(equip, "equipment-panel-tty2");
    const printer = panelSlice(equip, "equipment-panel-printer");
    const vector = panelSlice(equip, "equipment-panel-vectordisplay");

    assert.ok(/<select[^>]*id="config-consoleType"/.test(consolePanel),
      "Console must own the console type select");
    assert.ok(/<select[^>]*id="config-userTerminalType0"/.test(tty1),
      "TTY1 must own the first user-terminal type select");
    assert.ok(/<select[^>]*id="config-userTerminalType1"/.test(tty2),
      "TTY2 must own the second user-terminal type select");

    assert.strictEqual(consolePanel.indexOf("config-consoleType") !== -1, true);
    assert.ok(consolePanel.indexOf('value="teletype"') !== -1,
      "the console type select must keep the Model 33 ASR option");

    // Printer and Vector display are switches: no TERMINAL TYPE select there
    // (the Printer tab keeps its own column-width select, which is not one).
    for (const [panel, name] of [[printer, "Printer"], [vector, "Vector display"]]) {
      assert.strictEqual(panel.indexOf("config-consoleType"), -1,
        "the " + name + " tab must not gain a console type select");
      assert.strictEqual(panel.indexOf("config-userTerminalType"), -1,
        "the " + name + " tab must not gain a user-terminal type select");
    }

    // The user terminals never offer the Model 33 ASR.
    assert.strictEqual(tty1.indexOf('value="teletype"'), -1,
      "TTY1 must not offer the Model 33 ASR");
    assert.strictEqual(tty2.indexOf('value="teletype"'), -1,
      "TTY2 must not offer the Model 33 ASR");
    for (const v of ["none", "vt52", "ie15", "vt100"]) {
      assert.ok(tty1.indexOf('value="' + v + '"') !== -1, "TTY1 must offer " + v);
      assert.ok(tty2.indexOf('value="' + v + '"') !== -1, "TTY2 must offer " + v);
    }
  }

  // ---- 3. Every id the tests and tools address survives -----------------
  {
    const ids = [
      "config-consoleType", "config-userTerminalType0", "config-userTerminalType1",
      "config-serialBaud0", "config-serialBaud1", "config-serialBaud2",
      "config-keyClick0", "config-keyClick1", "config-keyClick2",
      "config-vt52ReverseVideo0", "config-vt52ReverseVideo1", "config-vt52ReverseVideo2",
      "config-ie15N2", "config-ie15N2_1", "config-ie15N2_2",
      "config-printWidth", "config-teletypeSpeed",
      "config-upperCaseOnly", "config-forceUpperCaseOut",
      "config-printer", "config-printerWidth", "config-vt11",
      "config-field-consoleType", "config-field-userTerminalType0",
      "config-field-userTerminalType1", "config-field-serialBaud0",
      "config-field-serialBaud1", "config-field-serialBaud2",
      "config-field-keyClick0", "config-field-keyClick1", "config-field-keyClick2",
      "config-field-vt100Phosphor0", "config-field-vt100Phosphor1",
      "config-field-vt100Phosphor2",
      "config-field-vt52ReverseVideo0", "config-field-vt52ReverseVideo1",
      "config-field-vt52ReverseVideo2",
      "config-field-ie15N2", "config-field-ie15N2_1", "config-field-ie15N2_2",
      "config-field-printWidth",
      "config-field-teletypeSpeed", "config-field-upperCaseOnly",
      "config-field-forceUpperCaseOut", "config-field-printer",
      "config-field-printerWidth", "config-field-vt11"
    ];
    for (const id of ids) {
      assert.strictEqual(countOf(html, 'id="' + id + '"'), 1,
        "id " + id + " must appear exactly once in pdp11.html");
    }

    // The Device -> field mapping: each field sits in its device's panel.
    const owners = [
      ["equipment-panel-console", ["config-field-consoleType", "config-field-serialBaud0",
        "config-field-keyClick0", "config-field-vt100Phosphor0",
        "config-field-vt52ReverseVideo0",
        "config-field-ie15N2", "config-field-printWidth", "config-field-teletypeSpeed",
        "config-field-upperCaseOnly", "config-field-forceUpperCaseOut"]],
      ["equipment-panel-tty1", ["config-field-userTerminalType0", "config-field-serialBaud1",
        "config-field-keyClick1", "config-field-vt100Phosphor1",
        "config-field-vt52ReverseVideo1", "config-field-ie15N2_1"]],
      ["equipment-panel-tty2", ["config-field-userTerminalType1", "config-field-serialBaud2",
        "config-field-keyClick2", "config-field-vt100Phosphor2",
        "config-field-vt52ReverseVideo2", "config-field-ie15N2_2"]],
      ["equipment-panel-printer", ["config-field-printer", "config-field-printerWidth"]],
      ["equipment-panel-vectordisplay", ["config-field-vt11"]]
    ];
    for (const [panel, fieldIds] of owners) {
      const slice = panelSlice(equip, panel);
      for (const fieldId of fieldIds) {
        assert.ok(slice.indexOf('id="' + fieldId + '"') !== -1,
          fieldId + " must live in " + panel);
      }
    }
    // The three per-terminal fields were moved out of Look & sound: the old
    // single-slot ids must not linger, or there would be two controls for one
    // setting.
    for (const oldId of ["config-field-keyClick", "config-field-vt100Phosphor",
      "config-field-vt52ReverseVideo", "config-keyClick", "config-vt52ReverseVideo"]) {
      assert.strictEqual(countOf(html, 'id="' + oldId + '"'), 0,
        "the old Look & sound id " + oldId + " must be gone");
    }
    assert.strictEqual(countOf(html, 'name="vt100Phosphor"'), 0,
      "the old shared vt100Phosphor radio group name must be gone");
  }

  // ---- 4. The visibility predicate and the readForm guard ----------------
  {
    const visibleFields = loadVisibleFields(app);

    // Teletype console: its four parameters, nothing of the 15IE or the VT100.
    const teletype = visibleFields("teletype", "none", "none");
    for (const id of ["config-field-printWidth", "config-field-teletypeSpeed",
      "config-field-upperCaseOnly", "config-field-forceUpperCaseOut"]) {
      assert.strictEqual(teletype[id], true, "teletype console shows " + id);
    }
    assert.strictEqual(teletype["config-field-ie15N2"], false,
      "the teletype console hides the 15IE charset");
    assert.strictEqual(teletype["config-field-serialBaud1"], false,
      "an absent TT1 hides its line speed");
    for (const id of ["config-field-keyClick0", "config-field-vt100Phosphor0",
      "config-field-vt52ReverseVideo0", "config-field-ie15N2_1",
      "config-field-ie15N2_2"]) {
      assert.strictEqual(teletype[id], false, "a teletype console hides " + id);
    }

    // 15IE console: the charset switch plus the DECscope-family reverse video.
    const ie15 = visibleFields("ie15", "none", "none");
    assert.strictEqual(ie15["config-field-ie15N2"], true,
      "the 15IE console shows the charset switch");
    assert.strictEqual(ie15["config-field-ie15N2_1"], false,
      "an absent TT1 hides its 15IE N2 switch");
    assert.strictEqual(ie15["config-field-ie15N2_2"], false,
      "an absent TT2 hides its 15IE N2 switch");
    for (const id of ["config-field-printWidth", "config-field-teletypeSpeed",
      "config-field-upperCaseOnly", "config-field-forceUpperCaseOut"]) {
      assert.strictEqual(ie15[id], false, "the 15IE console hides " + id);
    }
    assert.strictEqual(ie15["config-field-vt52ReverseVideo0"], true,
      "the 15IE console shows the DECscope-family reverse video");
    assert.strictEqual(ie15["config-field-keyClick0"], false,
      "the 15IE console hides the VT100 key click");
    assert.strictEqual(ie15["config-field-vt100Phosphor0"], false,
      "the 15IE console hides the VT100 phosphor");

    // VT52 console: reverse video only.
    const vt52 = visibleFields("vt52", "none", "none");
    assert.strictEqual(vt52["config-field-vt52ReverseVideo0"], true,
      "a VT52 console shows reverse video");
    assert.strictEqual(vt52["config-field-keyClick0"], false,
      "a VT52 console hides the VT100 key click");
    assert.strictEqual(vt52["config-field-vt100Phosphor0"], false,
      "a VT52 console hides the VT100 phosphor");

    // VT100 console: key click and phosphor only.
    const vt100 = visibleFields("vt100", "none", "none");
    assert.strictEqual(vt100["config-field-keyClick0"], true,
      "a VT100 console shows the key click");
    assert.strictEqual(vt100["config-field-vt100Phosphor0"], true,
      "a VT100 console shows the phosphor pick");
    assert.strictEqual(vt100["config-field-vt52ReverseVideo0"], false,
      "a VT100 console hides the DECscope reverse video");
    assert.deepStrictEqual(Object.keys(vt100).filter((k) => vt100[k]).sort(),
      ["config-field-keyClick0", "config-field-vt100Phosphor0"],
      "a VT100 console shows no other optional field");

    // Per-slot visibility for the user terminals follows each slot's type.
    const tt100Vt52 = visibleFields("teletype", "vt100", "vt52");
    assert.strictEqual(tt100Vt52["config-field-keyClick1"], true,
      "a VT100 TT1 shows the key click");
    assert.strictEqual(tt100Vt52["config-field-vt100Phosphor1"], true,
      "a VT100 TT1 shows the phosphor pick");
    assert.strictEqual(tt100Vt52["config-field-vt52ReverseVideo1"], false,
      "a VT100 TT1 hides the reverse video");
    assert.strictEqual(tt100Vt52["config-field-keyClick2"], false,
      "a VT52 TT2 hides the VT100 key click");
    assert.strictEqual(tt100Vt52["config-field-vt100Phosphor2"], false,
      "a VT52 TT2 hides the phosphor pick");
    assert.strictEqual(tt100Vt52["config-field-vt52ReverseVideo2"], true,
      "a VT52 TT2 shows the reverse video");

    const tt52Vt100 = visibleFields("teletype", "vt52", "vt100");
    assert.strictEqual(tt52Vt100["config-field-vt52ReverseVideo1"], true,
      "a VT52 TT1 shows the reverse video");
    assert.strictEqual(tt52Vt100["config-field-keyClick1"], false,
      "a VT52 TT1 hides the key click");
    assert.strictEqual(tt52Vt100["config-field-keyClick2"], true,
      "a VT100 TT2 shows the key click");
    assert.strictEqual(tt52Vt100["config-field-vt100Phosphor2"], true,
      "a VT100 TT2 shows the phosphor pick");
    assert.strictEqual(tt52Vt100["config-field-vt52ReverseVideo2"], false,
      "a VT100 TT2 hides the reverse video");

    const ttIe15 = visibleFields("teletype", "ie15", "none");
    assert.strictEqual(ttIe15["config-field-vt52ReverseVideo1"], true,
      "a 15IE TT1 shows the reverse video");
    assert.strictEqual(ttIe15["config-field-keyClick1"], false,
      "a 15IE TT1 hides the key click");
    assert.strictEqual(ttIe15["config-field-ie15N2_1"], true,
      "a 15IE TT1 shows its KOI-7 N2 switch");
    assert.strictEqual(ttIe15["config-field-vt52ReverseVideo2"], false,
      "an absent TT2 hides its reverse video");
    assert.strictEqual(ttIe15["config-field-ie15N2_2"], false,
      "an absent TT2 hides its KOI-7 N2 switch");
    const ttIe15Second = visibleFields("teletype", "vt52", "ie15");
    assert.strictEqual(ttIe15Second["config-field-ie15N2_1"], false,
      "a VT52 TT1 hides its KOI-7 N2 switch");
    assert.strictEqual(ttIe15Second["config-field-ie15N2_2"], true,
      "a 15IE TT2 shows its KOI-7 N2 switch");
    const ttAbsent = visibleFields("teletype", "none", "vt100");
    for (const id of ["config-field-keyClick1", "config-field-vt100Phosphor1",
      "config-field-vt52ReverseVideo1", "config-field-ie15N2_1",
      "config-field-keyClick2", "config-field-vt100Phosphor2",
      "config-field-vt52ReverseVideo2", "config-field-ie15N2_2"]) {
      assert.strictEqual(ttAbsent[id], false,
        "an uninstalled terminal hides " + id + " even if the select holds a value");
    }

    // User terminals: a line speed appears with its terminal, and TT2 needs
    // TT1 (updateTerminalOrder keeps the pair consistent).
    assert.strictEqual(visibleFields("teletype", "vt52", "none")["config-field-serialBaud1"], true,
      "an installed TT1 shows its line speed");
    assert.strictEqual(visibleFields("teletype", "vt52", "none")["config-field-serialBaud2"], false,
      "TT2's line speed stays hidden while TT2 is empty");
    assert.strictEqual(visibleFields("teletype", "vt52", "vt100")["config-field-serialBaud2"], true,
      "an installed TT2 shows its line speed");
    assert.strictEqual(visibleFields("teletype", "none", "vt52")["config-field-serialBaud2"], false,
      "a TT2 without TT1 shows no line speed");

    // readForm() must not read a hidden control (it keeps the STALE value, so
    // reading it would fake an edit or push a value the operator cannot see).
    assert.ok(app.indexOf("f.hidden = hidden") !== -1,
      "updateEquipmentVisibility must hide fields with the hidden attribute");
    assert.ok(app.indexOf("function setFieldHidden") !== -1,
      "the form must hide inapplicable fields instead of dimming them");
    for (const id of ["printWidth", "teletypeSpeed", "upperCaseOnly", "forceUpperCaseOut"]) {
      assert.ok(app.indexOf("fieldHidden('config-field-" + id + "')") !== -1,
        "readForm must skip the hidden " + id + " control");
    }
    // The per-slot controls are hidden too, and readForm keeps the persisted
    // value for whichever slot is hidden.
    assert.ok(app.indexOf("fieldHidden('config-field-keyClick' + slot)") !== -1,
      "readForm must skip a hidden per-slot key click control");
    assert.ok(app.indexOf("fieldHidden('config-field-vt100Phosphor' + index)") !== -1,
      "readForm must skip a hidden per-slot phosphor control");
    assert.ok(app.indexOf("fieldHidden('config-field-vt52ReverseVideo' + slot)") !== -1,
      "readForm must skip a hidden per-slot reverse video control");
    assert.ok(app.indexOf("fieldHidden(ie15FieldIds[slot])") !== -1,
      "readForm must skip a hidden per-slot 15IE N2 control");

    // The TT2-needs-TT1 rule must survive the regrouping.
    const order = extractBlock(app, "function updateTerminalOrder()");
    assert.ok(order.indexOf("userTermTypeEls[1].value = 'none'") !== -1,
      "updateTerminalOrder must clear TT2 when TT1 is empty");
    assert.ok(order.indexOf("userTermTypeEls[1].disabled = !tt1Filled") !== -1,
      "updateTerminalOrder must disable TT2 when TT1 is empty");
  }

  // ---- 5. Nested tab handler scoping ------------------------------------
  {
    assert.ok(app.indexOf("container.querySelectorAll('.config-tab')") === -1,
      "initConfigTabs must not collect every descendant .config-tab (nested set)");
    assert.ok(/container\.children\[b\]\.classList\.contains\('config-tab-bar'\)/.test(app),
      "initConfigTabs must take its own .config-tab-bar child");
    assert.ok(/var tabs = bar\.querySelectorAll\('\.config-tab'\)/.test(app),
      "initConfigTabs must read the tabs of its own bar only");
  }

  // ---- 6. Inactive outer panel hides active nested panels ----------------
  {
    const css = read(CSS_PATH);

    // Extract the declaration block of a rule that starts at line start.
    function ruleBlock(selector) {
      const at = css.indexOf("\n" + selector + " {");
      assert.ok(at !== -1, "missing CSS rule: " + selector);
      const end = css.indexOf("}", at);
      assert.ok(end !== -1, "unterminated CSS rule: " + selector);
      return css.slice(at, end);
    }

    const activeRule = ruleBlock(".config-tab-panel.active");
    assert.ok(/visibility:\s*visible/.test(activeRule),
      "an active tab panel must be shown with visibility:visible");

    // visibility is inherited, but an active nested panel re-declares it as
    // visible. Without a guard, the Equipment device panel stays visible while
    // the outer CONFIG panel is hidden.
    const guardSelector = ".config-tab-panel:not(.active) .config-tab-panel";
    const guardRule = ruleBlock(guardSelector);
    assert.ok(/visibility:\s*hidden/.test(guardRule),
      "an inactive outer panel must force nested panels hidden");

    // The guard must win the cascade against .config-tab-panel.active.
    function specificity(selector) {
      const notArgs = [];
      let s = selector.replace(/:not\(([^)]*)\)/g, function (_, inner) {
        notArgs.push(inner);
        return " ";
      });
      s = s.replace(/\s+/g, " ").trim();
      const ids = (s.match(/#[A-Za-z0-9_-]+/g) || []).length;
      const classes = (s.match(/\.[A-Za-z0-9_-]+/g) || []).length;
      const types = s.split(/\s+/).filter(function (part) {
        return part && !/[.#]/.test(part);
      }).length;
      const total = [ids, classes, types];
      for (const arg of notArgs) {
        const sub = specificity(arg);
        for (let i = 0; i < 3; i++) total[i] += sub[i];
      }
      return total;
    }
    function compareSpecificity(a, b) {
      for (let i = 0; i < 3; i++) {
        if (a[i] !== b[i]) return a[i] - b[i];
      }
      return 0;
    }
    assert.ok(
      compareSpecificity(specificity(guardSelector), specificity(".config-tab-panel.active")) > 0,
      "the nested-panel guard must outrank .config-tab-panel.active");

    // The guard only works if the Equipment panel really contains nested
    // .config-tab-panel elements (not just a flat list).
    const visualAt = html.indexOf('id="config-panel-visual"');
    const equipment = html.slice(html.indexOf('id="config-panel-equipment"'), visualAt);
    for (const t of TABS) {
      const at = equipment.indexOf('id="' + t.panel + '"');
      assert.ok(at !== -1, "Equipment must contain " + t.panel);
      const tag = equipment.slice(equipment.lastIndexOf("<div", at), at);
      assert.ok(tag.indexOf('class="config-tab-panel') !== -1,
        t.panel + " must carry the nested .config-tab-panel class");
    }
  }

  console.log("config-equipment-tabs: all tests passed");
}

run();
