// DiskStore — persistent write-back cache for disk/tape images
// ================================================================
// Persists modified cache blocks to IndexedDB so that guest-OS writes
// (files created, disks re-partitioned, configs saved) survive a page
// reload. Only blocks actually written by the guest are stored — the
// base image is still fetched from the network on every launch and the
// saved dirty blocks are overlaid on top of it.
//
// Moved out verbatim (refactor): DiskStore is NOT a device — it is the
// write-back layer shared by every machine stack (the browser machine
// and the headless tools). Loaded BEFORE the machine layer in
// pdp11.html; tests import it directly.
//
// Design notes:
// - Device control blocks (rkControlBlock etc.) live inside per-device
//   IIFEs, so DiskStore keeps its own registry: url -> { controlBlock,
//   dirty:Set }. diskIO() reports writes via markDirty().
// - fetchBlock() consults DiskStore BEFORE the network/DataLoader path
//   so a saved block always wins over the pristine base image.
// - Every saved block is tagged with the SHA-256 identity of the
//   DECOMPRESSED image payload (src/imagefingerprint.js), not a hand-maintained
//   constant or the compressed transport representation. Repacking the same
//   image therefore preserves identity; changing the payload invalidates stale
//   blocks. An image whose bytes are unknown has no identity and keeps the
//   permissive unknown-identity behaviour.
// - IndexedDB is used only when available (browser, Tauri WebView).
//   In pure Node test contexts (no indexedDB) DiskStore degrades to a
//   no-op that keeps state in memory only.
//
// Public API:
//   markDirty(controlBlock, block) — record a written block
//   flushAll()                     — persist all dirty blocks to IDB
//   flush(url)                     — persist dirty blocks of one image
//   getBlock(url, block)           — saved block bytes or undefined
//   hasDirty(url)                  — true if image has unsaved writes
//   listDirty()                    — urls with saved/unsaved changes
//   clear(url)                     — discard saved blocks of one image
//   clearAll()                     — discard all saved blocks
//   init()                         — open IDB, load saved-block index
// ================================================================
var DiskStore = (() => {
    "use strict";

    const DB_NAME = "yapdp-diskstore";
    const DB_STORE = "blocks";

    // url -> SHA-256 of the decompressed image payload (null when the bytes
    // were never seen). Registering the canonical identity makes the cache
    // self-invalidating when the actual payload changes, independent of how
    // the image was compressed (see getBlock/restoreOverlay).
    const fingerprints = new Map();

    function fingerprintOf(url) {
        var fp = fingerprints.get(url);
        return (fp === undefined) ? null : fp;
    }

    function matchOk(saved, current) {
        // An overlay/cache block is safe only when both sides agree on
        // identity, or both sides are unknown. A known-vs-unknown pair cannot
        // establish that the bytes match; treating it as a match could let a
        // pre-0.4.0 FNV or identity-less IndexedDB block corrupt the guest.
        if (saved == null || current == null) return saved == null && current == null;

        var F = (typeof ImageFingerprint !== "undefined") ? ImageFingerprint : null;
        if (F && typeof F.matches === "function") return F.matches(saved, current);
        // No fingerprint module: fall back to strict equality so an unknown
        // module never silently accepts a foreign cache.
        return String(saved) === String(current);
    }

    // Record the canonical SHA-256 identity of the decompressed payload for
    // `url`. A null identity leaves any previous value alone: "we did not
    // learn the identity this time" is not "the identity changed".
    function registerImage(url, fingerprint) {
        if (!url || fingerprint == null) return;
        fingerprints.set(url, String(fingerprint));
    }

    let dbPromise = null;
    let db = null;

    // url -> { controlBlock, dirty:Set(block) } — writes not yet flushed
    const pending = new Map();
    // url -> Set(block) — blocks known to be saved in IDB (loaded at init)
    const savedIndex = new Map();

    let flushTimer = null;

    // --- IndexedDB plumbing (mirrors dragdrop.js) ---

    // A wedged IndexedDB must never freeze the MACHINE. A snapshot restore
    // awaits clearAll() and restoreOverlay(), and an open request that never
    // settles — a name still held by an abandoned document, a delete left
    // pending after a page was navigated away mid-open — would leave the guest
    // frozen behind the "Restoring…" toast with nothing to click. `blocked`
    // and this timeout both drop the store to memory-only for the session,
    // the same way the image-readiness seam bounds its own wait.
    const DB_OPEN_TIMEOUT_MS = 4000;

    // A harness may load this module without the timer globals (tests/diskstore
    // .test.js runs it in a bare VM context), so both halves are optional: no
    // timer simply means "wait for the open like before".
    function armTimer(fn, ms) {
        return (typeof setTimeout === "function") ? setTimeout(fn, ms) : null;
    }

    function disarmTimer(timer) {
        if (timer != null && typeof clearTimeout === "function") clearTimeout(timer);
    }

    function openDB() {
        if (dbPromise) return dbPromise;
        if (typeof indexedDB === "undefined") {
            dbPromise = Promise.resolve(null);
            return dbPromise;
        }
        dbPromise = new Promise((resolve) => {
            let settled = false;
            const settle = (value) => {
                if (settled) return;
                settled = true;
                disarmTimer(timer);
                db = value;
                resolve(value);
            };
            const timer = armTimer(() => settle(null), DB_OPEN_TIMEOUT_MS);
            let req = null;
            try {
                req = indexedDB.open(DB_NAME, 1);
            } catch (e) {
                settle(null);
                return;
            }
            req.onupgradeneeded = () => {
                if (!req.result.objectStoreNames.contains(DB_STORE)) {
                    req.result.createObjectStore(DB_STORE);
                }
            };
            req.onsuccess = () => {
                // A connection granted after the fallback fired is not ours to
                // keep: the store already runs memory-only for this session.
                if (settled) {
                    try { req.result.close(); } catch (e) { /* already closed */ }
                    return;
                }
                settle(req.result);
            };
            req.onerror = () => settle(null);
            req.onblocked = () => settle(null);
        });
        return dbPromise;
    }

    function dbPut(key, value) {
        return openDB().then((d) => {
            if (!d) return Promise.resolve();
            return new Promise((resolve) => {
                const tx = d.transaction(DB_STORE, "readwrite");
                tx.objectStore(DB_STORE).put(value, key);
                tx.oncomplete = resolve;
                tx.onerror = resolve;
            });
        });
    }

    function dbGet(key) {
        return openDB().then((d) => {
            if (!d) return Promise.resolve(undefined);
            return new Promise((resolve) => {
                const tx = d.transaction(DB_STORE, "readonly");
                const req = tx.objectStore(DB_STORE).get(key);
                req.onsuccess = () => resolve(req.result);
                req.onerror = () => resolve(undefined);
            });
        });
    }

    // Read every IndexedDB-backed block for one overlay capture in a SINGLE
    // readonly transaction. A per-block sequence of transactions is not a
    // stable snapshot: clear(url) could commit between two awaited reads and
    // leave an export with only part of the overlay. IndexedDB gives this
    // transaction one consistent view relative to later readwrite clears.
    function getBlocksSnapshot(requests) {
        if (!requests || requests.length === 0) return Promise.resolve({});
        return openDB().then((d) => {
            if (!d) return {};
            return new Promise((resolve) => {
                let tx;
                try {
                    tx = d.transaction(DB_STORE, "readonly");
                } catch (err) {
                    resolve({});
                    return;
                }
                const out = {};
                let remaining = requests.length;
                let settled = false;
                const finishOne = () => {
                    remaining--;
                    if (remaining <= 0 && !settled) {
                        settled = true;
                        resolve(out);
                    }
                };
                tx.onerror = tx.onabort = () => {
                    if (!settled) {
                        settled = true;
                        resolve(out);
                    }
                };
                const store = tx.objectStore(DB_STORE);
                requests.forEach((item) => {
                    let req;
                    try {
                        req = store.get(blockKey(item.url, item.block));
                    } catch (err) {
                        finishOne();
                        return;
                    }
                    req.onsuccess = () => {
                        const payload = req.result;
                        if (payload && matchOk(payload.v, item.fingerprint)) {
                            let byUrl = out[item.url];
                            if (!byUrl) byUrl = out[item.url] = {};
                            byUrl[item.block] = new Uint8Array(payload.b);
                        }
                        finishOne();
                    };
                    req.onerror = finishOne;
                });
            });
        });
    }

    function dbDelete(key) {
        return openDB().then((d) => {
            if (!d) return Promise.resolve();
            return new Promise((resolve) => {
                const tx = d.transaction(DB_STORE, "readwrite");
                tx.objectStore(DB_STORE).delete(key);
                tx.oncomplete = resolve;
                tx.onerror = resolve;
            });
        });
    }

    function dbGetAllKeys() {
        return openDB().then((d) => {
            if (!d) return Promise.resolve([]);
            return new Promise((resolve, reject) => {
                let req;
                try {
                    req = d.transaction(DB_STORE, "readonly").objectStore(DB_STORE).getAllKeys();
                } catch (err) { reject(err); return; }
                req.onsuccess = () => resolve(req.result || []);
                req.onerror = () => reject(req.error || new Error("DiskStore key listing failed"));
            });
        });
    }

    // --- Key helpers ---
    // Each saved block is stored under "url::block"; a per-image record
    // under "url::meta" carries the image fingerprint for staleness checks.
    function blockKey(url, block) { return url + "::" + block; }
    function metaKey(url) { return url + "::meta"; }

    // --- Core operations ---

    // Record a written block. Called from diskIO() on every OP_WRITE;
    // the Set deduplicates so repeated writes to the same block are cheap.
    function markDirty(controlBlock, block) {
        const url = controlBlock.url;
        let entry = pending.get(url);
        if (!entry) {
            entry = { controlBlock, dirty: new Set() };
            pending.set(url, entry);
        }
        entry.dirty.add(block);
        ensureFlushTimer();
    }

    // Start a lazy periodic flush; also flush on page hide (best-effort).
    function ensureFlushTimer() {
        if (flushTimer) return;
        flushTimer = setInterval(() => { flushAll(); }, 30000);
        if (typeof window !== "undefined" && window.addEventListener) {
            window.addEventListener("pagehide", () => {
                // A snapshot restore reloads the page to roll RAM AND the
                // disk overlay back to the snapshot's generation. Flushing
                // here would race the restore: the old page's IDB writes
                // (newer generation) can land AFTER restoreOverlay() in the
                // new page and re-corrupt the disk. Skip the flush while a
                // restore is pending — the writes made after the snapshot
                // are meant to be discarded anyway.
                if (typeof sessionStorage !== "undefined") {
                    try {
                        if (sessionStorage.getItem("yapdp.restore-pending")) return;
                    } catch (e) { /* ignore */ }
                }
                flushAll();
            });
        }
    }

    // Serialize a cache block (Uint16Array of IO_BLOCKSIZE/2 words) to
    // the exact byte size of the on-disk block (IO_BLOCKSIZE bytes).
    function blockToBytes(u16) {
        const bytes = new Uint8Array(u16.length * 2);
        for (let i = 0; i < u16.length; i++) {
            bytes[i * 2] = u16[i] & 0xFF;
            bytes[i * 2 + 1] = (u16[i] >>> 8) & 0xFF;
        }
        return bytes;
    }

    // Persist all dirty blocks of one image. Resolves true when anything
    // was written (or the write was at least attempted), false when the
    // image has no dirty blocks.
    function flush(url) {
        const entry = pending.get(url);
        if (!entry || entry.dirty.size === 0) return Promise.resolve(false);
        const { controlBlock, dirty } = entry;

        const fp = fingerprintOf(url);
        const writes = [];
        dirty.forEach((block) => {
            const cacheBlock = controlBlock.cache[block];
            if (cacheBlock !== undefined) {
                const payload = {
                    v: fp,
                    b: blockToBytes(cacheBlock).buffer,
                    t: Date.now()
                };
                writes.push(dbPut(blockKey(url, block), payload));
                let set = savedIndex.get(url);
                if (!set) { set = new Set(); savedIndex.set(url, set); }
                set.add(block);
            }
        });
        dirty.clear();

        writes.push(dbPut(metaKey(url), {
            v: fp,
            t: Date.now(),
            blocks: Array.from(savedIndex.get(url) || []),
            // Where these blocks came from; see restoreOverlay() below.
            origin: originOf(url)
        }));

        return Promise.all(writes).then(() => true);
    }

    // Persist all images with pending writes.
    function flushAll() {
        const urls = Array.from(pending.keys());
        return Promise.all(urls.map(flush)).then(() => {});
    }

    // Return the saved bytes of a block (Uint8Array) or undefined when
    // nothing is saved, the image changed under it, or IDB is unavailable.
    // The fingerprint recorded with the block must still describe the image
    // currently loaded: a block saved from a different build of the disk is
    // exactly the corruption this guards against.
    function getBlock(url, block) {
        return dbGet(blockKey(url, block)).then((payload) => {
            if (!payload) return undefined;
            if (!matchOk(payload.v, fingerprintOf(url))) return undefined;
            return new Uint8Array(payload.b);
        });
    }

    function hasDirty(url) {
        const entry = pending.get(url);
        return !!(entry && entry.dirty.size > 0);
    }

    // Urls that have saved changes (either pending in memory or in IDB).
    function listDirty() {
        const urls = new Set();
        pending.forEach((entry, url) => {
            if (entry.dirty.size > 0) urls.add(url);
        });
        savedIndex.forEach((set, url) => {
            if (set.size > 0) urls.add(url);
        });
        return Array.from(urls).sort();
    }

    function dirtyBlockCount(url) {
        const saved = savedIndex.get(url);
        return saved ? saved.size : 0;
    }

    // Saved block numbers of one image — used by the export path to overlay
    // the persisted write-back blocks onto the pristine base image.
    function blocksFor(url) {
        const saved = savedIndex.get(url);
        return saved ? Array.from(saved) : [];
    }

    // Blocks that differ from the pristine image: saved in IDB PLUS the ones
    // still pending in memory. dirtyBlockCount() reports the saved set only, so
    // the Storage "Export image" label needs this union to stay truthful
    // between a guest write and the next flush.
    function changedBlockCount(url) {
        const set = new Set();
        const saved = savedIndex.get(url);
        if (saved) saved.forEach((b) => set.add(b));
        const entry = pending.get(url);
        if (entry) entry.dirty.forEach((b) => set.add(b));
        return set.size;
    }

    // Discard saved changes for one image (both IDB and in-memory index).
    function clear(url) {
        return openDB().then((d) => {
            if (!d) {
                const entry = pending.get(url);
                if (entry) entry.dirty.clear();
                savedIndex.delete(url);
                origins.delete(url);
                return;
            }
            return dbGetAllKeys().then((keys) => new Promise((resolve, reject) => {
                let tx;
                try {
                    tx = d.transaction(DB_STORE, "readwrite");
                    const store = tx.objectStore(DB_STORE);
                    keys.forEach((key) => {
                        if (key === url || String(key).indexOf(url + "::") === 0) store.delete(key);
                    });
                } catch (err) { reject(err); return; }
                tx.oncomplete = () => {
                    const entry = pending.get(url);
                    if (entry) entry.dirty.clear();
                    savedIndex.delete(url);
                    origins.delete(url);
                    resolve();
                };
                tx.onerror = () => reject(tx.error || new Error("Disk overlay deletion failed"));
                tx.onabort = () => reject(tx.error || new Error("Disk overlay deletion aborted"));
            }));
        });
    }

    function clearAll() {
        return openDB().then((d) => {
            if (!d) {
                pending.forEach((entry) => entry.dirty.clear());
                savedIndex.clear();
                origins.clear();
                return;
            }
            return new Promise((resolve, reject) => {
                let tx;
                try {
                    tx = d.transaction(DB_STORE, "readwrite");
                    tx.objectStore(DB_STORE).clear();
                } catch (err) {
                    reject(err);
                    return;
                }
                tx.oncomplete = () => {
                    pending.forEach((entry) => entry.dirty.clear());
                    savedIndex.clear();
                    origins.clear();
                    resolve();
                };
                tx.onerror = () => reject(tx.error || new Error("Disk overlay clear-all failed"));
                tx.onabort = () => reject(tx.error || new Error("Disk overlay clear-all aborted"));
            });
        });
    }

    // Open IDB and rebuild the in-memory index of saved blocks. Safe to
    // call repeatedly; resolves when the index is ready.
    function init() {
        return openDB().then((d) => {
            if (!d) return;
            return dbGetAllKeys().then((keys) => {
                keys.forEach((key) => {
                    const sep = key.indexOf("::");
                    if (sep === -1) return;
                    const url = key.slice(0, sep);
                    const rest = key.slice(sep + 2);
                    if (rest === "meta") return;
                    const block = parseInt(rest, 10);
                    if (isNaN(block)) return;
                    let set = savedIndex.get(url);
                    if (!set) { set = new Set(); savedIndex.set(url, set); }
                    set.add(block);
                });
                // The origin of each image's overlay lives in its meta record,
                // not in the block keys: read it back so "changes from a shared
                // state" survives a reload instead of being a session-only fact.
                return Promise.all(Array.from(savedIndex.keys()).map((url) =>
                    dbGet(metaKey(url)).then((meta) => {
                        if (meta && meta.origin) origins.set(url, String(meta.origin));
                    })
                ));
            });
        });
    }

    // url -> origin of the blocks saved for it: "state" when they came from an
    // imported/shared machine state, absent when the guest wrote them itself.
    // Kept in memory and written into the per-image meta record, so the Storage
    // UI can say "changes from a shared state" and the existing Reset offer
    // clears them like any other.
    const origins = new Map();

    function originOf(url) {
        const o = origins.get(url);
        return o === undefined ? null : o;
    }

    // Mark an image's overlay as coming from a shared state. Called before
    // restoreOverlay() writes the state's blocks.
    function markOrigin(url, origin) {
        if (!url) return;
        if (origin == null) origins.delete(url);
        else origins.set(url, String(origin));
    }

    // --- State support: disk overlay capture/rollback ---
    // A machine snapshot freezes CPU+RAM at time T; for the restored guest
    // to see a CONSISTENT filesystem, the disk overlay must also go back to
    // T. Otherwise the kernel's in-RAM superblock (T) gets written over
    // newer disk data (T+delta) -> "bad free count" / "file system full".
    // captureOverlay() records every block that differs from the pristine
    // base image (latest bytes from the device cache, falling back to the
    // saved IDB copy); restoreOverlay() replaces the live overlay with a
    // captured one, discarding writes made after the snapshot.

    // Capture the full write-back overlay of every image with changes.
    async function captureOverlay() {
        const urls = new Set();
        pending.forEach((entry, url) => { if (entry.dirty.size > 0) urls.add(url); });
        savedIndex.forEach((set, url) => { if (set.size > 0) urls.add(url); });

        // Freeze overlay membership, image identities and cache-resident bytes
        // synchronously before any IndexedDB work can yield to the host.
        const captures = [];
        const idbRequests = [];
        for (const url of urls) {
            const entry = pending.get(url);
            const cb = entry ? entry.controlBlock : null;
            const wanted = new Set(savedIndex.get(url) || []);
            if (entry) entry.dirty.forEach((b) => wanted.add(b));
            const capture = { url, fingerprint: fingerprintOf(url), blocks: {} };
            captures.push(capture);
            for (const b of wanted) {
                if (cb && cb.cache && cb.cache[b] !== undefined) {
                    const bytes = blockToBytes(cb.cache[b]);
                    if (bytes.length > 0) capture.blocks[b] = bytes;
                } else {
                    idbRequests.push({
                        url,
                        block: b,
                        fingerprint: capture.fingerprint
                    });
                }
            }
        }

        // All IDB-backed blocks share one readonly transaction. A concurrent
        // clear is ordered after this transaction rather than being able to
        // erase later blocks between sequential awaits.
        const saved = await getBlocksSnapshot(idbRequests);
        idbRequests.forEach((item) => {
            const bytes = saved[item.url] && saved[item.url][item.block];
            if (bytes && bytes.length > 0) {
                const capture = captures.find((candidate) => candidate.url === item.url);
                if (capture) capture.blocks[item.block] = bytes;
            }
        });

        const out = {};
        captures.forEach((capture) => {
            if (Object.keys(capture.blocks).length > 0) {
                out[capture.url] = {
                    v: capture.fingerprint,
                    blocks: capture.blocks
                };
            }
        });
        return out;
    }

    // Block bytes reach us in one of three shapes, and only one of them is a
    // Uint8Array:
    //   - Uint8Array   from IndexedDB's structured clone (a snapshot taken and
    //                  restored in the same browser);
    //   - Array        from a .state container written by this build (the
    //                  serialiser stores blocks as plain byte arrays);
    //   - plain object from an OLDER .state container, where JSON.stringify
    //                  turned a Uint8Array into {"0":..,"1":..}.
    // new Uint8Array(obj) reads an OBJECT as a length and yields an EMPTY
    // block — silently zeroing every restored sector (the "disk fell off"
    // after export/import). Convert by shape instead.
    function overlayBlockBytes(v) {
        if (v instanceof Uint8Array) return new Uint8Array(v);
        if (v instanceof ArrayBuffer) return new Uint8Array(v.slice(0));
        if (Array.isArray(v)) return Uint8Array.from(v);
        if (v && typeof v === "object") return new Uint8Array(Object.values(v));
        return new Uint8Array(0);
    }

    // Roll the disk overlay back to a captured snapshot's generation:
    // discard every block saved since the snapshot and write the snapshot's
    // own blocks instead. Live device caches are invalidated so the next
    // read re-fetches the restored bytes. Never rejects — a failing overlay
    // restore must not leave the machine half-restored.
    async function restoreOverlay(overlay) {
        if (!overlay || typeof overlay !== "object") return;
        for (const url of Object.keys(overlay)) {
            try {
                const rec = overlay[url];
                if (!rec || typeof rec.blocks !== "object") continue;
                // The bundled media images changed since the snapshot: its
                // blocks belong to a different disk. Ignore the overlay.
                if (!matchOk(rec.v, fingerprintOf(url))) continue;
                const entry = pending.get(url);
                const cb = entry ? entry.controlBlock : null;
                // clear() drops the old blocks AND their origin (Reset must
                // clear a claim, not just data) — so the overlay's own origin
                // is set AFTER the clear, or we would erase what we just read.
                await clear(url);
                markOrigin(url, rec.origin || null);
                if (cb && cb.cache) cb.cache.length = 0;
                const writes = [];
                const set = new Set();
                for (const b of Object.keys(rec.blocks)) {
                    const block = parseInt(b, 10);
                    if (!isFinite(block)) continue;
                    const bytes = overlayBlockBytes(rec.blocks[b]); // copy
                    writes.push(dbPut(blockKey(url, block), {
                        v: fingerprintOf(url), b: bytes.buffer, t: Date.now()
                    }));
                    set.add(block);
                }
                writes.push(dbPut(metaKey(url), {
                    v: fingerprintOf(url), t: Date.now(), blocks: Array.from(set),
                    // Remember where these blocks came from. A state imported
                    // from somebody else's link leaves its writes on the user's
                    // disk; the UI can then SAY so ("changes from a shared
                    // state") and offer the reset that already exists. Absent
                    // means the guest made these writes itself.
                    origin: originOf(url)
                }));
                await Promise.all(writes);
                savedIndex.set(url, set);
            } catch (err) {
                console.warn("DiskStore.restoreOverlay: failed for " + url, err);
                if (typeof window.__yapdpReportWarning === "function") {
                    window.__yapdpReportWarning("Could not restore disk overlay for " + url, "restore-overlay");
                }
            }
        }
    }

    return {
        markDirty,
        flush,
        flushAll,
        getBlock,
        captureOverlay,
        restoreOverlay,
        hasDirty,
        listDirty,
        dirtyBlockCount,
        blocksFor,
        changedBlockCount,
        clear,
        clearAll,
        init,
        // Image identity: register what was just fetched, ask what is known.
        registerImage,
        fingerprintOf,
        // Where a saved overlay came from ("state" for a shared state).
        markOrigin,
        originOf
    };
})();

// Node export for tests (browser: plain global, loaded before the machine layer).
if (typeof module !== "undefined" && module.exports) {
    module.exports = DiskStore;
}
