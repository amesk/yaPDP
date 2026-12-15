#!/usr/bin/env node
/**
 * DriveGeometry modular tests.
 *
 * Pins the image ↔ controller compatibility table (src/drive-geometry.js):
 * an image whose size is not one of the controller's geometry sizes must be
 * refused, while the unchecked controllers (UDA50/MSCP, TM11 magtape) accept
 * anything. The size arithmetic mirrors the device geometry in
 * src/devices/rk11.js, rl11.js and rp11.js.
 *
 * Run with:  node tests/drive-geometry.test.js
 *
 * Exit code 0 = all tests passed, non-zero = failure.
 */
"use strict";

const path = require("path");
const assert = require("assert");

const { DriveGeometry } = require(path.join(__dirname, "..", "src", "drive-geometry.js"));

// Mirrors of the device geometry tables.
const RK05 = 406 * 12 * 512;             // rk11.js: 406 tracks x 12 sectors x 512 B
const RL01 = 512 * 40 * 256;             // rl11.js: 512 tracks x 40 sectors x 256 B
const RL02 = 1024 * 40 * 256;            // rl11.js: 1024 tracks x 40 sectors x 256 B
const RP04 = 411 * 19 * 22 * 512;        // rp11.js: 411 cylinders x 19 surfaces x 22 x 512 B
const RP06 = 815 * 19 * 22 * 512;        // rp11.js: 815 cylinders x 19 surfaces x 22 x 512 B
const RA81 = 891072 * 512;               // uda50.js: 891072 MSCP logical blocks x 512 B

let passed = 0;
let failures = 0;
function test(name, fn) {
    try {
        fn();
        passed++;
        console.log("  ok  " + name);
    } catch (err) {
        failures++;
        console.error("FAIL  " + name);
        console.error("      " + (err && err.message));
    }
}

test("prefix/name/label resolve from a drive id", () => {
    assert.strictEqual(DriveGeometry.prefixOf("rk2"), "rk");
    assert.strictEqual(DriveGeometry.prefixOf("rp1"), "rp");
    assert.strictEqual(DriveGeometry.nameOf("rl0"), "RL11");
    assert.strictEqual(DriveGeometry.labelOf("rp1"), "RP04/RP06");
    assert.strictEqual(DriveGeometry.labelOf("ra0"), "");
});

test("an RK05 image fits RK drives", () => {
    assert.deepStrictEqual(DriveGeometry.check("rk0", RK05), { ok: true, reason: "" });
    assert.deepStrictEqual(DriveGeometry.check("rk7", RK05), { ok: true, reason: "" });
});

test("an RP06 image is refused on RK (RK05-only) and explains why", () => {
    const r = DriveGeometry.check("rk0", RP06);
    assert.strictEqual(r.ok, false);
    assert.ok(/RK11/.test(r.reason), "reason names the controller: " + r.reason);
    assert.ok(/RK05/.test(r.reason), "reason names the drive model: " + r.reason);
    assert.ok(/166\./.test(r.reason), "reason reports the image size: " + r.reason);
});

test("RL01 and RL02 images both fit RL drives; an RK05 does not", () => {
    assert.ok(DriveGeometry.check("rl0", RL01).ok);
    assert.ok(DriveGeometry.check("rl1", RL02).ok);
    assert.strictEqual(DriveGeometry.check("rl2", RK05).ok, false);
});

test("RP04 and RP06 images fit RP drives; only RP06 fits rp0/rp1 presets", () => {
    assert.ok(DriveGeometry.check("rp2", RP04).ok);
    assert.ok(DriveGeometry.check("rp1", RP06).ok);
    assert.strictEqual(DriveGeometry.check("rp0", RL02).ok, false);
});

test("UDA50 and TM11 are unchecked (no fixed geometry)", () => {
    assert.ok(DriveGeometry.check("ra0", 123).ok);
    assert.ok(DriveGeometry.check("tm0", 999999999).ok);
    assert.strictEqual(DriveGeometry.sizesFor("ra0"), null);
    assert.strictEqual(DriveGeometry.sizesFor("tm1"), null);
});

test("an unknown drive id and an unknown size are not blocked", () => {
    assert.ok(DriveGeometry.check("xx0", 123).ok);
    assert.ok(DriveGeometry.check("rk0", null).ok);
    assert.ok(DriveGeometry.check("rk0", undefined).ok);
});

test("sizesFor returns a copy (callers cannot mutate the table)", () => {
    const a = DriveGeometry.sizesFor("rk0");
    a.push(1);
    assert.strictEqual(DriveGeometry.sizesFor("rk0").length, 1);
});

test("models() lists the disk table in order and matches the device arithmetic", () => {
    const ids = DriveGeometry.models().map((m) => m.id);
    assert.deepStrictEqual(ids,
        ["rk05", "rl01", "rl02", "rp04", "rp06", "ra81"],
        "models() is the ordered UI list: " + JSON.stringify(ids));
    const byId = {};
    DriveGeometry.models().forEach((m) => { byId[m.id] = m; });
    assert.strictEqual(byId.rk05.bytes, RK05);
    assert.strictEqual(byId.rl01.bytes, RL01);
    assert.strictEqual(byId.rl02.bytes, RL02);
    assert.strictEqual(byId.rp04.bytes, RP04);
    assert.strictEqual(byId.rp06.bytes, RP06);
    assert.strictEqual(byId.ra81.bytes, RA81);
    assert.deepStrictEqual(Object.keys(byId).indexOf("ra80"), -1,
        "RA80 is deliberately absent: UDA50 always reports RA81 geometry");
    assert.deepStrictEqual(Object.keys(byId).indexOf("tm11"), -1,
        "TM11 is not a blank-image target: magtape has no fixed geometry");
});

test("the derived controller table matches the model sizes", () => {
    assert.deepStrictEqual(DriveGeometry.sizesFor("rk0"), [RK05]);
    assert.deepStrictEqual(DriveGeometry.sizesFor("rl0"), [RL01, RL02]);
    assert.deepStrictEqual(DriveGeometry.sizesFor("rp0"), [RP04, RP06]);
    assert.strictEqual(DriveGeometry.sizesFor("ra0"), null);
    assert.strictEqual(DriveGeometry.sizesFor("tm0"), null);
});

test("modelOf() returns a model copy or null", () => {
    const rp06 = DriveGeometry.modelOf("rp06");
    assert.ok(rp06, "modelOf finds a known model");
    assert.strictEqual(rp06.label, "RP06");
    assert.strictEqual(rp06.family, "rp");
    assert.strictEqual(rp06.bytes, RP06);
    assert.ok(typeof rp06.geometry === "string" && rp06.geometry.length > 0);
    assert.strictEqual(DriveGeometry.modelOf("nope"), null);
    assert.strictEqual(DriveGeometry.modelOf("tm11"), null,
        "tape types have no model: STORAGE | IMAGES creates only disks");
    assert.strictEqual(DriveGeometry.modelOf(""), null);
    rp06.bytes = 1;
    assert.strictEqual(DriveGeometry.modelOf("rp06").bytes, RP06,
        "modelOf returns a copy: callers cannot mutate the table");
});

console.log("\n" + passed + " passed, " + failures + " failed");
process.exit(failures ? 1 : 0);
