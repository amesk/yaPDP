#!/usr/bin/env node
/**
 * ImageFactory modular tests.
 *
 * Pins the pure policy of STORAGE | IMAGES "create empty image"
 * (src/image-factory.js): the offered disk types, their exact byte sizes
 * (mirrored from the device geometry), the name validator, the default-name
 * suggester and plan().
 *
 * Run with:  node tests/image-factory.test.js
 * Exit code 0 = all tests passed, non-zero = failure.
 */
"use strict";

const path = require("path");
const assert = require("assert");

const { ImageFactory } = require(path.join(__dirname, "..", "src", "image-factory.js"));

const RK05 = 406 * 12 * 512;
const RL01 = 512 * 40 * 256;
const RL02 = 1024 * 40 * 256;
const RP04 = 411 * 19 * 22 * 512;
const RP06 = 815 * 19 * 22 * 512;
const RA81 = 891072 * 512;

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

test("models() offers exactly the six supported disk types", () => {
    const ids = ImageFactory.models().map((m) => m.id);
    assert.deepStrictEqual(ids,
        ["rk05", "rl01", "rl02", "rp04", "rp06", "ra81"]);
    assert.strictEqual(ids.indexOf("ra80"), -1,
        "RA80 is not offered: the UDA50 always reports RA81 geometry");
    assert.strictEqual(ids.indexOf("tm11"), -1,
        "TM11 is not offered: the emulated TM11 has no guest write command");
});

test("sizeOf() equals the device geometry arithmetic", () => {
    assert.strictEqual(ImageFactory.sizeOf("rk05"), RK05);
    assert.strictEqual(ImageFactory.sizeOf("rl01"), RL01);
    assert.strictEqual(ImageFactory.sizeOf("rl02"), RL02);
    assert.strictEqual(ImageFactory.sizeOf("rp04"), RP04);
    assert.strictEqual(ImageFactory.sizeOf("rp06"), RP06);
    assert.strictEqual(ImageFactory.sizeOf("ra81"), RA81);
    assert.strictEqual(ImageFactory.sizeOf("tm11"), null,
        "tape types are not create targets");
    assert.strictEqual(ImageFactory.sizeOf("nope"), null);
});

test("buildBytes() allocates a zero-filled buffer of the exact model size", () => {
    // A small recording constructor proves the size without allocating 456 MB.
    function FakeCtor(size) { this.length = size; this.fake = true; }
    ["rk05", "rl01", "rl02", "rp04", "rp06", "ra81"].forEach((id) => {
        const b = ImageFactory.buildBytes(id, FakeCtor);
        assert.ok(b && b.fake, "buildBytes uses the injected constructor");
        assert.strictEqual(b.length, ImageFactory.sizeOf(id),
            id + " size comes from the model table");
    });
    assert.strictEqual(ImageFactory.buildBytes("nope", FakeCtor), null,
        "an unknown type allocates nothing");
});

test("buildBytes() for RK05 yields real zero bytes", () => {
    const bytes = ImageFactory.buildBytes("rk05");
    assert.ok(bytes instanceof Uint8Array);
    assert.strictEqual(bytes.length, RK05);
    assert.strictEqual(bytes[0], 0, "the first byte is zero");
    assert.strictEqual(bytes[bytes.length - 1], 0, "the last byte is zero");
});

test("tape types allocate nothing and are refused by the plan", () => {
    assert.strictEqual(ImageFactory.buildBytes("tm11"), null,
        "no blank tape bytes are built");
    assert.strictEqual(ImageFactory.plan({ typeId: "tm11", name: "tm0.tap", taken: {} }).ok, false,
        "TM11 is not a valid create type");
});

test("validateName() accepts valid names and normalizes case / .zst", () => {
    const ok = ImageFactory.validateName("RK0.DSK", "rk05");
    assert.deepStrictEqual(ok, { ok: true, url: "rk0.dsk", reason: "" });
    assert.strictEqual(ImageFactory.validateName("my.pack-1_a.dsk", "rp06").ok, true);
    const zst = ImageFactory.validateName("rk1.dsk.zst", "rk05");
    assert.strictEqual(zst.ok, true, "the .zst suffix is stripped like canonicalName");
    assert.strictEqual(zst.url, "rk1.dsk");
});

