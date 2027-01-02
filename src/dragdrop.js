/**
 * yaPDP — Disk/Tape Image Drag & Drop Import
 *
 * Lets the user drop (or pick) disk/tape/paper-tape images directly onto
 * the page. Images are mounted into DataLoader so
 * fetchBlock() serves them from memory instead of over HTTP — this works
 * identically in the browser AND the Tauri desktop WebView.
 *
 * Supported input:
 *   - Raw images:          *.dsk, *.tap, *.ptap
 *   - ZST-compressed:      *.dsk.zst, *.tap.zst, *.ptap.zst
 *
 * The image is mounted under its canonical device URL name
 * (e.g. "RP1.DSK.ZST" -> "rp1.dsk") so the guest OS can `boot rp1`.
 *
 * Persistence:
 *   Successfully mounted images are stored in IndexedDB and re-mounted
 *   automatically on the next launch, so they remain available offline
 *   without re-dropping.
 *
 * Must be loaded AFTER src/dataloader.js (defines DataLoader) and fzstd.js.
 */
"use strict";

(function () {
    // Images the user has imported or mounted (drag & drop, restored from
    // IndexedDB), keyed by canonical URL. Bundled desktop images are NOT
    // tracked here: the export rule uses this map to tell the operator's own
    // files from media the machine merely streams. The library counter follows
    // the LIST itself (see refreshMountedList), so it can never contradict
    // what the select shows.
    var userImages = {};

    // Persisted image catalog: url -> bytes, read once from IndexedDB at
    // startup and kept in step with every import and delete. The Image Library
    // is built from this catalog plus userImages and the mounted set, so an
    // image stays listed — and can be mounted again — after Unmount and after
    // a page reload, even while DataLoader does not hold it.
    var catalog = {};

    // Images the export rule currently offers. Kept so the visible Download
    // button (which follows the library selection) can be enabled from the
    // same rule the hidden compatibility list uses.
    var lastExportableUrls = [];

    // Per-url mount chain (see mountStoredImage): async identities can settle
    // out of order, so the mounts of one url are applied in arrival order.
    var mountQueue = {};

    // Resolves once the images persisted from a previous session are mounted.
    // Snapshot restore waits for it: judging a state before the user's own
    // images are back would compare it against the bundled image of the same
    // name, and refuse a state that is perfectly restorable. Held as a
    // resolver so a restore that starts early simply waits.
    var imagesReady = (typeof Promise === "function") ? (function () {
        var resolveReady = null;
        var promise = new Promise(function (resolve) { resolveReady = resolve; });
        return {
            promise: promise,
            resolve: function () { if (resolveReady) { resolveReady(); resolveReady = null; } }
        };
    })() : null;

    function plural(n) {
        return n === 1 ? "image" : "images";
    }

    // ------------------------------------------------------------------
    // IndexedDB persistence
    // ------------------------------------------------------------------
    var DB_NAME = "yapdp-images";
    var DB_STORE = "images";
    var dbPromise = null;

    function openDB() {
        if (dbPromise) return dbPromise;
        if (typeof indexedDB === "undefined") {
            dbPromise = Promise.resolve(null);
            return dbPromise;
        }
        dbPromise = new Promise(function (resolve) {
            var req = indexedDB.open(DB_NAME, 1);
            req.onupgradeneeded = function () {
                if (!req.result.objectStoreNames.contains(DB_STORE)) {
                    req.result.createObjectStore(DB_STORE);
                }
            };
            req.onsuccess = function () { resolve(req.result); };
            req.onerror = function () { resolve(null); };
        });
        return dbPromise;
    }

    function dbPut(key, buffer) {
        return openDB().then(function (db) {
            if (!db) return Promise.resolve();
            return new Promise(function (resolve) {
                var tx = db.transaction(DB_STORE, "readwrite");
                tx.objectStore(DB_STORE).put(buffer, key);
                tx.oncomplete = resolve;
                tx.onerror = resolve;
            });
        });
    }

    // Strict variant used by image creation: resolves only on commit and
    // REJECTS on tx.onerror / tx.onabort, so a quota failure is visible and
    // the caller leaves no half-created library entry (dbPut swallows errors).
    function dbPutStrict(key, buffer) {
        return openDB().then(function (db) {
            if (!db) return Promise.reject(new Error("Browser storage is unavailable"));
            return new Promise(function (resolve, reject) {
                var tx;
                try {
                    tx = db.transaction(DB_STORE, "readwrite");
                } catch (err) {
                    reject(err);
                    return;
                }
                tx.objectStore(DB_STORE).put(buffer, key);
                tx.oncomplete = function () { resolve(); };
                tx.onerror = function () {
                    reject(tx.error || new Error("Failed to store the image"));
                };
                tx.onabort = function () {
                    reject(tx.error || new Error("The image storage transaction was aborted"));
                };
            });
        });
    }

    function dbGetAll() {
        return openDB().then(function (db) {
            if (!db) return [];
            return new Promise(function (resolve) {
                var tx = db.transaction(DB_STORE, "readonly");
                var req = tx.objectStore(DB_STORE).getAllKeys();
                req.onsuccess = function () {
                    var keys = req.result || [];
                    var items = [];
                    var pending = keys.length;
                    if (!pending) { resolve(items); return; }
                    keys.forEach(function (key) {
                        var getReq = tx.objectStore(DB_STORE).get(key);
                        getReq.onsuccess = function () {
                            items.push({ key: key, bytes: new Uint8Array(getReq.result) });
                            if (--pending === 0) resolve(items);
                        };
                        getReq.onerror = function () {
                            if (--pending === 0) resolve(items);
                        };
                    });
                };
                req.onerror = function () { resolve([]); };
            });
        });
    }

    // Deleting an image is a deliberate, separate operator action (Unmount
    // only takes the medium out of the machine), so nothing calls this yet.
    function dbDelete(key) {
        return openDB().then(function (db) {
            if (!db) return Promise.resolve(false);
            return new Promise(function (resolve, reject) {
                var tx;
                try {
                    tx = db.transaction(DB_STORE, "readwrite");
                    tx.objectStore(DB_STORE).delete(key);
                } catch (err) {
                    reject(err);
                    return;
                }
                tx.oncomplete = function () { resolve(true); };
                tx.onerror = function () { reject(tx.error || new Error("Image storage delete failed")); };
                tx.onabort = function () { reject(tx.error || new Error("Image storage delete aborted")); };
            });
        });
    }

    // Erase every stored image in one transaction. Service mode (System Reset)
    // only: clearing the object store is safe on the connection this page
    // already holds, unlike indexedDB.deleteDatabase() which would wait for it.
    function dbClear() {
        return openDB().then(function (db) {
            if (!db) return Promise.resolve();
            return new Promise(function (resolve) {
                var tx = db.transaction(DB_STORE, "readwrite");
                tx.objectStore(DB_STORE).clear();
                tx.oncomplete = resolve;
                tx.onerror = resolve;
            });
        });
    }

    // Unmount everything the operator mounted from storage and drop the stored
    // copies. Bundled/network media is not in IndexedDB and is streamed again
    // on the next boot, so it is deliberately left alone.
    function clearAllImages() {
        var urls = Object.keys(userImages);
        // Paper tapes live in the reader list (#ptr) as well: remember which
        // of the removed images were tapes so the reader side can be reset.
        var removedTapes = urls.filter(function (u) { return isPtap(u); });
        return dbClear().then(function () {
            urls.forEach(function (url) { DataLoader.unmount(url); });
            if (typeof window !== "undefined" &&
                typeof window.__yapdpSyncDriveMotors === "function") {
                window.__yapdpSyncDriveMotors();
            }
            // Cleared IN PLACE: window.yapdpExportList.userImages hands this
            // very object to the tests, so reassigning it would split the map
            // the page reads from the one that was handed out.
            urls.forEach(function (url) { delete userImages[url]; });
            // The library is built from the catalog as well: forget the stored
            // bytes too, or a cleared image would stay listed after a reset.
            urls.forEach(function (url) { delete catalog[url]; });
            var select = document.getElementById("ptr");
            if (select && removedTapes.indexOf(tapeUrlForValue(select.value)) !== -1) {
                select.value = "";
            }
            // Reader seam: eject a tape the reader holds and drop its drive
            // record, the same cleanup a single tape deletion performs.
            if (typeof window !== "undefined" &&
                typeof window.__yapdpTapeRemoved === "function") {
                removedTapes.forEach(function (u) { window.__yapdpTapeRemoved(u); });
            }
            refreshPtrList();
            refreshTapeButtons();
            refreshMountedList();
            refreshExportList();
            return urls.length;
        });
    }

    // ------------------------------------------------------------------
    // Helpers
    // ------------------------------------------------------------------
    function canonicalName(fileName) {
        var name = String(fileName || "").toLowerCase();
        if (name.endsWith(".zst")) name = name.slice(0, -4); // rp1.dsk.zst -> rp1.dsk
        return name;
    }

    function decompressZst(bytes) {
        if (typeof fzstd === "undefined" || typeof fzstd.decompress !== "function") {
            return null;
        }
        try {
            return fzstd.decompress(bytes);
        } catch (err) {
            return null;
        }
    }

    // Image url → [drives] currently bound to it (from MountMap), used to
    // show the binding in the "Mounted images" list.
    function bindingsByUrl() {
        var out = {};
        if (typeof MountMap === "undefined" || typeof MountMap.list !== "function") return out;
        var map = MountMap.list();
        Object.keys(map).forEach(function (drive) {
            var url = map[drive];
            if (!out[url]) out[url] = [];
            out[url].push(drive);
        });
        return out;
    }

    // Every Storage list shows at most NAME_LIMIT characters of an image name.
    // The length of a name is data (a dropped file can be 255 characters long)
    // and must never drive layout: a native <select> is as wide as its longest
    // option, which used to widen the whole STORAGE page.
    var NAME_LIMIT = 32;

    // Middle ellipsis: the head of the name stays readable, the tail is kept
    // because it carries the extension (.dsk / .tap.zst) that tells the
    // operator what the image is. Only the middle is what gets elided.
    function shortImageName(url, max) {
        var limit = (typeof max === "number" && max > 8) ? max : NAME_LIMIT;
        var s = String(url == null ? "" : url);
        if (s.length <= limit) return s;
        var tail = 12;
        if (limit > tail + 2) {
            return s.slice(0, limit - tail - 1) + "\u2026" + s.slice(s.length - tail);
        }
        return s.slice(0, limit - 1) + "\u2026";
    }

    // The drive model a shipped medium reports and the slot prefix of the
    // controller that reads it. PTR11 has no disk slot here: a paper tape is
    // not a cartridge, so it never takes part in automatic assignment.
    var FORMAT_DRIVE_PREFIX = {
        "RK05": "rk",
        "RL01/RL02": "rl",
        "RP04/RP06": "rp",
        "RA81": "ra",
        "TM11": "tm"
    };

    // The order the "Shipped" menu reads in: guest-OS families, then "Other"
    // for media whose metadata names no category of this list.
    var MEDIA_CATEGORY_ORDER = ["UNIX", "RT-11", "RSX", "RSTS", "XXDP", "Paper tapes"];

    // The bare file name of an image: no directory part and none of the
    // suffixes a Storage list does not need ("/tmp/foo.dsk" -> "foo",
    // "rk1.dsk.zst" -> "rk1").
    function imageBaseName(url) {
        var s = String(url == null ? "" : url);
        s = s.split(/[\\/]/).pop() || "";
        return s.replace(/(\.(zst|dsk|tap|ptap))+$/i, "");
    }

    // Display metadata of a medium THIS build ships (media/manifest.json,
    // "media-metadata"). An operator's own file that merely reuses a shipped
    // name is not that medium, so it gets none.
    function imageMetadata(url) {
        var key = canonicalName(url);
        if (!key || !shippedMetadata[key]) return null;
        if (shippedImages.indexOf(key) === -1) return null;
        if (userImages[key] || userImages[url]) return null;
        return shippedMetadata[key];
    }

    // Whether the Assignments row may boot the selected medium. A medium
    // described by the shipped metadata is bootable only when it declares
    // "bootable": true — a missing or false attribute blocks BOOT. A shipped
    // medium with no metadata has no bootable claim either, while an operator's
    // own import keeps the historical "boot it and see" behaviour.
    function isBootableImage(url) {
        var meta = imageMetadata(url);
        if (meta) return meta.bootable === true;
        var key = canonicalName(url);
        if (!key) return true;
        if (shippedImages.indexOf(key) !== -1 &&
            !userImages[key] && !userImages[url]) return false;
        return true;
    }

    // What the Storage lists call an image. A shipped medium with metadata
    // reads as what it IS — "Unix V5 · RK05" tells the operator which guest
    // system the cartridge carries, which the file name does not. Everything
    // else (an import, shipped media without metadata) reads as its bare file
    // name.
    function mediaDisplayName(url, meta) {
        if (meta) {
            var desc = meta.description ? String(meta.description) : "";
            var format = meta.format ? String(meta.format) : "";
            if (desc && format) return desc + " \u00b7 " + format;
            if (desc) return desc;
            if (format) return format;
        }
        return imageBaseName(url);
    }

    function imageDisplayName(url) {
        return mediaDisplayName(url, imageMetadata(url));
    }

    // "rp1.dsk  →  RP1" when the image is bound to a drive, url alone otherwise.
    // An image whose saved changes came from a SHARED STATE says so: those
    // blocks are somebody else's work, not this operator's, and the Reset
    // control clears them like any other.
    //
    // `maxName` shortens ONLY the name (shortImageName); the drive / origin
    // markers stay whole, because they are what the line means. The lists pass
    // it and keep the untruncated label in the option's title.
    function imageLabel(url, bindings, maxName) {
        var base = imageDisplayName(url);
        if (maxName) base = shortImageName(base, maxName);
        var drives = bindings[url];
        if (drives && drives.length) {
            // `base`, not `url`: the binding must not bring the long name back.
            base = base + "  \u2192  " + drives.map(function (d) {
                return d.toUpperCase();
            }).join(", ");
        }
        if (typeof DiskStore !== "undefined" &&
            typeof DiskStore.originOf === "function" &&
            DiskStore.originOf(url) === "state") {
            base += "  (from a shared state)";
        }
        return base;
    }

    // The drives the page actually offers (the static optgroup set in
    // pdp11.html, cloned into rows 2/3). Used to tell a device-named image
    // (rk0.dsk) from one whose name is not a drive at all (myrt.dsk).
    function knownAssignDrives() {
        var known = {};
        for (var n = 1; n <= ASSIGN_SLOTS; n++) {
            var select = document.getElementById("assign-device-" + n);
            if (!select || !select.options) continue;
            for (var i = 0; i < select.options.length; i++) {
                var v = String(select.options[i].value || "");
                if (v) known[v.toLowerCase()] = true;
            }
        }
        return known;
    }

    // The drive an image is named after: controllers resolve the url by the
    // historical "<prefix><unit>.<ext>" template even with an empty MountMap,
    // so rk0.dsk IS the RK0 medium whether or not a binding exists. Returns ""
    // when the name is not a drive of this build (myrt.dsk), which is exactly
    // the case where any drive may take the image.
    function conventionDrive(url, known) {
        var m = /^([a-z]+)([0-9]+)\.(?:dsk|tap)$/i.exec(String(url || ""));
        if (!m) return "";
        var key = (m[1] + m[2]).toLowerCase();
        return known[key] ? key : "";
    }

    // Browsers do not reliably show an <option title> while the list is closed,
    // so the full label of the CURRENT entry is mirrored onto the <select>
    // itself: hovering the closed control explains a shortened name without
    // opening the list. Option titles are kept as well — an open list shows
    // them as tooltips.
    function syncSelectTitle(select) {
        if (!select) return;
        var full = "";
        var opts = select.options || [];
        for (var i = 0; i < opts.length; i++) {
            if (opts[i].value === select.value) {
                full = opts[i].title || opts[i].textContent || "";
                break;
            }
        }
        select.title = select.disabled ? "" : full;
    }

    // ------------------------------------------------------------------
    // File processing
    // ------------------------------------------------------------------
    function processFiles(files) {
        var list = Array.prototype.slice.call(files || []);
        if (!list.length) return;

        var done = 0;
        // A disk/tape image lands in the Images library; a paper tape lands
        // in the Paper Tapes reader list. They are tracked separately so the
        // page can reveal the tab the imported file actually appeared on.
        var imported = false;      // a .dsk/.tap image landed in the library
        var importedTape = false;  // a .ptap landed in the reader list

        function finish() {
            if (done !== list.length) return;
            refreshMountedList();
            // Reveal the imported file on the tab it landed on: a dropped
            // disk/tape image is in the Images library, a dropped paper tape
            // is in the Paper Tapes reader list.
            if (imported) showImagesTab();
            else if (importedTape) showTapesTab();
        }

        list.forEach(function (file) {
            // A dropped .state file is a MACHINE STATE, not a disk image: it is
            // applied to the running machine instead of mounted as a drive.
            // This is the offline path (`file://` pages cannot fetch anything,
            // so drag & drop is the only way a state arrives there).
            // Both binary (.state.zst) and text envelope (.state.txt) are accepted.
            if (/\.state(\.(zst|txt))?$/i.test(file.name)) {
                file.arrayBuffer().then(function (buffer) {
                    var came = (typeof SnapshotStore !== "undefined" &&
                        typeof SnapshotStore.applyStateBytes === "function");
                    if (!came) {
                        if (++done === list.length) finish();
                        return;
                    }
                    // Auto-detect text envelope and decode to binary.
                    var raw = new Uint8Array(buffer);
                    var text = null;
                    try {
                        text = new TextDecoder("utf-8").decode(raw);
                    } catch (e) { /* not valid UTF-8, treat as binary */ }
                    var env = typeof StateEnvelope !== "undefined" ? StateEnvelope : window.__yapdpStateEnvelope;
                    if (text && env && env.isEnvelope(text)) {
                        var decoded = env.decode(text);
                        if (decoded) raw = decoded;
                    }
                    var result = SnapshotStore.applyStateBytes(raw, file.name);
                    if (result && typeof result.then === "function") {
                        result.then(function (r) {
                            if (!r || !r.ok) {
                                console.warn("dropped state not applied:",
                                    r && r.reason);
                                if (typeof window.__yapdpReportWarning === "function") {
                                    window.__yapdpReportWarning("Dropped state was not applied", "state-apply-failed");
                                }
                            }
                            if (++done === list.length) finish();
                        });
                    } else if (++done === list.length) {
                        finish();
                    }
                }).catch(function () {
                    if (++done === list.length) finish();
                });
                return;
            }
            file.arrayBuffer().then(function (buffer) {
                var bytes = new Uint8Array(buffer);
                var url = canonicalName(file.name);
                var isZst = /\.zst$/i.test(file.name);
                var payload = bytes;

                if (isZst) {
                    var raw = decompressZst(bytes);
                    if (raw === null) {
                        if (++done === list.length) finish();
                        return;
                    }
                    payload = raw;
                }
                // Decide whether this is a library-only import or a replacement
                // of bytes already served to a reader. Do not mutate the live
                // medium until stale guest-write overlays have been retired.
                function importImage() {
                    // Evaluate residency only after acquiring the lifecycle lock:
                    // a restore ahead of this import may have mounted the URL
                    // while the import was queued.
                    var shouldMount = isPtap(url) ||
                        (typeof DataLoader !== "undefined" && DataLoader.has(url));
                    var releaseReplacement = null;

                    // An existing DiskService provider may own dirty blocks even
                    // when DataLoader has been unmounted. Pause the guest, drain
                    // cache-miss callbacks and flush that provider before clearing
                    // its overlay. The lease remains held through the new bytes
                    // and provider record becoming visible.
                    var prepare = (typeof window.__yapdpPrepareDiskImageReplacement === "function")
                        ? window.__yapdpPrepareDiskImageReplacement(url)
                        : Promise.resolve(null);

                    return Promise.resolve(prepare).then(function (release) {
                        releaseReplacement = (typeof release === "function") ? release : null;
                        // Clearing the old overlay is a prerequisite, not best-effort:
                        // otherwise blocks written to the previous image could be
                        // replayed over the newly imported bytes.
                        return (typeof DiskStore !== "undefined" && DiskStore.clear)
                            ? DiskStore.clear(url) : undefined;
                    }).then(function () {
                        return dbPut(url, payload.slice().buffer);
                    }).then(function () {
                        if (shouldMount || releaseReplacement) {
                            // This is an intentional content replacement, not
                            // ordinary ensure/remount. Replace the DiskService
                            // record only after the old provider has flushed and
                            // its persistent overlay has been retired.
                            if (typeof window.__yapdpReplaceMountProvider === "function") {
                                window.__yapdpReplaceMountProvider(url);
                            } else {
                                registerMountProvider(url);
                            }
                        }
                        if (shouldMount) return mountStoredImage(url, payload);
                    }).then(function () {
                        catalog[url] = payload;
                        userImages[url] = true;
                    }).then(function (result) {
                        if (releaseReplacement) releaseReplacement();
                        return result;
                    }, function (error) {
                        if (releaseReplacement) releaseReplacement();
                        throw error;
                    });
                }
                var lifecycleLock = (typeof window !== "undefined")
                    ? window.__yapdpMediaLifecycleLock : null;
                var importOperation;
                if (!lifecycleLock ||
                    typeof lifecycleLock.runExclusive !== "function") {
                    importOperation = Promise.reject(new Error(
                        "Media import requires the shared media lifecycle lock"
                    ));
                } else {
                    importOperation = lifecycleLock.runExclusive(function () {
                        if (deletingImages[url]) {
                            throw new Error("Image deletion is already in progress for " + url);
                        }
                        return importImage();
                    });
                }
                importOperation.then(function () {
                    if (isPtap(url)) importedTape = true;
                    else imported = true;
                    if (++done === list.length) finish();
                }).catch(function (error) {
                    console.warn("image import failed:", url, error);
                    if (typeof window.reportImageLoadError === "function") {
                        window.reportImageLoadError(url, error);
                    }
                    if (++done === list.length) finish();
                });
            }).catch(function () {
                if (++done === list.length) finish();
            });
        });
    }

    // ------------------------------------------------------------------
    // Create empty image (STORAGE | IMAGES)
    // ------------------------------------------------------------------
    // Promise settled once the shipped-media inventory is known (loaded or
    // absent). Creating an image must wait for it: occupiedImageNames() is the
    // guard that keeps a local copy from shadowing a published resource, and
    // an empty inventory would let a shipped name slip through.
    var shippedReady = null;

    function loadShippedMedia() {
        if (shippedReady) return shippedReady;
        shippedReady = new Promise(function (resolve) {
            var settled = false;
            function finish() {
                if (settled) return;
                settled = true;
                resolve();
            }
            function apply(list, metadata) {
                if (Array.isArray(list)) {
                    shippedImages = list.filter(function (u) { return !isPtap(u); }).sort();
                    // The display metadata travels with the inventory: the label and
                    // the automatic drive of a shipped medium come from here.
                    shippedMetadata = (metadata && typeof metadata === "object")
                        ? metadata : {};
                    refreshMountedList();
                }
                finish();
            }
            if (typeof window === "undefined") { finish(); return; }
            if (Array.isArray(window.__yapdpShippedMedia)) {
                apply(window.__yapdpShippedMedia, window.__yapdpShippedMetadata);
                return;
            }
            if (window.QuickBoot && typeof window.QuickBoot.manifest === "function") {
                // manifest() resolves to the image-url list, mediaManifest() to
                // the document that also carries the per-image metadata. Fall
                // back to the list alone (labels then read as bare file names).
                var doc = (typeof window.QuickBoot.mediaManifest === "function")
                    ? window.QuickBoot.mediaManifest()
                    : Promise.resolve(window.QuickBoot.manifest());
                Promise.resolve(doc).then(function (m) {
                    if (Array.isArray(m)) apply(m, null);
                    else apply(m && m.media, m && m["media-metadata"]);
                }).catch(function () { /* no manifest: no Shipped group */ })
                    .then(finish, finish);
                return;
            }
            finish();
        });
        return shippedReady;
    }

    // Names a new image must not take: everything already in the library
    // (imports, dirty images, mounted media), the shipped inventory and the
    // shipped metadata. A local copy must not shadow a published resource.
    function occupiedImageNames() {
        var set = {};
        libraryUrls().forEach(function (u) { set[u] = true; });
        shippedImages.forEach(function (u) { set[u] = true; });
        Object.keys(shippedMetadata).forEach(function (u) { set[u] = true; });
        return set;
    }

    // Browser quota guard: refuse BEFORE allocating the (up to 456 MB) array.
    // Hosts without navigator.storage.estimate proceed; the strict put is the
    // final guard when the estimate is wrong.
    function estimateFits(size) {
        if (typeof navigator === "undefined" || !navigator.storage ||
            typeof navigator.storage.estimate !== "function") {
            return Promise.resolve(true);
        }
        try {
            return Promise.resolve(navigator.storage.estimate()).then(function (est) {
                if (!est || typeof est.quota !== "number" || typeof est.usage !== "number") {
                    return true;
                }
                return (est.quota - est.usage) >= size;
            }, function () { return true; });
        } catch (err) {
            return Promise.resolve(true);
        }
    }

    /**
     * createEmptyImage({ typeId, name }) ->
     * Promise<{ ok, url, size } | { ok:false, reason }>.
     *
     * Mirrors the import path's final state: the bytes are persisted in
     * IndexedDB and listed in the Image Library, but NOT mounted and NOT bound
     * to a drive (MountMap is untouched). Mounting stays a Drive Assignments
     * action.
     */
    function createEmptyImage(options) {
        var opts = options || {};
        var F = (typeof ImageFactory !== "undefined") ? ImageFactory : null;
        if (!F) {
            return Promise.resolve({ ok: false, reason: "Image creation is unavailable." });
        }
        // Wait for the shipped inventory before validating the name, so the
        // taken set always includes the published resources.
        return Promise.resolve(loadShippedMedia()).then(function () {
            return openDB().then(function (db) {
                if (!db) {
                    return {
                        ok: false,
                        reason: "Browser storage is unavailable; the image cannot be kept."
                    };
                }
                var made = F.plan({
                    typeId: opts.typeId,
                    name: opts.name,
                    taken: occupiedImageNames()
                });
                if (!made.ok) return made;
                return estimateFits(made.size).then(function (fits) {
                    if (!fits) {
                        return {
                            ok: false,
                            reason: "Not enough browser storage for " + made.url +
                                " (" + made.size + " bytes)."
                        };
                    }
                    var bytes;
                    try {
                        bytes = F.buildBytes(opts.typeId);
                    } catch (err) {
                        return {
                            ok: false,
                            reason: "Could not allocate the image: " +
                                (err && err.message ? err.message : "out of memory") + "."
                        };
                    }
                    if (!bytes) {
                        return { ok: false, reason: "Unknown image type: " + String(opts.typeId || "") + "." };
                    }
                    var payload = (bytes.byteOffset === 0 &&
                        bytes.byteLength === bytes.buffer.byteLength)
                        ? bytes.buffer : bytes.slice().buffer;
                    var lifecycleLock = (typeof window !== "undefined")
                        ? window.__yapdpMediaLifecycleLock : null;
                    if (!lifecycleLock || typeof lifecycleLock.runExclusive !== "function") {
                        return {
                            ok: false,
                            reason: "Image creation requires the shared media lifecycle lock."
                        };
                    }
                    // Blank images can reuse a URL/fingerprint. Retire any
                    // previous guest-write overlay before committing or
                    // publishing the new base bytes; never fire-and-forget it.
                    return lifecycleLock.runExclusive(function () {
                        var clearPromise = (typeof DiskStore !== "undefined" &&
                            typeof DiskStore.clear === "function")
                            ? DiskStore.clear(made.url) : Promise.resolve();
                        return Promise.resolve(clearPromise).then(function () {
                            return dbPutStrict(made.url, payload).then(function () {
                                catalog[made.url] = bytes;
                                userImages[made.url] = true;
                                refreshMountedList();
                                var libSelect = document.getElementById("mounted-select");
                                if (libSelect) {
                                    libSelect.value = made.url;
                                    refreshMountedList();
                                }
                                return { ok: true, url: made.url, size: made.size };
                            }, function (err) {
                                return {
                                    ok: false,
                                    reason: "Could not store the image: " +
                                        (err && err.message ? err.message : "storage error") + "."
                                };
                            });
                        }, function (err) {
                            return {
                                ok: false,
                                reason: "Could not prepare the image: " +
                                    (err && err.message ? err.message : "overlay cleanup failed") + "."
                            };
                        });
                    });
                });
            });
        });
    }

    // Human geometry line of the create form, e.g.
    // "RP06 — 815 cylinders x 19 surfaces x 22 sectors x 512 B = 166.4 MB".
    function createGeometryText(typeId) {
        var DG = (typeof DriveGeometry !== "undefined") ? DriveGeometry : null;
        var model = (DG && typeof DG.modelOf === "function") ? DG.modelOf(typeId) : null;
        if (!model) return "";
        return model.label + " \u2014 " + model.geometry + " = " +
            (model.bytes / (1024 * 1024)).toFixed(1) + " MB";
    }

    // ------------------------------------------------------------------
    // Mounted-image management (unmount UI)
    // ------------------------------------------------------------------
    // Paper-tape images share DataLoader with disk images, but belong in the
    // Paper Tapes selector, not in Storage's mounted-disk list.
    function diskImageUrls(urls) {
        return urls.filter(function (url) { return !isPtap(url); });
    }

    // ------------------------------------------------------------------
    // Image Library
    // ------------------------------------------------------------------
    // The library is the union of
    //   - the persisted image catalog (imports kept in IndexedDB, read at
    //     startup and kept in step with every import and delete),
    //   - the ownership map (userImages), and
    //   - whatever DataLoader currently holds (bundled, network or restored
    //     media the machine is actually running from).
    // It deliberately does NOT depend on DataLoader: an unmounted image stays
    // listed, selectable and therefore mountable again.
    function libraryUrls() {
        var have = {};
        var out = [];
        function add(url) {
            if (!url || have[url]) return;
            if (isPtap(url)) return; // paper tapes live in the Paper Tapes tab
            have[url] = true;
            out.push(url);
        }
        Object.keys(catalog).forEach(add);
        Object.keys(userImages).forEach(add);
        if (typeof DataLoader !== "undefined") DataLoader.list().forEach(add);
        // Images with saved (or pending) guest writes stay selectable even when
        // the machine auto-loaded them and they were never imported by hand:
        // Reset image / Download act on the library selection, so a written
        // rp2.dsk that is not in DataLoader right now must still be offered.
        if (typeof DiskStore !== "undefined" && typeof DiskStore.listDirty === "function") {
            (DiskStore.listDirty() || []).forEach(add);
        }
        return out.sort();
    }

    function selectedLibraryUrl() {
        var select = document.getElementById("mounted-select");
        return select ? (select.value || "") : "";
    }

    // The lazy disk provider the core stack registers per url (see init()).
    function registerMountProvider(url) {
        if (typeof window !== "undefined" &&
            typeof window.__yapdpMountProvider === "function") {
            try { window.__yapdpMountProvider(url); } catch (err) { /* ignore */ }
        }
    }

    // Mount stored bytes WITH their canonical identity computed by the
    // PLATFORM hasher. DataLoader.mount() without a fingerprint falls back to
    // the pure-JS SHA-256, which blocks the main thread for seconds on a real
    // disk image (measured 567 ms per 40 MB here, ~4.2 s per 166 MiB RP04) —
    // on every launch, for every image persisted in the Storage library. That
    // stall starved the CPU loop, so the boot ROM's "@" appeared 10-15 s
    // late. Same identity contract as browser-machine's mountWithIdentity():
    // SHA-256 over the decompressed payload, so overlays and snapshot checks
    // see one identity whichever path mounted the bytes.
    function mountStoredImage(url, bytes) {
        var F = (typeof ImageFingerprint !== "undefined") ? ImageFingerprint : null;
        if (!F || typeof F.asyncOfBytes !== "function") {
            DataLoader.mount(url, bytes);
            return Promise.resolve();
        }
        // ONE mount per url at a time, in ARRIVAL order. Two imports of the same
        // file settle their digests independently, so without this queue the
        // older payload could land after the newer one and win — a race the
        // synchronous mount this replaced could not lose. Serialising by url
        // keeps the last import the final state, however the hashes settle.
        var prev = mountQueue[url] || Promise.resolve();
        var next = prev.then(function () {
            return Promise.resolve(F.asyncOfBytes(bytes)).then(function (fp) {
                DataLoader.mount(url, bytes, "local", fp);
            }, function () {
                // A host that cannot hash still gets the image mounted; identity
                // stays unknown and every comparison remains permissive.
                DataLoader.mount(url, bytes);
            });
        });
        mountQueue[url] = next.catch(function () { /* keep the chain alive */ });
        return next;
    }

    // Make sure DataLoader holds the bytes of `url`. A fresh import lives in
    // the in-memory catalog; a persisted one may still need a read from
    // IndexedDB (the startup read can be in flight, or the import happened in
    // another tab). Reuses the startup re-mount path — no parallel storage
    // abstraction.
    function ensureMounted(url) {
        if (!url || typeof DataLoader === "undefined") return Promise.resolve(false);
        if (DataLoader.has(url)) return Promise.resolve(true);
        if (catalog[url]) {
            registerMountProvider(url);
            return mountStoredImage(url, catalog[url]).then(function () {
                return DataLoader.has(url);
            });
        }
        return dbGetAll().then(function (items) {
            var match = null;
            items.forEach(function (item) {
                catalog[item.key] = item.bytes;
                if (item.key === url) match = item.bytes;
            });
            if (!match) return DataLoader.has(url);
            registerMountProvider(url);
            return mountStoredImage(url, match).then(function () {
                return DataLoader.has(url);
            });
        }).catch(function () {
            return DataLoader.has(url);
        });
    }

    function refreshMountedList() {
        var select = document.getElementById("mounted-select");
        if (!select) return;
        var prev = select.value; // keep the operator's selection across rebuilds

        var urls = libraryUrls();
        var bindings = bindingsByUrl();
        // Which of these images "Download" can actually save. The same rule as
        // the export list itself (exportableUrls), computed HERE so the two
        // controls on one page can never tell different stories about one image.
        // The operator's own images are candidates even when the library holds
        // them without a live mount (import no longer mounts eagerly).
        var mounted = (typeof DataLoader !== "undefined")
            ? diskImageUrls(DataLoader.list()) : [];
        var changed = (typeof DiskStore !== "undefined" &&
                       typeof DiskStore.listDirty === "function")
            ? diskImageUrls(DiskStore.listDirty()) : [];
        var candidates = mounted.concat(diskImageUrls(Object.keys(userImages)));
        var exportable = exportableUrls(candidates, changed, userImages);
        select.innerHTML = "";
        if (!urls.length) {
            var emptyOpt = document.createElement("option");
            emptyOpt.value = "";
            emptyOpt.textContent = "--mounted images--";
            select.appendChild(emptyOpt);
        } else {
            urls.forEach(function (url) {
                var opt = document.createElement("option");
                opt.value = url;
                // The entry carries only stable facts: the image name and its
                // explicit drive binding. "nothing to export" was an assertion
                // about Download availability that depended on provenance, so it
                // read inconsistently (a freshly reset bundled image got it, an
                // imported one did not). The Download button says it instead.
                opt.textContent = imageLabel(url, bindings, NAME_LIMIT);
                // The shortened name is a display choice, never a data loss:
                // the whole label is one hover away, and on the line below.
                opt.title = imageLabel(url, bindings);
                select.appendChild(opt);
            });
        }
        select.disabled = urls.length === 0;
        if (prev && urls.indexOf(prev) !== -1) select.value = prev;
        syncSelectTitle(select);
        refreshDeleteButton();
        refreshImageInfo();
        refreshAssignRows();

        // The counter belongs to the list beside it, so it counts what the list
        // offers: every library image — imported, bundled, or fetched for a
        // restored state — not only the operator's own files. Counting
        // userImages read "0 images" next to the two disks a teleport was
        // running from.
        var count = document.getElementById("mounted-count");
        if (count) {
            var n = urls.length;
            count.textContent = n + " " + plural(n);
        }

        // Keep the "Paper tape reader file" list in sync so a .ptap image
        // imported via drag & drop (or restored from IndexedDB) can be chosen
        // as the tape read by the PTR11 reader.
        refreshPtrList();
        // Keep the export rule/controls in sync (see refreshExportList).
        refreshExportList();
    }

    // Size of an image in bytes: the mounted copy when there is one, else the
    // stored catalog copy, else null. DriveGeometry and the info line both
    // need this even when the image is not currently mounted.
    function imageSize(url) {
        if (!url) return null;
        if (typeof DataLoader !== "undefined") {
            var bytes = DataLoader.get(url);
            if (bytes && typeof bytes.length === "number") return bytes.length;
        }
        var stored = catalog[url];
        return (stored && typeof stored.length === "number") ? stored.length : null;
    }

    function formatImageSize(bytes) {
        if (typeof bytes !== "number" || !isFinite(bytes)) return "";
        var mb = bytes / (1024 * 1024);
        if (mb >= 0.1) return mb.toFixed(1) + " MB";
        return bytes + " B";
    }

    // Filename, size and the changed-block count of the library selection.
    function refreshImageInfo() {
        var el = document.getElementById("image-info");
        if (!el) return;
        var url = selectedLibraryUrl();
        if (!url) {
            el.textContent = "";
            el.hidden = true;
            return;
        }
        // The full name (and any drive binding) heads the line: the select only
        // shows a shortened name, so this is the one place the whole label lives.
        // For a short name it is the same string as the raw url.
        var parts = [imageLabel(url, bindingsByUrl())];
        var size = formatImageSize(imageSize(url));
        if (size) parts.push(size);
        // Provenance stays visible: only an imported image lives in this
        // browser's storage; bundled/network media is streamed again.
        parts.push(canDeleteImage(url) ? "imported" : "bundled or network");
        var n = 0;
        try {
            if (typeof DiskStore !== "undefined" &&
                typeof DiskStore.changedBlockCount === "function") {
                n = DiskStore.changedBlockCount(url) || 0;
            }
        } catch (err) { n = 0; }
        parts.push(n === 1 ? "1 changed block" : n + " changed blocks");
        el.textContent = parts.join("  \u00b7  ");
        el.hidden = false;
    }

    // ------------------------------------------------------------------
    // Drive Assignments — three UI slots, one compact row each
    // ------------------------------------------------------------------
    var ASSIGN_SLOTS = 3;
    // Images THIS build ships (media/manifest.json), loaded once so a pristine
    // bundled disk like rk1.dsk can be assigned from a row before it was ever
    // booted. Kept OUT of libraryUrls(): the Image Library still lists only what
    // the operator has (imported / loaded / written); these appear only in the
    // row's own "Shipped" optgroup and are streamed on the first read.
    var shippedImages = [];
    // Display metadata of those media, from the same manifest
    // ("media-metadata"): format (drive model), category (guest-OS family) and
    // an optional human description. Keys are the logical image names without
    // the .zst container suffix — the same names as shippedImages. It drives
    // both the menu label and the automatic drive of a chosen medium.
    var shippedMetadata = {};

    function assignRow(n) {
        return {
            slot: n,
            image: document.getElementById("assign-image-" + n),
            device: document.getElementById("assign-device-" + n),
            toggle: document.getElementById("assign-toggle-" + n),
            boot: document.getElementById("assign-boot-" + n),
            // The first row keeps the historical IDs (the old "Assign anyway"
            // path and the tests); the other rows carry a slot suffix.
            anyway: document.getElementById(n === 1 ? "assign-anyway-btn" : "assign-anyway-btn-" + n),
            warning: document.getElementById(n === 1 ? "assign-warning" : "assign-warning-" + n)
        };
    }

    // Shipped media grouped for the menu: one group per guest-OS family, in
    // MEDIA_CATEGORY_ORDER, and "Other" last for media whose metadata names no
    // (or an unknown) category. Returns [{ label, urls }], empty groups
    // dropped; the input order is kept inside a group.
    function groupShippedByCategory(list, metadata) {
        var meta = metadata || {};
        var buckets = {};
        MEDIA_CATEGORY_ORDER.forEach(function (name) { buckets[name] = []; });
        var other = [];
        (list || []).forEach(function (url) {
            var record = meta[canonicalName(url)] || {};
            var category = record.category ? String(record.category) : "";
            if (category && buckets[category]) buckets[category].push(url);
            else other.push(url);
        });
        var out = [];
        MEDIA_CATEGORY_ORDER.forEach(function (name) {
            if (buckets[name].length) out.push({ label: name, urls: buckets[name] });
        });
        if (other.length) out.push({ label: "Other", urls: other });
        return out;
    }

    function fillAssignRowImages(row, urls, bindings) {
        if (!row.image) return;
        var prev = row.image.value || "";
        row.image.innerHTML = "";
        var empty = document.createElement("option");
        empty.value = "";
        empty.textContent = "\u2014 image \u2014";
        row.image.appendChild(empty);

        // An <optgroup> in the real DOM holds its options; a minimal DOM stub may
        // not implement optgroup.appendChild, so fall back to a flat list then.
        function makeGroup(label) {
            var g = document.createElement("optgroup");
            g.label = label;
            return (typeof g.appendChild === "function") ? g : null;
        }
        function emit(url, group) {
            var opt = document.createElement("option");
            opt.value = url;
            opt.textContent = imageLabel(url, bindings, NAME_LIMIT);
            opt.title = imageLabel(url, bindings);
            if (group) group.appendChild(opt); else row.image.appendChild(opt);
        }

        // What the operator already has (imported, loaded, written or locally
        // changed) — the label covers both imported and dirty images.
        if (urls.length) {
            var libGroup = makeGroup("Imported/Changed");
            urls.forEach(function (url) { emit(url, libGroup); });
            if (libGroup) row.image.appendChild(libGroup);
        }
        // Pristine media this build ships (bundled rk1.dsk etc.), so a disk can
        // be assigned before it was ever booted; the provider streams it on the
        // first read. Images already listed above are not duplicated here.
        var present = {};
        urls.forEach(function (u) { present[u] = true; });
        var shipped = shippedImages.filter(function (u) {
            return !present[u] && !isPtap(u);
        });
        if (shipped.length) {
            // Grouped by guest-OS family (UNIX, RT-11, RSX, RSTS, XXDP,
            // Paper tapes, then Other) instead of one flat "Shipped" group.
            groupShippedByCategory(shipped, shippedMetadata).forEach(function (group) {
                var optgroup = makeGroup(group.label);
                group.urls.forEach(function (url) { emit(url, optgroup); });
                if (optgroup) row.image.appendChild(optgroup);
            });
        }
        var all = urls.concat(shipped);
        row.image.value = (prev && all.indexOf(prev) !== -1) ? prev : "";
        syncSelectTitle(row.image);
    }

    // Rebuild the image lists of the three rows and show the machine's current
    // bindings in the slots that are still empty. Called from
    // refreshMountedList, so the rows always follow the same library.
    function refreshAssignRows() {
        var urls = libraryUrls();
        var present = {};
        urls.forEach(function (u) { present[u] = true; });
        // A drive may be bound to a pristine shipped image (absent from the
        // library because it was never loaded or written): auto-fill must see it.
        var assignable = urls.concat(shippedImages.filter(function (u) {
            return !present[u] && !isPtap(u);
        }));
        var bindings = bindingsByUrl();
        var map = (typeof MountMap !== "undefined" && typeof MountMap.list === "function")
            ? MountMap.list() : {};
        var rows = [];
        for (var n = 1; n <= ASSIGN_SLOTS; n++) rows.push(assignRow(n));

        rows.forEach(function (row) { fillAssignRowImages(row, urls, bindings); });

        var shownImages = {};
        var shownDrives = {};
        rows.forEach(function (row) {
            if (row.image && row.image.value) shownImages[row.image.value] = true;
            if (row.device && row.device.value) shownDrives[row.device.value] = true;
        });
        var pending = Object.keys(map).sort().filter(function (drive) {
            var url = map[drive];
            return assignable.indexOf(url) !== -1 && !shownImages[url] && !shownDrives[drive];
        });
        rows.forEach(function (row) {
            if (!row.image || !row.device || row.image.value || row.device.value) return;
            if (!pending.length) return;
            var drive = pending.shift();
            row.image.value = map[drive];
            row.device.value = drive;
        });

        // A shipped medium with a known format claims its free drive here, so a
        // rebuilt list never leaves a chosen medium without a device.
        autoAssignChosen();

        updateAssignStates();
    }

    // Controller prefix of a drive model ("RK05" -> "rk"), or "" when the model
    // has no disk slot in this build (PTR11 is the paper-tape reader, and an
    // unknown model is not a promise the page can keep).
    function drivePrefixForFormat(format) {
        var key = String(format == null ? "" : format).trim();
        return FORMAT_DRIVE_PREFIX[key] || "";
    }

    // The drive an image claims automatically: the drive it is NAMED after
    // (rk1.dsk is the RK1 medium) while that one is free — one medium, one
    // drive, so a foreign-home assignment stays a deliberate "Assign anyway"
    // decision — otherwise the lowest free drive of the medium's controller
    // family. `used` maps occupied drives to true, `known` is the page's drive
    // list. Returns "" when nothing can be picked safely.
    function pickAutoDrive(url, meta, used, known) {
        var prefix = drivePrefixForFormat(meta && meta.format);
        if (!prefix) return "";
        var taken = used || {};
        var drives = known || {};
        var home = conventionDrive(url, drives);
        if (home) {
            if (taken[home] || home.indexOf(prefix) !== 0) return "";
            return home;
        }
        var best = "";
        var bestUnit = Infinity;
        Object.keys(drives).forEach(function (drive) {
            if (drive.indexOf(prefix) !== 0) return;
            var unit = parseInt(drive.slice(prefix.length), 10);
            if (!isFinite(unit) || taken[drive]) return;
            if (unit < bestUnit) { bestUnit = unit; best = drive; }
        });
        return best;
    }

    // Give a chosen shipped medium its drive: a row with an image and no device
    // takes the free drive the format maps to, so "Unix V5 · RK05" does not
    // leave the operator with a half-filled row. Free means: named by no other
    // row, not bound in MountMap and not already carrying an image. An import
    // (or a medium without a known format) is never auto-assigned.
    function autoAssignChosen() {
        if (typeof document === "undefined") return;
        var rows = [];
        for (var n = 1; n <= ASSIGN_SLOTS; n++) rows.push(assignRow(n));
        var used = {};
        var assigned = {};
        var map = (typeof MountMap !== "undefined" && typeof MountMap.list === "function")
            ? MountMap.list() : {};
        Object.keys(map).forEach(function (drive) {
            if (!map[drive]) return;
            used[drive] = true;
            assigned[map[drive]] = true;
        });
        rows.forEach(function (row) {
            var drive = (row.device && row.device.value) ? row.device.value : "";
            var url = (row.image && row.image.value) ? row.image.value : "";
            if (drive) used[drive] = true;
            if (drive && url) assigned[url] = true;
        });
        var known = knownAssignDrives();
        rows.forEach(function (row) {
            if (!row.image || !row.device) return;
            var url = row.image.value || "";
            if (!url || row.device.value) return;
            if (assigned[url]) return;
            var drive = pickAutoDrive(url, imageMetadata(url), used, known);
            if (!drive) return;
            row.device.value = drive;
            used[drive] = true;
            assigned[url] = true;
        });
    }

    // Enable/disable Mount, Unmount, Boot and "Assign anyway" from the rows'
    // selections. Detect-only: no new data model state and no automatic
    // binding changes — pressing Mount is what applies MountMap.
    function updateAssignStates() {
        var bindings = bindingsByUrl();
        var rows = [];
        for (var n = 1; n <= ASSIGN_SLOTS; n++) rows.push(assignRow(n));
        // Which urls are device-named (rk0.dsk): those bytes already answer for
        // exactly one drive by convention, so a second drive is a deliberate
        // choice, never a silent one.
        var knownDrives = knownAssignDrives();

        var deviceUse = {};
        rows.forEach(function (row) {
            var key = (row.device && row.device.value) ? row.device.value : "";
            if (!key) return;
            deviceUse[key] = (deviceUse[key] || 0) + 1;
        });

        rows.forEach(function (row) {
            if (!row.image || !row.device || !row.toggle) return;
            var url = row.image.value || "";
            var drive = row.device.value || "";
            var mounted = !!(url && typeof DataLoader !== "undefined" && DataLoader.has(url));
            var bound = (url && bindings[url]) || [];
            var otherDrives = drive ? bound.filter(function (d) { return d !== drive; }) : [];
            var assignedHere = !!(drive && typeof MountMap !== "undefined" &&
                typeof MountMap.get === "function" && MountMap.get(drive) === url);
            var duplicateDevice = !!(drive && deviceUse[drive] > 1);
            var homeDrive = url ? conventionDrive(url, knownDrives) : "";
            var foreignHome = !!(homeDrive && drive && homeDrive !== drive);

            var fit = { ok: true, reason: "" };
            if (url && drive && typeof DriveGeometry !== "undefined" &&
                typeof DriveGeometry.check === "function") {
                fit = DriveGeometry.check(drive, imageSize(url));
            }

            var blocked = "";
            if (!url) blocked = "Select an image.";
            else if (assignedHere) {
                // The binding already exists (chosen with "Assign anyway" and
                // persisted in MountMap): accept it. Do not ask the operator to
                // re-approve a live assignment on every rebuild/reload.
                blocked = "";
            } else if (duplicateDevice) {
                blocked = "Device " + drive.toUpperCase() + " is already used by another row.";
            } else if (otherDrives.length) {
                blocked = "Image is already assigned to " +
                    otherDrives.map(function (d) { return d.toUpperCase(); }).join(", ") +
                    ". Detach it there first.";
            } else if (foreignHome) {
                // One medium, one drive: the controller resolves <drive>.dsk by
                // its file name, so the SAME bytes would answer for the home
                // drive too — two devices, one cache, one write-back set.
                // "Assign anyway" stays available: an operator may want exactly
                // that (e.g. a hand-made rk0.dsk used as a spare RK1 pack).
                blocked = "Image " + url + " is the " + homeDrive.toUpperCase() +
                    " medium by its file name, so " + homeDrive.toUpperCase() +
                    " reads these same bytes even without a binding. Mounting it " +
                    "on " + drive.toUpperCase() + " shares one cartridge between " +
                    "two drives. Assign anyway only if that is what you want.";
            } else if (!fit.ok) blocked = fit.reason;

            // One action per row, named for what it actually does:
            //   Unmount — the row holds a binding (MountMap.get(drive) === url):
            //             release the drive (drop the binding + unload bytes).
            //   Eject   — the image is loaded in the machine but bound nowhere
            //             (a boot medium, a streamed image): just take it out.
            //   Mount   — otherwise: bind the image to the chosen device.
            // Keeping Unmount for a binding and Eject for a loaded-but-unbound
            // medium removes the confusing split where two rows that look the
            // same (image chosen, "— device —") offered different buttons only
            // because one image happened to be loaded.
            var unmounting = !!(assignedHere && url);
            var ejecting = !!(mounted && url && !assignedHere &&
                drive === "" && bound.length === 0);
            row.toggle.textContent = unmounting ? "Unmount"
                : (ejecting ? "Eject" : "Mount");
            if (unmounting) {
                row.toggle.disabled = false;
                row.toggle.title = "Release " + drive.toUpperCase() + " and take " +
                    url + " out of the machine (the stored copy stays)";
            } else if (ejecting) {
                row.toggle.disabled = false;
                row.toggle.title = "Take " + url + " out of the machine (no drive is " +
                    "assigned; the stored copy stays)";
            } else if (!url) {
                row.toggle.disabled = true;
                row.toggle.title = "Select an image first";
            } else if (drive === "") {
                // "— device —" is the detach action: it only means something
                // while the image is bound to some drive (existing doApply).
                row.toggle.disabled = !bound.length;
                row.toggle.title = bound.length
                    ? "Detach " + url + " from its drive"
                    : "Select a device to mount the image";
            } else if (blocked) {
                row.toggle.disabled = true;
                row.toggle.title = blocked;
            } else {
                row.toggle.disabled = false;
                row.toggle.title = "Mount " + url + " as " + drive.toUpperCase();
            }

            if (row.boot) {
                var bootBlocked = (url && !isBootableImage(url))
                    ? "This medium is not bootable." : "";
                var bootDisabled = !(url && drive && !blocked && !bootBlocked);
                row.boot.disabled = bootDisabled;
                row.boot.title = bootDisabled
                    ? (blocked || bootBlocked || "Select an image and a device first")
                    : "Restart the machine from " + drive.toUpperCase();
            }

            // A geometry mismatch and a drive-name clash are both "you may do
            // this, but only on purpose": the row explains the risk and offers
            // Assign anyway, which is what makes the override honest.
            var mismatch = !!(url && drive && (!fit.ok || foreignHome) &&
                !duplicateDevice && !otherDrives.length && !assignedHere);
            if (row.anyway) {
                row.anyway.hidden = !mismatch;
                row.anyway.disabled = !mismatch;
            }
            if (row.warning) {
                row.warning.textContent = (blocked === "Select an image.") ? "" : blocked;
            }

            // A row that holds a real binding is locked: the operator cannot
            // swap the image or the drive until Unmount releases the drive
            // (Unmount drops the MountMap binding, so this never traps).
            if (row.image) row.image.disabled = !!assignedHere;
            if (row.device) row.device.disabled = !!assignedHere;

            // Never offer an image already bound in another row: the dropdown
            // cannot select a doubly-bound image in the first place.
            if (row.image && row.image.options) {
                for (var oi = 0; oi < row.image.options.length; oi++) {
                    var opt = row.image.options[oi];
                    if (!opt.value) continue;
                    var optBound = bindings[opt.value] || [];
                    var heldHere = !!(drive && optBound.indexOf(drive) !== -1);
                    opt.disabled = optBound.length > 0 && !heldHere;
                }
            }
        });
    }

    // A disk controller caches the image url it resolved when its control
    // block was created (src/devices/rk11.js _controlBlockFor) and never
    // refreshes it, so a drive used earlier in the session keeps serving the
    // previous medium after the MountMap table changes. browser-machine.js
    // publishes the "drop the cached blocks, keep the device state" seam as
    // window.__yapdpForgetDriveMounts — the SAME one QuickBoot calls after it
    // binds a scenario's image. Reusing it keeps one invalidation rule.
    function forgetDriveMounts(drive) {
        if (typeof window === "undefined" ||
            typeof window.__yapdpForgetDriveMounts !== "function") return;
        try { window.__yapdpForgetDriveMounts(drive); } catch (err) { /* ignore */ }
    }

    // The drives the table currently binds to `url`, read BEFORE the table is
    // changed: a detach drops the very binding that names them.
    function drivesBoundTo(url) {
        if (typeof MountMap === "undefined" || typeof MountMap.list !== "function") return [];
        var table = MountMap.list() || {};
        return Object.keys(table).filter(function (key) { return table[key] === url; });
    }

    // Apply a row: mount the image when needed, then write the MountMap binding
    // (drive === "" detaches, exactly like the old Bind button did).
    function applyAssignment(n, override) {
        var row = assignRow(n);
        if (!row.image || !row.device || typeof MountMap === "undefined") {
            return Promise.resolve(false);
        }
        var url = row.image.value || "";
        var drive = row.device.value || "";
        if (!url || deletingImages[url]) return Promise.resolve(false);
        if (drive && !override &&
            typeof DriveGeometry !== "undefined" &&
            typeof DriveGeometry.check === "function" &&
            !DriveGeometry.check(drive, imageSize(url)).ok) {
            return Promise.resolve(false);
        }
        var lifecycleLock = (typeof window !== "undefined")
            ? window.__yapdpMediaLifecycleLock : null;
        if (!lifecycleLock || typeof lifecycleLock.runExclusive !== "function") {
            return Promise.reject(new Error(
                "Drive assignment requires the shared media lifecycle lock"
            ));
        }
        // Assignment participates in the same serialization boundary as
        // restore and delete. The deleting flag is set before delete queues
        // for the lock, so a previously-started async mount cannot bind the
        // image after destructive retirement has begun.
        return lifecycleLock.runExclusive(function () {
            if (deletingImages[url]) return false;
            // A bundled/network image has no stored bytes to mount here: the
            // disk provider streams it when the guest reads it, so a failed
            // lazy mount must not block the binding itself.
            return ensureMounted(url).then(function () {
                if (deletingImages[url]) return false;
                // The drives whose cached control blocks this row makes stale:
                // the target drive, or every drive the detached url was bound to.
                var affected = (drive === "") ? drivesBoundTo(url) : [drive];
                if (drive === "") {
                    if (typeof MountMap.removeByUrl === "function") MountMap.removeByUrl(url);
                } else if (typeof MountMap.set === "function") {
                    MountMap.set(drive, url);
                }
                if (typeof MountMap.save === "function") {
                    MountMap.save(typeof window !== "undefined" ? window.localStorage : null);
                }
                affected.forEach(forgetDriveMounts);
                refreshMountedList();
                return true;
            });
        });
    }

    // Boot the selected device. The pending row assignment is applied first, so
    // "select image + device, press Boot" boots that image from that drive.
    function bootAssignment(n) {
        var row = assignRow(n);
        if (!row.image || !row.device) return;
        var drive = row.device.value || "";
        if (!drive || !row.image.value) return;
        // The button is disabled for a non-bootable medium; guard the click
        // path too so a synthetic click cannot bypass it.
        if (!isBootableImage(row.image.value)) return;
        applyAssignment(n, false).then(function () {
            // A Drive Assignment boot is a power-on: a machine left switched OFF
            // must not run a guest behind a dead panel. Same contract as the
            // Quick Boot wizard, skipAutoBoot because the boot({device}) call
            // below is this start. A machine already powered (or LOCKed) keeps
            // its key position. Guarded: the boot-device-param headless test
            // runs without the panel.
            if (typeof window !== "undefined" &&
                typeof window.applyMachinePower === "function" &&
                (typeof panel === "undefined" || panel.powerSwitch < 0)) {
                window.applyMachinePower(true, true);
            }
            if (typeof window !== "undefined" && typeof window.boot === "function") {
                window.boot({ device: drive });
            }
            // Send the operator to the console: a boot is something you watch,
            // not a silent state change on the Storage page. The target page
            // comes from the same consolePageFor mapping QuickBoot uses, so the
            // teletype / VT52 / VT100 / VT11 display all land correctly.
            if (typeof window !== "undefined" && typeof window.switchPage === "function") {
                var cfg = (typeof Config !== "undefined" && typeof Config.get === "function")
                    ? Config.get() : null;
                var consolePage = (window.QuickBoot &&
                    typeof window.QuickBoot.consolePageFor === "function")
                    ? window.QuickBoot.consolePageFor(cfg)
                    : "console";
                window.switchPage(consolePage);
            }
        });
    }

    // Rebuild the device lists of rows 2 and 3 from row 1 (the single optgroup
    // source in the page) and annotate every option with its DriveGeometry
    // model. Cloning keeps ONE source of truth for the emulated devices.
    function buildAssignDeviceLists() {
        var first = document.getElementById("assign-device-1");
        if (!first || !first.children) return;
        var source = Array.prototype.slice.call(first.children);
        for (var n = 2; n <= ASSIGN_SLOTS; n++) {
            var target = document.getElementById("assign-device-" + n);
            if (!target || (target.children && target.children.length)) continue;
            source.forEach(function (node) {
                target.appendChild(node.cloneNode(true));
            });
        }
        if (typeof DriveGeometry === "undefined") return;
        for (var m = 1; m <= ASSIGN_SLOTS; m++) {
            var select = document.getElementById("assign-device-" + m);
            if (!select || !select.options) continue;
            for (var i = 0; i < select.options.length; i++) {
                var opt = select.options[i];
                var key = String(opt.value || "");
                if (!key) continue;
                var model = DriveGeometry.labelOf(key);
                if (model) opt.textContent = key + " \u00b7 " + model;
                var family = DriveGeometry.nameOf(key);
                opt.title = family ? family + " \u2014 " + model : key;
            }
        }
    }

    // Rebuild the dynamic (dropped) part of the "Paper tape reader file"
    // select (#ptr). Static HTML options are preserved; options added here
    // are tagged with data-drop="1" and re-created on every refresh.
    // Duplicates against the static base names are skipped.
    function refreshPtrList() {
        var select = document.getElementById("ptr");
        if (!select) return;

        // Remove previously added dynamic options and collect the base names
        // (lower-cased, without the ".ptap" suffix) already offered statically.
        var existing = {};
        // Copy the live HTMLOptionsCollection first so removing dynamic
        // options during iteration does not shift indices and skip entries.
        Array.prototype.slice.call(select.options).forEach(function (opt) {
            if (opt.getAttribute("data-drop") === "1") {
                select.removeChild(opt);
            } else {
                var base = String(opt.value || "").toLowerCase();
                if (base.endsWith(".ptap")) base = base.slice(0, -5);
                existing[base] = true;
            }
        });

        DataLoader.list().forEach(function (url) {
            var base = String(url).toLowerCase();
            if (!base.endsWith(".ptap")) return;
            base = base.slice(0, -5);
            if (existing[base]) return;
            existing[base] = true;
            var opt = document.createElement("option");
            opt.value = url; // full url so PTR11 resolves it as-is
            // Same fixed budget as the disk lists: a dropped .ptap with a long
            // name must not widen the Paper Tapes tab either.
            opt.textContent = shortImageName(url);
            opt.title = url;
            opt.setAttribute("data-drop", "1");
            select.appendChild(opt);
        });
        syncSelectTitle(select);
        // A rebuilt list must never leave the tape buttons describing a stale
        // selection (the dynamic option may just have disappeared).
        refreshTapeButtons();
    }

    // Paper-tape images share the <select id="ptr"> list with the punch export
    // but are a different resource: a tape image is a whole .ptap file
    // (bundled or imported), while the punch buffer is a separate export.
    // Static options are the shipped tapes and carry base names ("lander");
    // dynamic options (data-drop="1") carry the full imported url ("tape.ptap").
    function tapeUrlForValue(value) {
        var v = String(value || "");
        if (!v) return "";
        return /\.ptap$/i.test(v) ? v : v + ".ptap";
    }

    function selectedTapeUrl() {
        var select = document.getElementById("ptr");
        return select ? tapeUrlForValue(select.value) : "";
    }

    // Same ownership rule as canDeleteImage(): only bytes the operator
    // imported live in IndexedDB. A shipped tape has no userImages entry and
    // therefore can never be deleted; it can still be downloaded.
    function canDeleteTape(url) {
        return !!url && !!userImages[url];
    }

    // A shipped reader entry is a static option in #ptr (no data-drop mark);
    // an imported tape is always a dynamic option.
    function isShippedTapeUrl(url) {
        var select = document.getElementById("ptr");
        if (!select || !select.options) return false;
        for (var i = 0; i < select.options.length; i++) {
            var opt = select.options[i];
            if (opt.getAttribute && opt.getAttribute("data-drop") === "1") continue;
            if (opt.value && tapeUrlForValue(opt.value) === url) return true;
        }
        return false;
    }

    function refreshTapeButtons() {
        var download = document.getElementById("ptr-download");
        var del = document.getElementById("ptr-delete");
        var url = selectedTapeUrl();
        var ok = canDeleteTape(url);
        if (download) {
            download.disabled = !url;
            download.title = url
                ? "Download " + url + " (.ptap)"
                : "Select a paper tape first";
        }
        if (del) {
            del.disabled = !ok;
            del.title = !url
                ? "Select a paper tape first"
                : (ok ? "Erase " + url + " from browser storage"
                      : "This tape ships with the emulator and cannot be deleted");
        }
    }

    // Unmount is "pull the cartridge out of the drive", not "throw it away":
    // the medium leaves the running machine, the operator keeps the file.
    //   - the stored copy stays in IndexedDB, so init() re-mounts the image on
    //     the next launch (docs/manual/storage.md promises exactly that);
    //   - userImages keeps the image exportable ("Export image") and owned;
    //   - Unmount removes the drive binding and invalidates the controller's
    //     cached assignment; Eject is available only for an unbound image.
    //     Both leave the DiskService provider and write-back overlay intact.
    // Deleting the bytes is a separate, explicit action; nothing here may
    // destroy the operator's only copy. A bundled/network medium is simply
    // re-streamed on the next read (the disk provider asks the loader again).
    function removeMounted(url) {
        if (!url) return;
        DataLoader.unmount(url);
        if (typeof window !== "undefined" &&
            typeof window.__yapdpSyncDriveMotors === "function") {
            window.__yapdpSyncDriveMotors();
        }
        refreshMountedList();
    }

    // Eject and Unmount change the live medium identity just like assignment
    // and restore. Serialize them with import/delete/reset/restore so a queued
    // destructive operation cannot race a late DataLoader unmount or binding
    // update. This intentionally does not retire DiskService providers: the
    // existing UI contract preserves guest write-back state across Unmount.
    function runStorageLifecycle(work, control) {
        var lock = (typeof window !== "undefined")
            ? window.__yapdpMediaLifecycleLock : null;
        if (!lock || typeof lock.runExclusive !== "function") {
            return Promise.reject(new Error(
                "Storage operation requires the shared media lifecycle lock"
            ));
        }
        if (control) control.disabled = true;
        return lock.runExclusive(work).catch(function (err) {
            if (typeof window !== "undefined" &&
                typeof window.__yapdpReportWarning === "function") {
                window.__yapdpReportWarning(
                    "Could not update disk media: " +
                    (err && err.message ? err.message : String(err)),
                    "media-lifecycle-failed"
                );
            }
            throw err;
        }).finally(function () {
            if (control) control.disabled = false;
        });
    }

    // ------------------------------------------------------------------
    // Delete image — the one DESTRUCTIVE action on this page
    // ------------------------------------------------------------------
    // Unmount only takes the medium out of the machine (see above); erasing the
    // stored copy is a separate, confirmed decision, because IndexedDB holds the
    // operator's only copy of an imported image.

    // Only an image the operator imported lives in IndexedDB, so only it can be
    // deleted: bundled media is streamed from the server, and "deleting" it
    // would just drop the mount and re-download the same bytes.
    function canDeleteImage(url) {
        return !!url && !!userImages[url];
    }

    function refreshDeleteButton() {
        var btn = document.getElementById("mounted-delete");
        if (!btn) return;
        var url = selectedLibraryUrl();
        var ok = canDeleteImage(url);
        var bound = (url && bindingsByUrl()[url]) || [];
        if (ok && bound.length) {
            // UI-only guard: an assigned image must be detached first, so the
            // deletion dialog never silently drops a live drive binding.
            btn.disabled = true;
            btn.title = "Assigned to " + bound.map(function (d) {
                return d.toUpperCase();
            }).join(", ") + "; detach it from its drive before deleting";
            return;
        }
        btn.disabled = !ok;
        btn.title = ok
            ? "Erase " + url + " from browser storage"
            : "Only an image you imported can be deleted";
    }

    var deleteDialog = null;
    var deletingImages = Object.create(null);
    var deleteTarget = "";
    // "image" (Images tab) or "tape" (Paper Tapes tab): the dialog wording
    // and the confirmed action follow the resource being deleted.
    var deleteTargetKind = "image";

    function buildDeleteDialog() {
        if (deleteDialog) return deleteDialog;
        deleteDialog = document.createElement("div");
        deleteDialog.id = "imagedelete-overlay";
        deleteDialog.className = "modal-overlay";
        deleteDialog.innerHTML =
            '<div class="modal-box">' +
              '<span class="modal-title" id="imagedelete-title">Delete this image?</span>' +
              '<p class="modal-intro">The image <code id="imagedelete-url"></code> will be ' +
                'erased from the storage. This cannot be undone.</p>' +
              '<p class="modal-intro" id="imagedelete-warn"></p>' +
              '<button type="button" class="modal-close" ' +
                'data-imagedelete="cancel">Cancel</button>' +
              '<button type="button" class="modal-close" id="imagedelete-export" ' +
                'data-imagedelete="export">Export first</button>' +
              '<button type="button" class="modal-close modal-danger" ' +
                'id="imagedelete-confirm" data-imagedelete="delete">Delete</button>' +
            '</div>';
        deleteDialog.addEventListener("click", function (e) {
            if (e.target === deleteDialog) {
                closeDeleteDialog();
                return;
            }
            var action = e.target.getAttribute && e.target.getAttribute("data-imagedelete");
            if (action === "cancel") {
                closeDeleteDialog();
            } else if (action === "export") {
                // Save a copy first; the dialog stays open for the Delete.
                downloadImage(deleteTarget);
            } else if (action === "delete") {
                var url = deleteTarget;
                var kind = deleteTargetKind;
                // The image may have been assigned after the dialog opened.
                // Re-check at confirmation time: the disabled library button
                // is only a presentation guard, not an operation precondition.
                if (kind !== "tape" &&
                    ((bindingsByUrl()[url] || []).length > 0)) {
                    closeDeleteDialog();
                    refreshDeleteButton();
                    return;
                }
                var primary = deleteDialog.querySelector("#imagedelete-confirm");
                var warn = deleteDialog.querySelector("#imagedelete-warn");
                if (primary) primary.disabled = true;
                var operation = kind === "tape" ? deleteTape(url) : deleteImage(url);
                Promise.resolve(operation).then(function (deleted) {
                    if (kind === "image" && !deleted) {
                        throw new Error("The image could not be deleted. It may still be assigned or in use.");
                    }
                    closeDeleteDialog();
                }).catch(function (err) {
                    if (warn) {
                        warn.textContent = "Could not delete " + url + ": " +
                            (err && err.message ? err.message : String(err));
                    }
                    if (typeof window !== "undefined" &&
                        typeof window.__yapdpReportWarning === "function") {
                        window.__yapdpReportWarning("Could not delete " + url, "media-delete-failed");
                    }
                }).finally(function () {
                    if (primary) primary.disabled = false;
                    refreshDeleteButton();
                });
            }
        });
        document.body.appendChild(deleteDialog);
        return deleteDialog;
    }

    function openDeleteDialog(url, kind) {
        deleteTarget = url;
        deleteTargetKind = kind === "tape" ? "tape" : "image";
        var box = buildDeleteDialog();
        var code = box.querySelector("#imagedelete-url");
        if (code) code.textContent = url;
        var title = box.querySelector("#imagedelete-title");
        if (title) {
            title.textContent = deleteTargetKind === "tape"
                ? "Delete this paper tape?"
                : "Delete this image?";
        }
        var warn = box.querySelector("#imagedelete-warn");
        if (warn) {
            if (deleteTargetKind === "tape") {
                warn.textContent = "The tape image is erased from this browser's storage. " +
                    "If the paper-tape reader holds it, the reader is unloaded. " +
                    "\u201cExport first\u201d saves a copy (.ptap) to your computer before it goes.";
            } else {
                var dirty = 0;
                try {
                    if (typeof DiskStore !== "undefined" &&
                        typeof DiskStore.dirtyBlockCount === "function") {
                        dirty = DiskStore.dirtyBlockCount(url) || 0;
                    }
                } catch (err) { dirty = 0; }
                warn.textContent = dirty > 0
                    ? "Guest writes saved for this image (" + dirty + " block" +
                      (dirty === 1 ? "" : "s") + ") go with it. \u201cExport first\u201d " +
                      "saves everything to your computer."
                    : "\u201cExport first\u201d saves a copy to your computer before it goes.";
            }
        }
        box.classList.add("visible");
        var primary = box.querySelector("#imagedelete-confirm");
        if (primary && primary.focus) primary.focus();
    }

    function closeDeleteDialog() {
        if (deleteDialog) deleteDialog.classList.remove("visible");
        deleteTarget = "";
        deleteTargetKind = "image";
    }

    // Erase one image from this browser: the guest's saved writes, the stored
    // bytes, the ownership mark and any drive binding that named it.
    function deleteImage(url) {
        if (!url || !canDeleteImage(url) || drivesBoundTo(url).length || deletingImages[url]) {
            return Promise.resolve(false);
        }
        if (typeof window === "undefined" ||
            typeof window.__yapdpRetireDiskImage !== "function") {
            return Promise.resolve(false);
        }
        var lifecycleLock = window.__yapdpMediaLifecycleLock;
        if (!lifecycleLock || typeof lifecycleLock.runExclusive !== "function") {
            return Promise.reject(new Error(
                "Image deletion requires the shared media lifecycle lock"
            ));
        }
        deletingImages[url] = true;
        return lifecycleLock.runExclusive(function () {
            // Capture compensation bytes only AFTER acquiring the lifecycle
            // lock. An import already in progress may have the lock ahead of
            // this delete and replace catalog[url] before deletion can enter.
            if (!catalog[url]) throw new Error(
                "Cannot safely delete " + url + ": image bytes are not available for recovery"
            );
            var imageBackup = new Uint8Array(catalog[url]).buffer;
            return Promise.resolve(window.__yapdpRetireDiskImage(url)).then(function (release) {
            if (typeof release !== "function" || drivesBoundTo(url).length) {
                if (typeof release === "function") release();
                return false;
            }
            return Promise.resolve().then(function () {
                var imageDeleted = false;
                return dbDelete(url).then(function (deleted) {
                    imageDeleted = deleted;
                    if (typeof DiskStore !== "undefined" && typeof DiskStore.clear === "function") {
                        return DiskStore.clear(url);
                    }
                }).catch(function (error) {
                    if (!imageDeleted) throw error;
                    // IndexedDB cannot transact across the image and overlay
                    // databases. If overlay deletion fails, restore the base
                    // image before surfacing the failure so the operator can
                    // safely retry without a dangling library entry.
                    return dbPutStrict(url, imageBackup).then(function () {
                        throw error;
                    }, function (restoreError) {
                        throw new Error(
                            "Could not delete " + url + ": " + error.message +
                            "; restoring the image bytes also failed: " + restoreError.message
                        );
                    });
                });
            }).then(function () {
                // Recheck after asynchronous storage work: if an assignment
                // raced through a non-UI caller, remove it and invalidate the
                // controller control blocks before the guest resumes.
                var affected = drivesBoundTo(url);
                DataLoader.unmount(url);
                delete userImages[url];
                delete catalog[url];
                if (typeof MountMap !== "undefined" && MountMap.removeByUrl) {
                    MountMap.removeByUrl(url);
                    if (MountMap.save) MountMap.save(window.localStorage);
                }
                affected.forEach(forgetDriveMounts);
                refreshMountedList();
                return true;
            }).finally(function () {
                release();
            });
            });
        }).finally(function () {
            delete deletingImages[url];
        });
    }
    // Erase one imported tape image: the stored bytes, the ownership mark and
    // the reader side. A shipped tape is refused here (the UI keeps the button
    // disabled; the guard makes the function safe on its own).
    function deleteTape(url) {
        if (!canDeleteTape(url)) return Promise.resolve();
        var work = [];
        if (typeof DiskStore !== "undefined" && typeof DiskStore.clear === "function") {
            work.push(Promise.resolve(DiskStore.clear(url)));
        }
        work.push(dbDelete(url));
        return Promise.all(work).then(function () {
            // Read the static option list before the reader list is rebuilt.
            var shipped = isShippedTapeUrl(url);
            if (typeof DataLoader !== "undefined") DataLoader.unmount(url);
            delete userImages[url];
            delete catalog[url];
            var select = document.getElementById("ptr");
            if (select && tapeUrlForValue(select.value) === url) select.value = "";
            // Reader seam: eject if the deleted tape is in the reader and drop
            // the DiskService drive record for the url.
            if (typeof window !== "undefined" &&
                typeof window.__yapdpTapeRemoved === "function") {
                window.__yapdpTapeRemoved(url);
            }
            refreshPtrList();          // drops the dynamic option, keeps shipped ones
            refreshTapeButtons();
            // Desktop: a deleted import that shadowed a shipped tape must bring
            // the bundled resource back (the browser re-fetches media/).
            if (shipped && typeof window !== "undefined" &&
                typeof window.__yapdpRemountBundled === "function") {
                window.__yapdpRemountBundled(url);
            }
            refreshMountedList();
            refreshExportList();
        });
    }

    // ------------------------------------------------------------------
    // Persistent disk changes UI (write-back cache)
    // ------------------------------------------------------------------
    // Populates the "Persistent disk changes" select in the Storage page
    // with images that have saved (or unsaved) guest writes, and keeps the
    // block-count label in sync.
    // The Reset controls follow the Image Library selection, so there is no
    // second image selector here to keep in sync. The counter still reports how
    // many images carry saved (or pending) guest writes.
    function refreshPersistList() {
        var count = document.getElementById("persist-count");
        var urls = [];
        if (typeof DiskStore !== "undefined" && typeof DiskStore.listDirty === "function") {
            urls = DiskStore.listDirty() || [];
        }
        if (count) {
            count.textContent = urls.length
                ? urls.length + " image(s) with changes" : "";
        }
        refreshResetButtons();
    }

    function refreshResetButtons() {
        var btn = document.getElementById("persist-reset");
        if (!btn) return;
        var url = selectedLibraryUrl();
        btn.disabled = !url;
        btn.title = url
            ? "Discard saved write-back blocks for " + url
            : "Select an image in the library first";
    }

    // ------------------------------------------------------------------
    // Export image (download a stored image, guest writes included)
    // ------------------------------------------------------------------
    // The rule is exportableUrls() below; exportLabel() then says WHY an entry
    // is offered: "rp1.dsk  →  RP1  (12 blocks changed)".

    /**
     * exportableUrls(mounted, changed, user) — which images "Export image"
     * offers.
     *
     * An image is offered when there is something to save:
     *
     *   - it has guest writes — saved in DiskStore, or still pending in the
     *     running machine (`changed` is that union, see DiskStore.listDirty),
     *     so a guest that writes re-adds its own image on the next refresh; or
     *   - the OPERATOR mounted it (drag & drop, or restored from IndexedDB):
     *     that is a file of theirs, whose current state they may want back.
     *
     * An image that merely happens to be mounted — bundled media the machine
     * streams while a guest runs, with no changes of its own — is NOT offered.
     * Listing it made "Export image" read like a directory of media/, and it is
     * exactly why "Reset all" could not fall back to "--none--": a pristine
     * bundled image is one download away and is nothing the operator produced.
     */
    function exportableUrls(mounted, changed, user) {
        var have = {};
        var out = [];
        mounted.concat(changed).forEach(function (url) {
            if (!url || have[url] || /\.ptap$/i.test(url)) return;
            var written = changed.indexOf(url) !== -1;
            var mine = !!(user && user[url]);
            if (!written && !mine) return;
            have[url] = true;
            out.push(url);
        });
        return out.sort();
    }

    function exportLabel(url, bindings, mounted, maxName) {
        var n = (typeof DiskStore !== "undefined" &&
                 typeof DiskStore.changedBlockCount === "function")
            ? DiskStore.changedBlockCount(url) : 0;
        var blocks = n === 1 ? "1 block changed" : n + " blocks changed";
        var state = (n === 0) ? "no changes" : blocks;
        if (mounted.indexOf(url) === -1) state = "not mounted, " + blocks;
        return imageLabel(url, bindings, maxName) + "  (" + state + ")";
    }

    // Core stack only: the legacy stack fills #downLoadSelect itself through
    // downLoadAdd(). Here the list is rebuilt from DataLoader and the download
    // goes through window.exportDiskImage (base + guest writes).
    function refreshExportList() {
        var select = document.getElementById("downLoadSelect");
        var coreExport = typeof window !== "undefined" &&
            typeof window.exportDiskImage === "function";
        var urls = [];
        // Which images may be exported — see exportableUrls(): guest writes, or
        // an image the operator mounted themselves.
        if (coreExport) {
            var mounted = (typeof DataLoader !== "undefined") ? diskImageUrls(DataLoader.list()) : [];
            var changed = (typeof DiskStore !== "undefined" && typeof DiskStore.listDirty === "function")
                ? diskImageUrls(DiskStore.listDirty()) : [];
            // A library image the operator imported counts as a candidate even
            // while it is not mounted; `mounted` still drives the label wording.
            var candidates = mounted.concat(diskImageUrls(Object.keys(userImages)));
            urls = exportableUrls(candidates, changed, userImages);

            // The hidden compatibility list (legacy stack / unit tests) is
            // still maintained; the visible Download button follows the library.
            if (select) {
                var prev = select.value;
                var bindings = bindingsByUrl();
                select.innerHTML = "";
                if (!urls.length) {
                    var emptyOpt = document.createElement("option");
                    emptyOpt.value = "";
                    emptyOpt.textContent = "--none--";
                    select.appendChild(emptyOpt);
                } else {
                    urls.forEach(function (url) {
                        var opt = document.createElement("option");
                        opt.value = url;
                        // Detached images have no live base yet — exportLabel
                        // says so and the exporter fetches the base first.
                        opt.textContent = exportLabel(url, bindings, mounted, NAME_LIMIT);
                        opt.title = exportLabel(url, bindings, mounted);
                        select.appendChild(opt);
                    });
                }
                select.disabled = urls.length === 0;
                if (prev && urls.indexOf(prev) !== -1) select.value = prev;
                syncSelectTitle(select);
            }
        }
        lastExportableUrls = urls;
        refreshDownloadButton();
    }

    // Download follows the Image Library selection; the hidden compatibility
    // list is kept pointing at the same image so both paths agree.
    function refreshDownloadButton() {
        var btn = document.getElementById("download-btn");
        if (!btn) return;
        var lib = document.getElementById("mounted-select");
        var select = document.getElementById("downLoadSelect");
        var url = lib ? (lib.value || "") : "";
        if (!url && select) url = select.value || "";
        if (select && url && lastExportableUrls.indexOf(url) !== -1) {
            select.value = url;
        }
        var ok = !!(url && lastExportableUrls.indexOf(url) !== -1);
        btn.disabled = !ok;
        btn.title = !url
            ? "Select an image in the library first"
            : (ok ? "Download " + url + " (guest writes included)"
                  : "This image has nothing to save");
    }

    // Save one image to the operator's machine through the core exporter. Used
    // by "Export image" and by the Delete dialog's "Export first".
    function downloadImage(url) {
        if (!url) return;
        if (typeof window === "undefined" ||
            typeof window.exportDiskImage !== "function") {
            return;
        }
        // An imported image may live in the library only (not mounted): mount
        // its stored bytes first, so the exporter has a base to overlay the
        // saved guest writes on. A bundled image resolves without a mount.
        // Keep disk export in the same lifecycle section: ensureMounted may
        // register a provider, and deletion must not retire it mid-export.
        var exportOperation;
        if (isPtap(url)) {
            exportOperation = Promise.resolve(ensureMounted(url)).then(function () {
                return window.exportDiskImage(url);
            });
        } else {
            var lifecycleLock = window.__yapdpMediaLifecycleLock;
            if (!lifecycleLock || typeof lifecycleLock.runExclusive !== "function") {
                return;
            }
            exportOperation = lifecycleLock.runExclusive(function () {
                return Promise.resolve(ensureMounted(url)).then(function () {
                    return window.exportDiskImage(url);
                });
            });
        }
        exportOperation.then(function (bytes) {
            if (!bytes || !bytes.length) {
                // Base image unavailable (not mounted and not fetchable): reuse
                // the project's modal that explains a failed image load.
                if (typeof window.reportImageLoadError === "function") {
                    window.reportImageLoadError(url, "network");
                } else if (typeof console !== "undefined") {
                    console.warn("Export image: base image unavailable for " + url);
                }
                return;
            }
            var blob = new Blob([bytes], { type: "application/octet-stream" });
            var href = URL.createObjectURL(blob);
            var a = document.createElement("a");
            a.href = href;
            a.download = url;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            URL.revokeObjectURL(href);
        });
    }

    // Download the selected tape IMAGE (not the punch buffer): the same
    // exportDiskImage path as an image, which fetches a bundled tape from
    // media/<url>[.zst] and reads an imported one from the library. A paper
    // tape receives no guest writes, so the downloaded bytes are the pristine
    // tape image, named after its logical url.
    function downloadTapeImage() {
        var url = selectedTapeUrl();
        if (url) downloadImage(url);
    }

    // Download the image selected in the Image Library.
    function exportSelectedImage() {
        var url = selectedLibraryUrl();
        if (!url) {
            var select = document.getElementById("downLoadSelect");
            url = select ? select.value : "";
        }
        downloadImage(url);
    }

    // ------------------------------------------------------------------
    // UI wiring
    // ------------------------------------------------------------------
    // The full-window drop overlay and the window-level drop handling are
    // scoped to the Storage page: mounting media is a Storage-page action,
    // so the drop target must not appear (or silently do nothing) while the
    // user is looking at the Panel or any other page.
    function storagePageActive() {
      var page = document.getElementById("page-storage");
      return !!(page && page.classList.contains("active"));
    }

    // Bring the imported file into view: switch the Storage page to its
    // Images tab. A no-op while the Storage page is not active.
    function showImagesTab() {
      if (!storagePageActive()) return;
      var tab = document.getElementById("storage-tab-images");
      if (tab && typeof tab.click === "function") tab.click();
    }

    // A dropped .ptap lives in the Paper Tapes reader list, not in the Images
    // library, so reveal that tab instead. Same no-op gating as showImagesTab.
    function showTapesTab() {
      if (!storagePageActive()) return;
      var tab = document.getElementById("storage-tab-tapes");
      if (tab && typeof tab.click === "function") tab.click();
    }

    // A dropped file name matches the paper-tape zone (raw or .zst).
    function isPtap(name) {
      var n = String(name || "").toLowerCase();
      return n.endsWith(".ptap") || n.endsWith(".ptap.zst");
    }

    // Wire one drop-zone element: click opens the file picker, drag events
    // highlight the zone, drops are processed (optionally filtered by name).
    function wireZone(zone, input, filter) {
      if (!zone) return;

      function pick(files) {
        var list = files ? Array.prototype.slice.call(files) : [];
        if (filter) list = list.filter(function (f) { return filter(f.name); });
        processFiles(list);
      }

      zone.addEventListener("click", function () {
        if (input) input.click();
      });
      if (input) {
        input.addEventListener("change", function () {
          pick(input.files);
          input.value = "";
        });
      }

      ["dragenter", "dragover"].forEach(function (evt) {
        zone.addEventListener(evt, function (e) {
          e.preventDefault();
          e.stopPropagation();
          zone.classList.add("dragover");
        });
      });
      ["dragleave", "dragend"].forEach(function (evt) {
        zone.addEventListener(evt, function (e) {
          e.preventDefault();
          e.stopPropagation();
          zone.classList.remove("dragover");
        });
      });
      zone.addEventListener("drop", function (e) {
        e.preventDefault();
        e.stopPropagation();
        zone.classList.remove("dragover");
        pick(e.dataTransfer && e.dataTransfer.files);
      });
    }

    // Wire the "New image…" button and its inline create form (the form is a
    // library action: it never touches MountMap or DataLoader directly).
    function wireCreateImageForm() {
        var btn = document.getElementById("create-image-btn");
        var form = document.getElementById("create-image-form");
        var typeSelect = document.getElementById("create-image-type");
        var nameInput = document.getElementById("create-image-name");
        var geom = document.getElementById("create-image-geometry");
        var okBtn = document.getElementById("create-image-ok");
        var cancelBtn = document.getElementById("create-image-cancel");
        var warning = document.getElementById("create-image-warning");
        if (!btn || !form) return;

        var F = (typeof ImageFactory !== "undefined") ? ImageFactory : null;
        var nameTouched = false;
        // A create is in flight: the button is locked so a second click cannot
        // allocate another (up to ~435 MiB) blank buffer concurrently.
        var creating = false;

        function setCreating(on) {
            creating = !!on;
            if (okBtn) okBtn.disabled = creating;
            if (typeSelect) typeSelect.disabled = creating;
            if (nameInput) nameInput.disabled = creating;
            if (cancelBtn) cancelBtn.disabled = creating;
        }

        if (typeSelect && F) {
            F.models().forEach(function (m) {
                var opt = document.createElement("option");
                opt.value = m.id;
                opt.textContent = m.label;
                typeSelect.appendChild(opt);
            });
            if (!typeSelect.value && typeSelect.options && typeSelect.options.length) {
                typeSelect.value = typeSelect.options[0].value;
            }
        }

        function showWarning(text) {
            if (warning) warning.textContent = text || "";
        }

        function updateModelUi(resuggestName) {
            var typeId = typeSelect ? typeSelect.value : "";
            if (geom) geom.textContent = createGeometryText(typeId);
            if (warning && F) {
                var size = F.sizeOf(typeId);
                if (typeof size === "number" && size > 100 * 1024 * 1024) {
                    warning.textContent = "The whole zeroed pack (" +
                        (size / (1024 * 1024)).toFixed(1) + " MB) is stored in " +
                        "browser storage and is not sparse.";
                } else {
                    warning.textContent = "";
                }
            }
            if (resuggestName && nameInput && F) {
                nameInput.value = F.defaultName(typeId, occupiedImageNames());
                nameTouched = false;
            }
        }

        if (nameInput) {
            nameInput.addEventListener("input", function () { nameTouched = true; });
        }
        if (typeSelect) {
            typeSelect.addEventListener("change", function () {
                if (creating) return;
                updateModelUi(!nameTouched);
            });
        }
        btn.addEventListener("click", function () {
            if (creating) return;
            form.hidden = false;
            showWarning("");
            if (typeSelect && F) {
                var list = F.models();
                if (list.length) typeSelect.value = list[0].id;
            }
            updateModelUi(true);
        });
        if (cancelBtn) {
            cancelBtn.addEventListener("click", function () {
                if (creating) return;
                form.hidden = true;
                showWarning("");
                nameTouched = false;
            });
        }
        if (okBtn) {
            okBtn.addEventListener("click", function () {
                if (creating) return;
                var typeId = typeSelect ? typeSelect.value : "";
                var name = nameInput ? nameInput.value : "";
                setCreating(true);
                Promise.resolve(createEmptyImage({ typeId: typeId, name: name }))
                    .then(function (result) {
                        if (result && result.ok) {
                            form.hidden = true;
                            showWarning("");
                            nameTouched = false;
                        } else {
                            showWarning((result && result.reason) || "Could not create the image.");
                        }
                    }, function (err) {
                        showWarning((err && err.message) || "Could not create the image.");
                    })
                    .then(function () { setCreating(false); });
            });
        }
    }

    function init() {
        var zone = document.getElementById("drop-zone");
        var overlay = document.getElementById("drop-overlay");
        var input = document.getElementById("drop-file-input");
        var ptapZone = document.getElementById("drop-zone-ptap");
        var ptapInput = document.getElementById("drop-file-input-ptap");

        // Read the persisted image catalog and re-mount its images: an image
        // is back in the machine on the next launch, exactly as before. The
        // catalog itself is what lets the library list an image while it is
        // not mounted (see ensureMounted / libraryUrls).
        //
        // Mounted one at a time through mountStoredImage(): the identity must
        // come from the platform hasher, because mount()'s synchronous JS
        // SHA-256 blocked the main thread for seconds per stored disk and
        // delayed the first console byte. Sequential rather than parallel
        // keeps only one payload copy alive per digest.
        dbGetAll().then(function (items) {
            return items.reduce(function (chain, item) {
                return chain.then(function () {
                    catalog[item.key] = item.bytes;
                    userImages[item.key] = true;
                    // Register the provider for user images too: a MountMap
                    // override restored from storage may point a drive here.
                    registerMountProvider(item.key);
                    return mountStoredImage(item.key, item.bytes);
                });
            }, Promise.resolve());
        }).then(function () {
            refreshMountedList();
        }).catch(function () {
            // Storage unavailable: nothing to wait for, never block a restore.
        }).then(function () {
            if (imagesReady) imagesReady.resolve();
            if (typeof window !== "undefined" &&
                typeof window.__yapdpSyncDriveMotors === "function") {
                window.__yapdpSyncDriveMotors();
            }
        });

        // Load the write-back index of saved disk changes and wire up the
        // persistence controls in the Storage page.
        if (typeof DiskStore !== "undefined" && DiskStore.init) {
            DiskStore.init().then(function () {
                refreshPersistList();
            });
        }
        // Drop the LIVE drive caches after first flushing the guest's writes
        // into the provider. Without this, the periodic flush (every 1s) puts
        // the just-discarded blocks straight back — Reset would look inert
        // while the guest keeps running. The same seam Reboot uses is safe:
        // it flushes (persisting), then drops every cache so the next read
        // comes from the pristine base again.
        function dropLiveDiskCaches() {
            return (typeof window !== "undefined" &&
                typeof window.__yapdpFlushAndResetDisks === "function")
                ? window.__yapdpFlushAndResetDisks()
                : Promise.resolve();
        }
        function runDiskReset(work, button) {
            var lifecycleLock = (typeof window !== "undefined")
                ? window.__yapdpMediaLifecycleLock : null;
            if (!lifecycleLock || typeof lifecycleLock.runExclusive !== "function") {
                return Promise.reject(new Error(
                    "Disk reset requires the shared media lifecycle lock"
                ));
            }
            if (button) button.disabled = true;
            // The all-drive flush/cache-drop and the subsequent overlay clear
            // are one lifecycle operation. A delete must not retire a provider
            // between its flush and clear, nor may a late flush recreate an
            // overlay after deletion.
            return lifecycleLock.runExclusive(function () {
                return Promise.resolve(dropLiveDiskCaches()).then(work);
            }).then(function () {
                refreshPersistList();
                refreshMountedList();
                refreshExportList();
            }).catch(function (err) {
                if (typeof window !== "undefined" &&
                    typeof window.__yapdpReportWarning === "function") {
                    window.__yapdpReportWarning(
                        "Could not reset disk changes: " +
                        (err && err.message ? err.message : String(err)),
                        "disk-reset-failed"
                    );
                }
                throw err;
            }).finally(function () {
                if (button) button.disabled = false;
            });
        }
        var persistReset = document.getElementById("persist-reset");
        if (persistReset) {
            persistReset.addEventListener("click", function () {
                // Reset image follows the Image Library selection: there is no
                // second image selector on the page.
                var url = selectedLibraryUrl();
                if (!url || typeof DiskStore === "undefined") return;
                runDiskReset(function () {
                    return DiskStore.clear(url);
                }, persistReset).catch(function () {});
            });
        }
        var persistResetAll = document.getElementById("persist-reset-all");
        if (persistResetAll) {
            persistResetAll.addEventListener("click", function () {
                if (typeof DiskStore === "undefined" || !DiskStore.clearAll) return;
                runDiskReset(function () {
                    return DiskStore.clearAll();
                }, persistResetAll).catch(function () {});
            });
        }

        // Keep the saved-changes stats live while the Storage page is on
        // screen: guest writes are drained to DiskStore asynchronously
        // (browser-machine drains them on a timer), so the page must re-read
        // DiskStore periodically instead of only at startup.
        setInterval(function () {
            if (storagePageActive()) {
                refreshPersistList();
                refreshExportList();
                refreshImageInfo();
            }
        }, 1500);

        // "Export image": the Download button grabs the selected image (core
        // stack only). A button, not a "change" handler: with a single option
        // the select is already at that value, so "change" would never fire.
        var downloadBtn = document.getElementById("download-btn");
        if (downloadBtn) downloadBtn.addEventListener("click", exportSelectedImage);

        // Paper-tape image controls: Download saves the selected tape image
        // (.ptap); Delete erases only an imported tape, after confirmation.
        var ptrDownload = document.getElementById("ptr-download");
        if (ptrDownload) ptrDownload.addEventListener("click", downloadTapeImage);
        var ptrDelete = document.getElementById("ptr-delete");
        if (ptrDelete) ptrDelete.addEventListener("click", function () {
            var url = selectedTapeUrl();
            if (canDeleteTape(url)) openDeleteDialog(url, "tape");
        });
        var ptrSelect = document.getElementById("ptr");
        if (ptrSelect) ptrSelect.addEventListener("change", refreshTapeButtons);
        refreshTapeButtons();

        // "New image…": the inline create-empty-image form on the Images tab.
        wireCreateImageForm();

        // Clicking the small control-bar zone opens the file picker.
        wireZone(zone, input);
        // The Paper Tapes tab has its own small zone restricted to .ptap.
        wireZone(ptapZone, ptapInput, isPtap);

        // Delete control: erases an image the operator imported from this
        // browser after a confirmation. Only imported images can be deleted.
        // (Unmount lives on the Drive Assignment rows, next to the drive it
        // affects; the library no longer carries a separate Unmount button.)
        var mountedSelect = document.getElementById("mounted-select");
        var mountedDelete = document.getElementById("mounted-delete");
        if (mountedSelect) {
            mountedSelect.addEventListener("change", function () {
                refreshDeleteButton();
                refreshImageInfo();
                refreshResetButtons();
                refreshDownloadButton();
                updateAssignStates();
            });
        }
        if (mountedSelect && mountedDelete) {
            mountedDelete.addEventListener("click", function () {
                var url = mountedSelect.value;
                var bound = (url && bindingsByUrl()[url]) || [];
                if (canDeleteImage(url) && !bound.length) openDeleteDialog(url);
            });
        }

        // A shortened entry must stay readable from the CLOSED control: every
        // Storage list mirrors the full label of its selection into its own
        // tooltip, on rebuild (the refresh functions) and on every change.
        ["mounted-select", "downLoadSelect", "ptr"].forEach(function (id) {
            var sel = document.getElementById(id);
            if (!sel) return;
            sel.addEventListener("change", function () { syncSelectTitle(sel); });
            syncSelectTitle(sel);
        });

        // Drive Assignment rows: selecting an image and a device only PREPARES
        // the assignment; Mount applies it (a click handler per row keeps the
        // slot index in the closure). A size mismatch disables Mount and the
        // operator must take the explicit "Assign anyway" path.
        buildAssignDeviceLists();
        // Load the shipped-media inventory once (media/manifest.json, read by
        // QuickBoot) so the row dropdowns gain their separate "Shipped" group.
        // Until it resolves the rows simply show the Library group; creating an
        // image waits for the same promise (see loadShippedMedia).
        loadShippedMedia();
        for (var slot = 1; slot <= ASSIGN_SLOTS; slot++) {
            (function (n) {
                var row = assignRow(n);
                if (row.image) row.image.addEventListener("change", function () {
                    // A shipped medium claims its free drive right away, so the
                    // operator's next step is Mount, not hunting for a device.
                    autoAssignChosen();
                    updateAssignStates();
                });
                if (row.device) row.device.addEventListener("change", updateAssignStates);
                if (row.toggle) {
                    row.toggle.addEventListener("click", function () {
                        var url = row.image ? row.image.value : "";
                        if (!url) return;
                        // The label IS the state: Unmount releases a drive the
                        // row holds, Eject takes a loaded-but-unbound medium out
                        // (the stored copy stays).
                        if (row.toggle.textContent === "Unmount") {
                            runStorageLifecycle(function () {
                                // Re-read bindings only after owning the lock:
                                // a restore or assignment may have completed
                                // while this click waited in the FIFO queue.
                                var boundHere = bindingsByUrl()[url] || [];
                                if (boundHere.length &&
                                    typeof MountMap !== "undefined" &&
                                    typeof MountMap.removeByUrl === "function") {
                                    MountMap.removeByUrl(url);
                                    if (typeof MountMap.save === "function") {
                                        MountMap.save(typeof window !== "undefined"
                                            ? window.localStorage : null);
                                    }
                                }
                                removeMounted(url);
                                boundHere.forEach(forgetDriveMounts);
                                if (row.device) row.device.value = "";
                                updateAssignStates();
                            }, row.toggle).catch(function () {});
                            return;
                        }
                        if (row.toggle.textContent === "Eject") {
                            runStorageLifecycle(function () {
                                // Eject is valid only if no drive was assigned
                                // when this operation acquired the lock.
                                if ((bindingsByUrl()[url] || []).length) {
                                    throw new Error("The image became assigned before Eject completed");
                                }
                                removeMounted(url);
                            }, row.toggle).catch(function () {});
                            return;
                        }
                        applyAssignment(n, false);
                    });
                }
                if (row.anyway) {
                    row.anyway.addEventListener("click", function () {
                        applyAssignment(n, true);
                    });
                }
                if (row.boot) {
                    row.boot.addEventListener("click", function () { bootAssignment(n); });
                }
            })(slot);
        }

        // The mounted-image list is built from DataLoader, but images can arrive
        // AFTER it was built: a restored state mounts the payload it carries
        // inline asynchronously, and QuickBoot fetches its boot disk in the
        // background. Rebuild the list whenever the operator opens Storage, so
        // the page never claims the machine has no disks while the guest is
        // running from one. switchPage() announces every page change.
        if (typeof document.addEventListener === "function") {
            document.addEventListener("yapdp:pagechange", function (e) {
                if (!e || !e.detail || e.detail.page !== "storage") return;
                refreshMountedList();
            });
        }

        // ------------------------------------------------------------------
        // Full-window drop overlay.
        // While a file drag is in progress anywhere over the Storage page,
        // show a large drop target on top of the whole UI; hide it as soon as
        // the drag leaves the window or the mouse is released. On any other
        // page the drag is left to the browser (the "not allowed" cursor), so
        // no drop affordance appears where mounting is not the current task.
        // ------------------------------------------------------------------
        var dragDepth = 0;

        function showOverlay() {
            if (overlay) overlay.classList.add("visible");
        }
        function hideOverlay() {
            if (overlay) overlay.classList.remove("visible");
            dragDepth = 0;
        }
        function hasFiles(e) {
            var dt = e.dataTransfer;
            if (!dt || !dt.types) return false;
            return Array.prototype.indexOf.call(dt.types, "Files") !== -1;
        }

        window.addEventListener("dragenter", function (e) {
            if (!hasFiles(e) || !storagePageActive()) return;
            e.preventDefault();
            dragDepth++;
            showOverlay();
        });
        window.addEventListener("dragover", function (e) {
            if (!hasFiles(e) || !storagePageActive()) return;
            e.preventDefault(); // required to allow the drop
        });
        window.addEventListener("dragleave", function (e) {
            if (dragDepth > 0) dragDepth--;
            if (dragDepth === 0) hideOverlay();
        });
        window.addEventListener("drop", function (e) {
            if (!hasFiles(e)) return;
            // Never let the browser open the dropped file itself; on pages
            // other than Storage the drop is simply ignored.
            e.preventDefault();
            hideOverlay();
            if (storagePageActive()) {
                processFiles(e.dataTransfer && e.dataTransfer.files);
            }
        });
        window.addEventListener("dragend", function (e) {
            e.preventDefault();
            hideOverlay();
        });
    }

    // The rule and the list builder, on window for the unit test
    // (tests/export-list.test.js) — the same kind of seam the VT52 marker
    // parser has (window.vt52MarkerVars). The page never reads it; the
    // userImages map is handed out so a test can mount an image "by hand" the
    // way a drag & drop would.
    if (typeof window !== "undefined") {
        // Startup readiness seam for snapshot restore. A restore may begin
        // before IndexedDB has handed back the user's images; racing a storage
        // read against a disk check produced a spurious "different build".
        // The timeout keeps a wedged IndexedDB from blocking restore forever.
        window.__yapdpImagesReady = {
            whenReady: function (timeoutMs) {
                if (!imagesReady) return Promise.resolve();
                var limit = (typeof timeoutMs === "number") ? timeoutMs : 2000;
                return Promise.race([
                    imagesReady.promise,
                    new Promise(function (resolve) { setTimeout(resolve, limit); })
                ]);
            }
        };
        // Create a blank disk/tape image (same scope as an import: library
        // only, never a mount). Published for the VM/e2e harnesses.
        window.__yapdpCreateEmptyImage = createEmptyImage;
        window.yapdpExportList = {
            exportableUrls: exportableUrls,
            diskImageUrls: diskImageUrls,
            // Label policy of the Storage lists: the name is shortened to a
            // fixed budget so the page geometry cannot follow the data.
            shortImageName: shortImageName,
            // Label / grouping / automatic-drive policy of the Drive
            // Assignments menu, published for the unit tests:
            //   mediaDisplayName       — "Unix V5 · RK05" or the bare file name
            //   groupShippedByCategory — the optgroup order (pure)
            //   drivePrefixForFormat / pickAutoDrive — format → free drive
            mediaDisplayName: mediaDisplayName,
            imageDisplayName: imageDisplayName,
            // BOOT gate of the Drive Assignments rows (pure policy):
            // "bootable": true on the medium's metadata is required.
            isBootableImage: isBootableImage,
            groupShippedByCategory: groupShippedByCategory,
            drivePrefixForFormat: drivePrefixForFormat,
            pickAutoDrive: pickAutoDrive,
            refreshExportList: refreshExportList,
            // Rebuild the "Mounted images" select. Snapshots calls this after a
            // restore: the images it mounts arrive after init() already filled
            // the list, so the page would otherwise show none of them.
            refreshMountedList: refreshMountedList,
            userImages: userImages,
            // Paper-tape image controls (STORAGE | PAPER TAPES): ownership
            // rule, button state and the download/delete actions.
            tapeUrlForValue: tapeUrlForValue,
            selectedTapeUrl: selectedTapeUrl,
            canDeleteTape: canDeleteTape,
            refreshTapeButtons: refreshTapeButtons,
            downloadTapeImage: downloadTapeImage,
            deleteTape: deleteTape,
            // Service mode: erase the operator's stored images (see
            // clearAllImages above). Resolves with how many were unmounted.
            clearAll: clearAllImages
        };
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", init);
    } else {
        init();
    }
})();
