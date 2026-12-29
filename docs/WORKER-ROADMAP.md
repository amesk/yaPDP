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

**Verified baseline before toggle extraction:** commit `b968d0a15322d18b8696b7d3cfc26a3fd0c70eb7`; CI run `52348113997` completed successfully. The toggle extraction and its test-harness follow-up are the current CI gate.

## 5. Current stage

**Panel API — LOAD ADRS acceptance gate (blocked by a characterization-test harness defect).**

The rotary and toggle state transitions, LOAD ADRS, EXAM/DEP, CONT and START now live behind the Panel Controller. EXAM/DEP memory semantics are implemented by the DOM-independent machine module `src/core/front-panel-memory.js`. LOAD ADRS delegates the switch-register-to-display-address transfer to the machine adapter; START delegates device reset, PC loading and optional RUN to the same adapter. The DOM adapter retains switch animation and ambient-hum feedback.

START passed full CI #1060 for commit `3eef6c28057855e829cf77cab6bd816c3d522c60`. LOAD ADRS implementation is commit `6668151dee932fa5c0f729ce1f16a27a3f32e499`; CI #1061 (`52482833153`) failed on both Node 20 and Node 22. In both jobs, 198/199 test files passed. The sole failure is `tests/panel-command-handlers-characterization.test.js`, assertion at line 127: expected `panel.autoIncr === 0`, received `3`. The test's mock `window.yapdpMachinePanel.loadAddressFromSwitches()` copies the address but omits the controller-owned transient auto-increment reset. Production `panel-controller.js` does reset `state.autoIncr` after the machine adapter call. E2E was skipped because unit tests failed.

The immediate correction is to make the characterization test double model the complete delegated controller contract (including the transient reset), not to add a second reset in the DOM adapter or weaken the assertion. Then rerun full CI, including E2E. Do not begin the next implementation stage until that run is green.

### Remaining Panel API work (accepted direction)

1. **Switch register ownership.** Audit every `CPU.switchRegister` read/write and the actual rocker-bank gesture semantics. Extract validated `setSwitchRegister(value)`; add a bit-toggle operation only if it represents a real existing interaction. Keep snapshot serialization and public JS compatibility intact.
2. **POWER LOCK and reset boundary.** Panel state records the physical detent and operator intent. Machine Control owns power transitions, config synchronization, auto-boot and reboot orchestration. `resetControls()` represents the existing physical-control reset as part of that workflow; it must not absorb storage, disk flush or boot orchestration.
3. **Read-only state and telemetry.** Define defensive `getState()` and `getTelemetry()` snapshots. Add `subscribe(listener)` only with identified consumers and explicit coherent publish points. No generic event bus and no per-instruction notification stream.
4. **Application-facing/headless facade.** Expose one `machine.panel` contract to browser and Node/headless callers. It must drive the same runtime and host scheduler; it must not create another machine or scheduler. Add focused module and integration tests.
5. **Compatibility and docs.** Keep legacy browser globals/automation as adapters until parity is proven. Keep proposed API names explicitly marked as proposals until exported and tested.

The controller owns operator-state transitions and command interlocks. Machine modules/adapters own address/MMU/memory/PSW operations and START's I/O reset, PC load and optional RUN. The DOM adapter owns switch animation, sound, ambient hum, console flush and legacy lamp-cache effects. POWER/reboot orchestration belongs to Machine Control/host integration.

## 6. Next stages — provisional sequence

These are ordered by dependency, but the exact scope of each stage must be revalidated against the code and tests when reached.

### A. Complete the Panel API

1. Clear the LOAD ADRS characterization harness failure and obtain a green full CI run (Node 20, Node 22 and E2E).
2. Extract switch-register setters after auditing all production callers and snapshot compatibility.
3. Define POWER LOCK / `resetControls()` ownership without moving reboot orchestration into the controller.
4. Add defensive state/telemetry reads and bounded subscriptions only where consumers and publication points are established.
5. Expose the same tested `machine.panel` facade in browser and headless hosts, reusing the existing scheduler/runtime.
6. Keep `docs/PANEL-API.md` reconciled with implementation; proposed methods must not be presented as implemented prematurely.

### B. Separate logical console I/O from terminal presentation

