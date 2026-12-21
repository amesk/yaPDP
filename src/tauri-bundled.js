/**
 * Tauri desktop — bundled image bootstrap and resource reader
 *
 * In the desktop build the disk/tape images, the pre-built machine states and
 * both variant-filtered manifests are shipped as bundled resources (see
 * bundle.resources in src-tauri/tauri.conf.<variant>.json), i.e. as FILES next
 * to the executable — not baked into it. This module does two things:
 *
 *   1. `BundledFs` — the one way the page reads such a resource: through the
 *      Rust `load_bundled_file` command in the desktop build, through a plain
 *      fetch of the same relative path in a browser. It exists because the
 *      frontend IS embedded in the binary and compiled once for both installer
 *      variants, so anything variant-specific (the manifests, the state list)
 *      cannot live inside it without being wrong for one of them.
 *   2. On startup, mounts the images THIS variant ships through the Rust
 *      `load_bundled_image` command, decompressing them into DataLoader so the
 *      emulator boots offline with no network access.
 *
 * Which images: the staged media/manifest.json for the selected variant
 * (tools/desktop-manifests.js) — not the table below — says what is installed.
 * The table stays as the RESOURCE-NAME map (a logical url is not enough: some
 * payloads ship compressed and some raw) and is filtered by that manifest, so
 * the Minimal build no longer asks for images it deliberately does not contain
 * and no longer reports each absence as a load failure (18 error toasts at
 * startup, deduped into one naming rk2.dsk.zst).
 *
 * In a plain browser the mounting half is a no-op; BundledFs keeps working.
 *
 * Must be loaded AFTER src/dataloader.js (DataLoader) and fzstd.js, and BEFORE every
 * module that reads a manifest (media-registry.js, quickboot.js) runs.
 */
"use strict";

