# Worker and Runtime Architecture Roadmap

**Status:** living implementation roadmap for the Worker and presentation separation.
**Branch:** `architecture/worker-and-presentation`
**Related work:** [PR #252](https://github.com/amesk/yaPDP/pull/252)
**Last reconciled:** 2027-01-02 (same-URL provider replacement handshake accepted by full CI #1398 on exact HEAD `b4aef461efa1d4936517e19a218242c161c0ea1d`).

This document is the durable recovery point for the architecture work. It records the current direction, completed milestones, active stage, dependencies, and acceptance gates. It is not a promise to implement every candidate in a fixed order: each stage is confirmed against the running system and its tests before the next stage is selected.

## 1. Objective

Evolve yaPDP into a historical PDP-11/70 environment whose machine can run independently of its presentation. The same machine behavior should be usable from:

- the existing browser UI;
- a headless Node environment and automation;
- a future browser Worker with a DOM-based or Three.js presentation;
- future text or accessibility-oriented front ends.

The Worker is an architectural boundary, not the goal by itself. The goal is a stable machine/runtime contract and presentation adapters that do not own or duplicate hardware behavior.

Preserve the working emulator's observable behavior unless a deliberate behavior change is separately agreed. The existing browser implementation and its tests are the executable reference for behavior, but observed behavior must still be classified as intentional, insufficiently understood, or a known defect before it is promoted into a contract.

## 2. Architectural direction

The target is a set of explicit responsibilities, not a preordained class diagram.

| Responsibility | Owns | Must not absorb |
|---|---|---|
| Machine Runtime | CPU, MMU, RAM, bus, devices, machine clock, guest deadlines and execution | DOM, audio playback, browser storage, renderer state |
| Machine Control | Guest run/step/halt commands and their runtime contract | Host pause, power UI, boot workflow and physical switch interlocks |
| Panel API | Operator state, panel telemetry and semantic operator actions | DOM nodes, CSS, device internals, storage or audio |
| Console / Terminal | Logical console I/O and terminal-device semantics | VT52/VT100/15IE/Model 33 rendering |
| Audio Engine | Host-side sound events and per-source playback controls | Guest device timing or machine state |
| Media Manager | Mounted media identity, mount/eject operations and media metadata | Presentation-specific file pickers |
| Snapshot Service | Capture/restore orchestration and state compatibility | Renderer implementation |
| Presentation adapters | DOM/Three.js/text rendering and input mapping | Duplicate machine or panel semantics |
| Host integration | Worker lifecycle, host pause, browser storage and transport | Guest CPU run-state semantics |

Existing modules and APIs should be reused where they already provide a clear, tested responsibility. Do not introduce a generic event bus, universal service layer, or speculative abstraction merely to make the diagram look complete.

### Important state distinctions

- Guest CPU RUN/WAIT/HALT/STEP is not the same as host pause/resume.
- POWER/OFF/LOCK and boot/reboot orchestration are not primitive guest CPU commands.
- Physical panel interlocks (ENABLE/HALT and S INST/S BUS) belong to panel/operator semantics; the runtime executes the resulting command.
- Guest hardware deadlines use machine time. Host wake-up timers only wake the runtime to process work and must not become guest time.
- Presentation polling, animation, CSS transitions and audio playback are host concerns, not guest hardware timers.

## 3. Working method and invariants

1. **Study before changing.** Trace the current implementation and its callers. Identify the smallest extension point and the observable behavior involved.
2. **Characterize first.** Add focused tests against the current production path before extracting or changing a behavior.
3. **Separate behavior from mechanism.** Move ownership without changing externally visible semantics. A deliberate behavior change requires its own rationale and tests.
4. **Keep contracts small.** Extract one responsibility at a time; avoid speculative APIs and unnecessary indirection.
5. **Test each new entity.** Every new standalone module or distinct contract gets focused unit tests in the same logical change.
6. **Verify integration.** Exercise real headless/browser paths where unit tests cannot establish scheduler, device, bridge or presentation behavior.
7. **Respect CI gates.** Do not call a stage complete or proceed past a failed check. The full CI pipeline is the acceptance gate for each coherent stage; related small edits may be grouped to avoid paying the pipeline cost repeatedly.
8. **No silent compatibility break.** Preserve saved-state formats, public JS automation surfaces, existing selectors and established automation behavior unless a separately approved migration says otherwise.
9. **No merge by implication.** PR #252 remains open until explicitly approved.

For every stage, record its implementation commit(s), targeted tests, full CI result, and any unresolved questions in this document or the corresponding focused design document.

## 4. Completed milestones

The following milestones are complete on the current architecture branch. Their commits and CI history remain available in Git.

### Runtime scheduling foundations

- Shared machine deadline queue introduced and used by DL11 and KW11-P hardware timing.
- Host wake-up scheduling isolated from guest deadlines in `src/core/host-scheduler.js`.
- DL11 BREAK characterized and moved to machine deadlines: repeated BREAK restarts the 150 ms pulse; host pause preserves remaining guest time; RESET cancels the pending pulse.
- UDA50 one-millisecond deferrals were identified as callback/order compatibility deferrals, not automatically treated as hardware timers. They remain a separate investigation.

### CPU execution boundary

- CPU pass behavior characterized for RUN, WAIT, HALT, STEP and RESET.
- CPU Runtime Driver introduced and wired into the production processor loop.
- Instruction execution remains in the existing CPU implementation; the extraction did not rewrite the instruction engine.
- Headless and browser loading paths include the runtime driver.

### Machine Control

- Minimal guest command contract introduced: `run()`, `step()`, `halt()`.
- Host pause, power transitions, boot/reboot, front-panel CONT/START and physical interlocks deliberately remain separate responsibilities.
- Headless machine exposes the same machine-control facade.
- Headless scheduler integration tests verify that HALT stops instruction progress, STEP executes one instruction and RUN resumes execution.

### Panel state and telemetry

- Pure panel telemetry projection extracted and tested against the existing lamp behavior.
- Persistent operator state extracted into `src/panel/panel-state.js`; transient `autoIncr` remains transient.
- Existing `panel.*` global remains a compatibility facade; serialized panel fields and `CPU.switchRegister` ownership/format remain compatible.

### Panel controller

- `src/panel/panel-controller.js` introduced with rotary detent movement and auto-increment reset.
- Rotary adapter wiring is covered by characterization and module tests.
- LAMP TEST, ENABLE/HALT and S INST/S BUS behavior has been characterized, including the distinction between state changes and adapter-side effects.
- Their state transitions have been moved into `PanelController.toggle()`; presentation feedback and machine-side effects remain in the DOM adapter. Implementation: `4ef54a87900407af8ade7cee2d2e2d59f4351bb1`.

**Verified baseline before toggle extraction:** commit `b968d0a15322d18b8696b7d3cfc26a3fd0c70eb7`; CI run `52348113997` completed successfully.

## 5. Current status and handoff

**This section is the authoritative live status.** Historical sections describe decisions and milestones; this section records the current implementation state. Keep it synchronized with the branch and CI whenever a coherent change is accepted.

**Last reconciled:** 2027-01-02 (storage deletion lifecycle work; CI #1317 running on latest HEAD)  
**Branch:** `architecture/worker-and-presentation`  
**PR:** [#252 — architecture: prepare Worker and presentation separation](https://github.com/amesk/yaPDP/pull/252)  
**PR state:** open, not merged; do not merge without explicit user approval.  
**Latest branch HEAD:** `63305d6ef360a37cc1b294201b08c5c03c793f6f` (`test: reduce startup CLS e2e wait time`).  
**Latest CI:** [run #1317](https://github.com/amesk/yaPDP/actions/runs/53249938515) is in progress on that exact HEAD; no acceptance result yet. Run #1315 for `c93f8be` was cancelled when newer commits arrived; it is not a full green run.

### 5.1 Current stage and acceptance

The foundational runtime scheduling work, minimal guest Machine Control, Panel API, Console/Terminal output and Text Input paths, LP11 READY presentation lifecycle, and QuickBoot state-link quiescence correction are accepted by full CI. The latest state-link correction is a narrow application orchestration fix; it does not constitute a new Snapshot Service or a redesign of Machine Control.

The latest relevant Panel API code correction, `4d72bc8`, restored saved rotary detents from serialized panel state in `restorePanelState()`; reset-panel behavior continues to read the controller's operator-state snapshot. That correction was subsequently covered by successful CI, and the current branch head is now fully green in CI #1094.

### 5.2 Live work-status table

| Work area | Status | Evidence / remaining exit condition |
|---|---|---|
| CPU Runtime Driver | **Complete — production path** | `b82ee3b`, `5aff79f`; driver is wired into the production CPU loop. Existing instruction engine remains authoritative. |
| Machine deadlines / host scheduler | **Implemented foundation; coverage incomplete** | `267ff89`, `c6bcca7`, `4994fc2`; shared deadline queue, host scheduler, DL11 and KW11-P. Other peripheral timers still need classification/migration; a complete host-capability scheduler boundary is not yet extracted. |
| WAIT and asynchronous disk completion | **Complete for characterized callback path** | `0a0a4ce`; queued disk callbacks run in scheduler context and can wake WAIT; focused tests cover ordering. |
| Guest Machine Control | **Complete — minimal contract** | `027f289`, `8cbd625`; `run/step/halt`, headless facade and integration tests. This is not application-level power/reset/boot orchestration. |
| Panel state and telemetry projection | **Complete** | `0f086f6`, `3a0685b`; persistent operator state and pure telemetry projection are separated; transient `autoIncr` remains transient. |
| Panel Controller semantic operations | **Complete** | Rotary/toggle, LOAD ADRS, EXAM/DEP, CONT/START, switch-register operations and reset boundary; see `docs/PANEL-API.md`. |
| Panel read API | **Complete** | Defensive `getState()` / `getTelemetry()`; production DOM renderer consumes these APIs. Full CI #1088 passed. |
| Panel subscriptions | **Deferred intentionally** | No independent push consumer currently justifies `subscribe()`; CPU-pass publication remains the cadence. Revisit only against a concrete consumer. |
| Console / Terminal source audit | **Complete for identified production input/output paths** | Physical keyboard, VT textarea, Canvas Ctrl+V, Model 33, MobileInput, StepEngine and PaperTape paths classified; all user-facing Paste entry points use shared Text Input services. Raw-byte StepEngine and PaperTape paths remain separate. See `docs/WORKER-MIGRATION-AUDIT.md` §§11.11–11.21. |
| LP11 READY presentation polling | **Extracted from device; accepted** | `src/lp11-presentation-adapter.js` owns the 120 ms READY LED / `NavActivity` polling and explicit disposal; LP11 device no longer creates a DOM timer. Full CI #1194 passed. See audit §11.23. |
| QuickBoot state-link restore quiescence | **Fixed and accepted** | `applyStateLink()` halts the existing guest synchronously before asynchronous snapshot fetch. A resolved pre-apply refusal restores the previous run state; a successful restore keeps the run state from the snapshot. Unit + powered-on E2E coverage, including rejected-Promise fail-closed behavior and visible network failure; full CI #1201. See audit §11.24. |
| Console / Terminal contract | **Output observer and Text Input/Paste integration accepted** | Legacy `setOutputHook()` remains synchronous and replaceable; adapter observers are FIFO/microtask-delivered, unit-filtered, exception-isolated and disposable. StepEngine uses the observer API. All identified production Paste paths use shared Text Input services. Full CI #1187 passed on implementation HEAD `8eaa662fe244eb496c8d60cacb1252acba3bc031`. |
| Audio Engine | **Host-pause behavior corrected; full CI green; basic browser sound confirmed** | Existing engine/producer migration plus `5cdbdaa`, `b95b782`, `0625cac`, `0d38c61`; host pause stops active disk spindle sources and resume reconciles desired motors. CI #1213 passed on PR head `185d1f40f8ea57c300499ff432cdcdc6d43078a5` (merge ref `748afab5c8496dda81473a6b003478b2ea95a8ae`). User confirmed browser audio works; the reported silence was caused by the browser being muted. Detailed timbre/balance review remains optional follow-up, not a blocker for architecture work. See `docs/AUDIO-ENGINE.md` and audit §11.26. |
| Media ownership / drive-binding orchestration | **Audit and primary characterization complete; no new coordinator warranted** | Assignment, QuickBoot, SnapshotStore, detach/eject/unmount/delete paths are characterized in audit §11.27. Shared invalidation seam already exists; their different lifecycle semantics make a common coordinator an unnecessary wrapper at this stage. Revisit only on a new concrete caller or missing invariant. |
| Snapshot Service boundary | **Initial orchestration extraction complete; accepted by full CI** | `src/snapshot-service.js` owns capture lease lifetime and restore preflight/barrier/order/fail-closed sequencing. `SnapshotStore` remains the browser facade; codecs, IndexedDB, media loading, persistence and UI remain host-side. Fail-fast rejects a missing pause-release lease. Full CI #1298 passed on `5b77df7`. See `docs/SNAPSHOT-SERVICE-CONTRACT.md` and audit §§11.38–11.39. |
| Application-level Machine Control | **Composition audit complete for current browser/headless paths** | Existing POWER/OFF/LOCK, BOOT/REBOOT, RESET, host pause/resume, panel CONT/START and guest `run/step/halt` paths were traced. No parallel service is justified. Headless `halt()` now aliases the shared `machineControl.halt()` contract rather than assigning CPU state directly. Existing characterization tests cover power/reset and reboot ordering; full CI #1204. See audit §11.25. |
| Storage boundary | **Delete lifecycle fix implemented; full CI pending** | Characterization found stale live DiskService provider/cache after DataLoader unmount and potential overlay resurrection after delete. Retirement now pauses the guest, drains disk I/O, verifies detachment and retires the provider before persistent deletion; E2E exercises pending dirty flush. Unit harness updated for async retirement. See audit §§11.40–11.42. Full acceptance awaits CI #1317. |
| Transport-neutral runtime assembly | **Not started** | Reuse headless assembly as evidence; define explicit clock, scheduler, I/O and host capabilities without a second machine implementation. |
| Worker protocol / browser Worker host | **Not started** | Blocked on runtime-facing contracts and transport-neutral assembly. |
| Node / Worker behavioral parity | **Not started** | Required before Worker-backed execution can become the default. |
| Existing DOM presentation | **Production compatibility path; gradual adaptation** | DOM remains the production renderer and behavioral reference; migrate consumers only when the relevant contract is ready. |
| Three.js presentation | **Not started** | Later renderer over shared contracts: panel/switches, then VT100/VT52, then paper/Model 33/printer. |
| Headless/text presentation | **Partial foundation** | Headless runtime and automation exist; a complete shared semantic presentation/operator contract remains to be demonstrated. |

Status vocabulary: **Complete** means implemented and accepted by relevant tests/CI; **Implemented foundation** means real production behavior exists but scope/coverage remains; **Partially complete** means some audit or implementation exists but exit criteria remain; **Not started** means no accepted boundary exists (adjacent legacy infrastructure does not count); **Deferred intentionally** means no capability should be added absent a concrete consumer.

### 5.3 Key implementation commits

Selected commit references (short SHAs; see branch history for full IDs):

| Area | Commits | Result |
|---|---|---|
| CPU runtime driver | `b82ee3b`, `5aff79f` | Driver extracted and connected to production CPU execution. |
| Deadlines / host scheduling | `267ff89`, `c6bcca7`, `4994fc2` | Shared deadline queue and host scheduler; DL11/KW11-P use machine deadlines. |
| WAIT callback dispatch | `0a0a4ce` | Async disk completions are applied in scheduler context, including while guest is in WAIT. |
| Guest Machine Control | `027f289`, `8cbd625` | Shared guest command facade and headless integration. |
| Panel state / telemetry | `0f086f6`, `3a0685b` | State ownership and pure telemetry projection. |
| Panel semantic API | `9dd2f06`, `7127d99`, `fba5928`, `340abe1`, `6668151`, `d914229`, `094f746` | Semantic controller operations and adapter integration. |
| Audio Engine | `c14b98b`, `32c401a`, `e19e5bb`, `5cdbdaa`, `b95b782`, `0625cac`, `0d38c61` | Shared engine and producer migration; host-pause spindle lifecycle and focused regression tests. |
| Recent Panel API read/reset work | `b41a60c`, `3a53c8d`, `25252c6`, `a6e0c27`, `5c20a37`, `6fc4694`, `1d48b2c`, `79c369f` | Reset boundary, defensive getters, production telemetry and documentation. |
| Saved rotary restoration fix | `4d72bc8` | Restore serialized rotary detents from saved panel state. |
| Console/Terminal design proposal | `1751161` | Define host adapter boundary, semantic distinctions, compatibility and characterization matrix; no runtime changes. |
| Latest roadmap handoff | `68ea111` | Reconcile source audit, design status, CI baseline and exact next characterization task. |
| DL11/browser routing characterization | `a968a1d`, `ecd8cbc`, `02a4f88`, `8714adbf`, `1621950` | Pin exact DL11 host callback behavior and production browser routing; latest CI #1101 passed. |
| Console/Terminal characterization documentation | `df24e08`, `96144b6`, `8cc7a76`, `01358cd` | Update design proposal and handoff with DL11/browser routing, StepEngine/bridge characterization, hook ownership, and a candidate queued-delivery model. |
| Console output observer implementation | `dfa36c8`, `d0e3d5e`, `2db1b3b`, `dfe94e7`, `0baa81e`, `635f3bf`, `a75fd3e`, `6aea565`, `9ab90c7`, `df33a09`, `9cd22e1` | Add independent FIFO observer delivery for all serial units, migrate StepEngine, preserve the synchronous legacy slot, isolate renderer/observer failures, and expose/test observer teardown. |
| Latest roadmap reconciliation | `bc9a256`, `f8e8932`, `9b80fb9`, `7ebeb7a`, `ee68170`, `f1a7efa`, `96144b6`, `0b8dad8`, `6e55904` | Status/handoff and CI tracking documentation; no runtime behavior change. |
| QuickBoot state-link quiescence | `167fdaf`, `957b9af`, `2d63629`, `ae7674b` | Powered-on E2E exposed that the prior guest was not halted during async state fetch; QuickBoot now quiesces before fetch. Unit tests cover refusal, success and rejected-Promise fail-closed/error presentation semantics. |

### 5.4 Latest CI record

| Item | Result |
|---|---|
| Workflow | CI #1317 |
| Run ID | `53249938515` |
| Exact HEAD | `63305d6ef360a37cc1b294201b08c5c03c793f6f` |
| Node 20 / Node 22 unit tests | In progress |
| E2E shards 1–4 | In progress |
| Overall | **Pending — not accepted** |

Run #1315 (`c93f8be`) was cancelled by newer commits; its partial job results do not constitute a full green gate. CI #1317 is the current run to evaluate.
### 5.5 Exact next task

**Media ownership audit: complete (2026-12-31).** Audit §11.27 now records the existing ownership and ordering across MountMap, DataLoader, DiskService, DiskStore, Storage UI, QuickBoot and SnapshotStore. The audit found distinct layers rather than a missing block-I/O or persistence abstraction. The only plausible new seam is a narrow host-side drive-binding transition coordinator; do not create a broad Media Manager without evidence.

**Characterization completed:** the matrix in audit §11.27 now includes SnapshotStore restore and QuickBoot transition tests. `tests/snapshotstore.test.js` verifies compatibility preflight before MountMap replacement, provider/media setup, device/overlay restoration, drive-mechanics reconciliation and guest resume ordering. `tests/quickboot-media-order.test.js` verifies MountMap mutation and persistence, provider registration, controller-cache invalidation and Storage refresh; paper-tape and missing scenarios do not mutate disk bindings.

**Next exact task:** complete and review the safe destructive image-deletion lifecycle correction. First obtain a full green CI run for current HEAD. If it fails, inspect the exact failing job/log and fix the contract without weakening assertions. After green CI, audit the Storage confirmation UI's async success/error handling and add any missing failure-path coverage. Only then return to broader storage lifecycle questions; do not introduce a generic Storage Manager or speculative DriveMediaCoordinator.

Preserve these invariants: assignment vs resident bytes vs provider registration vs guest access vs persistent write overlay are distinct; eject is not unassignment; delete requires detach; a present snapshot mount table replaces local bindings while a legacy absent field leaves them untouched; state restore preflights compatibility before applying bindings. Keep all existing state formats and public JS compatibility surfaces unchanged.

## 6. Remaining architecture work after the current gate

The following is a dependency-aware plan, not a commitment to create a separate module for every row. At each stage, reuse existing tested code where it already owns the responsibility.

### A. Console / Terminal

1. Complete the source audit and classify guest/device behavior versus host presentation.
2. Trace DL11, console bridges, Model 33, VT52/VT100/15IE, StepEngine and public automation consumers.
3. Characterize byte ordering, input/output pacing, BREAK, receive/transmit completion, keyboard mapping and terminal control behavior.
4. Define the smallest logical console/terminal contract and adapters.
5. Add focused unit tests for every new contract and headless/browser integration tests for the actual paths.
6. Preserve existing JS automation and StepEngine behavior through compatibility adapters.

### B. Application-level Machine Control

1. Audit current host pause/resume, guest RUN/WAIT/HALT/STEP, power switch, reset, boot and reboot paths.
2. Preserve the distinction between guest run state and host pause.
3. Keep physical panel interlocks in panel/operator semantics; keep boot/reboot and power orchestration in the application/host layer.
4. Define only the missing app-facing contract, with tests for ordering and failure behavior.

### C. Audio Engine acceptance

1. The host Audio Engine implementation and producer migration are already complete (see §5.2 and `docs/AUDIO-ENGINE.md`).
2. Perform the remaining listening/behavioral acceptance against representative disk, panel, terminal, Model 33 and printer activity.
3. Record any defects as narrowly scoped fixes with tests; do not redesign or reimplement the engine absent evidence.
4. Keep Web Audio and playback state host-side; do not put audio playback in the machine Worker.

### D. Media and Snapshot boundaries

1. Audit existing Machine, DiskService, media registry, storage providers, StateFormat and snapshot paths.
2. Define mounted-media identity and machine-facing operations only where a real seam is missing.
3. Define a coherent runtime snapshot barrier and preserve existing serialization formats.
4. Keep file selection, IndexedDB, download/share UI and codecs/persistence host-side unless evidence requires otherwise.
5. Test restore failure atomicity and asynchronous disk completion ordering.

### E. Storage boundary review

1. Map existing persistence providers and their consumers.
2. Separate persistence mechanisms from machine/runtime state transitions.
3. Avoid moving storage into the Worker merely because the Worker owns CPU execution.
4. Reuse existing storage APIs if they already provide a stable host boundary.

### F. Transport-neutral runtime assembly

1. Identify the smallest runtime factory that can assemble the same CPU, bus and devices against explicit I/O, clock, scheduler and host capabilities.
2. Use the existing headless assembly as evidence and test oracle.
3. Do not create a second emulator implementation or a second scheduler.
4. Test equivalent behavior in Node and browser contexts before introducing Worker messaging.

### G. Browser Worker host and protocol

1. Define a versioned, narrow, data-only message contract for commands, input, telemetry, snapshots and lifecycle.
2. Do not expose CPU/device objects or DOM references across the boundary.
3. Start with a minimal vertical slice: lifecycle, boot, inspect state, run/halt and console I/O.
4. Add failure, restart, timeout, stale-message and host-pause tests.
5. Compare Worker-backed behavior against the established direct Node/browser paths before making it the default.
6. Retain the compatibility path until integration tests demonstrate parity.

### H. Presentation adapters

1. Keep the existing DOM UI working as the first presentation adapter.
2. Provide headless/text access to semantic operations without DOM globals.
3. Add Three.js as another renderer over the same panel and terminal contracts.
4. Stage 3D work: panel and switches first, then VT100/VT52, then paper/Model 33/printer.
5. Keep rendering cadence, animation, glyph rendering and audio playback on the host.

## 7. Handoff and maintenance rules

This roadmap is the shared source of truth for parallel continuation. Any assistant or contributor resuming the work must:

1. Read this document first, then the focused design document for the active area (currently `docs/PANEL-API.md`; next `docs/CONSOLE-TERMINAL-API.md` or the agreed audit document once created).
2. Verify the current branch head, PR state and latest CI in GitHub rather than trusting a status copied from an earlier conversation.
3. Resume the exact next task in §5.5; do not infer that a later stage is authorized.
4. Update this roadmap in the same logical change as every accepted architectural milestone: status table, relevant commit(s), tests, full CI run/result, unresolved questions and next exact task.
5. While CI is running, record it as in progress; never pre-emptively mark a stage complete.
6. If a change alters the plan, update the dependency order and explain why. Do not silently reorder stages.
7. Keep this document concise enough to recover quickly, but detailed enough that another assistant can continue without relying on chat history.
8. Do not merge PR #252 unless the user explicitly asks.



## Text Input contract — pure policy stage (2026-12-30)

- Implemented a pure 15IE text encoder that accepts an explicit captured RUS/LAT layout and the N2 configuration. It does not mutate the live keyboard switch, auto-switch on mixed-script text, or emit SO/SI. Characters unavailable in that fixed register are omitted while preserving the order of the remaining text.
- The N2 encoder omits hard sign (Cyrillic hard sign (U+042A)): its would-be 0x7F cell is DEL in N2, not a Cyrillic glyph.
- Added a pure Model 33 text policy that snapshots CCU mode and Upper-Case-Only configuration, normalizes CR/LF, and returns an explicit OFF/LOCAL/LINE route without physical keyboard side effects.
- Dedicated tests exercise both production helpers. This is policy code only: PasteUtil is not wired to it yet; pause-aware delivery, bounded batching and end-to-end paste tests remain pending.
- The paper-tape reader and StepEngine raw-byte paths are unchanged.

**CI gate:** run #1126 failed only because the three English architecture documents contained 23 literal Cyrillic characters; all Text Input policy tests passed. These characters are now documented as ASCII `U+042A` references. Re-run full CI before proceeding.

**Next:** after full CI is green, design the PasteUtil integration boundary and bounded queue/drain lifecycle before changing delivery.


### 5.6 CI failure triage — Text Input policy commit (2026-12-30)

- Run `52695455566` on `e02c17c13e38e29fbfa2265248b5a017d8293556`: Node 20 and Node 22 unit jobs both failed at `tests/ascii-guard.test.js`; E2E was skipped.
- The guard reported 23 occurrences of U+042A across the three English architecture documents. The intended technical reference is now written as the ASCII code point `U+042A`, preserving the meaning without violating the repository's English-document rule.
- All other 205/206 test files passed, including `text-input-contract.test.js`. No runtime code or behavior was changed to address this failure.
- **Exit condition:** full CI, including E2E, must pass on the documentation correction before PasteUtil integration begins.


### 5.7 CI failure triage — ASCII guard source/test literals (2026-12-30)

- Run `52700666189` (#1130) on `0741595a6dba518ff2280469e9bc24f78a328271`: both Node unit jobs failed at `tests/ascii-guard.test.js`; E2E was skipped.
- The first ASCII-only correction fixed the three documentation files but did not account for Cyrillic literals in `src/dialect/ie15.js` and `tests/text-input-contract.test.js` (20 hits). The production encoder already uses Unicode escapes in its mapping table; test inputs are now aligned with that source convention.
- Keep the guard strict. Do not whitelist the new source/test files and do not weaken the test. The next commit replaces the remaining literals with ASCII `U+XXXX` notation / JavaScript Unicode escapes while preserving the exact test coverage.
- **Exit condition:** rerun both unit matrices and the complete E2E suite on the corrected head before starting PasteUtil integration.


### 5.8 Text Input integration boundary audit (2026-12-30)

- CI #1131 (`52702104918`) passed on exact head `2b87c636d7b5b57bb31e5241f2f187795088b9fb`: Node 20 unit, Node 22 unit and all E2E suites.
- `IE15.encodeText()` and `model33TextInputPolicy()` are pure, dedicated-tested policy helpers. They are not yet connected to PasteUtil; the existing paste handlers still use the legacy conversion and direct queue path.
- The current `ConsoleDL11` `onDrained` callback is configured by `browser-machine.js` only for unit 0 and is forwarded to the legacy `window.onConsoleInputDrained` slot. In `src/devices/dl11.js`, it fires after the last `typeAhead` byte has been accepted into RBUF. It does not mean that the guest has read RBUF.
- `PaperTape AUTO` depends on that exact legacy unit-0 callback. Paste must not overwrite, consume, or change its lifecycle. The callback also cannot provide backpressure for user terminals 1/2.
- The next new seam should be an adapter-owned per-unit queue-drained observer, separate from `onConsoleInputDrained`, with FIFO-safe registration/disposal and tests proving its event boundary for every configured unit. It should report queue-drained/RBUF acceptance only; it must not claim guest consumption.
- After that seam is accepted, PasteUtil can send a bounded batch, await the matching unit's queue-drained event, check host pause before every continuation, and abort rather than replay after resume. Concurrent paste operations on one unit need explicit serialization or rejection; do not allow ambiguous drain ownership.
- Model 33 LOCAL remains a separate synchronous local-paper route; OFF rejects and LINE uses unit 0. No punch or physical-key effects. The terminal profile and IE15 layout/N2 state must be captured before the first asynchronous delivery boundary.


### 5.9 CI failure triage — per-unit queue-drained observer (2026-12-30)

- CI #1134 (run ID `52710257056`) on `92aa587bcc9811b9ea03b8515beec1cc51d4fc27` failed in both Node 20 and Node 22 at `tests/dl11-host-contract.test.js:226`; 205/206 test files passed and E2E was skipped.
- Root cause: `createInputQueueDrainedObserverRegistry()` is evaluated in a VM realm, so its native `TypeError` is not an instance of the host realm's `TypeError`. The test's behavior expectation was correct; its constructor-identity assertion was not realm-safe.
- Commit `7705486cf3f8787debdbd9406e95060e06e22829` changes the assertion to check `error.name === "TypeError"`, matching the established cross-realm assertion style used by Text Input tests. No production code or behavior changed.
- **Current acceptance gate:** full CI on `7705486` (Node 20, Node 22 and complete E2E). Do not begin PasteUtil integration until it is green.


### 5.10 Paste integration source audit and next implementation step (2026-12-30)

- Full CI #1136 passed on exact head `62fea40d153d2339df4218cdbcdc7dd8e8de7a4f`: Node 20 unit, Node 22 unit and complete E2E.
- User-terminal paste handlers close over their logical unit. Resolve the matching terminal via `window.yapdpCore.terminals.get(unit)`; capture IE15 `kbdCyrillic` / `n2` before any asynchronous clipboard read, then encode with the pure `encodeText()`.
- Model 33 policy snapshots `ttyMode` and `Config.get().upperCaseOnly`; LOCAL uses local paper output, LINE uses unit 0, OFF rejects. Paste must not invoke physical keyboard/punch/bell helpers.
- `EmulationControl.register()` is the available pause lifecycle seam. Abort unsent Paste bytes on pause and re-check before every continuation.
- **Pause boundary needs to remain explicit:** DL11 freezes timers but retains bytes already enqueued in `typeAhead`. The current queue has no per-producer cancellation; clearing it would also destroy unrelated input. The first implementation should define already-enqueued pre-pause bytes as device-owned/in-flight while guaranteeing no new Paste enqueue during pause and no replay of the unsent remainder. If stronger rollback is required, design tagged/cancellable input ownership separately before integration.
- **Next task:** implement and unit-test a DOM-free Paste operation coordinator with captured terminal policy, per-unit single-flight/reject-or-serialize semantics, bounded DL11 batches and queue-drained waiting; support Model 33 LOCAL as a synchronous local-paper route. Then wire all browser paste entry points to that coordinator and add integration/E2E coverage. Do not modify StepEngine raw-byte input or PaperTape AUTO. See WORKER-MIGRATION-AUDIT.md §11.14 and CONSOLE-TERMINAL-API.md §4.2–4.3.
- PR #252 remains open and must not be merged without explicit user approval.


### 5.11 Strict Paste cancellation boundary (2026-12-30)

- User selected strict cancellation for host pause: cancel both the unsent
  Paste remainder and Paste-owned bytes already queued in DL11 but not yet
  accepted into RBUF.
- Accepted RBUF bytes are device-owned and cannot be rolled back. The shared
  queue must never be cleared because that would discard keyboard, paper-tape
  or other producer input.
- Added transient producer ownership to `ConsoleDL11`, selective
  `cancelReceive(owner)`, and browser bridge
  `dlReceiveQueue(unit, bytes, owner)` / `cancelInput(unit, owner)`.
  Ownership is not serialized; restored queued bytes are unowned, preserving
  the existing snapshot format.
- Added focused coverage for selective cancellation, FIFO preservation and
  the non-retractable RBUF boundary.
- **Next step:** add the DOM-free Paste coordinator and its dedicated unit
  tests (pause lifecycle, owner cancellation, bounded batches, drain waiting,
  per-unit single-flight and abort semantics). Then wire VT/IE15 and Model 33
  handlers through the captured Text Input policy. Keep StepEngine and
  PaperTape AUTO on their existing raw-byte/reader paths.
- PR #252 remains open; no merge has been performed.


## Current handoff reconciliation — 2026-12-30 (CI #1142)

**Branch head:** `71307e4dd2c5c87113f8424d93a400abcadc1ddd` (`fix: cancel partial Paste enqueue failures`).

**Latest full CI:** [#1142](https://github.com/amesk/yaPDP/actions/runs/52761642896), run ID `52761642896`, exact head `71307e4dd2c5c87113f8424d93a400abcadc1ddd`: Node 20 unit tests **passed**, Node 22 unit tests **passed**, complete E2E **passed**, overall **success**.

**Paste implementation status:** the Text Input policy helpers, per-unit queue-drained observer, producer-owned DL11 cancellation and DOM-free coordinator are implemented and have dedicated tests. The coordinator uses bounded batches, waits for per-unit queue drain, rejects concurrent operations on the same unit, supports Model 33 LOCAL as a separate route, aborts on host pause, and cancels only its own pending bytes. Partial enqueue failure now also cancels any owner-tagged remainder before propagating the original error. Bytes already accepted into RBUF remain non-retractable. The coordinator is still **not wired into PasteUtil or browser paste handlers**; existing production paste behavior is unchanged.

**Current status correction:** previous handoff entries that describe producer cancellation or the coordinator as future work are historical. The accepted strict pause policy and coordinator implementation are now present at the branch head above. The next work is production integration, not another coordinator implementation.

**Exact next task:** perform a focused API/edge-case review of `src/paste-coordinator.js` and its tests (including synchronous throws from injected subscribe/enqueue/cancel dependencies, pause before async clipboard text becomes available, captured operation context before clipboard read, observer event snapshot semantics, cleanup on every terminal path, and cross-unit concurrency). Resolve any defect with a dedicated test and full CI. Only then integrate the coordinator into `PasteUtil` and terminal handlers in small stages. Capture terminal/unit/profile, IE15 RUS/LAT and N2, and Model 33 CCU/uppercase policy before asynchronous clipboard access. Keep StepEngine raw-byte injection and PaperTape AUTO unchanged. Add dedicated adapter tests and clipboard E2E coverage before accepting the integration.

PR #252 remains open and must not be merged without explicit user approval.


### Live status table — reconciled at `50689a7`

| Area | Current status | Evidence / next exit condition |
|---|---|---|
| CPU runtime / scheduler | Implemented foundation; peripheral migration incomplete | CPU Runtime Driver production path; shared deadlines used by DL11/KW11-P; classify and migrate remaining peripheral timers. |
| Guest Machine Control | Complete | `run/step/halt`, headless facade and integration tests. |
| Application-level power/reset/boot | Characterized and implemented | POWER/LOCK `3ee2440`; BOOT/REBOOT `3d33951`; orchestration integration review remains, not a greenfield extraction. |
| Panel API/controller | Complete for current 2D panel | Semantic operations and production DOM adapter; subscriptions intentionally deferred. |
| Console output observers | Complete and audited | Legacy synchronous hook preserved; queued observer API used by StepEngine; integration audit complete. |
| Text Input policies | Implemented and unit-tested | Pure IE15 fixed-layout encoder and Model 33 OFF/LOCAL/LINE policy; not yet wired into PasteUtil. |
| DL11 input drain observers | Implemented and tested | Per-unit queue-drained observer; RBUF acceptance only, not guest consumption. |
| Producer-owned cancellation | Implemented and tested | Selective cancellation of pending bytes; accepted RBUF bytes are irreversible. |
| DOM-free Paste coordinator | Implemented and unit-tested; full CI green | `b6f5074`, `194cfb5`, `71307e4`; bounded batches, per-unit single-flight, pause abort, scoped cancellation, partial-enqueue cleanup. |
| Clipboard operation adapter | Implemented and unit-tested; full CI #1155 green | `src/paste-clipboard-adapter.js`; captures context before clipboard read and invalidates pending reads on pause. Not yet wired to production handlers. |
| PasteUtil / browser handler integration | **Next** | Connect adapter + coordinator to native VT paste first, then canvas async clipboard, Model 33 and MobileInput. Add integration/E2E coverage. |
| Audio Engine | Implementation complete; listening acceptance pending | `c14b98b`, `32c401a`, `e19e5bb`; behavioral listening pass remains. |
| Media Manager / Snapshot Service / Storage boundary | Not started as distinct contracts | Audit existing ownership before introducing facades. |
| Worker protocol / Worker host / Three.js presentation | Not started | Blocked on runtime-facing contracts and parity evidence. |

**Recent implementation commits:** `8c88ae5` (producer-owned cancellation), `b6f5074` (Paste coordinator), `194cfb5` (drain observer semantics), `71307e4` (partial enqueue cleanup). **Documentation reconciliation commits:** `3f46f4d`, `c717ee8`, `50689a7`.



## Handoff update — Paste coordinator review, 2026-12-30

**Latest implementation HEAD:** `06106e8a68c7ed960d173950a598e9cf844b813e` (`test: cover Paste coordinator failure and concurrency edges`). The preceding fix `cfef8d6` scopes owner cancellation to operations that have actually attempted enqueue and prevents retrying a cancellation that itself throws.

**Latest full CI:** [#1146](https://github.com/amesk/yaPDP/actions/runs/52773891566), run ID `52773891566`, exact HEAD `06106e8a68c7ed960d173950a598e9cf844b813e`: Node 20 unit **passed**, Node 22 unit **passed**, full E2E **passed**, overall **success**.

Coordinator review additions: synchronous observer-registration failure does not trigger cancellation before any enqueue; cancellation failure is not retried during cleanup; cancellation is not attempted for a pre-enqueue disposal; and independent operations on units 1 and 2 can progress and clean up independently. Dedicated tests cover these cases.

**Exact next task:** finish the coordinator contract review for the browser integration boundary, specifically the asynchronous clipboard race: capture terminal/unit/profile and all mutable encoding/routing policy before `navigator.clipboard.readText()` can yield; ensure a host pause between the paste gesture and clipboard resolution aborts rather than starting delivery after resume. Also verify enqueue synchronous throw and cancellation error reporting semantics against the injected host contract. Then implement the smallest production adapter step in `PasteUtil`, retaining legacy behavior until each path is migrated and tested. Do not change StepEngine raw-byte input or PaperTape AUTO.

Current implementation remains a DOM-free coordinator and is **not yet wired into production PasteUtil or browser paste handlers**. PR #252 remains open; do not merge without explicit user approval.


### Latest CI and next-step checkpoint — 2026-12-30

- Implementation HEAD reviewed: `06106e8a68c7ed960d173950a598e9cf844b813e`.
- Full CI #1146: [run 52773891566](https://github.com/amesk/yaPDP/actions/runs/52773891566) — Node 20 unit, Node 22 unit and full E2E all **success**.
- Coordinator edge-case review has added tests for subscribe failure, pre-enqueue disposal, cancellation failure/no retry and independent cross-unit concurrency.
- Documentation reconciliation commits: `dc86b71` (roadmap), `9bce199` (migration audit), `fa6726d` (console/terminal API).
- Exact next task: integrate the existing DOM-free coordinator into the PasteUtil/browser paste path, beginning with an adapter design that captures terminal/unit/profile and all mutable policy before any asynchronous clipboard read. Explicitly test pause while clipboard read is pending (abort; never enqueue on resume), synchronous enqueue failure, cancellation failure, and terminal policy snapshots. Keep StepEngine raw-byte input and PaperTape AUTO unchanged.
- Current production state remains legacy PasteUtil direct queue delivery; do not describe coordinator as wired until that migration and its tests land.



### Clipboard operation adapter — accepted stage (2026-12-30)

**Implementation HEAD:** `0bc864a79e29e203fc508ba12feffcfbbefd1ab7`.

**Full CI #1155:** [run 52800870569](https://github.com/amesk/yaPDP/actions/runs/52800870569) — Node 20 unit **passed**, Node 22 unit **passed**, every E2E suite **passed**, overall **success**.

Added `src/paste-clipboard-adapter.js` and dedicated tests in `tests/paste-clipboard-adapter.test.js`. The adapter is DOM-free and receives injected context capture, pause lifecycle, encoding and delivery functions. It captures the operation context synchronously before invoking the asynchronous clipboard reader. A host pause invalidates pending reads and settles their operation as aborted immediately; a later Resume or late clipboard resolution cannot revive the operation. Native/synchronous text paste uses the same capture-before-encode/deliver boundary. Read rejection and synchronous reader throws clean up the operation. Concurrent reads are independently invalidated.

The adapter intentionally does not choose terminal policy or connect to PasteCoordinator yet. It is not loaded by `pdp11.html`; no production paste handler or legacy PasteUtil behavior has changed. StepEngine raw-byte input and PaperTape AUTO remain untouched.

**Exact next task:** review the adapter's disposal/host lifecycle contract and design the thinnest production wiring seam. Then integrate one entry point at a time, beginning with the native VT textarea paste path (synchronous clipboardData), passing a captured terminal/unit/profile policy into the adapter and existing PasteCoordinator. Add focused integration tests and E2E coverage. Only after that stage is green proceed to canvas Ctrl+V (capture before `navigator.clipboard.readText()`), Model 33 and MobileInput `insertFromPaste`. Keep `paste-coordinator.js` loading and production wiring deliberate; do not route StepEngine or PaperTape through Text Input.

PR #252 remains open and must not be merged without explicit user approval.

## Current handoff — request-aware clipboard adapter accepted (2026-12-30)

**Verified implementation HEAD:** `d2bc51e971af7d8ffab294b1672def8da949bee1` (`test: cover shared clipboard adapter contexts`).

**Full CI #1161:** [run 52816528666](https://github.com/amesk/yaPDP/actions/runs/52816528666) — Node 20 unit tests **passed**, Node 22 unit tests **passed**, complete E2E **passed**, overall **success**. GitHub reports PR #252 head exactly matches this commit; PR remains open and unmerged.

**Request-aware adapter refinement:** `PasteClipboardAdapter.beginOperation(request)` passes the operation-specific request synchronously to `captureContext(request)`; both `read(readText, request)` and `pasteText(text, request)` preserve it. This supports one shared page-lifetime adapter while allowing each operation to identify its logical unit and terminal profile. This is important because `EmulationControl.register(name, handler)` replaces an existing handler registered under the same name: do not instantiate one adapter per terminal with a shared fixed handler name. The shared adapter owns one pause lifecycle registration; per-operation context remains isolated.

**Current production status:** the clipboard adapter and DOM-free Paste coordinator are implemented and tested but neither is loaded by `pdp11.html` nor connected to production paste handlers. Legacy PasteUtil behavior remains unchanged. The request-aware refinement does not itself constitute production integration.

**Exact next task:** integrate only the native VT textarea paste handler first. Create one page-lifetime coordinator and one page-lifetime clipboard adapter; pass `{unit, dialect/profile}` as the per-operation request. In `captureContext(request)`, resolve the terminal from `window.yapdpCore.terminals.get(unit)` and snapshot all mutable encoding policy (for IE15, fixed `kbdCyrillic` layout and `n2`). Encode via the pure terminal Text Input policy and deliver through the existing PasteCoordinator / owner-aware DL11 bridge. Preserve VT-family 7-bit behavior through the text policy. Add focused production-wiring tests and clipboard E2E coverage. Do not yet migrate canvas Ctrl+V, Model 33 or MobileInput `insertFromPaste`; keep StepEngine raw-byte input and PaperTape AUTO unchanged.

The native textarea event already has clipboard text synchronously, so it can call `pasteText(text, request)` without an asynchronous clipboard read. Canvas Ctrl+V remains a separate later stage because its context must be captured before `navigator.clipboard.readText()` is invoked.

**PR #252 remains open. Do not merge without explicit user approval.**


## Latest handoff — native VT textarea Text Input integration accepted (2026-12-30)

**Verified branch / PR head:** `af279557235e5c877bc1ac9a16c64f5241242c52`.  
**PR:** [#252](https://github.com/amesk/yaPDP/pull/252), still open and unmerged.  
**Full CI #1166:** [run 52822474649](https://github.com/amesk/yaPDP/actions/runs/52822474649) — Node 20 unit, Node 22 unit and every E2E suite all **passed**; overall **success**. The three jobs were independently checked as completed/success.

### Accepted implementation

The native paste event on VT-family terminal textareas now routes through the shared page-lifetime Text Input services:

- `pdp11.html` loads `paste-coordinator.js` and `paste-clipboard-adapter.js`.
- `src/pdp11-app.js` creates one shared coordinator/clipboard adapter lazily. Each operation supplies its own `{unit, dialect}` request; the adapter captures an immutable terminal context synchronously.
- IE15 captures its RUS/LAT register and N2 mode once, then uses the pure `IE15.encodeText()` policy. VT52/VT100 retain their existing 7-bit text conversion.
- Delivery uses bounded coordinator batches, per-unit queue-drained backpressure, producer-owned DL11 queue bytes and selective cancellation on host pause.
- The native textarea event prevents browser insertion into the textarea and reports asynchronous delivery failures through the existing console error path.
- Dedicated browser-adapter tests cover immutable IE15 policy capture, dialect encoders, shared service lifecycle, per-operation request isolation, pause/no-replay, and invalid requests. The VT100 E2E suite verifies textarea paste routing, owner-tagged DL11 enqueue and the queue-drained boundary.

**Scope is intentionally narrow:** canvas Ctrl+V still uses the legacy PasteUtil path. Model 33 paste and MobileInput `insertFromPaste` are not migrated. StepEngine raw-byte input and PaperTape AUTO remain unchanged. Do not describe all clipboard paths as migrated.

### Exact next task

Migrate the canvas Ctrl+V entry point as a separate stage. Its asynchronous `navigator.clipboard.readText()` must be invoked only after the shared adapter has synchronously captured the operation context; the pause race must abort the pending read and must never enqueue or replay after Resume. Add focused tests for context capture before the clipboard read, late read resolution after pause, error cleanup and delivery through the same coordinator. Keep Model 33 and MobileInput as later independent stages, and preserve StepEngine/PaperTape raw-byte contracts.

PR #252 must remain open until the user explicitly approves merging.


## Latest handoff — all production Paste entry points migrated (2026-12-31)

**Verified branch / PR head:** `8eaa662fe244eb496c8d60cacb1252acba3bc031`.  
**PR:** [#252](https://github.com/amesk/yaPDP/pull/252), open and unmerged.  
**Full CI #1187:** [run 52923498863](https://github.com/amesk/yaPDP/actions/runs/52923498863) — Node 20 unit, Node 22 unit and every E2E suite all **passed**; overall **success**.

### Accepted Text Input / Paste scope

The remaining production Paste entry points are now migrated through the shared page-lifetime Text Input services:

- **Canvas Ctrl+V:** uses the shared clipboard adapter's asynchronous read path. Operation context is captured before invoking the Clipboard API; pause invalidates the pending operation and late clipboard resolution cannot enqueue or replay.
- **Model 33:** paste captures CCU mode and Upper-Case-Only policy at operation start. OFF rejects, LOCAL writes to local paper, LINE routes through DL11 unit 0. Paste does not synthesize physical key, punch, modifier, repeat or bell effects.
- **MobileInput:** native paste events and `insertFromPaste` fallback are routed through a separate Text Input callback, not the physical-byte callback. Paste does not consume the Ctrl latch. The active canvas terminal's logical unit and dialect are supplied to the shared adapter.
- **VT textarea:** native paste uses the same shared adapter and coordinator; IE15 fixed RUS/LAT and N2 context is captured at operation start.

Focused tests cover MobileInput paste routing, fallback behavior and Ctrl-latch preservation. E2E coverage verifies mobile bridge owner-aware delivery; prior VT, Canvas and Model 33 suites cover their respective production paths.

**Raw-byte contracts remain separate:** StepEngine scenario input and PaperTape AUTO are not routed through Text Input and must remain unchanged.

**Next architecture stage:** perform a fresh audit of remaining Worker boundaries rather than extending Paste further. Candidate next work is classification/migration of remaining peripheral timers and host scheduling responsibilities; choose the smallest concrete gap from source evidence. Audio Engine still needs behavioral/listening acceptance. Media Manager, Snapshot Service, Storage boundary, application-level orchestration, transport-neutral runtime assembly and Worker protocol remain distinct later stages.

PR #252 must remain open until the user explicitly approves merging.

## Latest handoff — LP11 presentation timer extraction accepted (2026-12-31)

**Verified branch / PR HEAD:** `d597d04254b8dd2ea00a1fd884364286bc8ee674`.  
**PR:** [#252](https://github.com/amesk/yaPDP/pull/252), open and unmerged.  
**Full CI #1194:** [run 52933324675](https://github.com/amesk/yaPDP/actions/runs/52933324675) — Node 20 unit, Node 22 unit and every E2E suite all **passed**.

### Accepted LP11 change

- The LP11 device no longer starts or owns the browser READY polling timer; `_startReadyTick()`, `readyTick()` and `_readyTimer` were removed from the device.
- New DOM-free `src/lp11-presentation-adapter.js` owns the 120 ms polling lifecycle, samples printer busy state, updates the READY LED only on transitions and publishes `NavActivity`.
- Browser composition creates and starts the adapter after LP11 construction and exposes an explicit disposer for future machine replacement/teardown.
- Dedicated `tests/lp11-presentation-adapter.test.js` covers cadence, idempotent start/dispose, single sampling, transition-only LED updates, absent DOM targets and teardown. LP11 device tests guard against reintroducing timer ownership.
- Guest printer DONE/interrupt behavior remains driven by the existing printer callback; this extraction moves only presentation telemetry.

### Next stage: Audio Engine behavioral acceptance

The Audio Engine implementation and producer migration are already complete. The remaining gate is behavioral/listening acceptance against representative machine activity:

1. Exercise disk activity, panel switches/lights, terminal output, Model 33 and printer activity.
2. Compare audible behavior, timing, start/stop and pause/resume semantics with the established implementation.
3. Trace any mismatch to its producer or host playback lifecycle; add a focused regression test before correcting it.
4. Keep Web Audio and playback state host-side. Do not move playback into Machine Runtime or redesign the engine without a demonstrated defect.

After this acceptance, select the next Worker boundary from source evidence (Media Manager, Snapshot Service, Storage or transport-neutral runtime assembly). Keep PR #252 open; do not merge without explicit approval.

## Latest handoff — media lifecycle characterization (2026-12-31)

**Verified branch / PR HEAD:** `efcd38628364cfe6fcf903196a23d2da6405d29a`.  
**PR:** [#252](https://github.com/amesk/yaPDP/pull/252), open and unmerged.  
**Full CI #1219:** [run 53018990168](https://github.com/amesk/yaPDP/actions/runs/53018990168) — Node 20 unit, Node 22 unit and every E2E suite all **passed**; overall **success**.

### Accepted media lifecycle characterization

- The call-site matrix in `docs/WORKER-MIGRATION-AUDIT.md` §11.27 now records Storage assignment/reassignment, QuickBoot, Unmount, Detach, Eject, Delete, Snapshot restore and System Reset.
- `tests/e2e-unmount-reboot.js` now explicitly distinguishes Detach (binding removed, bytes retained), Eject (bytes removed, library copy retained), remount after Eject, and Unmount (binding and resident bytes released).
- The same E2E path covers the delayed-delete race: an image is assigned while its confirmation dialog is open; confirmation must not delete it. Deletion is then allowed after detach.
- Production `deleteImage()` checks the live binding at the operation boundary, re-checks after asynchronous storage work, and invalidates affected drive caches after cleanup. UI-disabled state is not treated as the safety boundary.
- No broad Media Manager or `DriveMediaCoordinator` has been introduced. The latter remains a hypothesis until QuickBoot and Snapshot restore characterization show whether a common seam is missing.

### Exact next task

Add focused tests for SnapshotStore restore ordering (compatibility preflight → optional replace-not-merge MountMap application → provider/media restoration → drive-mechanics reconciliation before guest resume) and QuickBoot binding/invalidation ordering. Then decide from the tested call paths whether a narrow shared drive-binding transition coordinator is warranted. Preserve legacy snapshot formats, lazy network loading, image fingerprints, dirty-overlay behavior and the distinct semantics of Detach, Eject, Unmount and Delete.

PR #252 must remain open until the user explicitly approves merging.


## Latest handoff — SnapshotStore failure safety (2027-01-01)

**Verified branch / PR HEAD:** `0d86b66b319202b1d7e5184b761fe3d81d28e60f`.  
**PR:** [#252](https://github.com/amesk/yaPDP/pull/252), open and unmerged.  
**Full CI #1233:** [run 53053091332](https://github.com/amesk/yaPDP/actions/runs/53053091332) — Node 20 unit, Node 22 unit and every sequential E2E suite passed; overall success.

### Snapshot restore safety accepted

- `restoreApply()` completes embedded-resource/image readiness and compatibility preflight before mutating live machine state. Immediately before the first live mutation (MountMap application and CPU/RAM restore), it captures the prior CPU run state and forces `STATE_HALT`.
- The guest run state is released only after RAM, device state, overlay clearing, media/provider restoration, snapshot overlay restoration and remaining restore reconciliation complete. A snapshot-specified run state wins; older/minimal snapshots without one retain the caller's prior run state.
- Any rejection after the first live mutation deliberately leaves the guest in HALT. Restore is **not rollback-atomic**: already-applied MountMap/CPU/RAM/device changes are not reverted. The safety contract is fail-closed, not transactional rollback.
- `tests/snapshotstore.test.js` Test 25 injects a `DiskStore.restoreOverlay()` rejection after the snapshot binding table has been applied; it asserts that partial mutation occurred and CPU remains HALT.
- Earlier Tests 23/24 cover synchronous capture/export exceptions restoring the prior run state.

### Exact next task

Finish the Snapshot Service caller/barrier audit: enumerate every production caller of `restore()`, `restoreApply()` and `loadFromUrl()`; document whether it intentionally allows the old guest to continue during asynchronous image preflight or quiesces it at operation start; check failure/cancel paths and confirm the first-mutation HALT barrier cannot be bypassed. Then characterize capture-side consistency (CPU quiescence across synchronous and asynchronous memory/media capture) before extracting a Snapshot Service boundary. Preserve serialized formats and host-side codecs/persistence. Do not add rollback machinery absent a demonstrated requirement.

PR #252 remains open; do not merge without explicit user approval.

## Latest handoff — Snapshot restore entry-point quiescence (2027-01-01)

**Verified PR HEAD:** `90d25712b55692017dcd0505f8f67a01349e803f`.  
**PR:** [#252](https://github.com/amesk/yaPDP/pull/252), open and unmerged.  
**Full CI #1235:** [run 53061448301](https://github.com/amesk/yaPDP/actions/runs/53061448301) — Node 20 unit, Node 22 unit and every E2E suite all **passed**; exact HEAD matches the PR.

### Restore caller audit and fix

- Production restore entry paths were traced through `src/snapshots.js` and `src/quickboot.js`: QuickBoot state-link restore, startup pending-state image loading, and the operator-supplied-image retry after a compatibility refusal all converge on the SnapshotStore restore path.
- QuickBoot state-link flow quiesces the old guest before its asynchronous state fetch. Startup pending-state loading runs during startup with the guest halted.
- A compatibility refusal intentionally yields control to the operator before live restore mutation; the old guest can be running during that decision interval. This is distinct from the mutation phase, which is centrally halted by `restoreApply()` immediately before its first live mutation.
- Found and fixed a gap in `acceptSuppliedImage()`: the operator-supplied replacement image was mounted into `DataLoader` before the retry's central restore barrier. The old guest could therefore execute briefly against replacement media. It now sets `CPU.runState = STATE_HALT` before `DataLoader.mount()`; successful restore alone releases the snapshot's saved run state, while refusal/failure remains fail-closed.
- `tests/snapshot-supplied-image-quiescence.test.js` characterizes halt-before-mount, successful restoration of the snapshot run state, and remaining halted after retry failure.
- Existing `tests/snapshotstore.test.js` Tests 23–25 continue to cover capture/export synchronous failure recovery and partial-restore fail-closed behavior.

### Accepted CI

Full CI #1235, run ID `53061448301`, exact HEAD `90d25712b55692017dcd0505f8f67a01349e803f`: Node 20 unit, Node 22 unit and every E2E suite passed. PR #252 remains open; do not merge without explicit user approval.

### Exact next task

Finish the Snapshot Service boundary audit on the capture side: establish whether CPU/RAM/device/media data are captured from one coherent machine instant; trace synchronous and asynchronous capture stages, their failure paths and the run-state restoration contract; identify whether the current HALT interval actually covers all data reads or whether a narrower capture barrier is needed. Add focused tests before changing implementation. Preserve serialized snapshot formats and keep codecs/persistence host-side.


## Latest handoff — Snapshot capture quiescence and DiskStore overlay boundary (2027-01-01)

**Verified PR HEAD:** `6e174ba1a54237630f65d8051e67811284794547`.  
**PR:** [#252](https://github.com/amesk/yaPDP/pull/252), open and unmerged.  
**Full CI #1258:** [run 53134079766](https://github.com/amesk/yaPDP/actions/runs/53134079766) — Node 20 unit, Node 22 unit and every E2E suite all **passed** on this exact HEAD.

### Capture-side consistency work

- `capture()` and `exportBytes()` acquire a temporary `EmulationControl` pause lease and keep it through asynchronous capture preparation and overlay capture. The lease is separate from the persisted operator pause preference.
- Capture preparation drains pending disk I/O and its CPU callbacks, then flushes dirty DiskService blocks through the mounted providers before taking the CPU/RAM/device/media snapshot and DiskStore overlay.
- The captured CPU run state is sampled after the disk callback drain, because a completed disk operation may wake a CPU from WAIT to RUN.
- DiskService write-back is tracked as in-flight work. Concurrent flushes of one drive share a Promise; dirty versions ensure a newer write to a block is not cleared by completion of an older write; failed writes retain dirty state for retry.
- Added deterministic coverage for the capture barrier and in-flight write-back in `tests/snapshotstore.test.js` and `tests/disk-callback-wait.test.js`.
- Audited `DiskStore.captureOverlay()`: resident cache blocks are copied synchronously at the capture boundary; IndexedDB is read asynchronously only for blocks absent from the in-memory cache. The IndexedDB persistence flush does not mutate the authoritative resident cache.
- Added Test 9 in `tests/diskstore.test.js` to characterize overlay capture while an IndexedDB flush is pending, including that the captured bytes are copied at the boundary rather than read from a subsequently changed cache block.

### Exact next task

Continue the capture consistency audit beyond disk overlay: trace asynchronous memory compression, embedded media/resource capture, tape-reader and terminal/device snapshot state, and any host callbacks that can mutate captured state during the capture lease. Distinguish guest-time quiescence from host-side persistence and UI activity. Add focused tests for any demonstrated race before changing implementation. Preserve serialized snapshot formats; do not introduce rollback or broad service extraction without evidence.

PR #252 remains open; do not merge without explicit user approval.


### Latest handoff — embedded snapshot media boundary (2027-01-01)

**Verified code HEAD:** `c8adcf0b83a6c8aa083ca1a5fa5b37a9bc132ee3`  
**PR:** #252, open and unmerged.  
**Full CI #1262:** [run 53142827720](https://github.com/amesk/yaPDP/actions/runs/53142827720) — Node 20 unit, Node 22 unit, and every E2E suite passed.

The capture audit found one concrete consistency gap in `SnapshotStore.exportBytes()`: embedded media was retained as a mutable `DataLoader` byte-array reference while asynchronous overlay/version packaging was pending. A host-side mutation of that array could therefore change the bytes later embedded in the snapshot, after the snapshot's other metadata had already been sampled.

- Added a regression in `tests/snapshotstore.test.js`: mutate the original mounted image buffer while export is waiting on asynchronous overlay work; the exported embedded resource must retain the bytes present at the capture boundary.
- Fixed `src/snapshots.js`: embedded resource bytes are copied immediately when collected (`new Uint8Array(bytes)`), before asynchronous packaging.
- The fix preserves the serialized snapshot shape and resource keys; it only makes the captured byte content immutable with respect to later mutations of the DataLoader buffer.
- Full CI #1262 passed on the exact code HEAD above.

Other audited capture inputs: tape-reader timers are pause-aware and its snapshot records timer remainder and logical position; paper tape snapshots synchronously copy their buffer; G60 printer pacing timers are pause-aware and its snapshot copies queued/printed state; VT52 snapshots synchronously collect each terminal state; DiskStore resident cache bytes are copied at the overlay boundary, with IndexedDB reads only for cache-missing blocks. No additional confirmed race was found in these paths during this pass.

### Exact next task

Finish the Snapshot Service boundary audit by checking whether any remaining host-side UI/import/delete operation can mutate the source media identity or metadata while an export is in progress, and inspect remaining VT100/terminal snapshot paths if they are distinct from the already-audited VT52 path. Add focused characterization only where a real mutable boundary exists. Then reconcile the Snapshot Service extraction boundary against the now-characterized capture/restore lifecycle. Preserve serialized formats and keep PR #252 open until explicit merge approval.


## Latest handoff — IndexedDB overlay snapshot and terminal presentation boundary (2027-01-01)

**Verified code HEAD:** `ed0c09faa9b9d3230accdbe4c942a80131365950`.  
**PR:** [#252](https://github.com/amesk/yaPDP/pull/252), open and unmerged.  
**Full CI #1266:** [run 53150285825](https://github.com/amesk/yaPDP/actions/runs/53150285825) — Node 20 unit, Node 22 unit and every E2E suite all **passed** on this exact HEAD.

### IndexedDB overlay consistency

The previous `DiskStore.captureOverlay()` implementation awaited one IndexedDB block read at a time. A concurrent overlay clear (for example, image deletion) could commit between those transactions, producing an overlay assembled from different storage moments.

- Added a regression covering a clear racing with a multi-block overlay capture.
- `captureOverlay()` now freezes overlay membership, per-image fingerprints and resident cache bytes synchronously before yielding.
- All cache-missing blocks are read in one readonly IndexedDB transaction, so a concurrent readwrite clear is ordered relative to that capture transaction rather than interleaving between individual block reads.
- IndexedDB-backed block bytes are copied into the capture result; output shape and snapshot serialization remain unchanged.
- Full CI #1266 passed on exact HEAD `ed0c09faa9b9d3230accdbe4c942a80131365950`.

### Terminal snapshot audit

- VT100 derives from VT52 and participates in the same terminal registry; `vt52SnapshotAll()` collects registered terminals, so VT100 is included in the existing snapshot path.
- `TerminalCore.snapshot()` synchronously captures logical screen/cursor/mode state.
- Found an architectural DOM dependency in hardcopy mode: hardcopy text and scroll state are read from and restored into the DOM `textarea`. This is not a newly demonstrated capture race under the current pause lease, but it prevents the terminal model from being headless.
- Do not fold a hardcopy state-model redesign into the Snapshot Service extraction. Track it as a separate Terminal Core task: own hardcopy text/scroll state in the core and make textarea a presentation adapter, with compatibility tests.

### Snapshot Service boundary and next task

The capture/restore lifecycle is now characterized sufficiently to define the extraction seam: a host-independent service should own the orchestration contract for capture/restore state and failure semantics, while compression/serialization codecs, IndexedDB, image loading, browser UI and persistence remain host adapters. Preserve current serialized formats and keep `SnapshotStore` as the compatibility facade for existing callers.

**Next exact task:** write the proposed Snapshot Service contract (inputs/dependencies, capture preparation/quiescence, immutable capture payload, restore preflight, first-mutation HALT barrier, fail-closed post-mutation errors, run-state release, cancellation/error ownership) and map every current `SnapshotStore` caller to it. Review the contract against existing tests before extracting code. Do not start a broad extraction or change the serialized format in this step.

PR #252 remains open; do not merge without explicit user approval.


### Latest handoff — Snapshot Service contract drafted (2027-01-01)

**Contract commit:** `b52ba43f4604614a7c99766d022e4249faf92f2b` — `docs/SNAPSHOT-SERVICE-CONTRACT.md`.  
**PR:** #252 remains open and unmerged.  
**Last verified full CI before this documentation change:** #1268, run `53161643344`, exact HEAD `df399fe7b9d53e9495bfab14c67026e2eddc24e7`, Node 20 + Node 22 + all E2E passed. CI for the new contract commit and subsequent handoff updates must be checked on the final docs HEAD before claiming it green.

The proposed contract now records:

- Host-independent orchestration ownership and injected runtime, media, overlay, codec, persistence, presentation and policy/UI ports.
- Capture lease → disk I/O drain/callback dispatch → dirty-provider flush → post-drain run-state sample → owned synchronous snapshot → asynchronous compression/overlay/version packaging → exactly-once lease release.
- The distinction between guest-time quiescence and concurrent host-side activity; mutable embedded media and overlay bytes must be copied or transactionally captured at the boundary.
- Restore preflight versus first-live-mutation HALT barrier, optional replace-not-merge MountMap semantics, media/provider/overlay restoration, drive-mechanics reconciliation, success-only run-state release and fail-closed post-mutation errors.
- Caller-specific preflight quiescence: QuickBoot state links and startup pending-state restore halt before asynchronous preparation; direct `restore(snap)` does not halt at entry and can allow the old guest to run during media preflight. This difference must be explicit and preserved unless deliberately redesigned.
- The current facade and serialized snapshot/container formats remain compatible. Cancellation is not exposed as a general API today; no unsupported cancellation guarantee is claimed.
- The Terminal Core hardcopy textarea dependency remains a separate follow-up, not part of Snapshot Service extraction.

**Exact next task:** review `docs/SNAPSHOT-SERVICE-CONTRACT.md` line-by-line against the current `src/snapshots.js` paths and focused tests. Resolve any mismatches (especially restore success finalization order, preflight media side effects, and caller-owned quiescence), then define the smallest extraction seam and its adapter contract. Do not move implementation until that review is complete. After extraction planning, continue to keep the hardcopy DOM/model split separate.

PR #252 must remain open until explicit user approval to merge.


## Latest handoff — late SnapshotStore restore failure closed (2027-01-01)

**Verified implementation HEAD:** `0d970221482f2afeca586366a5a558979ff19422`.  
**PR:** [#252](https://github.com/amesk/yaPDP/pull/252), open and unmerged.  
**Full CI #1273:** [run 53178167608](https://github.com/amesk/yaPDP/actions/runs/53178167608) — Node 20 unit, Node 22 unit and every E2E suite all **passed** on this exact HEAD.

### Defect found during contract review

The previous fail-closed path covered failures during media/overlay restoration, but not a synchronous exception in the final presentation callbacks. `restoreApply()` assigns the snapshot CPU run state after machine/media restoration and then invokes synchronous panel, paper-tape, tape-reader, terminal, printer and page restoration callbacks in the same Promise continuation. If one of those callbacks threw, the Promise rejected after the CPU had already been released from HALT.

### Regression and fix

- Added Test 30 in `tests/snapshotstore.test.js`: make the panel restore callback throw after the snapshot requests RUN; assert the restore rejects and CPU remains HALT.
- Commit `832f23ecafb4f5b31c1ae365bb58fd2784394239` — `test: keep guest halted after presentation restore failure`.
- Commit `0d970221482f2afeca586366a5a558979ff19422` — `fix: fail closed on late snapshot restore errors`.
- `restoreApply()` now tracks whether live mutation has started and has an outer failure handler that reasserts HALT for every subsequent error, including synchronous presentation callback exceptions.
- Preflight failures remain preflight failures: the new handler does not force HALT unless the live-mutation barrier was crossed.
- Restore remains fail-closed but non-atomic; no rollback was added. Snapshot formats and public facade are unchanged.

### Current Snapshot Service contract status

`docs/SNAPSHOT-SERVICE-CONTRACT.md` records the capture boundary, caller-specific restore preflight quiescence, first-mutation HALT barrier, exact success finalization order and failure semantics. The contract now explicitly covers late synchronous presentation failures and points to Test 30. The hardcopy textarea-to-Terminal-Core split remains a separate task.

**Exact next task:** continue the contract review against the production restore paths and tests, then define the smallest Snapshot Service extraction seam and its adapter contract. Do not extract implementation until the contract and caller map are internally consistent. Preserve serialized formats; keep codecs, IndexedDB, media loading and persistence host-side. PR #252 remains open pending explicit merge approval.


## Latest handoff — QuickBoot post-restore failure boundary (2027-01-01)

**Verified implementation HEAD:** `4e89620c1f3c1008a96fae3ef8e3a1ad33d84e73`.  
**PR:** [#252](https://github.com/amesk/yaPDP/pull/252), open and unmerged.  
**Full CI #1278:** [run 53184471299](https://github.com/amesk/yaPDP/actions/runs/53184471299) — Node 20 unit, Node 22 unit and every E2E suite all passed on this exact HEAD.

### QuickBoot restore/preview separation

The state-link flow uses `SnapshotStore.loadFromUrl()`, which may continue with boot-image/preview work after the state has already been applied. Previously, a failure in that later work could enter the same error recovery as a refused restore and resume the pre-restore CPU run state over the newly restored machine.

- Added regression coverage in `tests/quickboot-state-quiescence.test.js`: after `onApplied` marks successful state application, a subsequent preview failure must not resume the old guest.
- `src/quickboot.js` now tracks `stateApplied`; previous-run-state recovery is only permitted before the snapshot has been applied.
- CI #1278 verifies the change on exact HEAD `4e89620c1f3c1008a96fae3ef8e3a1ad33d84e73`.
- Snapshot Service contract now documents this distinction between restore outcome and post-restore QuickBoot presentation/preview work.

### Next exact task

Complete a final source-to-contract review of the public SnapshotStore facade and its callers, especially whether post-restore notifications and preview loading are service responsibilities or caller orchestration. Then define the smallest extraction seam and its ports; do not move codecs, IndexedDB, media loading or UI policy into the host-independent service. Preserve snapshot formats and keep PR #252 open pending explicit merge approval.


## Latest handoff — Snapshot Service extraction seam (2027-01-01)

- Branch: `architecture/worker-and-presentation`; PR #252 remains open and unmerged.
- Previous verified HEAD: `5211580dbbdd1cdbb6af7c0365314e6bb39a7d24`; CI #1279 was fully green (Node 20, Node 22, all E2E suites).
- New contract commit: `5e646a35aa01879249100570642afe494eabc4d4` — `docs: define minimal Snapshot Service extraction seam`.
- Updated `docs/SNAPSHOT-SERVICE-CONTRACT.md` §8 with a proposed minimal orchestration seam: shared capture lease/boundary with path-specific finalizers; restore preflight, first-mutation barrier, ordered restore, run-state release, presentation restore and fail-closed handling; injected semantic ports; browser persistence/codecs/UI kept in the facade/adapters.
- No production code was changed in this step. This is a boundary proposal, not authorization for a broad extraction.
- Important preserved nuance: direct `restore(snap)` may allow the old guest to run during asynchronous media preflight; QuickBoot and startup callers quiesce earlier. The central HALT barrier remains immediately before the first live mutation.
- Exact next task: review the proposed port list against each current helper and caller; identify which helpers are orchestration versus host adapters, and check whether capture's path-specific finalizers can use the same lease wrapper without changing release timing. Then add focused service-boundary tests and extract only the orchestration. Keep all existing facade signatures, formats and E2E coverage. Do not merge PR #252 without explicit approval.


## Snapshot Service source mapping (2027-01-01)

- Reviewed current `src/snapshots.js` capture, export, restore, transport and supplied-image paths against the proposed service seam.
- Added §9 to `docs/SNAPSHOT-SERVICE-CONTRACT.md`, mapping each current helper to service orchestration, runtime/media/persistence/presentation ports, or facade/caller policy.
- Key boundary: move sequencing, not helper implementations wholesale. `capture()` and `exportBytes()` share the capture lease and owned-state boundary but retain distinct facade finalizers. `restoreApply()` is the restore orchestration candidate; decoding, transport, compatibility dialogs and operator workflows remain outside.
- Mutable memory/media/overlay payloads must be owned before asynchronous finalization. Restore preflight may stage media but cannot mutate live machine state before the HALT barrier. The outer fail-closed catch remains active through synchronous presentation restoration.
- Mapping commit: `c597bb8030ca95ba020a2b0b36d9636b1ace41ec` (`docs: map Snapshot Service ports to production helpers`).
- Next exact task: implement the smallest pure orchestration module with injected ports and service-level tests. Start with capture lease lifetime/release semantics and restore preflight/barrier/order/failure semantics; keep the existing `SnapshotStore` facade wired to current adapters. Do not move codecs, IndexedDB, UI, or media fetching. CI for the mapping commit must be checked before further changes.


## Latest handoff — initial Snapshot Service extraction implemented (2027-01-02)

- Branch: `architecture/worker-and-presentation`; PR #252 remains open and unmerged.
- Exact implementation HEAD: `21e887a4a5f67d318c9930f79da84b1aed7cfc53`.
- Added `src/snapshot-service.js`, a host-independent sequencing module with capture-lease and restore-barrier operations. `src/snapshots.js` retains the browser-facing `SnapshotStore` facade and supplies host adapters.
- `capture()` and live `exportBytes()` now share only the capture lease/preparation wrapper; their finalizers and serialized outputs remain separate. `restoreApply()` delegates sequencing to the service; version policy, media preflight implementation, transport/codecs, persistence and UI remain in the facade/adapters.
- Added `tests/snapshot-service.test.js` to the canonical runner. Four isolated snapshot VM harnesses were updated to load the real service module; `pdp11.html` loads it before `snapshots.js`.
- Full CI #1296: [run 53202808869](https://github.com/amesk/yaPDP/actions/runs/53202808869) — Node 20 unit, Node 22 unit and every E2E suite all **passed** on the exact HEAD above.

**Next exact task:** audit production entry points for `snapshots.js` and verify that each loads `snapshot-service.js` first; then check the three facade integrations against the characterized ordering and Promise/result behavior. Keep the service narrow. Do not move codecs, IndexedDB, media loading, persistence or UI. Preserve serialized formats. PR #252 remains unmerged until explicit user approval.


## Latest handoff — Snapshot Service integration accepted; storage boundary audited (2027-01-02)

- Exact implementation/test HEAD: `5b77df7d7600210a8375af1cf5144c6fca3fcb4d`.
- Full CI #1298: [run 53214657517](https://github.com/amesk/yaPDP/actions/runs/53214657517) — Node 20 unit tests, Node 22 unit tests and every E2E suite passed.
- Snapshot Service integration audit confirmed that the production page loading `src/snapshots.js` loads `src/snapshot-service.js` first; `capture()`, live `exportBytes()` and `restoreApply()` retain their separate finalizers, public facade behavior and established ordering.
- Added fail-fast validation: capture refuses to proceed unless `acquirePause()` returns a release function. The focused test confirms preparation/capture are not entered without a valid lease.
- Storage source audit: `src/devices/disk-service.js` is a host-neutral block/cache service with injected providers and CPU-host callbacks. Browser bytes/network acquisition live in `browser-machine.js` + `DataLoader`; persistent guest-write overlay and IndexedDB live in `DiskStore`; logical drive-to-image mapping and localStorage persistence live in `MountMap`. The Node headless assembly supplies file-backed providers directly.
- Decision: do not introduce a generic Storage Manager or move IndexedDB/fetch/localStorage into the machine runtime. Preserve the existing provider seam and host-specific adapters.
- **Next exact task:** audit provider lifecycle under replacement/unmount while disk I/O or flush is pending, including whether stale completions can reach a replaced drive and whether dirty writes can be lost. Characterize before changing code; do not alter media semantics or snapshot formats.
- PR #252 remains open and unmerged pending explicit user approval.


## Latest handoff — Storage deletion and import failure paths accepted (2027-01-02)

- Branch: `architecture/worker-and-presentation`; PR #252 remains open and unmerged.
- Code/test HEAD: `16f76bb94f8fad03435e9186177534079cef17cf`.
- Full CI #1326: [run 53253626487](https://github.com/amesk/yaPDP/actions/runs/53253626487) — Node 20 unit, Node 22 unit and all four E2E shards passed on that exact code/test HEAD.
- Destructive image deletion now retires the live DiskService provider/cache under a pause lease, drains I/O, checks assignments, removes persistent overlay and image bytes, and releases the lease on success or failure. The Storage confirmation UI awaits completion and reports failure without closing the dialog.
- IndexedDB transaction failures now propagate from `DiskStore.clear()` and `dbDelete()`; in-memory DiskStore indexes are cleared only after successful overlay deletion. Failure tests cover overlay deletion and the Storage UI.
- Import now awaits stale overlay cleanup before persisting, mounting or publishing replacement image bytes. If cleanup rejects, the new image is not persisted, mounted or published. A focused failure-injection test covers this path.
- **Important limitation:** image deletion clears the DiskStore overlay and image bytes through separate IndexedDB operations in `Promise.all`; this is not atomic. A partial failure is surfaced to the operator, but there is no cross-store rollback/compensation. The audit records this explicitly in `docs/WORKER-MIGRATION-AUDIT.md` §11.42.
- Documentation reconciliation commit: `ebd19fbd781be5f9db8eb0f713407cdfab565925` (`docs: record storage deletion failure handling`). This documentation commit and the following roadmap update still require a fresh full CI run on their final documentation HEAD.
- **Next exact task:** continue the Storage lifecycle audit from this baseline. Characterize post-retirement reassignment and the residual partial-delete recovery semantics before changing behavior or introducing another abstraction. Preserve the distinction between non-destructive Unmount/Eject and destructive Delete.
- PR #252 must remain open until explicit user approval to merge.


## Latest handoff — Storage deletion compensation under CI (2027-01-02)

- Branch: `architecture/worker-and-presentation`; PR #252 remains open and unmerged.
- Characterization baseline: `2657be4655162f14074ecf9f99f7174feccb8151`; CI #1329 fully green (Node 20, Node 22, E2E shards 1–4).
- Implementation: `a1b375b2e40f653c0083b112de2ac149f30d8534` — `fix: compensate partial disk image deletion`.
  - `dbDelete()` now reports whether a persistent image record was actually deleted.
  - Destructive image deletion keeps a private copy of the imported image bytes, deletes the base image first, then clears the DiskStore overlay.
  - If overlay clearing fails after the base image was deleted, the code restores the base bytes through `dbPutStrict()` before surfacing the failure. If compensation also fails, both errors are reported.
  - If the base-image deletion fails, the overlay is not touched.
- Regression: `d600400d8db36a32fa6b1cba2945cfcf5233caab` — `test: verify partial delete recovery and retry`. It asserts restored bytes after an injected overlay-clear failure, then a successful retry that removes both the base image and library entry.
- Documentation reconciliation: `a34dbedd12dabe2824a6b093e6ae3b823a6f8fc0` — `docs: record compensating disk deletion recovery`; §11.43 of the migration audit records the behavior and limitation.
- **CI for the final code/test HEAD:** run #1331, [run 53257122183](https://github.com/amesk/yaPDP/actions/runs/53257122183), was still in progress when this handoff was written. It must not be called green until Node 20, Node 22 and all four E2E shards have succeeded. The documentation commits will trigger a newer run on the final docs HEAD; that run is the final acceptance check.
- **Important limitation:** the two IndexedDB databases still cannot participate in one atomic transaction. The known image-delete/overlay-clear partial failure is compensated; if the compensating image write itself fails, automatic recovery is not guaranteed.
- **Next exact task:** verify full CI on the final documentation HEAD. If green, continue the Storage lifecycle audit with provider re-registration/reassignment after retirement; do not introduce a generic Storage Manager. Keep PR #252 unmerged pending explicit user approval.


## Latest handoff — provider re-registration race characterized (2027-01-02)

- Branch: `architecture/worker-and-presentation`; PR #252 remains open and unmerged.
- Accepted previous baseline: `b4d0bf24e150d74636988c5b1cf247a207589f11`; CI #1333 full green (Node 20, Node 22, E2E shards 1–4).
- New characterization: `8ad2f6b6a1e067fa02c60d8db447a3599b97a5b1` — `test: characterize provider re-registration during deletion`; follow-up `718413165556413e32226530f803dd2fa89c248f` — `test: expose provider registration in storage harness`.
  - Extends Storage test 11b to model the actual snapshot restore seam `__yapdpMountProvider(url)` during pending overlay deletion.
  - The raced MountMap binding is removed and controller control blocks are invalidated, but the provider re-registration remains active after delete cleanup. This is a characterization of a current lifecycle gap, not a production fix.
- Audit update: `31a94ac7022f7523ee56491cf10e4ec30fa5481e` — `docs: record provider re-registration race`, audit §11.44.
- CI for final documentation HEAD is not yet confirmed. The initial test run #1334 was started on the earlier characterization commit and may be superseded; verify the newest run after docs commit.
- **Next exact task:** design a shared exclusive media-lifecycle coordination boundary for snapshot restore and destructive deletion, then characterize both orderings (restore starts during delete, and restore starts before deletion's retirement check). The existing EmulationControl pause lease is not an exclusive lock. Do not paper over this by only unmounting a second time at delete completion; an already-running restore could register the provider after that finalization.
- No production behavior changed in this step. Do not claim the provider race fixed. PR #252 remains unmerged pending explicit user approval.


## Latest handoff — shared media lifecycle lock implemented (2027-01-02)

- Branch: `architecture/worker-and-presentation`; PR #252 remains open and unmerged.
- Previous accepted CI baseline: #1337, full green for `a820c75ecc77252e36ea58f9c2bc2fa4f07fd3ee` (Node 20, Node 22, E2E shards 1–4).
- New implementation: FIFO host-side lock in `src/media-lifecycle-lock.js`, published as `window.__yapdpMediaLifecycleLock` and loaded before browser-machine. It is separate from EmulationControl pause leases.
- Shared lock coverage:
  - Snapshot restore: lock acquired before preflight and held through provider registration and full restore/presentation completion.
  - Supplied-image retry: lock held across DataLoader mount and replayed restore.
  - Destructive image delete: lock held across provider retirement, persistent delete/compensation, catalog cleanup and browser pause-lease release.
  - Storage assignment/detach: lock held across ensureMounted and MountMap/cache changes; deleting guard rechecked after async mount.
  - Image import/re-import: lock held across overlay cleanup, byte persistence, optional provider registration/mount and catalog publication.
  - Disk export: lock held across ensureMounted/provider registration and export read.
  - Startup catalog hydration is gated by `__yapdpImagesReady`; Snapshot restore waits for it, and Storage exposes Delete only after the catalog list is refreshed.
- Tests added/updated: `tests/media-lifecycle-lock.test.js`, `tests/state-mountmap.test.js`, `tests/storage-library.test.js`; Storage harness now loads the production lock module. Storage test 13 verifies import waits while the lock is held.
- Audit: `docs/WORKER-MIGRATION-AUDIT.md` §11.45. Remaining boundary: non-destructive Eject/Unmount and Reset image/Reset all still mutate DataLoader or DiskStore state outside the lock; characterize their interaction with in-flight deletion before claiming all media mutations are serialized.
- Code/test commits: `8a20184522f7b602082325b53e9d85f2d17e6af2`, `b4a873541ec37938cce808096406253373fcdcfe`, `f4e134a62684c676f888c4608d6184202b3856a6`, `c491dbc0de9e75512b1e970dceaff5f27220b105`, `96b8940b8c3f976e1add3566b76cb904c82ece1e`, `49cb5c5e1ccd7f95839ac0dd3750b04f0d84763f`, `63a2e6dece24480990a640055867d5004e7bfbd1`, `1a0faa0e1c2171dcc8e1b1312f4bff03a35170df`, `6985203e17179ea603e33e16b2fe8cbfc35ea15e`, `411b7399ef999fcfcdfdc187bff7d92848da0369`, `5eb2959d6934470dcf843c66fd1e64a81610f605`, `f9c2778c4078f4b647f7d95878e66ab8c0258e5b`, `eaad2295a6ea294bdb5d1e7cda442f8ae0f4ce41`, `62386cfde437955b3f1c90ce890b99fb1f165e67`, `395f7e030f44d1f943fe3c10050ee11c7475b504`.
- Docs commit: audit `de5a93c061bbc35a697afc8c90fe0b00ed2451f9`; roadmap update pending this commit.
- **CI:** not yet confirmed for the current documentation HEAD. Verify latest Actions run; require Node 20, Node 22 and all four E2E shards green before accepting this stage.
- **Next exact task after CI:** audit non-destructive Eject/Unmount and Reset image/Reset all against in-flight deletion. Add focused interleaving tests before deciding whether those actions need the shared lock; do not broaden into a generic media manager.

## Latest handoff — shared media lifecycle lock accepted (2027-01-02)

- Branch: architecture/worker-and-presentation; PR #252 remains open and unmerged.
- Accepted implementation/test HEAD: 1bb56d8d62ddba301bbdc7b5bf805d156dfcfd5a.
- **Full CI #1364 green:** https://github.com/amesk/yaPDP/actions/runs/53274367410. Node 20 unit, Node 22 unit, E2E shards 1–4 all succeeded.
- The FIFO host-side media lifecycle lock now serializes Snapshot restore, supplied-image retry, destructive image deletion, Storage drive assignment/detach, image import/re-import and disk export. Snapshot holds it from before preflight through presentation completion; delete holds it through provider retirement, persistent deletion/compensation and pause-lease release. The lock is distinct from EmulationControl's guest pause lease.
- Two additional race fixes are included: deletion captures compensation bytes only after acquiring the lock (so a queued import cannot make its backup stale), and imports determine whether the URL is already mounted only after acquiring the lock (so a restore ahead of a queued import cannot leave stale DataLoader bytes in place).
- Regressions: tests/media-lifecycle-lock.test.js, tests/state-mountmap.test.js, tests/storage-library.test.js tests 11a/11b/13, plus updated VM harnesses in image-fingerprint-invalidation, legacy-state-version, snapshot-supplied-image-quiescence, and storage-create-empty.
- Audit: docs/WORKER-MIGRATION-AUDIT.md §§11.45–11.46. Audit commit 3b908cf5eeed5f0711425622ecb7041ba939edaf records full CI acceptance and the two ordering regressions.
- **Next exact task:** characterize and serialize the remaining Storage lifecycle operations against deletion: non-destructive Eject/Unmount, Reset image/Reset all (flush then clear), and empty-image creation (currently has a non-awaited stale-overlay clear). Add focused interleaving tests before changing behavior. Do not broaden into a generic Media Manager.
- No merge performed. PR #252 remains pending explicit user approval.

## Latest handoff — remaining Storage lifecycle audit (2027-01-02)

- Accepted shared-lock code/test baseline: `1bb56d8d62ddba301bbdc7b5bf805d156dfcfd5a`; full CI #1364 green. Documentation-only HEAD before this audit: `5c8f1f2ed380b5857637b52f489b57b4dd06cf85`; CI #1366 full green (Node 20, Node 22, E2E shards 1–4).
- Source audit findings recorded in `docs/WORKER-MIGRATION-AUDIT.md` §11.47. No production behavior changed.
- Eject only drops DataLoader bytes; Unmount additionally removes MountMap binding and resets controller/audio presentation, but neither path calls DiskService.unmountDrive. Provider/cache lifetime therefore remains distinct and needs caller-level characterization.
- Reset image / Reset all perform all-drive flush + cache reset, then clear overlay, without the shared media lifecycle lock. Reset All's `DiskStore.clearAll()` also clears in-memory state before persistence success and resolves on IndexedDB transaction error.
- Empty-image creation publishes/persists base bytes before a non-awaited `DiskStore.clear(url)`; stale overlays can survive the creation boundary.
- **Next exact task:** tests first for Reset-vs-delete FIFO ordering, clearAll transaction failure preservation, empty-image stale-overlay cleanup failure, and Eject/Unmount with resident provider/cache and pending deletion. Only then change production code. Preserve the existing all-drive flush/reset semantics unless a separate test-backed decision says otherwise.
- No merge performed. PR #252 remains open and unmerged.

## Latest handoff — Storage reset/create/eject/unmount serialization (2027-01-02)

- The §11.47 findings are now addressed in code: Reset image/Reset all, empty-image creation, Eject and Unmount use the shared media lifecycle lock.
- `DiskStore.clearAll()` now preserves pending/index/origin state until IndexedDB clear commits and rejects transaction failures. Tests cover a persisted dirty block and failure preservation.
- Empty-image creation waits for stale-overlay clear under the lock before strict base-byte persistence and catalog publication. Failure leaves no base bytes/catalog entry.
- Eject/Unmount now serialize; Unmount re-reads MountMap only after lock acquisition. A regression test proves it waits behind an existing lock.
- Provider retirement remains deliberately unresolved: Eject/Unmount do not call `DiskService.unmountDrive()`; next task is to characterize pending I/O and resident dirty blocks before deciding a flush-and-retire contract. Avoid dropping provider caches or dirty guest writes.
- CI #1373 failed Node 20/22 unit suites due test setup/expectation issues; all four E2E shards passed. The fixture and error-message contract were corrected in subsequent commits. Do not cite #1373 as acceptance.
- **Next exact task:** inspect and test provider lifecycle at Eject/Unmount with dirty resident blocks and pending I/O; prove whether writes drain and stale callbacks can reach guest memory before changing provider ownership.
- No merge performed. PR #252 remains open and unmerged.

- Follow-up source-comment correction: `src/dragdrop.js` now accurately documents that Unmount removes the MountMap binding and invalidates the controller assignment while preserving the provider/write-back overlay. Code commit `a12fbdefb7186d09df294c2079a69c8a77492249`; no runtime behavior change.

## Latest handoff — dirty disk cache across Eject/Unmount (2027-01-02)

- Accepted characterization test HEAD: `edc89336eddee3d5c7e96c29c5511bd16e038de5`.
- **Full CI #1383 green:** https://github.com/amesk/yaPDP/actions/runs/53279933889 — Node 20 unit, Node 22 unit, and E2E shards 1–4 all passed.
- New characterization in `tests/dataloader.test.js`:
  - Test 9: a dirty DiskService provider cache survives DataLoader unmount, but a subsequent provider re-registration modeled by `DiskService.mountDrive()` replaces the record and loses the old unflushed dirty cache.
  - Test 10: a delayed provider flush can complete after DataLoader unmount and clear the dirty generation on success.
- This is not yet a production fix and does not prove that the real Storage UI always triggers this sequence. The re-registration test currently models the provider-registration seam in a headless harness; the next step must exercise the actual browser seam/caller.
- **Next exact task:** trace Eject/Unmount → DataLoader unmount/remount → `registerMountProvider()` → `machine.mountDrive()` → DiskService record replacement. Add a caller-level regression for dirty resident blocks with queued/in-flight flushes. Only then choose whether to reuse the existing provider or establish a safe flush/replacement handshake. Preserve dirty guest writes; do not retire providers or replace records blindly.
- Audit details: `docs/WORKER-MIGRATION-AUDIT.md` §11.49.
- PR #252 remains open and unmerged; no merge performed.


## Latest handoff — real browser provider registration traced (2027-01-02)

- Source trace recorded in `docs/WORKER-MIGRATION-AUDIT.md` §11.50; audit commit `c88a00512fb501f948cabd7eeb4ab14c49f24b3c`.
- The real path is `ensureMounted()` → `registerMountProvider()` → `window.__yapdpMountProvider()` → `ensureProvider()` → `machine.mountDrive()` → `DiskService.mountDrive()`. The last call unconditionally replaces the full provider/cache/dirty record.
- `dataLoaderProvider()` reads DataLoader dynamically, so ordinary Eject/Unmount followed by remount can reuse the existing provider and preserve its dirty cache. Unconditional re-registration is unnecessary on that path.
- Same-URL import/re-import is a distinct content-replacement operation. It must not be made idempotent by the same rule: the old provider/cache needs an awaited, pause-protected flush/quiesce/replacement handshake so an old delayed flush cannot repopulate the overlay after `DiskStore.clear(url)`.
- No runtime code changed in this audit step. Existing Test 9 remains a headless analogue; caller-level tests through the actual browser seam are still required.
- **Next exact task:** add a production-seam regression for ordinary remount preserving the existing provider and dirty state, then a delayed-flush regression for explicit same-URL replacement. Implement the smallest explicit split between ensure/reuse and replace, with pause lease + disk quiescence/flush held across overlay cleanup and replacement. Do not change global `DiskService.mountDrive()` semantics or reuse destructive-delete retirement without proving the import contract.
- PR #252 remains open and unmerged; no merge performed.


## Latest handoff — provider reuse/replacement handshake implemented (2027-01-02)

- Runtime changes: `ensureProvider()` reuses an existing DiskService record; explicit same-URL content replacement now uses pause → disk I/O quiescence → old-provider flush → overlay clear/new-byte persistence → provider replacement → pause release.
- Focused production-function regression tests were added to `tests/dataloader.test.js`: exact dirty-record preservation on ordinary registration and delayed old-provider flush under a held pause lease.
- Audit details: `docs/WORKER-MIGRATION-AUDIT.md` §11.51.
- **Validation gate:** full CI Node 20 + Node 22 + all E2E shards is still required. Do not mark this stage accepted or proceed to merge until green.
- PR #252 remains open and unmerged.

- Additional caller-level regression: `tests/storage-library.test.js` delays the replacement-preparation lease and proves the real Storage import flow does not persist/mount new bytes or replace the provider until old-provider preparation resolves; lease release follows provider replacement. Audit §11.52.


## Current verification checkpoint — provider replacement stage (2027-01-02)

- Current branch HEAD: `c208f679851b45227d990604f846147ce0ffc0f2`.
- Production changes: ordinary `ensureProvider()` reuses an existing DiskService record; explicit same-URL replacement pauses the guest, drains disk I/O, flushes the old provider, clears the overlay, persists new bytes, installs a fresh provider, then releases the pause lease.
- Tests: `tests/dataloader.test.js` executes the actual browser-machine provider functions against DiskService, including a delayed write; `tests/storage-library.test.js` covers delayed preparation in the actual Storage import flow.
- Source audit: `docs/WORKER-MIGRATION-AUDIT.md` §§11.50–11.52.
- **CI is not yet verified:** the GitHub Actions run lookup and combined commit-status lookup returned no runs/statuses for the latest HEAD. Do not infer green from that absence. The next step is to get the full CI triggered/visible and resolve any failures before accepting this stage.
- PR #252 remains open and unmerged.


## Current verification checkpoint — provider replacement test correction (2027-01-02)

- Latest implementation/test commit: `2cafbb0c3c6644e3e22a879afaaf27cd17bd34c2` (`test: synchronize provider flush test on write start`). Documentation reconciliation: audit §11.53 in commit `d66d123728af0574c445c73085169c125d538814`.
- CI run #1395 on the previous test revision failed in both Node 20 and Node 22 at test 12 of `tests/dataloader.test.js`. All four E2E shards passed; 215/216 unit-test files passed. The failure was the test's assumption that two microtask turns were enough to observe the old provider's write start.
- Test 12 now synchronizes on an explicit signal from the test provider's `writeBlock()`, rather than a guessed microtask count. The delayed write, dirty-cache persistence, pause-lease retention and replacement-order assertions remain intact. No production code was changed for this test-only correction.
- **CI acceptance is pending:** the corrected implementation/test HEAD must pass full Node 20 + Node 22 + all E2E shards. Do not treat run #1395 as green and do not accept this stage until a fresh run passes.
- PR #252 remains open and unmerged; no merge is authorized by this work.


## Latest handoff — same-URL provider replacement accepted (2027-01-02)

- Branch HEAD: `b4aef461efa1d4936517e19a218242c161c0ea1d`; PR #252 remains open and unmerged.
- **Full CI #1398 green:** https://github.com/amesk/yaPDP/actions/runs/53284668425. Both unit jobs (Node 20 and Node 22) and all four E2E shards passed on this exact HEAD.
- The provider reuse/replacement stage from audit §§11.50–11.53 is accepted: ordinary remount preserves an existing DiskService provider record; intentional same-URL import uses a pause-protected, quiesced old-provider flush before overlay cleanup, new-byte persistence and provider replacement. The pause lease remains held until replacement completes.
- The test-harness timing correction in `tests/dataloader.test.js` synchronizes on the provider's actual `writeBlock()` start signal; no production timing was weakened or changed for that correction.
- **Next exact task:** audit failure paths of the same-URL replacement handshake end-to-end: failures during old-provider preparation/flush, overlay clear, strict base-byte persistence, and fresh provider installation. Establish which prior medium/base bytes and overlay remain recoverable at each boundary, then add focused failure-injection tests before changing production behavior. Do not expand into a generic Media Manager or alter global `DiskService.mountDrive()` semantics.
- No merge performed; PR #252 still requires explicit user approval.
