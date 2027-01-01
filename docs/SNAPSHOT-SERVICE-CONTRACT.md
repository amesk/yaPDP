# Snapshot Service contract (proposed)

Date: 2027-01-01  
Scope: architectural contract for extracting snapshot orchestration from `src/snapshots.js`. This document describes the behavior already characterized by the current implementation and the compatibility requirements for a future extraction. It does not authorize a format change or an immediate broad refactor.

## 1. Boundary and ownership

The Snapshot Service owns the orchestration of a machine-state capture or restore: ordering, quiescence, ownership of captured data, mutation barriers, failure semantics and final run-state release.

It must not own browser-specific mechanisms. Those remain host adapters:

- **Machine/runtime adapter:** CPU and RAM access, device snapshots/restoration, run-state control, scheduler/pause lease, disk-I/O drain and dirty-provider flush.
- **Media adapter:** mounted-media inventory, image bytes and fingerprints, local-image adoption, image loading/readiness, provider registration, drive-binding table and drive-mechanics reconciliation.
- **Overlay adapter:** DiskStore capture, clear and restore operations, including IndexedDB transaction semantics.
- **Presentation adapter:** panel, terminal, paper tape, tape reader, printer, page selection and UI refresh snapshots/restoration. The service calls semantic ports; it must not access DOM nodes.
- **Codec adapter:** memory compression/decompression and state-container/envelope encoding/decoding (zstd/gzip and platform streams).
- **Persistence adapter:** snapshot-record storage, retention, import/export destinations and browser storage.
- **Policy/UI adapter:** compatibility prompts, incompatible-image decisions and operator notifications.

The existing `SnapshotStore` remains the compatibility facade for current callers while implementation is extracted behind it. The serialized snapshot schema, container manifest, resource identifiers and legacy-field semantics remain unchanged.

## 2. Capture contract

A capture produces an owned snapshot payload representing one guest-machine instant, then optionally persists or serializes it.

Required ordering:

1. Acquire a temporary capture pause lease. It must freeze guest scheduler time and pause-aware device timers without rewriting the operator's persisted pause preference or the guest's RUN/WAIT/HALT state.
2. While the lease is held, drain in-flight disk-provider work and dispatch its CPU-context completion callbacks; then flush dirty DiskService blocks through their providers into DiskStore. A completion may wake WAIT, so sample the CPU run state only after this drain.
3. At the capture boundary, synchronously sample CPU registers/run state, RAM, device registers, mounted-media list and fingerprints, mount bindings, configuration, panel state and presentation/peripheral state.
4. Every mutable byte buffer or mutable state object crossing the boundary must become capture-owned: copy RAM, embedded image bytes, resident overlay blocks and cache-missing IndexedDB blocks. The IndexedDB portion of an overlay capture must use one readonly transaction for all missing blocks, so a concurrent clear cannot split the captured view across transactions.
5. Start asynchronous work only from these owned inputs: memory compression, overlay packaging and best-effort version-registry identity lookup. A registry lookup failure retains the legacy fingerprint identity rather than failing an otherwise valid capture.
6. Release the pause lease exactly once on success or any synchronous/asynchronous failure. No rejection may strand the guest paused by the temporary lease.

The guest-time pause does not freeze all host activity. Browser UI, IndexedDB persistence and media-library operations may continue. Correctness therefore comes from copying values and using transaction-consistent storage reads at the boundary, not from assuming that the whole browser is frozen.

Two existing output paths share this capture contract:

- `capture()/save()`: produce the snapshot object; after capture completes and the pause lease is released, persist it and apply retention policy.
- `exportBytes()`: produce the live-state container; keep the lease through asynchronous overlay/resource packaging and final compression/fallback, then release it.

Exporting an already stored snapshot is not a live capture and must not acquire a machine pause lease.

## 3. Restore contract

Restore has a preflight phase and a live-mutation phase. The distinction is mandatory.

### 3.1 Preflight