(function () {
    // Bundled resources declared in src-tauri/tauri.conf.{minimal,full}.json
    // -> bundle.resources. `resource` is the file name in the resource dir;
    // `url` is the logical device URL the emulator uses (DataLoader key) and
    // `zst` says whether the resource is compressed on disk.
    //
    // This is the RESOURCE-NAME map, not the inventory: the inventory is the
    // staged media/manifest.json (see fetchShipped), filtered per variant at
    // build time. An entry the variant does not ship is never requested — its
    // absence is not an error; an entry the manifest DOES list and that cannot
    // be read is a packaging failure and stays loud.
    var BUNDLED = [
        // RK05 disk images (Unix V5, RT-11, RSTS, XXDP) — core boot images
        { resource: "rk0.dsk.zst", url: "rk0.dsk", zst: true },
        { resource: "unix-v5-ttys.dsk.zst", url: "unix-v5-ttys.dsk", zst: true },
        { resource: "rk1.dsk.zst", url: "rk1.dsk", zst: true },
        { resource: "rk2.dsk.zst", url: "rk2.dsk", zst: true },
        { resource: "rk3.dsk.zst", url: "rk3.dsk", zst: true },
        { resource: "rk4.dsk.zst", url: "rk4.dsk", zst: true },
        { resource: "rk5.dsk.zst", url: "rk5.dsk", zst: true },
        { resource: "rafos.dsk.zst", url: "rafos.dsk", zst: true },

        // RL02 disk images (BSD 2.9, RSX-11M 3.2, RSTS/E 7.0, XXDP ext.)
        { resource: "rl0.dsk.zst", url: "rl0.dsk", zst: true },
        { resource: "rl1.dsk.zst", url: "rl1.dsk", zst: true },
        { resource: "rl2.dsk.zst", url: "rl2.dsk", zst: true },
        { resource: "rl3.dsk.zst", url: "rl3.dsk", zst: true },

        // RP04/RP06 disk images (ULTRIX-11, BSD 2.11, RSTS/E, RSX-11M 4.6)
        { resource: "rp0.dsk.zst", url: "rp0.dsk", zst: true },
        { resource: "rp1.dsk.zst", url: "rp1.dsk", zst: true },
        { resource: "rp2.dsk.zst", url: "rp2.dsk", zst: true },
        { resource: "rp3.dsk.zst", url: "rp3.dsk", zst: true },
        { resource: "rp4.dsk.zst", url: "rp4.dsk", zst: true },

        // RA disk images (RA80/RA81)
        { resource: "ra0.dsk.zst", url: "ra0.dsk", zst: true },
        { resource: "ra1.dsk.zst", url: "ra1.dsk", zst: true },
        { resource: "ra2.dsk.zst", url: "ra2.dsk", zst: true },

        // TM magnetic tape images (RSTS 4B-17 rollin tapes)
        { resource: "tm0.tap.zst", url: "tm0.tap", zst: true },
        { resource: "tm1.tap.zst", url: "tm1.tap", zst: true },
        { resource: "tm2.tap.zst", url: "tm2.tap", zst: true },

        // Paper tapes (bootstrap loader, BASIC-11, ODT-11, ED-11, Lunar Lander)
        { resource: "bootcode.ptap", url: "bootcode.ptap", zst: false },
        { resource: "DEC-11-AJPB-PB.ptap.zst", url: "DEC-11-AJPB-PB.ptap", zst: true },
        { resource: "DEC-11-O2PA-PB.ptap.zst", url: "DEC-11-O2PA-PB.ptap", zst: true },
        { resource: "ED-11-V004B-8K.ptap.zst", url: "ED-11-V004B-8K.ptap", zst: true },
        { resource: "lander.ptap", url: "lander.ptap", zst: false }
    ];

    // The bootstrap loader is a bundled resource but NOT a logical media image —
    // it is excluded from media/manifest.json (tools/gen-media-manifest.js), so
    // the manifest filter must always let it through.
    var BOOTSTRAP_LOADER = "bootcode.ptap";

    function isTauri() {
        return typeof window !== "undefined" &&
            window.__TAURI__ &&
            window.__TAURI__.core &&
            typeof window.__TAURI__.core.invoke === "function";
    }

    // --- Resource reader ----------------------------------------------------
    // States and manifests are resources too (see bundle.resources), so in the
    // desktop build they are read through IPC; a browser fetches the very same
    // relative path from the repo/site root. Keeping both paths behind one
    // object is what lets the rest of src/ stay deployment-agnostic — the
    // manifests decide what the wizard offers, and they differ per variant.
    var BundledFs = {
        isTauri: isTauri,

        // Raw bytes of a resource ("states/rk0-ready.state.zst").
        readBytes: function (rel) {
            if (isTauri()) {
                return window.__TAURI__.core
                    .invoke("load_bundled_file", { rel: rel })
                    .then(function (bytes) { return new Uint8Array(bytes); });
            }
            if (typeof fetch !== "function") {
                return Promise.reject(new Error("fetch is unavailable for " + rel));
            }
            return fetch(rel, { cache: "no-store" }).then(function (response) {
                if (!response.ok) {
                    throw new Error("Cannot load " + rel + " (" + response.status + ")");
                }
                return response.arrayBuffer().then(function (buf) {
                    return new Uint8Array(buf);
                });
            });
        },

        // A JSON resource ("media/manifest.json", "states/manifest.json").
        // Resolves to null instead of throwing: a deployment without a manifest
        // is a supported state (ad-hoc hosts, file:// pages), not an error.
        manifest: function (rel) {
            return BundledFs.readBytes(rel).then(function (bytes) {
                return JSON.parse(new TextDecoder("utf-8").decode(bytes));
            }).catch(function () { return null; });
        },

        // Decompressed bytes of ONE bundled image resource, by its resource
        // file name ("rk0-v2.dsk.zst"). Used by the versioned media registry:
        // the desktop build has no HTTP path to media/, so a pinned version is
        // read from the resource directory instead of fetch().
        readImage: function (name) {
            if (!isTauri()) {
                return Promise.reject(new Error(
                    "Bundled image resources are only available in the desktop build: " + name));
            }
            return readImageResource(name);
        }
    };

    // Read one bundled image resource through the Rust command and decompress
    // it when the resource is zstd-compressed. Shared by loadOne() and
    // BundledFs.readImage().
    function readImageResource(resource, zst) {
        return window.__TAURI__.core
            .invoke("load_bundled_image", { name: resource })
            .then(function (bytes) {
                var u8 = new Uint8Array(bytes);
                var compressed = (zst === undefined)
                    ? /\.zst$/i.test(String(resource))
                    : !!zst;
                if (!compressed) return u8;
                if (typeof fzstd === "undefined" || typeof fzstd.decompress !== "function") {
                    throw new Error("fzstd not available for " + resource);
                }
                return fzstd.decompress(u8);
            });
    }

    // The highest version of one "media-versioned" entry, or null. Pure —
    // unit-testable via window.__yapdpBundledPure.
    function latestVersionEntry(entry) {
        if (!entry || !entry.versions) return null;
        var versions = Object.keys(entry.versions).map(function (key) {
            return entry.versions[key];
        });
        versions.sort(function (a, b) {
            return (b && b.version || 0) - (a && a.version || 0);
        });
        return versions[0] || null;
    }

    // Map the resource table onto the versions the staged manifest names: for
    // every logical image the newest registered version is what a fresh start
    // mounts (rk0.dsk -> rk0-v2.dsk.zst). Non-versioned payloads (bootcode) and
    // manifests without "media-versioned" keep their static entry. Pure.
    function versionedItems(items, manifest) {
        var registry = manifest && manifest["media-versioned"];
        if (!registry) return items;
        return items.map(function (item) {
            var latest = latestVersionEntry(registry[item.url]);
            if (!latest || !latest.url) return item;
            var resource = String(latest.url).split(/[\\/]/).pop();
            if (!resource) return item;
            return {
                resource: resource,
                url: item.url,
                zst: /\.zst$/i.test(resource)
            };
        });
    }

    // The entries this build actually ships. `shipped` is the logical-url set
    // from the staged manifest; null means "unknown" (a host without one) and
    // every entry is attempted, as before. Pure — unit-testable in Node via
    // window.__yapdpBundledPure.
    function shippedItems(items, shipped) {
        if (!shipped) return items;
        return items.filter(function (item) {
            return shipped[item.url] === true || item.url === BOOTSTRAP_LOADER;
        });
    }

    // The staged manifest of THIS variant: the build step filters it by
    // bundle.resources, so it is the authoritative "what is installed" list.
    // Kept for remountBundled(), which prefers the latest registered version.
    var shippedManifest = null;
    function fetchShipped() {
        return BundledFs.manifest("media/manifest.json").then(function (manifest) {
            shippedManifest = (manifest && Array.isArray(manifest.media)) ? manifest : null;
            if (!shippedManifest) return null;
            var shipped = {};
            shippedManifest.media.forEach(function (name) { shipped[name] = true; });
            return shipped;
        });
    }

    function loadOne(item) {
        return readImageResource(item.resource, item.zst)
            .then(async function (raw) {
                // Hash the payload once, with the platform hasher when there is
                // one: a bundled RP image is 166 MiB, and hashing it with the
                // JS loop at startup stalls the desktop build for seconds.
                var fp = null;
                if (typeof ImageFingerprint !== "undefined" && ImageFingerprint &&
                    typeof ImageFingerprint.asyncOfBytes === "function") {
                    try { fp = await ImageFingerprint.asyncOfBytes(raw); } catch (e) { fp = null; }
                }
                if (fp != null) DataLoader.mount(item.url, raw, "bundled", fp);
                else DataLoader.mount(item.url, raw, "bundled");
                return item.url;
            })
            .catch(function (err) {
                // Loud, named: a silently skipped image is how a missing
                // bundled resource (or a slow one) went unnoticed.
                console.error("Bundled image load failed:", item.resource, err);
                if (typeof window.__yapdpReportError === "function") {
                    window.__yapdpReportError("Bundled image load failed: " + item.resource, "bundled-image-load");
                }
                return null;
            });
    }

    // The BUNDLED entry for a logical url (case-insensitive), or null. Pure —
    // published for the unit tests and used by the remount seam below.
    function bundledEntryFor(url, items) {
        var target = String(url || "").toLowerCase();
        if (!target) return null;
        var list = items || BUNDLED;
        for (var i = 0; i < list.length; i++) {
            if (String(list[i].url).toLowerCase() === target) return list[i];
        }
        return null;
    }

    // Re-mount a bundled image after an imported copy that shadowed its
    // logical url was deleted. Desktop only: the browser re-fetches media/.
    function remountBundled(url) {
        if (!isTauri()) return Promise.resolve(false);
        var staticItem = bundledEntryFor(url);
        if (!staticItem) return Promise.resolve(false);
        // A fresh start mounts the latest registered version, so remounting a
        // deleted import does the same; the static entry is the fallback when
        // no staged manifest is available.
        var item = staticItem;
        if (shippedManifest) {
            var resolved = versionedItems([staticItem], shippedManifest)[0];
            if (resolved && resolved.resource) item = resolved;
        }
        return loadOne(item).then(function (mounted) { return !!mounted; });
    }

    function init() {
        if (!isTauri()) return; // regular browser — nothing to do

        if (typeof DataLoader === "undefined") {
            console.warn("DataLoader not available; skipping bundled images");
            if (typeof window.__yapdpReportWarning === "function") {
                window.__yapdpReportWarning("DataLoader not available; skipping bundled images", "dataloader-missing");
            }
            return;
        }
        // Mount every bundled image in PARALLEL, not as a strict chain.
        // A sequential chain made the last entries (e.g. lander.ptap, the
        // ra*/rp* disks) unavailable for seconds while the big .zst images
        // decompressed one after another — a guest booting from one of them
        // read an empty image and appeared to "not start". Parallel mount
        // removes that ordering race entirely.
        //
        // The readiness promise is exposed IMMEDIATELY and covers the manifest
        // lookup too: consumers (baseBytes) wait for it instead of falling back
        // to a network fetch that does not exist in the desktop build, and a
        // gap here would let a disk read race the mount.
        var ready = fetchShipped().then(function (shipped) {
            var items = versionedItems(shippedItems(BUNDLED, shipped), shippedManifest);
            return Promise.all(items.map(loadOne));
        }).then(function (results) {
            var ok = (results || []).filter(Boolean).length;
            console.info("yaPDP desktop: mounted " + ok + " bundled image(s)");
            // The quick-boot wizard filters its list by what is mounted; if
            // the dialog is already open (opened during the mount window)
            // re-render it so it settles on the bundled set.
            if (typeof QuickBoot !== "undefined" &&
                typeof QuickBoot.refresh === "function") {
                QuickBoot.refresh();
            }
        });
        // Signal for lazy provider reads (browser-machine baseBytes).
        window.__yapdpBundledReady = ready;
    }

    // Pure pieces for the Node contract test (tests/desktop-manifests.test.js):
    // the filter is what decides whether the Minimal installer asks for images
    // it does not contain, and that decision must be pinned.
    if (typeof window !== "undefined") {
        window.__yapdpBundledPure = {
            BUNDLED: BUNDLED,
            shippedItems: shippedItems,
            bundledEntryFor: bundledEntryFor,
            latestVersionEntry: latestVersionEntry,
            versionedItems: versionedItems
        };
        // Storage delete seam: bring a shadowed shipped tape back on desktop.
        window.__yapdpRemountBundled = remountBundled;
        // Public surface for the rest of the page: the ONE way to read a
        // bundled resource (states, manifests) without knowing the deployment.
        window.BundledFs = BundledFs;
    }

    if (typeof document === "undefined") return; // Node: nothing to mount
    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", init);
    } else {
        init();
    }
})();
