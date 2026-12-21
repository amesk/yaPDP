/*
 * Versioned media registry for immutable base disk/tape images.
 *
 * Registry hashes describe decompressed bytes. A snapshot can therefore pin
 * an image version independently of the compression used to distribute it.
 */
"use strict";

(function (global) {
    var manifestPromise = null;

    // The manifest is a bundled resource in the desktop build and a plain file
    // on the site, so it is read through BundledFs (src/tauri-bundled.js) when
    // that is present — the packaged app has no HTTP path to media/ at all.
    function loadManifest() {
        if (global.BundledFs && typeof global.BundledFs.manifest === "function") {
            return global.BundledFs.manifest("media/manifest.json").then(function (data) {
                if (!data) throw new Error("Cannot load media manifest");
                return data;
            });
        }
        return fetch("media/manifest.json").then(function (response) {
            if (!response.ok) throw new Error("Cannot load media manifest");
            return response.json();
        });
    }

    function manifest() {
        if (!manifestPromise) {
            manifestPromise = loadManifest().catch(function (err) {
                manifestPromise = null;
                throw err;
            });
        }
        return manifestPromise;
    }

    function entryFor(name, version, data) {
        var item = data && data["media-versioned"] &&
            data["media-versioned"][name];
        if (!item || !item.versions) return null;
        if (version != null) return item.versions[String(version)] || null;
        var versions = Object.keys(item.versions).map(function (key) {
            return item.versions[key];
        });
        return versions.sort(function (a, b) { return b.version - a.version; })[0] || null;
    }

    function identify(name, sha256) {
        return manifest().then(function (data) {
            var item = data["media-versioned"] && data["media-versioned"][name];
            if (!item || !item.versions) return null;
            var versions = Object.keys(item.versions).map(function (key) {
                return item.versions[key];
            });
            for (var i = 0; i < versions.length; i++) {
                if (String(versions[i].sha256).toLowerCase() === String(sha256).toLowerCase()) {
                    return { version: versions[i].version, sha256: versions[i].sha256 };
                }
            }
            return null;
        });
    }

    // The identity of the payload a url holds, as learned when it was mounted
    // (DataLoader.mount -> DiskStore.registerImage). Hashing a whole disk image
    // again on the main thread costs seconds for an RP/RK payload, and a state
    // restore asks for the same identity several times; the registry's cache is
    // the answer whenever it is known. null means "not learned here".
    function knownFingerprint(name) {
        if (typeof DiskStore === "undefined" ||
            typeof DiskStore.fingerprintOf !== "function") return null;
        var known = DiskStore.fingerprintOf(name);
        return known == null ? null : String(known).toLowerCase();
    }

    // Bytes already mounted under this name AND carrying the registered
    // identity. They win over the network: the desktop build ships its images
    // as Tauri resources and has no HTTP path to media/ at all
    // (src/tauri-bundled.js mounts them at startup), and in a browser this
    // skips re-downloading an image the machine already holds. Identity, not
    // the file name, decides (docs/STATE-FORMAT.md).
    function mountedBytes(name, sha256) {
        if (typeof DataLoader === "undefined" ||
            typeof DataLoader.has !== "function" ||
            typeof DataLoader.get !== "function" ||
            typeof ImageFingerprint === "undefined" ||
            typeof ImageFingerprint.ofBytes !== "function") {
            return null;
        }
        if (!DataLoader.has(name)) return null;
        var bytes = DataLoader.get(name);
        if (!bytes) return null;
        // Trust the identity recorded at mount time; hash only when this host
        // never learned one (a payload that arrived without the registration).
        var own = knownFingerprint(name) || ImageFingerprint.ofBytes(bytes);
        return (own && String(own).toLowerCase() === String(sha256).toLowerCase())
            ? bytes : null;
    }

    // Desktop build: the packaged app has no HTTP path to media/, so a
    // registered locator is read from the resource directory by its basename
    // (e.g. rk0-v2.dsk.zst). Returns null when not running under Tauri.
    function bundledImageBytes(entry) {
        if (!global.BundledFs ||
            typeof global.BundledFs.isTauri !== "function" ||
            !global.BundledFs.isTauri() ||
            typeof global.BundledFs.readImage !== "function") {
            return null;
        }
        var resource = String(entry.url || "").split(/[\\/]/).pop();
        if (!resource) {
            return Promise.reject(new Error("Registered image has no file locator"));
        }
        return Promise.resolve(global.BundledFs.readImage(resource));
    }

    async function load(name, version, expectedSha256) {
        var data = await manifest();
        var entry = entryFor(name, version, data);
        if (!entry) {
            throw new Error(version == null
                ? "No image version is registered for " + name
                : "Image version is not registered: " + name + " v" + version);
        }
        if (expectedSha256 && String(entry.sha256).toLowerCase() !== String(expectedSha256).toLowerCase()) {
            throw new Error("Registered SHA-256 changed for " + name + " v" + version);
        }
        var raw = mountedBytes(name, entry.sha256);
        var fromMachine = !!raw;
        var fromBundle = false;
        if (!raw) {
            var bundled = bundledImageBytes(entry);
            if (bundled) {
                raw = await bundled;
                fromBundle = true;
            } else {
                var fetchBytes = (typeof window !== "undefined" &&
                    window.__yapdpMediaProgress &&
                    typeof window.__yapdpMediaProgress.fetchBytes === "function")
                    ? window.__yapdpMediaProgress.fetchBytes
                    : null;
                var bytes;
                var response;
                if (fetchBytes) {
                    var got = await fetchBytes(entry.url);
                    response = got.response;
                    bytes = got.bytes;
                    if (!response.ok) {
                        throw new Error("Cannot load " + name + " v" + version + " (" + response.status + ")");
                    }
                } else {
                    response = await fetch(entry.url);
                    if (!response.ok) {
                        throw new Error("Cannot load " + name + " v" + version + " (" + response.status + ")");
                    }
                    bytes = new Uint8Array(await response.arrayBuffer());
                }
                if (/\.zst(?:$|\?)/i.test(entry.url)) {
                    if (typeof fzstd === "undefined" || typeof fzstd.decompress !== "function") {
                        throw new Error("Zstandard decoder is unavailable for " + name);
                    }
                    raw = fzstd.decompress(bytes);
                } else {
                    raw = bytes;
                }
            }
        }
        // Bytes that came from the machine were already checked by
        // mountedBytes(); a fresh download or bundled resource still has to be
        // verified, so the same payload is never hashed twice for one restore.
        // The digest goes through the platform hasher when the host has one: a
        // JS SHA-256 over a 166 MiB RP image blocks the page for seconds.
        var digest = fromMachine ? knownFingerprint(name) : null;
        if (!fromMachine) {
            digest = (typeof ImageFingerprint !== "undefined" &&
                typeof ImageFingerprint.asyncOfBytes === "function")
                ? await ImageFingerprint.asyncOfBytes(raw)
                : ((typeof ImageFingerprint !== "undefined" &&
                    typeof ImageFingerprint.ofBytes === "function")
                    ? ImageFingerprint.ofBytes(raw) : null);
            if (digest == null || String(digest) !== String(entry.sha256).toLowerCase()) {
                throw new Error("SHA-256 mismatch for " + name + " v" + version);
            }
        }
        if (typeof DataLoader === "undefined" || typeof DataLoader.mount !== "function") {
            throw new Error("Image loader is unavailable");
        }
        // Re-mounting bytes that are already there would overwrite their source
        // label ("bundled") with "published" and lie about where they came from.
        // The verified digest is handed over so the mount does not hash it again.
        if (!fromMachine) {
            DataLoader.mount(name, raw, fromBundle ? "bundled" : "published", digest);
        }
        return raw;
    }

    global.VersionedMedia = {
        identify: identify,
        load: load,
        resolve: function (name, version) {
            return manifest().then(function (data) {
                var entry = entryFor(name, version, data);
                return entry ? Object.assign({}, entry) : null;
            });
        }
    };
})(typeof window !== "undefined" ? window : globalThis);

if (typeof module !== "undefined" && module.exports) {
    module.exports = { VersionedMedia: globalThis.VersionedMedia };
}