1. Audit DL11, console bridges, Model 33, VT52/VT100 and 15IE paths.
2. Identify which behavior is guest/device semantics (registers, interrupts, receive/transmit pacing, break, byte streams) and which is host presentation (glyph mapping, terminal screen, paper, keyboard UI, scroll/focus).
3. Preserve the existing JS automation and steps-engine contracts through adapters.
4. Add headless tests for logical I/O and browser tests for rendering/input mapping.
5. Do not replace terminal behavior with a generic byte pipe if doing so loses device-specific timing or control signals.

### C. Define host-side audio events

1. Inventory current sound call sites and their semantic causes.
2. Separate event production from audio playback, gain/pan and user preferences.
3. Preserve per-source controls and pause/mute behavior.
4. Keep audio outside the Worker machine state; a host adapter consumes semantic events.

### D. Consolidate media and snapshot boundaries

1. Audit existing Machine, DiskService, media registry, storage providers, StateFormat and snapshots before creating new services.
2. Define the machine-facing mounted-media contract and identity/version rules.
3. Keep browser file selection, IndexedDB and download/share UI host-side.
4. Preserve preflight validation and existing state compatibility; test restore failure atomicity.
5. Avoid moving storage into the Worker merely because the Worker owns the CPU.

### E. Make machine assembly transport-neutral

1. Identify the smallest runtime factory that can assemble the same CPU/bus/devices against an explicit IO/clock contract.
2. Use the existing headless assembly as evidence and test oracle; do not create a second emulator implementation.
3. Make time, scheduling, device callbacks and host capabilities explicit dependencies.
4. Test equivalent behavior in Node and browser contexts before introducing Worker messaging.

### F. Introduce the browser Worker boundary

1. Define a versioned, narrow message contract for commands, input, telemetry, snapshots and lifecycle.
2. Keep messages data-only; do not expose CPU/device objects or DOM references across the boundary.
3. Start with lifecycle and a minimal vertical slice (boot, inspect state, run/halt, console I/O).
4. Add failure, restart, timeout and stale-message tests; ensure host pause is distinct from guest HALT.
5. Compare the Worker-backed path against the established headless/browser behavior before making it the default.
6. Retain a compatibility path until integration tests demonstrate parity.

### G. Presentation adapters

1. Keep the current DOM presentation as the first adapter over the stable application-facing contracts.
2. Ensure a headless/text adapter can inspect state and invoke semantic operations without DOM globals.
3. Treat Three.js as a later renderer using the same contracts, not as a reason to duplicate panel, terminal or machine semantics.
4. Keep rendering cadence and animation on the host; publish coherent runtime telemetry at bounded points.

## 7. Explicit non-goals and guardrails

- Do not rewrite the PDP-11 instruction engine as part of Worker extraction.
- Do not compete with SIMH or expand the emulator's guest feature set as a side effect of architecture work.
- Do not add a generic event bus or framework without a demonstrated consumer and testable need.
- Do not move DOM, CSS, audio playback, browser storage or Three.js objects into the machine runtime.
- Do not equate host pause with guest HALT.
- Do not move every `setTimeout` into guest deadlines: classify each use by semantics first.
- Do not make a future 3D interface dictate premature runtime abstractions.
- Do not merge PR #252 without explicit approval.

## 8. Recovery procedure after context compaction

When resuming this work:

1. Read this file from the active branch.
2. Read `docs/ARCHITECTURE.md`, `docs/machine-layer.md` and `docs/PANEL-API.md` for current implementation details.
3. Inspect PR #252 and the branch head; never assume this document's recorded SHA is still the latest.
4. Check CI for the latest branch commit and inspect failed job logs before changing code.
5. Compare the current implementation and tests with the **Current stage** above. If the stage has already landed, update this document from Git history and CI before proceeding.
6. Resume with the smallest uncompleted acceptance criterion. Do not repeat completed work or infer success from this document alone.

This roadmap is a recovery aid, not an authority over the code. If it disagrees with the implementation, tests, or explicit user decisions, stop and reconcile the discrepancy before proceeding.

## 9. Decision log

- The existing working emulator is the source of truth for established observable behavior, but behavior is classified before it becomes a permanent contract.
- Worker separation follows tested responsibility boundaries; it is not a big-bang rewrite.
- The initial Machine Control API is deliberately limited to guest `run/step/halt`.
- Panel presentation effects stay in adapters; the controller owns operator state transitions and semantic actions.
- Switch-register API, POWER LOCK/reset ownership, read-only telemetry/subscription and the shared headless facade are accepted next design stages, not claims about currently exported methods.
- Machine deadlines use guest time; host wake-up timers do not.
- Existing headless execution is a first-class capability and a reference implementation for future Worker parity.
