# Snapshot Service contract (proposed)

Date: 2027-01-02  
Scope: contract and implementation record for the initial extraction of snapshot orchestration from `src/snapshots.js`. The first host-independent sequencing module is now implemented in `src/snapshot-service.js`; the browser-facing `SnapshotStore` facade and host adapters remain in `src/snapshots.js`. This does not authorize a format change or a broad persistence/UI refactor.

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


## 8. Minimal extraction seam (proposal)

The first extraction should be an orchestration module, not a rewrite of the persistence subsystem. Keep `SnapshotStore` as the browser-facing compatibility facade and inject the effects it currently reaches through globals.

The smallest useful service surface is two operations:

- `captureLiveState(options)`: acquire the capture lease, await the host's disk-quiescence/dirty-block preparation, sample an owned state payload, run the caller-supplied asynchronous finalization while the lease remains held, and release exactly once. The finalizer is where the facade performs the path-specific work: record compression/overlay/version assembly for `capture()/save()`, or embedded-resource collection/container packing/compression for `exportBytes()`. Persistence and download/share policy remain in the facade.
- `restoreLiveState(snapshot)`: run the non-mutating restore preflight, return the existing refusal result without crossing the mutation barrier when preflight declines, then own the ordered live mutation, final run-state release, presentation restoration, and fail-closed catch. The facade supplies host operations; the service owns their sequencing.

The service should receive a narrow port object rather than read browser globals. Its port groups are:

| Port group | Required operations |
|---|---|
| Capture lifecycle | acquire/release temporary pause lease; prepare capture by draining disk I/O and flushing dirty provider blocks; synchronously read the capture-owned machine/presentation payload; capture overlay and resolve optional media identities. |
| Restore preflight | wait for image-library readiness; stage/adopt/load required media; validate image identities and apply the existing compatibility/refusal policy. Staging bytes in host caches is allowed, but live CPU/RAM/devices/MountMap remain untouched. |
| Restore mutation | read current run state; force HALT; apply optional replace-not-merge MountMap; restore CPU, RAM and devices; clear old overlay; register providers and reconcile drive mechanics; apply snapshot overlay; set the restored run state. |
| Presentation restore | restore panel, paper tape, CCU/punch, tape reader, terminal, printer, restored-state notification, last-boot identity, page selection and mounted-list refresh in the currently characterized order. |
| Failure safety | force HALT after any error once the mutation barrier has been crossed. This operation must be synchronous and must not itself throw over the original restore error. |

The service should not know about IndexedDB, localStorage/sessionStorage, DOM nodes, URL/fetch, Web Audio, `CompressionStream`, `Response`, StateFrame/StateEnvelope encoding, filenames, downloads, clipboard, share sheets, dialogs or retention limits. Those are adapter/facade concerns. It may coordinate semantic ports whose implementations use those facilities.

Two details constrain the seam:

1. Capture finalization is path-specific and asynchronous. Do not force `capture()/save()` and `exportBytes()` into one serialized output format or move persistence into the service. The common service owns the lease and capture boundary; the facade owns the final artifact.
2. Restore has caller-owned preflight quiescence. The service must not silently halt every direct restore at entry: QuickBoot/startup currently quiesce before preflight, while direct `restore(snap)` may let the old guest run until media preflight completes. The service's central HALT barrier begins immediately before the first live mutation.

The initial extraction should preserve existing public facade signatures and Promise outcomes. Before moving code, add service-level tests for lease cleanup (including synchronous port throws), refusal before mutation, exact restore ordering, late presentation failure, and no-resume fail-closed behavior. Then move only the orchestration; leave browser adapters and format/persistence helpers in their current modules until independently justified.

This is a proposed seam, not an instruction to create a large generic framework. If a port cannot be tested independently or does not isolate a real host dependency, keep it out of the first extraction.


## 9. Source-to-port mapping (reviewed against current `src/snapshots.js`)

