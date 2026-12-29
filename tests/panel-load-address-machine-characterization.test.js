"use strict";

/**
 * Characterization tests for the machine-side LOAD ADRS operation wired by pdp11.js.
 */
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const source = fs.readFileSync(
    path.join(__dirname, "..", "src", "pdp11.js"), "utf8");
const marker = "        loadAddressFromSwitches: function () {";
const start = source.indexOf(marker);
const end = source.indexOf("\n        examineDeposit:", start);
assert.ok(start >= 0 && end > start, "production LOAD ADRS machine adapter exists");
const property = source.slice(start, end).trim().replace(/,$/, "");

(function copiesTheCurrentSwitchRegisterToDisplayAddress() {
    const CPU = { switchRegister: 0xabcd, displayAddress: 0x1234 };
    const machine = vm.runInNewContext("({" + property + "})", { CPU });

    machine.loadAddressFromSwitches();
    assert.strictEqual(CPU.displayAddress, 0xabcd);

    CPU.switchRegister = 0x5678;
    machine.loadAddressFromSwitches();
    assert.strictEqual(CPU.displayAddress, 0x5678,
        "the adapter reads the live switch register on every LOAD ADRS");
})();

console.log("Panel LOAD ADRS machine characterization tests: all passed");
