#!/usr/bin/env node
"use strict";

/**
 * Characterize QuickBoot's drive-binding transition boundary.
 * The scenario binding must be persisted before its provider is registered,
 * and the old controller cache must be invalidated before the UI is refreshed.
 */
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const source = fs.readFileSync(
  path.join(__dirname, "..", "src", "quickboot.js"), "utf8");

function extractFunction(marker) {
  const start = source.indexOf(marker);
  assert.notStrictEqual(start, -1, "missing " + marker);
  const open = source.indexOf("{", start);
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}") {
      depth--;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error("unbalanced function " + marker);
}

function harness() {
  const events = [];
  let binding = "old-guest.dsk";
  const storage = {};
  const sandbox = {
    MountMap: {
      set(drive, url) {
        events.push("mountmap.set:" + drive + ":" + url);
        binding = url;
      },
      save(target) {
        events.push("mountmap.save");
        assert.strictEqual(target, storage);
      },
    },
    window: {
      localStorage: storage,
      __yapdpMountProvider(url) { events.push("provider:" + url); },
      __yapdpForgetDriveMounts(drive) { events.push("invalidate:" + drive); },
      yapdpExportList: {
        refreshMountedList() { events.push("storage.refresh"); },
      },
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(
    extractFunction("function scenarioImageUrl(scenario)") + "\n" +
    extractFunction("function mountScenarioMedium(scenario)") +
    "\nthis.mountScenarioMedium = mountScenarioMedium;",
    sandbox);
  return { sandbox, events, get binding() { return binding; } };
}

(function main() {
  const h = harness();
  h.sandbox.mountScenarioMedium({
    device: "rk0",
    url: "rk0.dsk",
  });

  assert.strictEqual(h.binding, "rk0.dsk",
    "the scenario image replaces the prior assignment");
  assert.deepStrictEqual(h.events, [
    "mountmap.set:rk0:rk0.dsk",
    "mountmap.save",
    "provider:rk0.dsk",
    "invalidate:rk0",
    "storage.refresh",
  ], "binding, persistence, provider, invalidation and UI refresh keep their order");

  const before = h.events.slice();
  h.sandbox.mountScenarioMedium({ device: "pr", paperTape: "basic" });
  h.sandbox.mountScenarioMedium(null);
  assert.deepStrictEqual(h.events, before,
    "paper-tape and missing scenarios do not mutate disk bindings");

  console.log("quickboot media binding order: all checks passed");
})();