This table is the implementation map for the first extraction. It deliberately distinguishes orchestration from the operation behind each port.

| Current helper / path | Classification | First-service treatment |
|---|---|---|
| `beginCapturePause()` | Host lifecycle adapter | Inject `acquireCaptureLease()`; service owns exactly-once release on success and every failure path. Keep fallback behavior in adapter. |
| `prepareCapture()` | Host I/O adapter + orchestration precondition | Inject `prepareCaptureBoundary()` (disk I/O quiescence, callback dispatch, dirty-provider flush). Service awaits it while lease is held. |
| `captureMounted()`, `captureImageFingerprints()`, `captureCPU()`, `captureMemory()` | Runtime/media state readers | Inject synchronous/async read operations; service owns when each is sampled. |
| `captureConfig()`, `capturePanelState()`, `capturePage()`, terminal/tape/printer snapshot calls | Config/presentation state readers | Inject a single `capturePresentationState()`/configuration read port or narrow individual readers; keep DOM/window access in adapters. |
| `captureMountMap()`, `captureImageSources()`, `captureImageVersions()` | Media identity and metadata adapters | Inject reads. Keep URL resolution, registry lookup and image metadata policy outside the service. |
| `DiskStore.captureOverlay()` | Persistence adapter | Inject `captureOverlay()`; service only coordinates it with the capture boundary. |
| `capture()` Promise orchestration | Service responsibility | Move lease acquisition, prepare/drain, post-drain run-state sampling, synchronous payload sampling, parallel async payload completion, and release-on-all-paths. |
| `exportBytes()` capture prefix | Service responsibility | Reuse the same capture boundary and owned-payload contract; keep the different export finalizer in the facade. |
| `restore()` version compatibility / operator confirmation | Facade policy | Keep warning/confirmation and headless default outside the service; call service only after policy permits application. |
| `restoreApply()` | Service orchestration candidate | Move preflight-to-mutation boundary, HALT barrier, ordered runtime/media restore, final run-state release, presentation restore and fail-closed catch. |
| `mountEmbeddedResources()`, image readiness/adoption/loading, `incompatibleImages()` | Media preflight adapters | Inject as preflight operations. They may stage host media, but must not mutate live CPU/RAM/devices/MountMap before the barrier. |
| `applyStateMountMap()`, `restoreCPU()`, `restoreMemory()`, device restore, overlay clear/restore, `mountStateDisks()`, drive-motor sync | Runtime/media/persistence adapters | Inject semantic operations; service owns exact ordering. |
| Panel/tape/CCU/reader/terminal/printer restore and restored-state/page/UI notifications | Presentation adapters | Inject as an ordered presentation restore operation. Preserve current order and keep browser objects outside the service. |
| `loadFromUrl()`, `applyStateBytes()`, `applyContainer()`, `readStateContainer()`, gzip/zstd/frame codecs | Transport and serialization facade | Keep outside the service. They produce a snapshot-shaped payload and delegate to `restore()`. |
| `acceptSuppliedImage()` | Operator/UI workflow | Keep outside; its pre-mount HALT is a caller-owned quiescence rule. |
| QuickBoot and startup pending-state callers | Caller orchestration | Keep their earlier quiescence and callback policy outside; do not make direct restore silently change its entry semantics. |

### Extraction constraints from the mapping

- The service should receive already-decoded snapshot-shaped data. It must not unpack containers, decompress frames, fetch URLs, open dialogs or serialize output.
- The capture payload must own mutable bytes before asynchronous finalization begins: RAM/memory words, embedded media, and overlay block data cannot remain aliased to mutable host buffers.
- Capture finalizers must remain in the facade. `capture()` assembles a SnapshotStore record and its storage metadata; `exportBytes()` builds a state manifest, collects embedded resources and packs/compresses a container.
- Restore preflight is allowed to prepare media caches, but MountMap replacement and all live runtime changes remain behind one explicit mutation barrier.
- The current presentation restore sequence runs synchronously in the same Promise continuation after CPU run-state restoration. The service must preserve that exact sequence and keep the outer fail-closed catch active until it has completed.
- The first extraction should not move the helper implementations wholesale. It should move sequencing into a new module and pass narrow callbacks for effects; adapter implementations can remain in `snapshots.js` initially.