Before changing CPU registers, RAM, device registers or the active drive-binding table:

1. Decode/parse the input using host codecs and validate container/schema support.
2. Apply the existing newer-version policy (including operator confirmation where applicable).
3. Prepare embedded and external media: make embedded resources available, wait for the local image library to become ready, adopt matching local images where required, load required image versions and verify fingerprints/compatibility.
4. If preflight refuses or fails, do not mutate CPU/RAM/devices or replace MountMap. Media bytes may have been staged in DataLoader/provider caches as a preflight side effect; this is not a rollback guarantee.
5. Respect the caller's existing quiescence policy during preflight. The current QuickBoot state-link path and startup pending-state path quiesce the old guest before network/storage work. A direct `restore(snap)` call does not itself halt at entry: the old guest may continue during asynchronous media preflight. Preserve and make this distinction explicit during extraction; do not silently change it.

### 3.2 First-live-mutation barrier and application

Immediately before the first live-machine mutation:

1. Record the caller's prior CPU run state and force HALT.
2. Apply MountMap only when the snapshot actually carries the field. When present, it replaces the complete table (not merge); when absent, retain the local table for legacy snapshots.
3. Restore CPU registers without releasing the saved run state, restore RAM, then restore device registers.
4. Clear stale DiskStore overlays; register providers for restored media; apply the snapshot overlay against the restored media identity.
5. Reconcile drive mechanics before guest execution resumes.
6. Release the CPU run state using the snapshot's numeric `cpu.runState`; for older/minimal snapshots without that field, use the caller's pre-mutation run state. This is after RAM/devices/media/overlay and drive-mechanics restoration.
7. Restore the remaining synchronous panel, tape, terminal, printer and page/presentation state in the existing order in the same Promise continuation, before yielding to the event loop. The current implementation does not have an asynchronous presentation phase after CPU run-state assignment; preserve this ordering or change it only with focused scheduler-order tests.

Any error or rejection after the first live mutation is **fail-closed**: leave the CPU in HALT. This includes synchronous exceptions from the final presentation callbacks (panel, paper tape, tape reader, terminal, printer or page restoration), even though the current implementation temporarily assigns the restored CPU run state immediately before those callbacks. The outer restore failure handler must reassert HALT whenever mutation has started. Errors during preflight, before the mutation barrier, must not be converted into post-mutation HALT failures. The current restore is not atomic and does not roll back partially applied RAM, devices, bindings or overlays. Do not add rollback machinery without a separately demonstrated requirement and a designed transaction model.

A cancellation before the mutation barrier is equivalent to a preflight refusal. Once live mutation starts, cancellation must not resume the guest; it is treated as a post-mutation failure and remains HALTed. The current facade does not expose a general AbortSignal contract, so extraction must not claim cancellation support that does not exist.

### QuickBoot post-restore continuation

`SnapshotStore.loadFromUrl()` includes work after the state has already been applied: it may load the boot/preview image and then notify the caller. The QuickBoot state-link path must distinguish restore refusal/failure from a failure in that later preview workflow. Its `onApplied` callback marks the point at which the snapshot owns the CPU run state. Before that point, a failed operation may restore the caller's previous run state according to the existing policy; after that point, a preview/image failure must be reported without resuming the pre-restore guest state.

Regression coverage: `tests/quickboot-state-quiescence.test.js` — a post-restore preview failure must not resume the old guest. Production fix: `src/quickboot.js` tracks `stateApplied` and only invokes the previous-run-state recovery before snapshot application.

## 4. Current caller map

