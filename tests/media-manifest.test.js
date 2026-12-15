#!/usr/bin/env node
/**
 * yaPDP media manifest tests.
 *
 * Verifies the generated registry against real media files and exercises
 * immutable-version and historical-entry behavior with temporary fixtures.
 */
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const assert = require("assert");
const crypto = require("crypto");
const MediaZst = require("../tools/media-zst.js");
const Generator = require("../tools/gen-media-manifest.js");

const ROOT = path.join(__dirname, "..");
const MEDIA = path.join(ROOT, "media");
const MANIFEST = path.join(MEDIA, "manifest.json");
const EXCLUDE = new Set(["bootcode.ptap", "bootcode.ptap.zst"]);
const IMAGE_RE = /^(.+)\.(dsk|tap|ptap)(\.zst)?$/;
const VERSION_RE = /^(.*)-v(\d+)$/;

function expectedCurrentImages() {
    const images = new Map();
    for (const file of fs.readdirSync(MEDIA).sort()) {
        if (EXCLUDE.has(file) || file.startsWith(".")) continue;
        const match = IMAGE_RE.exec(file);
        if (!match) continue;
        const stem = match[1];
        const extension = match[2];
        const versionMatch = VERSION_RE.exec(stem);
        const logicalName = `${versionMatch ? versionMatch[1] : stem}.${extension}`;
        const version = versionMatch ? Number(versionMatch[2]) : 1;
        const bytes = fs.readFileSync(path.join(MEDIA, file));
        const unpacked = match[3]
            ? Buffer.from(MediaZst.decompressBytes(bytes))
            : bytes;
        const sha256 = crypto.createHash("sha256").update(unpacked).digest("hex");
        const key = `${logicalName}@${version}`;
        assert.ok(!images.has(key), `duplicate physical image version: ${key}`);
        images.set(key, { logicalName, version, sha256, url: `media/${file}` });
    }
    return images;
}