## 10. Initial orchestration extraction — implemented (2027-01-02)

The first minimal extraction is implemented. `src/snapshot-service.js` is loaded before `src/snapshots.js` by `pdp11.html` and exposes two operations through a small UMD/CommonJS wrapper:

- `captureLiveState(ports)`: validates `acquirePause`, `prepareCapture` and `capture`; acquires the pause lease synchronously; invokes `prepareCapture` synchronously (so synchronous setup errors are observed at the original call boundary); awaits preparation and then the path-specific capture/finalizer; releases the lease exactly once on success or covered synchronous/asynchronous failure.
- `restoreLiveState(ports, snapshot)`: validates the semantic ports and `haltState`; runs preflight before reading/changing CPU run state; a result other than literal `true` is a refusal and returns `false`; on acceptance it samples the previous run state, crosses the HALT barrier, awaits machine-state application, resolves and assigns the restored run state, then invokes synchronous presentation restoration. Any error after the mutation barrier reasserts HALT; preflight refusal/failure does not enter that fail-closed mutation path.

**Facade wiring and ownership**

- `SnapshotStore.capture()` and live `exportBytes()` both call `captureLiveState()`. Their finalizers remain separate and continue to own their existing record/container formats, memory compression, overlay/resource packaging and image-version work.
- `restoreApply()` calls `restoreLiveState()` with adapters for media preflight, CPU run-state access, machine/media/overlay mutation and presentation restoration. `restore()`, compatibility policy, transport/decoding, QuickBoot/startup quiescence, operator-supplied-image workflow and post-restore caller work remain outside the service.
- The service module itself contains no DOM, IndexedDB, fetch, storage, compression or UI operations. Those effects remain behind callbacks in the browser facade.
- Snapshot schema, state-container format, public `SnapshotStore` entry points and caller-specific preflight quiescence were not intentionally changed. Restore remains non-atomic; no rollback was added.

**Focused regression coverage**

`tests/snapshot-service.test.js` is registered in `tools/run-tests.js` and covers: lease lifetime across async preparation/finalization; exactly-once release on synchronous/asynchronous preparation and capture failures; preflight refusal without mutation; restore barrier/order and historical run-state-before-presentation ordering; fail-closed machine and late presentation errors; and preflight failure preserving the prior run state. Existing snapshot and E2E tests remain enabled. Isolated VM harnesses load the actual service module rather than stubbing its behavior.

**Full CI #1296:** [run 53202808869](https://github.com/amesk/yaPDP/actions/runs/53202808869), exact HEAD `21e887a4a5f67d318c9930f79da84b1aed7cfc53`: Node 20 unit tests, Node 22 unit tests and every E2E suite all passed. Subsequent fail-fast pause-lease validation and the facade integration audit passed full CI #1298 on exact HEAD `5b77df7d7600210a8375af1cf5144c6fca3fcb4d`.

**Integration audit accepted (2027-01-02):** production entry-point ordering and the three facade integrations were checked. The capture lease is held across asynchronous preparation/finalization and released exactly once; a missing/non-function release lease now fails before preparation. Restore refusal remains pre-mutation; successful restore preserves machine mutation and run-state/presentation ordering; post-barrier failures remain fail-closed. Full CI #1298 passed on exact HEAD `5b77df7d7600210a8375af1cf5144c6fca3fcb4d`. No snapshot/container format or public facade change was made.

The next architecture task is the separate storage-provider lifecycle audit in `docs/WORKER-ROADMAP.md`; it is not part of this Snapshot Service contract. Keep codecs, IndexedDB, media loading, persistence and UI outside the service. PR #252 remains open and unmerged pending explicit user approval.
