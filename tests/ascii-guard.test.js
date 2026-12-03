#!/usr/bin/env node
/**
 * Cyrillic guard for the English-speaking areas of the project.
 *
 * Cyrillic (U+0400-U+04FF) belongs in the Russian documentation only. A few
 * strings recently leaked into CHANGELOG.md, sources and tests, so this guard
 * pins the rule mechanically: any Cyrillic character found in a scanned file
 * outside the whitelist fails the run with a file:line:column report.
 *
 * Scanned areas: src/**, tests/**, tools/**, docs/** (recursively) plus the
 * root files pdp11.html, README.md, RELEASE_NOTES.md and CHANGELOG.md.
 * Generated directories (node_modules, site, desktop, dist, .wireit, .git),
 * the third-party goodies/ clone and habr-articles/ are skipped, as are
 * binary/media files (by extension), files that do not decode as UTF-8 and
 * the generated tetris* / SCREEN-* artefacts.
 *
 * Whitelisted (Cyrillic allowed, never fails the run):
 *   - Russian documentation: docs/manual/ru/**, docs/ru/**;
 *   - promo video content: promo/**;
 *   - localisation / manual build data: tools/build-manual.js,
 *     tools/build-manual-pdf.js, docs/manual/_index.json, docs/manual/_meta.yml;
 *   - pre-existing strings that predate this rule (see WHITELIST_FILES).
 *
 * Run with:  node tests/ascii-guard.test.js
 * Exit code 0 = no stray Cyrillic, non-zero = failure.
 */
"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");

// Cyrillic block U+0400-U+04FF.
const CYRILLIC_RE = /[\u0400-\u04FF]/g;

const SCAN_DIRS = ["src", "tests", "tools", "docs"];
const SCAN_ROOT_FILES = ["pdp11.html", "README.md", "RELEASE_NOTES.md", "CHANGELOG.md"];

// Generated, vendored or third-party directories: never scanned.
const SKIP_DIRS = [
    "node_modules",
    ".git",
    ".wireit",
    "site",
    "desktop",
    "dist",
    "goodies",
    "habr-articles",
];

// Binary / media extensions: reading them as UTF-8 text is pointless.
const SKIP_EXTENSIONS = new Set([
    ".png", ".jpg", ".jpeg", ".gif", ".svg", ".ico", ".webp", ".bmp", ".tif", ".tiff",
    ".woff", ".woff2", ".ttf", ".otf", ".eot",
    ".mp3", ".wav", ".ogg", ".flac", ".mp4", ".webm", ".mov", ".avi",
    ".zst", ".gz", ".tar", ".zip", ".7z", ".rar",
    ".dsk", ".tap", ".ptap", ".obj", ".sav", ".bin", ".rom", ".wasm",
    ".pdf", ".exe", ".dll", ".so", ".dylib",
    ".orig", ".rej",
]);

// Generated artefacts of the recent task (tetris* and SCREEN-* copies).
const SKIP_BASENAME_PREFIXES = ["tetris", "SCREEN-"];

// Cyrillic is allowed in these directories (relative path prefix, "/" separators).
const WHITELIST_DIR_PREFIXES = [
    "docs/manual/ru/",
    "docs/ru/",
    "promo/",
];

// Cyrillic is allowed in these exact files.
const WHITELIST_FILES = new Set([
    // Functional data of the Russian localisation / manual build.
    "tools/build-manual.js",
    "tools/build-manual-pdf.js",
    "docs/manual/_index.json",
    "docs/manual/_meta.yml",
    // Pre-existing strings that predate the English-only rule.
    "src/punchtape.js",
    "src/reader.js",
    "tests/punchtape.test.js",
    "tests/keyboard-layout.test.js",
    "tests/manual-generation.test.js",
    "tests/manual-pdf-colours.test.js",
]);

function toRel(abs) {
    return path.relative(ROOT, abs).split(path.sep).join("/");
}

function isWhitelisted(rel) {
    if (WHITELIST_FILES.has(rel)) return true;
    return WHITELIST_DIR_PREFIXES.some((prefix) => rel.startsWith(prefix));
}

function shouldSkipFile(abs) {
    const base = path.basename(abs);
    if (SKIP_EXTENSIONS.has(path.extname(base).toLowerCase())) return true;
    return SKIP_BASENAME_PREFIXES.some((prefix) => base.startsWith(prefix));
}

function walk(absDir, out) {
    let entries;
    try {
        entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch (e) {
        return;
    }
    for (const entry of entries) {
        const abs = path.join(absDir, entry.name);
        if (entry.isDirectory()) {
            if (SKIP_DIRS.includes(entry.name)) continue;
            walk(abs, out);
        } else if (entry.isFile()) {
            out.push(abs);
        }
    }
}

// Returns the file text, or null when the file is binary / not valid UTF-8.
function decodeText(abs) {
    let buf;
    try {
        buf = fs.readFileSync(abs);
    } catch (e) {
        return null;
    }
    if (buf.includes(0x00)) return null; // NUL byte: treat as binary
    try {
        return new TextDecoder("utf-8", { fatal: true }).decode(buf);
    } catch (e) {
        return null; // invalid UTF-8 sequence
    }
}

// Collects every Cyrillic character as { line, col, code } (1-based).
function findCyrillic(text) {
    const hits = [];
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i++) {
        CYRILLIC_RE.lastIndex = 0;
        let m;
        while ((m = CYRILLIC_RE.exec(lines[i])) !== null) {
            hits.push({
                line: i + 1,
                col: m.index + 1,
                code: "U+" + m[0].codePointAt(0).toString(16).toUpperCase().padStart(4, "0"),
            });
        }
    }
    return hits;
}

function run() {
    const files = [];
    for (const name of SCAN_ROOT_FILES) {
        const abs = path.join(ROOT, name);
        if (fs.existsSync(abs)) files.push(abs);
    }
    for (const dir of SCAN_DIRS) {
        const abs = path.join(ROOT, dir);
        if (!fs.existsSync(abs)) continue;
        walk(abs, files);
    }

    let scanned = 0;
    let whitelisted = 0;
    let skipped = 0;
    const findings = [];

    for (const abs of files) {
        const rel = toRel(abs);
        if (isWhitelisted(rel)) {
            whitelisted++;
            continue;
        }
        if (shouldSkipFile(abs)) {
            skipped++;
            continue;
        }
        const text = decodeText(abs);
        if (text === null) {
            skipped++;
            continue;
        }
        scanned++;
        for (const hit of findCyrillic(text)) {
            findings.push(rel + ":" + hit.line + ":" + hit.col + " (" + hit.code + ")");
        }
    }

    const detail = findings.map((f) => "  " + f).join("\n");
    assert.strictEqual(findings.length, 0,
        "Cyrillic (U+0400-U+04FF) is allowed in the Russian documentation only, " +
        "but found in " + findings.length + " place(s):\n" + detail);

    console.log("Cyrillic guard passed: " + scanned + " file(s) scanned, " +
        whitelisted + " whitelisted, " + skipped + " skipped.");
}

run();