function run() {
    // --- The committed registry must describe every image present locally.
    {
        const manifest = JSON.parse(fs.readFileSync(MANIFEST, "utf8"));
        assert.ok(Array.isArray(manifest.media), 'manifest should carry "media"');
        assert.ok(manifest["media-versioned"] &&
            typeof manifest["media-versioned"] === "object",
        'manifest should carry "media-versioned"');

        const current = expectedCurrentImages();
        for (const [key, expected] of current) {
            const entry = manifest["media-versioned"][expected.logicalName];
            assert.ok(entry, `missing registry entry for ${expected.logicalName}`);
            const actual = entry.versions[String(expected.version)];
            assert.ok(actual, `missing registry version ${key}`);
            assert.deepStrictEqual(actual, {
                version: expected.version,
                sha256: expected.sha256,
                url: expected.url
            }, `registry mismatch for ${key}`);
        }

        assert.deepStrictEqual(
            JSON.parse(JSON.stringify(manifest.media)),
            Object.keys(manifest["media-versioned"]).sort(),
            "legacy media list should be the sorted logical-name list"
        );
        assert.strictEqual(new Set(manifest.media).size, manifest.media.length,
            "manifest should not contain duplicate logical names");
    }

    // --- Shipped display metadata must describe only advertised images.
    {
        const manifest = JSON.parse(fs.readFileSync(MANIFEST, "utf8"));
        const metadata = manifest["media-metadata"];
        assert.ok(metadata && typeof metadata === "object" && Object.keys(metadata).length,
            'manifest should carry a non-empty "media-metadata"');
        const advertised = new Set(manifest.media);
        const FORMATS = new Set(["RK05", "RL01/RL02", "RP04/RP06", "RA81", "TM11", "PTR11"]);
        const CATEGORIES = new Set(["UNIX", "RT-11", "RSX", "RSTS", "XXDP", "RAFOS", "Paper tapes"]);
        for (const [name, entry] of Object.entries(metadata)) {
            assert.ok(advertised.has(name),
                `media-metadata names an image media/ does not list: ${name}`);
            assert.ok(!/\.zst$/i.test(name),
                `media-metadata must use logical names, got ${name}`);
            assert.ok(FORMATS.has(entry.format),
                `unsupported format for ${name}: ${entry.format}`);
            assert.strictEqual(entry.bootable, true,
                `a shipped medium must declare bootable: true (${name})`);
            if ("category" in entry) {
                assert.ok(CATEGORIES.has(entry.category),
                    `unsupported category for ${name}: ${entry.category}`);
            }
            if ("description" in entry) {
                assert.ok(typeof entry.description === "string" && entry.description.trim().length > 0,
                    `empty description for ${name}`);
            }
        }
    }

    // --- The optional metadata file becomes the third manifest key.
    {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yapdp-metadata-"));
        try {
            fs.writeFileSync(path.join(tmp, "rk1.dsk"), "image");
            fs.writeFileSync(path.join(tmp, "media-metadata.json"), JSON.stringify({
                schema: 1,
                "media-metadata": {
                    "rk1.dsk": { format: "RK05", category: "RT-11", description: "RT-11 v4.0" },
                    "ghost.dsk": { format: "RK05", category: "RT-11", description: "absent image" }
                }
            }));
            const withMetadata = Generator.buildManifest(tmp);
            assert.ok(withMetadata["media-metadata"],
                "the metadata key must appear when media-metadata.json exists");
            assert.deepStrictEqual(Object.keys(withMetadata["media-metadata"]), ["rk1.dsk"],
                "entries for images that do not exist must be dropped");
            assert.deepStrictEqual(withMetadata["media-metadata"]["rk1.dsk"], {
                format: "RK05",
                bootable: true,
                category: "RT-11",
                description: "RT-11 v4.0"
            });
            assert.deepStrictEqual(Object.keys(withMetadata["media-metadata"]["rk1.dsk"]),
                ["format", "bootable", "category", "description"],
                "the generated bootable attribute sits right after format");
            assert.deepStrictEqual(withMetadata.media, Object.keys(withMetadata["media-metadata"]),
                "metadata keys must match the media list");

            fs.rmSync(path.join(tmp, "media-metadata.json"));
            const withoutMetadata = Generator.buildManifest(tmp);
            assert.ok(!("media-metadata" in withoutMetadata),
                "a missing metadata file must not add the key");
            assert.deepStrictEqual(withoutMetadata.media, withMetadata.media,
                "the media inventory must not depend on the metadata file");
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    }

    // --- "bootable" defaults to true and an explicit false is preserved.
    {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yapdp-bootable-"));
        try {
            fs.writeFileSync(path.join(tmp, "rk1.dsk"), "image");
            fs.writeFileSync(path.join(tmp, "rl1.dsk"), "image");
            fs.writeFileSync(path.join(tmp, "media-metadata.json"), JSON.stringify({
                schema: 1,
                "media-metadata": {
                    "rk1.dsk": { format: "RK05", category: "RT-11" },
                    "rl1.dsk": { format: "RL01/RL02", bootable: false, category: "RSX" }
                }
            }));
            const built = Generator.buildManifest(tmp);
            const metadata = built["media-metadata"];
            assert.strictEqual(metadata["rk1.dsk"].bootable, true,
                "an absent bootable attribute becomes true when generating the manifest");
            assert.deepStrictEqual(Object.keys(metadata["rk1.dsk"]),
                ["format", "bootable", "category"],
                "the generated bootable attribute sits right after format");
            assert.strictEqual(metadata["rl1.dsk"].bootable, false,
                "an explicit bootable: false must survive regeneration");
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    }

    // --- Existing published versions are immutable.
    {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yapdp-registry-"));
        try {
            const file = path.join(tmp, "rk1.dsk");
            const first = Buffer.from("original image bytes");
            const changed = Buffer.from("changed image bytes");
            fs.writeFileSync(file, first);
            const initial = Generator.buildManifest(tmp);
            fs.writeFileSync(file, changed);
            assert.throws(
                () => Generator.buildManifest(tmp, initial),
                /Published image is immutable: rk1\.dsk v1/,
                "regeneration must reject changed bytes under an existing version"
            );
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    }

    // --- A duplicate physical file must not publish the same version twice.
    {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yapdp-registry-duplicate-"));
        try {
            fs.writeFileSync(path.join(tmp, "rk1.dsk"), "image");
            fs.writeFileSync(path.join(tmp, "rk1.dsk.zst"), "not decoded: duplicate detected first");
            assert.throws(
                () => Generator.buildManifest(tmp),
                /Duplicate publication version 1 for rk1\.dsk/,
                "raw and compressed copies must not silently compete for version 1"
            );
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    }

    // --- Historical versions remain registered when their files move away.
    {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yapdp-registry-history-"));
        try {
            const v2 = Buffer.from("second published image");
            fs.writeFileSync(path.join(tmp, "rk1-v2.dsk"), v2);
            const v1 = Buffer.from("first published image");
            const previous = {
                "media-versioned": {
                    "rk1.dsk": {
                        versions: {
                            "1": {
                                version: 1,
                                sha256: crypto.createHash("sha256").update(v1).digest("hex"),
                                url: "https://archive.example/rk1.dsk.zst"
                            }
                        }
                    }
                }
            };
            const result = Generator.buildManifest(tmp, previous);
            assert.strictEqual(
                result["media-versioned"]["rk1.dsk"].versions["1"].url,
                "https://archive.example/rk1.dsk.zst",
                "a historical locator should survive when its local file is absent"
            );
            assert.strictEqual(
                result["media-versioned"]["rk1.dsk"].versions["2"].sha256,
                crypto.createHash("sha256").update(v2).digest("hex")
            );
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    }

    // --- Existing OS boot scenarios still resolve through the legacy list.
    {
        const vm = require("vm");
        const sandbox = { console };
        sandbox.window = sandbox;
        vm.createContext(sandbox);
        vm.runInContext(
            fs.readFileSync(path.join(ROOT, "src", "osboot.js"), "utf8"),
            sandbox
        );
        const OSBoot = sandbox.OSBoot;
        const manifest = JSON.parse(fs.readFileSync(MANIFEST, "utf8"));
        const shipped = new Set(manifest.media);
        const missing = OSBoot.BOOT_SCENARIOS
            .filter((scenario) => !scenario.paperTape)
            .map((scenario) => scenario.url || OSBoot.urlFor(scenario.device))
            .filter((url) => !shipped.has(url));
        assert.deepStrictEqual(JSON.parse(JSON.stringify(missing)), [],
            "every wizard disk/tape image should ship with the full repo");
    }

    console.log("media-manifest tests passed");
}

run();
