# Worker and Runtime Architecture Roadmap

**Status:** living implementation roadmap for the Worker and presentation separation.
**Branch:** `architecture/worker-and-presentation`
**Related work:** [PR #252](https://github.com/amesk/yaPDP/pull/252)
**Last reconciled:** 2026-12-29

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

**This section is the authoritative live status.** Earlier sections describe architectural findings and historical milestones. When a status statement elsewhere conflicts with this section, update the stale passage rather than treating both as current.

**Last reconciled:** 2026-12-29  
**Branch:** `architecture/worker-and-presentation`  
**PR:** [#252 — architecture: prepare Worker and presentation separation](https://github.com/amesk/yaPDP/pull/252)  
**PR state:** open, not merged; GitHub currently reports `mergeable: true`. Do not merge without explicit user approval.  
**Code head covered by CI #1084:** `4d72bc83b92305ac41cf042b067599f121ad8ede`  
**Current branch head:** verify the live branch head in GitHub before resuming; documentation-only updates may advance it without changing the code head covered by the recorded CI run.

### 5.1 Current stage

The Panel API implementation now includes:

- controller-owned rotary and toggle state transitions;
- semantic LOAD ADRS, EXAM/DEP, CONT and START operations with machine-side effects kept outside the DOM renderer;
- switch-register set/toggle ownership through the controller, while preserving `CPU.switchRegister` as a CPU-owned, snapshot-compatible field;
- `resetControls()`, with operator-state reset separated from power/reboot orchestration;
- defensive `getState()` and `getTelemetry()` snapshots;
- production DOM consumers using the controller getters for state/telemetry;
- one coherent telemetry projection at the existing CPU-pass repaint boundary, plus explicit pause/resume repaint;
- no `subscribe()` API: it remains deliberately deferred until a real independent push consumer and its publication contract exist.

The last code change fixed a regression in `restorePanelState()`: saved rotary detents must be restored from serialized panel state, not from the live operator-state snapshot. The reset-panel path continues to use the controller snapshot.

**Acceptance status:** implementation and Node 20/22 unit tests are green on the current head; the complete E2E job is still running. Therefore the Panel API stage is **awaiting full CI acceptance**, not yet marked fully complete.

### 5.2 Live work-status table

| Work area | Status | Current evidence / exit condition |
|---|---|---|
| CPU execution boundary and runtime driver | Complete (foundation) | Driver is wired into the production processor loop; existing instruction engine retained. |
| Machine deadlines vs host wake-up scheduling | Complete (foundation) | Shared deadline queue and host scheduler exist; DL11/KW11-P timing and pause behavior are characterized. UDA50 callback deferrals remain a separately tracked investigation. |
| Minimal guest Machine Control (`run/step/halt`) | Complete (foundation) | Shared facade and headless scheduler integration tests exist. This does **not** complete application-level power, pause, boot and reboot orchestration. |
| Panel state and telemetry projection | Complete | Pure projection and persistent operator state are extracted; transient `autoIncr` remains transient. |
| Panel Controller semantic operations | Complete, pending stage CI | Rotary/toggle, LOAD ADRS, EXAM/DEP, CONT, START, switch-register operations and reset boundary are behind the controller/adapters. |
| Panel read API (`getState/getTelemetry`) | Implemented, pending full CI | Defensive snapshots are implemented and consumed by the DOM path. |
| Panel subscriptions (`subscribe`) | Deferred intentionally | No independent push consumer currently justifies a subscription mechanism. Revisit only when a concrete consumer exists. |
| Full Panel API CI acceptance | Awaiting E2E rerun | CI #1084: Node 20 and Node 22 passed; the E2E job was cancelled before a conclusion. A rerun of that E2E job has been requested. |
| Console / Terminal contract and StepEngine boundary | Not started | Next architectural investigation after current CI passes; first trace existing paths and characterize behavior. |
| Host-side Audio Engine boundary | Not started (design/extraction) | Existing audio functionality is not being replaced; identify semantic event boundary before moving ownership. |
| Media Manager boundary | Not started (contract) | Existing media and disk services must be audited before deciding whether a new facade is needed. |
| Snapshot Service boundary | Not started (contract) | Existing StateFormat/snapshot implementation remains; define a safe capture/restore boundary without changing formats. |
| Application-level Machine Control | Not started (contract) | Define host pause, power, boot/reboot and physical interlock orchestration separately from guest run/step/halt. |
| Transport-neutral runtime assembly | Not started | Define explicit I/O, clock, scheduler and host capabilities while reusing the same CPU/machine implementation. |
| Storage boundary review | Not started | Audit existing providers and ownership; do not move browser persistence into Worker by default. |
| Worker protocol and browser Worker host | Not started | Blocked on understanding the runtime-facing contracts and transport-neutral assembly. |
| Node / Worker behavioral parity | Not started | Required before making Worker-backed execution the default. |
| Existing DOM presentation as adapter | In progress / compatibility path | It remains the production presentation and migration reference; continue removing direct dependencies only when contracts are ready. |
| Three.js panel, terminals, paper and printer | Not started | Later presentation work over shared semantic APIs; do not duplicate machine/device behavior. |
| Headless/text presentation contract | Partial foundation | Headless runtime and automation exist; a complete shared presentation/operator contract remains to be demonstrated. |

Status meanings:
- **Complete** means implemented and accepted by the relevant tests/CI, not merely designed or documented.
- **In progress** means a concrete implementation or validation is underway.
- **Not started** means no accepted implementation exists; existing adjacent code or an audit does not count as completion of the boundary.
- **Deferred intentionally** means a conscious decision not to add the capability until a real requirement appears.

### 5.3 Recent implementation commits

The following commits are the recent Panel API work on this branch, in chronological order:

| Commit | Change |
|---|---|
| `b41a60c` | Implemented `resetControls()` and its controller/characterization coverage. |
| `3a53c8d` | Added defensive `getState()` and `getTelemetry()` controller reads. |
| `25252c6` | Added snapshot-isolation and invalid telemetry-provider unit tests. |
| `a6e0c27` | Wired the production telemetry provider and routed the CPU-pass light update through the Panel API. |
| `5c20a37` | Changed the DOM reset path to read operator state through `getState()`. |
| `6fc4694` | Made a missing telemetry provider an explicit error rather than a silent null result. |
| `1d48b2c` | Updated tests for the explicit missing-provider error. |
| `79c369f` | Reconciled `docs/PANEL-API.md` with the read API, coherent publication point and intentionally deferred subscriptions. |
| `efcf25b` | Corrected characterization harnesses for the new controller getters; this change also exposed a saved-state rotary restoration regression. |
| `4d72bc8` | Fixed `restorePanelState()` to restore rotary detents from serialized panel state; reset-panel reads remain controller-backed. |
| `bc9a256` | Initial roadmap reconciliation: live status table, current CI evidence, exact next task and handoff maintenance rules (documentation-only; follow-up wording corrections are also documentation-only). |

Earlier accepted Panel API milestones and their CI references remain documented in the historical sections above and in `docs/PANEL-API.md`.

### 5.4 Current CI result

**Workflow:** CI #1084  
**Run ID:** `52556324208`  
**Head:** `4d72bc83b92305ac41cf042b067599f121ad8ede`  
**Run URL:** https://github.com/amesk/yaPDP/actions/runs/52556324208

| Job | Result at last check |
|---|---|
| Unit tests (Node 20) | Passed |
| Unit tests (Node 22) | Passed |
| E2E (every suite, via `tools/validate.js`) | Cancelled; rerun requested |

**Overall result: pending.** The original E2E job (`162613444373`) was cancelled before producing a result; a rerun was requested through GitHub Actions. Do not mark the Panel API stage accepted and do not start the next implementation change until the rerun completes successfully. If E2E fails, inspect the failing suite and logs, fix the regression, push the smallest justified correction, and wait for a new full CI run. A green unit-test matrix alone is insufficient.

Previous E2E run #1083 exposed failures in `snapshots`, `snapshot-image`, `state`, `import-export` and `state:disk-access`. The suspected cause was the accidental use of live operator state in `restorePanelState()`; commit `4d72bc8` restores the serialized-state source. CI #1084 is the acceptance check for that correction.

### 5.5 Exact next task

**Immediate task: finish the CI #1084 E2E rerun.** Poll the rerun of job `162613444373` until it has a final conclusion. Do not make unrelated code changes while it is running.

**If CI #1084 is fully green:** close the Panel API stage in this roadmap (record the final run result and date), then begin the next work item:

> **Console / Terminal source audit — no extraction yet.** Trace the production paths for DL11, console bridges, Model 33, VT52, VT100 and 15IE, including all StepEngine and public JS automation consumers. For each path, document (a) guest/device semantics such as registers, interrupts, receive/transmit pacing, BREAK and byte ordering, and (b) host presentation concerns such as glyph mapping, screen state, paper rendering, keyboard input, focus and scrolling. Identify the smallest existing seam and the behavior that must be characterized before changing ownership. Add or identify focused characterization tests. Update the relevant design document and this roadmap before proposing the first extraction.

The audit must not replace device-specific semantics with a generic byte pipe. Do not start a Console/Terminal implementation until the source trace and test plan are reviewed and the boundaries are clear.

**If CI #1084 fails:** the next task remains diagnosis and repair of the failing E2E behavior. Do not proceed to the Console / Terminal audit implementation until the current Panel API acceptance gate is green.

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

### C. Audio Engine boundary

1. Inventory sound call sites and their semantic causes.
2. Separate event production from host playback, gain/pan and user preferences.
3. Preserve per-source controls and pause/mute behavior.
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