test("validateName() rejects wrong extension, bad characters, empty and unknown type", () => {
    assert.strictEqual(ImageFactory.validateName("rk0.tap", "rk05").ok, false,
        "a disk needs .dsk");
    assert.strictEqual(ImageFactory.validateName("tm0.tap", "tm11").ok, false,
        "TM11 is not a create type");
    assert.strictEqual(ImageFactory.validateName("bad name.dsk", "rk05").ok, false,
        "spaces are not allowed");
    assert.strictEqual(ImageFactory.validateName("Bad!.dsk", "rk05").ok, false,
        "punctuation is not allowed (except . _ -)");
    assert.strictEqual(ImageFactory.validateName("", "rk05").ok, false,
        "an empty name is refused");
    assert.strictEqual(ImageFactory.validateName("   ", "rk05").ok, false,
        "a blank name is refused");
    assert.strictEqual(ImageFactory.validateName("rk0.dsk", "nope").ok, false,
        "an unknown type is refused");
    assert.ok(ImageFactory.validateName("rk0.tap", "rk05").reason.length > 0,
        "a refusal carries a reason");
});

test("defaultName() suggests the first free family unit", () => {
    assert.strictEqual(ImageFactory.defaultName("rk05", []), "rk0.dsk");
    assert.strictEqual(ImageFactory.defaultName("rk05", ["rk0.dsk"]), "rk1.dsk");
    assert.strictEqual(ImageFactory.defaultName("rk05", { "rk0.dsk": true }), "rk1.dsk");
    assert.strictEqual(ImageFactory.defaultName("rk05", new Set(["rk0.dsk", "rk1.dsk"])), "rk2.dsk");
    assert.strictEqual(ImageFactory.defaultName("rl02", []), "rl0.dsk");
    assert.strictEqual(ImageFactory.defaultName("rp06", []), "rp0.dsk");
    assert.strictEqual(ImageFactory.defaultName("ra81", []), "ra0.dsk");
    assert.strictEqual(ImageFactory.defaultName("tm11", []), "",
        "tape types have no suggested name");
    assert.strictEqual(ImageFactory.defaultName("nope", []), "");
});

test("plan() builds a valid descriptor and refuses conflicts", () => {
    const ok = ImageFactory.plan({ typeId: "rk05", name: "rk0.dsk", taken: {} });
    assert.strictEqual(ok.ok, true);
    assert.strictEqual(ok.url, "rk0.dsk");
    assert.strictEqual(ok.size, RK05);
    assert.ok(ok.geometry.indexOf("406") !== -1, "plan carries the geometry text");

    const taken = ImageFactory.plan({ typeId: "rk05", name: "rk0.dsk", taken: ["rk0.dsk"] });
    assert.strictEqual(taken.ok, false);
    assert.ok(/already exists/.test(taken.reason), taken.reason);

    const shipped = ImageFactory.plan({ typeId: "rk05", name: "rk1.dsk", taken: { "rk1.dsk": true } });
    assert.strictEqual(shipped.ok, false,
        "a shipped name is refused like a library name (the taken set is merged)");

    const bad = ImageFactory.plan({ typeId: "rk05", name: "rk0.tap", taken: {} });
    assert.strictEqual(bad.ok, false);
    assert.ok(bad.reason.length > 0);

    const unknown = ImageFactory.plan({ typeId: "ra80", name: "ra0.dsk", taken: {} });
    assert.strictEqual(unknown.ok, false,
        "an unsupported type never falls back to a guessed size");
    assert.strictEqual(unknown.size, null);

    const auto = ImageFactory.plan({ typeId: "rk05", taken: ["rk0.dsk"] });
    assert.strictEqual(auto.ok, true, "a missing name is filled from defaultName");
    assert.strictEqual(auto.url, "rk1.dsk");

    const blank = ImageFactory.plan({ typeId: "rk05", name: "", taken: {} });
    assert.strictEqual(blank.ok, false, "an explicitly empty name is refused");
});

console.log("\n" + passed + " passed, " + failures + " failed");
process.exit(failures ? 1 : 0);