| Entry point / caller | Current behavior and required contract |
|---|---|
| `SnapshotStore.capture()` | Live capture; temporary pause lease, disk drain/flush, owned capture payload, asynchronous compression/overlay/version work, release on all paths. |
| `SnapshotStore.save()` | Calls capture, then persists the completed payload and prunes old records after the pause lease has been released. |
| `SnapshotStore.exportBytes()` | Live capture for a state container; keeps pause lease through asynchronous overlay/resource packaging and compression. |
| `tools/export-state-browser.js` | Calls the browser's `SnapshotStore.exportBytes()` through page evaluation; it is a consumer, not a second capture implementation. |
| Stored-snapshot export/share helpers | Operate on an already captured record or its serialized form; must not pause the live machine unless they explicitly request a fresh live capture. |
| `SnapshotStore.restore(snap)` / `restoreApply(snap)` | Direct restore facade. Version policy and media preflight precede the central HALT barrier. Direct callers may allow the old guest to run during preflight. `restoreApply` is also exposed for tests/integration. |
| `SnapshotStore.loadFromUrl()` → `applyStateBytes()` → `applyContainer()` → `restore()` | Fetches and decodes via host codecs; may apply the snapshot config profile or reload for a changed device set before restore. The final restore uses the same preflight and mutation barrier. |
| `QuickBoot.applyStateLink()` | Halts the old guest before fetching/preparing the state URL. On a refusal/failure before mutation, it conditionally restores the previous run state if the CPU is still HALT. After successful application, the snapshot run state wins. |
| Startup pending-state path in `SnapshotStore.init()` | Halts synchronously before async record lookup/config preparation and calls `restore()`; a config/device-set mismatch reloads before the actual restore. |
| `acceptSuppliedImage()` | After a refused preflight, verifies the operator-supplied bytes; halts before replacing DataLoader bytes, then retries restore. Success releases the snapshot run state; failure remains HALT. |
| Snapshot import | Decodes and stores a snapshot record; import alone is not a live-machine restore. |
| Snapshot list/rename/delete/System Reset | Persistence/UI operations only; no live capture/restore barrier unless they invoke one of the explicit operations above. |

## 5. Existing invariants and test evidence

The extraction must preserve the behavior already covered by the focused tests:

- `tests/snapshotstore.test.js`: capture/export failure cleanup, restore preflight ordering, MountMap replace-not-merge/legacy-absent behavior, media/provider/overlay restoration ordering, fail-closed behavior for both overlay rejection and late synchronous presentation callback failure (Tests 25 and 30), immutable embedded media capture and capture pause behavior.
- `tests/snapshot-supplied-image-quiescence.test.js`: halt before supplied media bytes replace the live DataLoader entry; successful retry and failed retry semantics.
- `tests/diskstore.test.js`: resident overlay bytes are copied at the boundary; cache-missing blocks are read consistently while an IndexedDB clear races.
- `tests/disk-callback-wait.test.js`: pending disk completion and WAIT-to-RUN sampling, dirty-block write-back and quiescence.
- `tests/emulation-control.test.js`: temporary pause leases compose with operator pause/resume intent.
- Tape reader, printer and terminal snapshot tests: pause-aware timers and synchronous snapshot/restore behavior.

Before extraction, compare every new port and orchestration step against these tests. Prefer tests at the service boundary plus adapter contract tests; do not weaken existing browser E2E coverage.

## 6. Explicitly separate follow-up

Terminal hardcopy text/scroll state is still coupled to a DOM textarea inside Terminal Core. That is a separate headless-Terminal task: move the logical hardcopy buffer and scroll state into Terminal Core and make the textarea a presentation adapter. Do not combine it with Snapshot Service extraction.

## 7. Extraction acceptance criteria

- Existing `SnapshotStore` public methods and observable Promise/result behavior remain compatible.
- Existing snapshot and container formats remain byte/schema compatible except for already accepted optional fields.
- Service orchestration has no DOM, IndexedDB, CompressionStream, fetch, localStorage or UI dependencies; those are injected ports/adapters.
- Capture pause lease and restore mutation barrier have single, explicit owners and deterministic cleanup/failure semantics.
- Caller-specific restore preflight quiescence is represented explicitly rather than hidden in global state.
- All existing tests and full CI (Node 20, Node 22 and all E2E suites) pass on the exact final HEAD.
- PR #252 remains unmerged until the user explicitly approves merging.
