# Worker Migration — Source Audit

**Status:** preliminary audit on `architecture/worker-and-presentation`.
**Baseline:** `master` at `9e7c3bd6a05b6acde12776925d2d39a9cea1eded`.
**Purpose:** identify the existing ownership boundaries and the work required before introducing a browser Worker. This document records observed dependencies, not a claim that the current code is Worker-ready.

## 1. Architectural constraints

The migration must preserve one PDP-11 implementation for browser and Node hosts. The Worker is a browser execution host and transport boundary, not a second machine implementation.

The current 2D panel is not the target architecture. A future 3D panel must use the same operator-facing contract as the 2D panel and automation. Terminal, printer and audio presentation remain replaceable host-side concerns.

The existing project rules also require minimal changes, English source comments and commit messages, documentation links from README, and focused unit tests for each new module or distinct contract.

## 2. Existing foundations

| Existing area | What it already provides | What remains unresolved |
|---|---|---|
| `src/core/` | Machine, Bus, Device and I/O foundations; machine assembly is separated from individual device classes | The host contract still needs review for Worker-safe scheduling, callbacks, clocks and I/O |
| `src/devices/` | Peripheral card implementations and the shared DiskService seam | Audit each device for direct globals, timers, callbacks and presentation side effects; do not assume every device is host-neutral |
| `src/browser-machine.js` | Browser composition root; creates devices and exposes the legacy `iopage` and console bridge expected by existing code | Also owns browser integration: Web Audio activity, terminal output routing, DataLoader/DiskStore providers and UI-facing hooks |
| `tools/headless-machine.js` | Node composition root using the same machine/device foundations | It still provides a useful compatibility surface to tests and tools; keep it working while contracts evolve |
| `src/pdp11.js` | CPU implementation and instruction execution | Also owns legacy panel state/DOM refresh and uses global `iopage`; these are blockers to moving CPU execution unchanged into a Worker |
| `src/pdp11-panel.js` | Current operator panel UI | Direct DOM and CPU/panel-global access means it is a presentation/controller implementation, not a reusable Panel API |
| `src/step-engine.js` | Shared scenario sequencing and pause-aware timers; has injectable `sendBytes` and output callbacks | Still has legacy global bridge fallbacks and directly clears terminal/teletype presentation; operator controls and display cleanup need separating |
| `src/emulation-control.js` | Host-level pause coordination, intentionally distinct from guest CPU RUN/WAIT/HALT | It is browser-global and persists pause state in sessionStorage; define the host-independent control semantics before replacing its transport |
| `src/snapshots.js` | Existing state capture/restore, persistence, import/export and guided restore workflow | Machine transaction, codec, storage and DOM orchestration are intertwined; capture/restore needs an explicit runtime barrier |
| `src/diskstore.js`, `src/dataloader.js`, `src/mountmap.js` | Existing media acquisition, mapping and write-back paths | Trace provider ownership, async completion, dirty-block flushing and export ordering before deciding what runs in Worker |
| Audio subsystem | `docs/AUDIO-ENGINE.md` already defines a host-side Audio Engine and a MachineAudio adapter boundary | Runtime events need a transport-safe representation; Web Audio must remain outside the machine runtime |

## 3. Concrete observations

### 3.1 CPU and panel are not yet separate

The CPU module still contains panel state and DOM-oriented refresh logic. The CPU execution loop invokes the panel refresh path, so simply importing `pdp11.js` inside a Worker would retain an unwanted dependency on browser presentation.

The extraction target is not a new CPU implementation. It is to make the existing CPU publish the minimal panel telemetry required by host clients, while panel commands enter through a defined machine-facing interface.

### 3.2 Browser composition is doing several jobs

`browser-machine.js` assembles the machine and adapts its devices to legacy global interfaces, but it also routes console output to terminal/teletype presentation, pulses navigation activity, calls Web Audio for disk mechanics, and connects media providers and persistence.

These responsibilities should not all move together. The browser composition root should eventually become a host adapter which wires:
- the machine runtime;
- console/terminal byte streams;
- machine activity events to MachineAudio;
- media providers and storage;
- compatibility shims for existing page code.

The exact placement of media block I/O remains open until the provider and write-back paths are traced end to end.

### 3.3 The existing core I/O abstraction is a seam, not a finished host contract

`src/core/io.js` distinguishes Node and browser I/O, but BrowserIO includes `window.prompt` and `window.fetch`. The core's injected I/O dependency is useful; the current BrowserIO implementation itself must not be passed unchanged into a Worker.

Before changing it, inventory which devices and services actually call each I/O method. Avoid turning this into a generic capability framework without concrete consumers.

### 3.4 Automation already has a partial contract

StepEngine's `runSteps(steps, ctx)` supports injected `sendBytes`, `outputContains`, cancellation and timing. That is a useful seam to preserve. However, the module also installs a legacy console output hook and contains presentation clearing logic. The next design step should make scenario execution depend on explicit console and operator-control interfaces, not on DOM or terminal-view globals.

### 3.5 Pause and guest execution state must remain distinct

EmulationControl freezes host-side virtual execution and notifies registered participants. It must not be conflated with the guest CPU's RUN/WAIT/HALT state. The Worker host will need a pause/resume command with well-defined acknowledgement and ordering, while guest panel commands retain their PDP-11 semantics.

### 3.6 Snapshots are a transaction boundary

A snapshot cannot be assembled from independently sampled UI state and CPU telemetry. Capture/restore must be performed as a coherent runtime operation at a defined execution boundary, covering CPU, RAM and device state. Encoding, IndexedDB, downloads and sharing should consume the resulting snapshot outside that transaction.

## 4. Responsibility map — current to target

| Concern | Current location(s) | Target ownership |
|---|---|---|
| CPU, RAM, MMU, bus, device registers and virtual device timing | `pdp11.js`, `core/`, `devices/` | Machine Runtime |
| Panel switches, lamps, display and operator actions | `pdp11.js`, `pdp11-panel.js` | Panel model/controller contract plus 2D/3D presentation adapters |
| DL11 serial bytes and console device behaviour | `devices/dl11.js`, `browser-machine.js` | Device behaviour in runtime; byte-stream adapter on host |
| VT52/VT100/15IE/Model 33 visual and paper presentation | terminal/teletype UI modules, browser bridge | Host-side presentation |
| Audio playback and mixing | Audio Engine and browser activity callbacks | Host-side Audio Engine, driven by semantic machine events |
| Host pause | `emulation-control.js` | Machine Control host adapter; separate from guest CPU state |
| Media selection, mapping, mount and write-back | `dataloader.js`, `diskstore.js`, `mountmap.js`, `browser-machine.js` | Media Manager plus explicit storage/provider contracts |
| Snapshot consistency | `snapshots.js` plus CPU/device state hooks | Runtime snapshot barrier; codec and persistence outside runtime |
| Scenario sequencing | `step-engine.js`, QuickBoot, snapshots | Shared automation client of Panel and Console APIs |
| Browser and Node assembly | `browser-machine.js`, `headless-machine.js` | Browser Worker host and direct Node host over the same runtime |

## 5. Design questions to settle before implementation

1. **CPU loading model:** determine whether the CPU script can be loaded in a Worker without relying on browser-script global ordering, or whether a minimal module/bootstrap adaptation is required. Do not combine this with the panel extraction unless the dependency forces it.
2. **Panel command semantics:** specify the minimal operator operations and observable panel state. Distinguish switch/rotary settings, examine/deposit, step/run/halt, lamp test and power from raw CPU register writes.
3. **Telemetry cadence:** identify which panel indications need continuous updates and which can be event-driven. Avoid copying full CPU/device state at the UI refresh rate.
4. **Console contract:** define byte input, output ordering, break/drain notifications and terminal selection independently of terminal rendering.
5. **Machine scheduling:** identify every timer and callback that advances virtual time. Define how pause, resume, single-step and Worker failure interact with pending callbacks.
6. **Media provider contract:** trace read, write, dirty-block flush, mount/unmount, export and failure paths before assigning storage work to either thread.
7. **Snapshot barrier:** specify execution suspension, state capture/apply, buffer ownership and resume semantics.
8. **Compatibility surface:** enumerate supported external JS APIs and page-global consumers before removing or making any operation asynchronous.

## 6. Proposed order of design work

1. Complete dependency tracing for CPU execution, timers, devices, console, media and snapshots.
2. Specify and test the Panel API independently of the DOM.
3. Specify the Console/Terminal byte-stream contract and adapt StepEngine to consume it.
4. Specify Machine Control and runtime scheduling semantics.
5. Specify the snapshot barrier and media-provider boundary.
6. Only then define the Worker message protocol as a transport for those contracts.
7. Add the Worker host while retaining the direct Node host and compatibility facade.
8. Add 3D as another presentation adapter after the shared contracts are stable.

## 7. Non-goals for this phase

- No Worker implementation or dual-runtime experiment yet.
- No Three.js scene or 3D equipment modelling.
- No generic event bus and no wrapper class for every existing device.
- No wholesale movement of IndexedDB or media acquisition into Worker.
- No changes to emulated hardware behaviour merely to make the UI architecture convenient.

## 8. Verification expectations

Every new module or distinct contract introduced during implementation must receive focused unit tests in the same change. Contract tests should run against both a direct Node host and, where applicable, the browser Worker host. Existing boot, panel, terminal, snapshot, media and headless E2E tests remain regression coverage.

This audit is preliminary. Any claim about a device being Worker-safe, or about the exact ownership of media/timer work, must be backed by tracing its actual call paths before implementation.


## 9. Console/Terminal boundary — refined audit

Console/Terminal is an independent workstream, not a subtask that can be solved solely by extracting Panel API. The current code already has a useful device seam, but the host adapter still combines machine byte transport with several presentation and automation consumers.

### 9.1 What belongs to the machine

- DL11 transmit/receive registers, interrupt behaviour, line timing and receive queues remain emulated device behaviour in the runtime.
- Console input is an ordered byte stream addressed to a logical DL11 unit. It must not depend on which terminal renderer is currently selected.
- Console output is emitted by the DL11 device as ordered bytes. The runtime should not call VT writers, printer DOM, navigation activity or Web Audio.
- Device drain/break semantics and ordering are part of the console-facing contract; they cannot be replaced with a generic text callback without checking existing consumers.

### 9.2 Current host-side coupling

browser-machine.js currently constructs each ConsoleDL11 with callbacks that combine several distinct effects:

- onOutput routes unit 0 to VT52/15IE/VT100 or Model 33 output, invokes the prompt sniffer, and pulses navigation activity; other units are sent to VT output and pulse terminal activity.
- onDrained notifies the console-input automation path.
- onFlush flushes the G60 presentation.
- Input is exposed through window.__yapdpBridge and optional legacy window.dlReceiveQueue/break globals.
- The same browser composition root also creates the DL11 devices and the Machine, so device construction and host presentation wiring currently meet in one place.

This is a clear extraction seam: retain the DL11 device and its byte/interrupt semantics; replace callback bodies with host adapter wiring and explicit output/event consumers. Do not move terminal rendering into the Worker.

### 9.3 StepEngine is not fully presentation-independent

Although the module header describes StepEngine as a pure engine, its current implementation still has presentation and global-bridge dependencies:

- clearConsole() directly clears G60 paper, paper tape, LP11 paper and VT52 screens through window.
- sendBytes() falls back to window.__yapdpBridge and the legacy window.dlReceiveQueue.
- Prompt detection is installed through the bridge's setOutputHook or the legacy window.__consoleOutputHook.
- The scenario engine itself already accepts injected ctx.sendBytes, cancellation and timing, and exposes pure byte-conversion and output-buffer helpers. Preserve this useful seam rather than rewriting the sequencing engine.

The likely target is to keep scenario sequencing host-side and inject explicit console input/output and presentation-reset capabilities. Clearing a terminal view or paper presentation should be a separate host action from resetting emulated device state. In particular, paper tape rewind/clear must not be conflated with clearing the visible teletype paper without tracing the actual device semantics.

### 9.4 Contract questions before implementation

1. Define whether console output is delivered per byte, in ordered chunks, or both; preserve exact byte order and avoid making rendering cadence part of device timing.
2. Define input queue, break and drained notifications per logical unit. Specify whether a drain acknowledgement means the device has consumed all queued bytes or only that the host-side enqueue buffer is empty.
3. Keep prompt observation as a host-side subscriber to console output, not a privileged global hook. It must observe the same ordered stream as the terminal renderer.
4. Separate terminal selection/rendering from DL11 unit identity. A logical console can be shown by VT52, VT100, 15IE or Model 33 without changing the device contract.
5. Define reset/clear operations separately for terminal screen, printer paper, paper-tape reader/punch state and guest-visible device state. Avoid a single ambiguous clearConsole operation.
6. Keep StepEngine timers and pause accounting host-side. Its notion of paused scenario time must continue to follow Machine Control, not guest RUN/WAIT/HALT.

### 9.5 Recommended extraction order

1. Characterise current DL11 byte ordering, receive/drain/break behaviour and multi-unit routing with focused tests.
2. Introduce a small host-side console adapter around existing DL11 callbacks; do not introduce a generic event bus.
3. Route terminal presentation, prompt observation and activity notifications as separate consumers of the same ordered output.
4. Inject console input/output and presentation reset capabilities into StepEngine while preserving its existing public API and scenario timing.
5. Only then move the machine composition behind a Worker host, keeping the direct Node host and test harness on the same console contract.

This refinement is based on the current browser-machine.js and step-engine.js call paths. It does not yet assert that every DL11 implementation or console consumer is Worker-ready; remaining device-specific callbacks still need tracing before implementation.



## 10. DL11 semantics and characterization coverage

The focused source/test pass confirms that `src/devices/dl11.js` is already a useful machine-side boundary. Its remaining host dependencies are explicit configuration callbacks, the shared machine I/O clock/timer/deadline seam, and the legacy global `EmulationControl` pause registration. No terminal DOM or Web Audio dependency appears in the device implementation itself.

### 10.1 Receive path — exact current semantics

- `receive(bytes)` appends each input value as a 7-bit byte to the per-device `typeAhead` FIFO. It does not impose a queue-length cap.
- `_pump()` delivers the head byte immediately when the receiver is free and the CPU is not holding the corresponding interrupt frame. It then marks the receiver busy and schedules the next pump one character time later.
- If the guest has not read RBUF, the next byte remains queued. Reading RBUF clears DONE and retries `_pump()`; this is also the recovery path for the timer/read race covered by `dl11-feed-stall.test.js`.
- While the guest is in the matching console interrupt frame, the byte remains held regardless of elapsed character periods. The device checks the CPU's per-vector interrupt-frame API when available, falling back to interrupt depth.
- The queue is per DL11 instance. Browser input routing selects the device by logical unit (console/tty1/tty2); the device itself does not know which terminal renderer is attached.

### 10.2 Drain notification is not a guest-consumption acknowledgement

The current `onDrained` name is easy to misread. In `_pump()`, it fires immediately after the final queued byte has been copied into RBUF and removed from `typeAhead`. It does **not** wait for the guest to read RBUF, nor does it mean the receiver has become idle. It is also restricted to unit 0.

That distinction matters for paper-tape AUTO mode and any future host producer with back-pressure. The compatibility contract should preserve the existing meaning initially, but use a less ambiguous name or document the precise queue boundary when a new API is introduced. Do not silently reinterpret it as “guest consumed all input”.

### 10.3 Transmit path — output and wire completion are different moments

- A write to XBUF emits a printable byte (BEL through the byte before DEL) immediately through `_emit()`; the character's line-time completion is represented separately by XCSR DONE and the transmit interrupt.
- If the shift register is busy, a single holding register stores the most recent subsequent write. Earlier waiting writes are overwritten. That held byte is emitted when it moves onto the line, then a fresh character-time interval begins.
- The final XCSR DONE transition and transmit interrupt happen only after the last character time completes.
- `_emit()` calls the configured `onOutput` callback and then the installed output hook, each synchronously and with exceptions swallowed. The output hook is therefore an observation hook, not a queued delivery or acknowledgement mechanism.
- Browser `consoleOutput()` currently renders the byte before invoking the prompt hook and navigation activity. Unit 0 chooses VT52/15IE/VT100 versus Model 33 from configuration; units 1/2 always use VT output. Prompt observation currently exists only on unit 0.

A Worker protocol must preserve byte order and must not make rendering or prompt processing delay the emulated transmitter. It may batch transport messages only if the byte order and per-unit identity remain exact.

### 10.4 BREAK and flush semantics

- Operator BREAK is a distinct `breakSignal()` operation: it sets the emulated BREAK status bit, requests the receive interrupt when receive IE is enabled, invokes `onFlush`, and clears the BREAK bit after approximately 150 ms.
- Typed ETX (0x03) is not the same operation. `receive()` queues it as an ordinary input byte, and only on unit 0 invokes `onFlush` as a presentation-backlog flush.
- Browser `onFlush` currently calls `flushG60Console()`, even though the selected console may be a video terminal. This is a host presentation side effect, not a DL11 hardware requirement.
- The BREAK-clear timer currently uses the machine I/O timer seam when available, but its handle is not retained/cancelled by reset. This should be reviewed as a lifecycle edge case before timer ownership is moved; do not change it as part of a transport-only extraction without a regression test.

### 10.5 Existing test coverage and remaining gaps

Existing focused tests provide substantial device-level coverage:

- `tests/dl11-recv.test.js`: ETX as received data, receive DONE/IE/interrupt vector, RBUF clearing, FIFO ordering across long interrupt handlers, and no fixed queue cap.
- `tests/dl11-feed-stall.test.js`: receiver recovery after a timer/read race and reset cleanup of an in-flight feed.
- `tests/dl11-tx-timing.test.js`: deadline-driven receive/transmit pacing, transmitter holding-register behaviour, and core deadline integration.
- `tests/dl11-baud.test.js`: supported rates, per-instance timing, live retuning, independent units, pause/resume and snapshot/restore rate behaviour.

The inspected tests do not currently establish all host-facing contracts:

1. No focused assertion was found for the exact `onDrained` moment (queue emptied into RBUF versus guest read).
2. No focused assertion was found for `breakSignal()`, BREAK-bit lifetime, or its interaction with reset and pause.
3. No focused contract test was found for `installOutputHook()` chaining/clearing, exception isolation, or exact ordering relative to `onOutput`.
4. Device tests exercise multiple instances and baud rates, but do not characterize the browser adapter's end-to-end routing of console/tty1/tty2 bytes to their selected terminal presenters.
5. The transmit tests should explicitly pin the distinction between immediate output emission and later XCSR DONE/interrupt completion if that distinction is to be relied on by a Worker transport.

These are characterization gaps, not evidence that the implementation is currently broken. Add focused tests before changing these semantics or introducing a new host adapter.

### 10.6 Consequence for the extraction plan

The first Console Adapter should be a narrow host-side composition object, not a new device abstraction:

1. Keep `ConsoleDL11` in the machine runtime, including its FIFO, interrupt, baud and deadline behaviour.
2. Give host input a method addressed by logical unit; preserve FIFO insertion order.
3. Subscribe to output per logical unit and preserve byte order. Keep terminal rendering, prompt detection and activity indication as independent consumers.
4. Preserve the existing unit-0 drain notification meaning during compatibility migration; name/document it as host-input-queue-drained rather than guest-consumed.
5. Route BREAK separately from ETX input, and keep presentation flush outside the runtime.
6. Replace the device's direct `EmulationControl` global registration with an injected pause lifecycle only when the Machine Control contract is ready; this is a real runtime/host seam, unlike terminal rendering.
7. Keep StepEngine scenario timing and prompt waits on the host side, consuming the same ordered output stream without depending on Worker message cadence.


## 11. CPU scheduler, clock domains and host pause — refined audit

### 11.1 Current scheduling model

`src/pdp11.js` owns one host `setTimeout` handle for CPU execution. A scheduled callback invokes `pdp11Processor()`, which schedules the next callback at the end of the current pass. Duplicate schedules are suppressed while a handle is pending.

The processor currently has these timing policies:

- RUN/STEP execution is a cooperative slice with a nominal 12 ms wall-clock budget, checked every 2,000 instructions using `Date.now()`.
- When not executing RUN, the processor normally wakes after 4 ms. If the device deadline queue has an earlier deadline, that delay is shortened to the remaining time.
- The device deadline queue is drained once before guest-state dispatch (so deadlines can mature while WAIT/HALT/RESET) and once per instruction during RUN.
- The guest RESET instruction enters `STATE_RESET` and uses a separate 60 ms host `setTimeout` before changing the guest run state back to RUN.
- Startup waits for the `iopage` adapter using a separate 10 ms retry timer, then schedules the first CPU pass after 80 ms.

The 12 ms slice and 4 ms idle poll are host scheduling policy. The 60 ms RESET interval is an emulated guest behaviour and must retain its meaning, even if its implementation moves to a runtime deadline.

### 11.2 Device deadlines are partially migrated already

The shared queue is not merely empty infrastructure:

- `browser-machine.js` and `tools/headless-machine.js` create the queue using the same monotonic clock exposed by their machine IO adapter.
- `ConsoleDL11` schedules receive-feed and transmit-completion deadlines into that queue when it is available. The CPU loop drains them in CPU context.
- The DL11 keeps a host-timer fallback for isolated device tests or hosts without the queue.
- The other inspected device modules still use their existing host timer/interval paths; notably KW11 has its own periodic timer and pause/resume handling.

Two comments currently say that no device schedules into the queue and that all devices still use host timers. Those comments are stale after the DL11 migration and should be corrected; the accurate description is that DL11 uses the shared queue for its receive/transmit pacing while other device timers have not yet been migrated.

### 11.3 Clock-domain mismatch

There are currently at least two clock domains in the execution path:

- Device deadlines and `nextTimerDelay()` use the injected machine IO clock: `performance.now()` where available, with `Date.now()` fallback.
- The CPU RUN-slice budget uses `Date.now()`.

The two calculations are relative-duration calculations today and are not directly compared, but a scheduler extraction must not combine their absolute timestamps. The runtime should receive one monotonic `now()` source and use it for both slice budgeting and runtime deadlines. Host scheduling remains an injected capability; tests should use a deterministic fake clock/driver rather than sleeping.

The Node headless harness also uses `Date.now()` for external test timeouts and boot-duration reporting. Those are harness deadlines/measurements, not guest machine time; they should remain outside the machine runtime clock.

### 11.4 Pending callbacks and device deadlines have different dispatch rules

The CPU loop does not currently treat these queues identically:

- `processPendingTimers()` runs before the guest-state switch and during every RUN instruction iteration.
- `processPendingCallbacks()` runs only inside the RUN instruction loop, before deadline draining and interrupt/trap arbitration.

This distinction is important. The producer trace identifies `DiskService.io()` as the key source: after an asynchronous block load it queues a continuation of the transfer, and on completion it queues the controller callback. RK11/RL11/RP11/TM11/UDA50 use these callbacks to update controller state and, when enabled, request their completion interrupt. The callback is not the interrupt itself; the controller only raises it when the queued callback is dispatched.

Pending disk callbacks were previously dispatched only inside the RUN instruction loop. The WAIT-specific dispatch path is now implemented: after due device deadlines and before guest-state selection, the scheduler drains queued callbacks when the guest is in WAIT. The delayed RK11 cache-miss regression test (`tests/disk-callback-wait.test.js`) verifies that the queued disk continuation and controller callback complete in scheduler context, update guest memory and controller state, request the interrupt and wake the guest. The existing RUN-loop callback position is unchanged.

This is a narrow compatibility correction. The browser adapter still relies on the normal 4 ms WAIT poll to notice newly queued asynchronous completions; explicit scheduler wake-up remains a separate host-capability improvement. Callback dispatch must continue to happen in the runtime's controlled execution context, never directly from the provider Promise completion or an arbitrary Worker message handler.

Preserve the current RUN ordering: pending callbacks, due device deadlines, interrupt arbitration (including the one-instruction SPL delay), pending post-instruction traps, then instruction fetch/execute. Moving an async completion to an arbitrary Worker message handler would change this ordering unless the runtime stages it for the same safe point.

### 11.4.1 Scope of the WAIT completion issue and a narrow candidate

The controller audit shows that this is not unique to RK11. The completion callbacks for RK11, RL11, RP11, TM11 and UDA50 all set the CPU interrupt-request flag and explicitly change `STATE_WAIT` to `STATE_RUN` when a completion is dispatched. These callbacks are therefore already designed to wake a waiting guest; the liveness failure is that the machine's FIFO callback queue is not drained while the CPU remains in WAIT.

Implemented in `src/pdp11.js`: pending machine callbacks are drained by the CPU scheduler when the guest is in WAIT, before selecting the guest state for that pass. The callbacks would still run synchronously in the CPU scheduler's controlled context, never in the provider Promise continuation or Worker message handler. If a controller callback changes WAIT to RUN, the same scheduler pass can then enter the existing RUN path. The current RUN-loop callback position and ordering would remain unchanged. The browser adapter's `scheduleCallback()` currently only appends to `pendingCallbacks`; it does not explicitly wake the CPU scheduler. A WAITing CPU nevertheless polls again on its normal 4 ms idle tick. A future host contract should make this wake-up explicit (or expose a scheduler `requestRun()` capability) rather than rely on periodic polling, but the first compatibility correction need not redesign that mechanism.



The implementation preserves the existing RUN-loop callback dispatch point and only adds the WAIT-specific pre-dispatch path. The processor's existing early host-pause guard remains ahead of both paths, so callbacks cannot execute while the operator has paused emulation. The browser adapter still relies on the normal 4 ms WAIT poll to notice newly queued asynchronous completions; explicit scheduler wake-up is a separate host-capability improvement, not part of this compatibility fix. `tests/disk-callback-wait.test.js` now pins the ordering: device deadlines, WAIT-only callback dispatch, state selection, and the unchanged RUN-loop dispatch point.

This is preferable to waking the CPU directly from the async provider completion: the provider completion should only enqueue work and request/ensure a scheduler wake-up; it must not perform DMA, mutate controller registers, or raise guest interrupts outside the runtime's controlled execution context.

This candidate is not yet a decision to implement. Before changing it, tests must pin:
- callbacks remain FIFO and execute exactly once;
- a WAITing guest is woken by each relevant controller completion path;
- no callback executes while host pause is active;
- the existing RUN ordering (callbacks before per-instruction deadlines and interrupt/trap arbitration) is unchanged;
- callbacks do not unexpectedly execute in HALT or RESET, unless a separate hardware-semantic decision explicitly requires that.

### 11.5 Host pause is coordinated but not yet a runtime contract

`EmulationControl` is a browser-global coordinator. It persists the pause flag in `sessionStorage`, updates document classes/events, and notifies registered handlers. It correctly distinguishes host pause from guest `CPU.runState`.

Current participants include the CPU scheduler, DL11 line pacing, KW11 and several presentation timers. The CPU pause handler cancels the pending processor timeout; resume schedules an immediate pass. DL11 freezes remaining character time. The UI also gates some input and animation.

The guest RESET interval is now tracked by a small monotonic-clock controller in the CPU module. Host pause captures the remaining duration; resume re-arms that remainder. The controller does not own a timer and does not mutate CPU state. Instead, `pdp11Processor()` observes an expired interval after its host-pause guard and applies RESET → RUN at the normal scheduler safe point. The RESET instruction no longer schedules a callback that can mutate guest state outside the CPU execution context.

`tests/cpu-reset-pause.test.js` exercises the controller with a deterministic fake clock, including repeated pause/resume cycles and starting while paused. Source-level integration assertions pin the RESET instruction, scheduler safe point and `EmulationControl` wiring. This is focused coverage of the extracted timing seam; a full scheduler-driver test remains part of the later runtime extraction.

Other timers (for example startup readiness retries and some peripheral timers) also need classification as machine-time, host-time or presentation-time before they are moved. Do not indiscriminately pause every host timer: some timers are merely UI scheduling, while others represent emulated device timing.

### 11.5.1 What the current pause test does — and does not — establish

`tests/emulation-control.test.js` verifies the coordinator's idempotent pause/resume transitions, persistence within a tab, late participant registration, and selected UI/input pause guard rails. It does not execute the CPU scheduler or the guest RESET instruction.

The CPU participant still cancels the pending processor wake-up on pause and schedules an immediate pass on resume. It now also pauses/resumes the RESET-delay controller. The controller retains the remaining interval without owning a host timer; the CPU scheduler checks it after the host-pause guard and performs the guest state transition itself.

`tests/emulation-control.test.js` continues to cover the browser coordinator. The separate `tests/cpu-reset-pause.test.js` covers deterministic elapsed-time accounting and pins the integration points in `src/pdp11.js`. It deliberately does not claim to be a full execution of the CPU instruction loop; that broader scheduler harness belongs with the scheduler extraction.

### 11.6 Scheduler extraction constraints

The first runtime scheduler should own only the execution lifecycle and injected capabilities:

- monotonic `now()`;
- schedule/cancel host wake-up;
- one bounded CPU slice;
- controlled completion dispatch at the existing safe point;
- due-device-deadline dispatch;
- next wake-up calculation;
- guest run state and host pause as separate state dimensions.

It must not own DOM lamp updates, `window` diagnostics, sessionStorage, or presentation timers. `updateLights()` is currently called unconditionally at the end of each CPU pass, and the CPU module still owns panel initialization and DOM state. Those calls must be removed from the runtime path through the existing Panel projection/presentation seam, not hidden behind a Worker check.

Do not introduce a general-purpose scheduler framework. A small driver around the existing loop is sufficient if it preserves ordering and can be driven by browser Worker, compatibility main-thread and Node hosts.


## 11. Model 33, VT and LP11 host-coupling pass (2026-12-29)

**Status:** source pass plus output-observer implementation follow-up (2026-12-30); the broader transport-neutral Console/Terminal adapter is not extracted. This section records the original seam and the accepted implementation that now sits on it.

### 11.1 Browser console routing

In `src/browser-machine.js`, `consoleOutput(unit, cfg, ch)` is the browser fan-out point:

- Unit 0 routes to the selected VT/IE-15/VT100 writer or Model 33 paper writer. Rendering remains synchronous for compatibility, but renderer exceptions are isolated.
- The synchronous legacy `outputHook` runs after rendering and before console activity. It remains a replaceable unit-0-only callback; `setOutputHook(fn)` returns the previous callback.
- Adapter-owned observers are separate: `subscribeOutput(fn, unit)` receives unit-tagged records through FIFO microtask delivery. Observer exceptions are isolated and cannot delay DL11 transmitter completion.
- Units 1 and 2 route to their own VT writers, publish to matching observers, and pulse terminal activity; they do not invoke the legacy unit-0 hook.
- `makeConsole()` still closes over browser presentation and host callbacks (`consoleOutput`, `window.onConsoleInputDrained`, and `flushG60Console`). The observer work has not made this a transport-neutral runtime adapter.
- `window.__yapdpBridge` exposes receive, BREAK, legacy output-hook, observer subscription and serial-baud operations. The legacy `window.dlReceiveQueue`, `window.dlConsoleBreak` and `window.__consoleOutputHook` aliases remain gated by `?bridge=1`; the property aliases the same single legacy callback slot.

**Current finding:** output rendering and adapter observation now have separate timing/ownership lanes, but the renderer itself remains on the synchronous DL11 callback path. The legacy callback is also synchronous by compatibility contract and may extend that path. Only the adapter-owned observer lane is queued; do not describe the whole browser output path as non-blocking.

### 11.2 VT52 / VT100 / IE15

- `src/terminal-core.js` combines the dialect-independent terminal model/parser with three presentation paths (LA36-style hardcopy, textarea and canvas). It also owns key-event attachment and focus handling.
- Its constructor accepts host elements (`textArea`, `screenCanvas`) and a `receiveRoutine`; `handleKey()` translates browser key events through the dialect keymap and sends bytes via that routine.
- The terminal has a meaningful state snapshot/restore API. The snapshot contains screen cells, modes, graphics/character-set state and hardcopy content/scroll position; the escape parser is intentionally not serialized.
- `src/vt52.js` supplies VT52/VT100 dialect behavior and keyboard maps. `src/dialect/ie15.js` supplies the IE15 KOI-7 mapping/layout behavior and registers through the shared terminal core dialect seam.
- The terminal registry is keyed by logical DL11 unit, which is a useful identity boundary independent of the selected visual dialect.

**Finding:** the terminal core is not a pure renderer-independent model today. Parser, terminal state, DOM-backed hardcopy, canvas/textarea rendering and keyboard DOM adapters coexist. A future split should preserve the existing dialect seam and snapshot behavior, but first identify the smallest model/output/input interfaces. Do not treat the terminal parser as machine hardware: it remains a host-side terminal implementation consuming the ordered console byte stream.

### 11.3 Model 33 ASR / G60 printer

- `src/g60printer.js` is a substantial presentation implementation: DOM paper rows, animated print-head movement, character/line pacing timers, queueing, overstrike/backspace, CR/LF/FF behavior and audio calls through the shared Audio Engine.
- Its options deliberately support both Model 33 console teletype and LP11 printer behavior. Relevant distinctions include carriage-return travel, whether LF preserves the carriage column, print pacing, glyph folding, character punch callbacks and line-feed/paper behavior.
- The `onChar` callback records the raw byte before any Model 33 uppercase glyph folding. This matters for paper-tape punch fidelity and must not be lost by a renderer refactor.
- Public methods include character and line printing, backspace, line feed, form feed, clear/reset, flush, busy state, paper snapshot/restore and destruction. `flush()` discards pending paced output without erasing already printed paper; `clear()` removes the paper. These are different operations.

**Finding:** Model 33 presentation is not a passive text sink. It contains timing/queue behavior that is currently host-side visual pacing, plus semantic paper/punch callbacks. A new Console output contract should deliver raw ordered bytes; Model 33's paper model/punch side effects and its visual animation must be separated deliberately. Do not move G60 timers or Web Audio into the machine runtime.

### 11.4 LP11 device and paper model

- `src/devices/lp11.js` owns the emulated LP11 registers, interrupt/DONE/ERROR behavior, online state and operator controls. It delegates the paper text state machine to `src/lp11paper.js`.
- The LP11 device lazily creates a browser `G60Printer` from `ensureUI()`; its register/device behavior and presentation object are therefore still coupled at the device boundary.
- `src/lp11paper.js` is shared by the device and headless tests and owns a structured text/paper model: completed lines, current line/column, style runs, form-feed page breaks and composed glyphs. It also builds printable output. This is a useful candidate for a pure paper model, but its print/export presentation path must remain host-side.
- LP11 snapshots include device registers and paper-model data; restore may call `ensureUI()` to restore the animated paper surface.

**Finding:** the paper model already has a reusable seam, but the device's lazy UI creation and snapshot/restore path cross it. Separate runtime LP11 state from the host paper renderer without changing saved-state shape or print semantics. The Model 33 and LP11 may share the G60 rendering engine, but their mechanical semantics are not interchangeable.

### 11.5 Existing characterization coverage and remaining gaps

Relevant existing coverage includes:

- DL11 behavior: `tests/dl11-recv.test.js`, `tests/dl11-feed-stall.test.js`, `tests/dl11-tx-timing.test.js`, `tests/dl11-baud.test.js`, `tests/dl11-break.test.js`.
- Console/terminal integration: `tests/e2e-teletype.js`, `tests/e2e-teletype-tape.js`, `tests/e2e-vt100.js`, `tests/vt52.test.js`, `tests/vt100-dialect.test.js`, `tests/terminal-fonts.test.js`.
- Model 33 and paper behavior: `tests/model33-keyboard.test.js`, `tests/g60printer-flush.test.js`, `tests/g60printer-paper-restore.test.js`, `tests/g60printer-seam.test.js`, and teletype paper/layout tests.
- LP11 and paper model: `tests/lp11*.test.js` (enumerate exact files before defining the new contract), `tests/paper-geometry.test.js`.

These suites establish substantial behavior, but they do not yet prove that terminal parsing/model state can run without DOM, that all output consumers observe a single ordered stream, or that LP11 device snapshots can be restored without constructing a renderer.

### 11.6 Next audit questions — before any extraction

1. Trace the full construction and lifecycle of Model 33 and LP11 G60Printer instances, including reset, flush, clear, destroy and snapshot restore.
2. Enumerate exact LP11 tests and determine which assertions cover device registers versus paper/rendering behavior.
3. Trace terminal input routing from keyboard/paste/mobile input to the selected DL11 unit, including IE15 layout switching and VT52/VT100 application key modes.
4. Trace all public bridge consumers and output-hook subscribers, including QuickBoot, snapshots, tape AUTO and external `?bridge=1` clients. Preserve public JS behavior.
5. Define the byte-stream observation point and its ordering relative to DL11 `onOutput`, output hooks, transmit completion and drain notifications.
6. Only after these traces, propose the smallest split among (a) runtime device semantics, (b) host console byte adapter, (c) terminal/paper models, and (d) visual/audio presentation.

No implementation is authorized by this audit alone. New entities still require focused unit tests in the same change, and the full CI remains the acceptance gate.


### 11.7 Input paths and logical-unit selection

The host input paths converge on the DL11 receive queue, but they are not one implementation today:

- Physical keyboard handling and terminal-page handlers live in `src/pdp11-app.js`. VT terminal key translation is performed by the terminal/dialect instance; the resulting bytes are sent through `term.receiveRoutine(term.unit, bytes)`.
- Clipboard paste is normalized by `src/pasteutil.js`: CR/LF becomes CR, text is converted to 7-bit bytes, then routed by logical unit through `window.__yapdpBridge.dlReceiveQueue` (legacy globals are the fallback when the bridge is absent).
- `src/mobile-input.js` has DOM-free byte translation helpers and an active-target registry. A target supplies its own `send(bytes)` and `focus()` callbacks; 15IE character encoding can be injected so Cyrillic input is translated to KOI-7 bytes rather than blindly masked to 7 bits.
- The IE15 RUS/LAT cabinet controls call the terminal's `setKeyboardLayout()` and send SO (0x0E) or SI (0x0F) through that terminal's `receiveRoutine`. The guest's display character-set state remains guest-owned.
- `src/reader.js` sends tape bytes locally to the G60 paper path in LOCAL mode, or to DL11 unit 0 in LINE mode. AUTO mode uses the DL11 drain callback to schedule the next tape byte; the exact meaning of that callback is documented in §10.2.

**Finding:** logical unit selection is already explicit in paste, mobile and VT key paths, but physical keyboard routing and active focus remain presentation concerns. The future host input adapter must preserve per-unit routing, dialect encoding (including SO/SI), CR normalization, Ctrl latch semantics, paste behavior and the reader's AUTO handshake. It must not move terminal keymaps into the machine runtime.

### 11.8 Automation and public compatibility consumers

- `src/step-engine.js` prefers `__yapdpBridge.subscribeOutput(pushOutput, 0)`; only older hosts fall back to the synchronous replaceable `setOutputHook()` or `window.__consoleOutputHook` slot. It exposes idempotent `disposeOutputObserver()`. The production StepEngine is a page-lifetime singleton shared by QuickBoot and SnapshotStore; individual scenarios do not own or dispose the observer. It sends scenario bytes through `dlReceiveQueue(0, bytes)`, and separately clears G60 paper, paper tape, LP11 paper and VT screens. Scenario timing is pause-aware host time.
- QuickBoot and snapshot guided sequences consume StepEngine rather than implementing a separate console transport. The StepEngine API and scenario definitions are compatibility surfaces.
- `src/reader.js` consumes `onConsoleInputDrained` and the bridge receive path; `src/pasteutil.js` consumes the bridge for arbitrary terminal units.
- `?bridge=1` exposes legacy `window.dlReceiveQueue`, `window.dlConsoleBreak`, `window.__consoleOutputHook` and numbered terminal receive functions. These are explicitly supported tooling hooks and must be inventoried before any removal.
- Terminal public functions (`vt52Initialize/Get/Write`, `ie15Initialize/Get`, terminal snapshot/restore helpers), reader/tape globals and LP11 print/save/operator bridges are also used by page scripts and tests. They are host compatibility APIs, not Worker protocol candidates.

The exact LP11-focused test inventory is: `tests/lp11-cabinet-css.test.js`, `tests/lp11-compose.test.js`, `tests/lp11-online.test.js`, `tests/lp11-print-symmetry.test.js`, `tests/lp11-print.test.js`, `tests/lp11-scaling.test.js`, `tests/lp11-sheet-aspect.test.js`, and `tests/lp11-text.test.js`. Together with the G60 and E2E suites listed in §11.5, this is a substantial characterization base, but the tests should be classified by runtime/paper/rendering ownership before introducing a new contract.

### 11.9 Output-observer implementation follow-up (2026-12-30)

The implementation and integration audit supersede the pre-implementation observations above where they describe the former synchronous composite callback:

- Unit-0 order is renderer (exception-isolated) → synchronous legacy output hook (exception-isolated) → queued observer publication → activity pulse (exception-isolated).
- Units 1 and 2 render → queued observer publication → terminal activity; the legacy output hook remains unit-0-only.
- The `?bridge=1` property is a getter/setter alias of the same closure-owned legacy slot as `__yapdpBridge.setOutputHook()`; it is not a second registry.
- StepEngine uses the observer subscription in the production browser host. Its explicit disposer is not called after each scenario because the singleton is shared across scenarios and snapshot flows. There is no separate in-page teardown owner today.
- Focused coverage lives in `tests/console-output-observers.test.js`, `tests/dl11-host-contract.test.js`, and `tests/step-engine-console-contract.test.js`. The latter now also pins the old-host fallback and `?bridge=1` alias semantics.

No runtime defect was found in the observer teardown or bridge ownership paths. The original source-audit findings remain useful historical context for why the adapter-owned observer lane was introduced.

### 11.10 Audit conclusion and contract-design entry criteria

The source pass now covers DL11 byte semantics, browser fan-out, VT52/VT100/IE15, Model 33/G60, LP11/paper, StepEngine, keyboard/paste/mobile input, paper-tape reader AUTO, and public bridge consumers.

The smallest plausible design is **not** a generic terminal class or event bus. It is a set of narrow host-facing seams whose exact shape remains to be decided:

1. an ordered, per-unit console byte input/output adapter with explicitly named enqueue/drain/BREAK semantics;
2. host-side terminal input adapters that translate physical keys, mobile/IME, paste and dialect-specific encodings into bytes;
3. output consumers for prompt observation, VT rendering, Model 33 paper/punch and activity indication, independently subscribed without changing DL11 timing;
4. a host presentation reset/clear API distinct from emulated device reset and from clearing paper/tape state;
5. separate terminal/paper model and renderer ownership, preserving current terminal and printer snapshot compatibility.

Before implementation, the design must specify ordering relative to DL11 output hooks, transmit completion and drain notification; lifecycle/disposal; multi-unit identity; compatibility wrappers; and how StepEngine consumes the host adapters. It must also decide whether the first increment can adapt the existing browser callbacks without extracting terminal/paper models yet. This is the recommended bias: smallest safe seam first.


### 11.11 Clipboard Paste / Text Input audit and accepted contract (2026-12-30)

The end-to-end trace confirms that clipboard Paste is currently a separate, simplified path rather than an alternative to the selected terminal's input path:

- src/pasteutil.js normalizes CRLF/CR/LF to CR, masks each UTF-16 code unit to 7 bits, then calls window.__yapdpBridge.dlReceiveQueue(unit, bytes) directly (or the legacy queue global when no bridge is installed). It does not call the pause-aware bridgeSendToUnit().
- PasteUtil unit tests cover only 7-bit masking, line-ending normalization and logical-unit queue routing. They do not characterize terminal-specific encoding, pause, Model 33 CCU routing or backpressure. The inspected tests/e2e-teletype.js and tests/e2e-vt100.js contain no clipboard-paste scenario.
- VT52/VT100 keyboard handlers route through bridgeSendToUnit(); the terminal/dialect translates key events before delivery. The browser canvas Ctrl+V and native paste handlers both call the same PasteUtil path, so both inherit its bypass.
- The 15IE key path uses encodeLocalKeys(). In auto-RUS/LAT mode that method changes the local keyboard switch as each character's script is encountered and emits SO/SI plus the character in one queue write. Mobile input can inject the same per-character encoder. Paste currently does neither, so Cyrillic text is corrupted by the generic 7-bit mask.
- Model 33 physical keyboard input uses sendDL(): global pause blocks it; CCU OFF discards input; LOCAL prints to local paper; LINE sends to unit 0. Its optional upper-case-only transform is applied before delivery. Paste on #punchkeypane bypasses this policy and goes directly to DL11. The physical key path also couples to the punch; accepted Paste semantics explicitly exclude that physical punch side effect.
- src/reader.js is a distinct raw-byte producer. In LINE/AUTO it sends one byte through the DL11 receive queue and waits for onConsoleInputDrained before advancing (with motor pacing). In LOCAL/AUTO it uses the local paper path and motor pacing. Do not route it through Text Input or change its drain handshake.
- StepEngine also submits scenario bytes directly through the raw console queue. Its scenario strings are automation payloads, not operator clipboard text; preserve this separate contract.

**Accepted decision:** Paste is Text Input, an alternative to typing through the selected terminal. It is not a raw-byte loading feature. Text is encoded by the selected terminal profile and delivered under that terminal's host input policy. The 15IE RUS/LAT state used to encode a paste is captured at operation start and remains fixed for the whole operation. Paste does not auto-switch layouts mid-stream; characters unrepresentable in the captured layout are omitted rather than 7-bit-masked or replaced. Global host pause blocks Paste delivery. Model 33 OFF/LOCAL/LINE routing is respected, including its text-level upper-case-only policy where enabled, but Paste does not simulate physical key mechanics or punch output. Delivery preserves byte order and must respect receiver backpressure; enqueue, queue-drained/RBUF acceptance and guest consumption remain distinct events. Raw-byte input remains available to StepEngine, paper-tape reader and dedicated data-loading/automation facilities.

**Implementation is not yet started.** Before changing PasteUtil, introduce and unit-test the smallest pure text-encoding/policy helper. Its 15IE tests must pin the captured keyboard-layout behavior without calling the mutating per-keystroke auto-layout operation. Then wire PasteUtil to a pause-aware host delivery callback and a bounded/backpressure-aware producer. Add integration/E2E coverage for VT, 15IE, Model 33 OFF/LOCAL/LINE, pause and large paste ordering. Do not alter paper-tape AUTO or StepEngine raw-byte semantics as part of this change.


**15IE mixed-script clarification (accepted 2026-12-30):** The paste operation captures RUS/LAT once at its start and does not auto-switch while processing mixed-script text. Characters that cannot be represented in that captured layout are omitted; they are never silently truncated/masked to 7 bits or replaced with a guessed substitute. Encoded characters that remain preserve source order.


### 11.12 Pure Text Input encoder and Model 33 policy (2026-12-30)

The first implementation stage adds two pure production helpers without changing input routing:

- `IE15.encodeText(text, layout, n2Mode)` accepts an explicit captured `rus` or `lat` layout. It folds CRLF/LF to CR, preserves ASCII control/printable bytes, maps representable Cyrillic only in RUS, and omits Latin letters in RUS, Cyrillic in LAT, and unsupported non-ASCII characters. It never consults or mutates `kbdCyrillic`, never auto-switches layout and never emits SO/SI.
- In N2 mode, mapped Cyrillic bytes use the 0x60 register. Cyrillic hard sign (U+042A) is omitted because 0x7F is DEL in N2, not a Cyrillic cell.
- `model33TextInputPolicy(text, mode, upperCaseOnly)` returns an explicit route decision. OFF rejects; LOCAL and LINE accept normalized text; the configured upper-case-only transform applies to ASCII a-z. It has no physical-key, punch, modifier, repeat or bell effects.

Dedicated tests load these production functions and cover fixed-layout mixed-script behavior, unsupported characters, normalization, order, no live-layout mutation, N2's unavailable hard-sign cell, and Model 33 OFF/LOCAL/LINE plus uppercase transformation.

This is deliberately not PasteUtil integration. The current paste path still has its legacy 7-bit masking/direct-queue behavior until the separate host-delivery stage is designed and tested. PaperTape AUTO and StepEngine raw-byte input are untouched.


### 11.13 Paste backpressure boundary and per-unit drain finding (2026-12-30)

The post-policy integration audit traced the real DL11 acceptance signal:

- `ConsoleDL11.receive(bytes)` appends bytes to `typeAhead`; the device feeds them one at a time.
- `_pump()` shifts a byte only after `_acceptChar()` succeeds. When the queue becomes empty, `onDrained()` is called after that byte has been accepted into RBUF. The guest may not yet have read RBUF. This is queue-drained/RBUF-acceptance, not guest consumption.
- `browser-machine.js` currently supplies `onDrained` only for unit 0 and forwards it to the legacy `window.onConsoleInputDrained` callback. PaperTape AUTO relies on this exact callback.
- Therefore the legacy callback is not a reusable Paste subscription and does not cover units 1/2. Paste must not replace it or modify PaperTape AUTO semantics.

**Implemented seam:** `ConsoleDL11` now exposes an independent `onQueueDrained(unit)` adapter callback for every serial unit. The browser adapter publishes it through `__yapdpBridge.subscribeInputQueueDrained(fn, unit)`, with configured-unit validation, FIFO microtask delivery, per-unit filtering, exception isolation and an idempotent disposer. The legacy unit-0 `onDrained` / `window.onConsoleInputDrained` path remains separate and unchanged. Focused tests cover the RBUF-acceptance boundary for units 0/1/2, registry FIFO/filter/error/disposal behavior and bridge wiring. The event still does not mean guest consumption.

**Paste producer implications:** send a bounded batch to one unit, wait for that unit's queue-drained notification before sending the next batch, and re-check host pause before every continuation. A pause aborts the remaining operation; it must not leave a replay queue for resume. Multiple simultaneous paste operations targeting one unit must be serialized or explicitly rejected so a drain notification cannot be attributed to the wrong producer. Model 33 LOCAL is a separate local-paper path and does not use DL11 drain; Model 33 OFF rejects and LINE uses unit 0. Capture terminal profile, IE15 RUS/LAT and N2, Model 33 CCU mode and Upper-Case-Only setting before asynchronous delivery begins.

This observer increment does not yet change PasteUtil. The next stage is to integrate the existing pure Text Input policies with pause-aware, bounded Paste delivery, using this observer for backpressure while preserving StepEngine raw-byte input and PaperTape AUTO.


### 11.14 Paste integration host-routing audit (2026-12-30)

The production entry points and state sources are now traced:

- User-terminal Paste handlers are installed by `initVT52Page(unit, ...)` on both the canvas and text-mode textarea. They close over the terminal's logical `unit`; no active-focus lookup is needed. The canvas Ctrl+V path uses asynchronous `navigator.clipboard.readText()`, so its Paste operation context (especially the IE15 layout/N2 snapshot) must be captured before awaiting clipboard permission/read completion. The native paste event already has the text synchronously.
- The terminal profile instance is resolved through `window.yapdpCore.terminals.get(unit)`, the same registry used by the physical keyboard path. For IE15, capture `kbdCyrillic` as the fixed RUS/LAT register and `n2` as the N2 mode, then call the pure `encodeText()`; do not call the mutating `encodeLocalKeys()`.
- Model 33 Paste is attached to `#punchkeypane`, the operator's physical keyboard surface. Its policy inputs are `window.ttyMode` and `Config.get().upperCaseOnly`. LOCAL can call the existing local paper output (`g60Console.writeChar`) without going through the physical `sendDL()` path; LINE uses DL11 unit 0; OFF rejects. Do not call `sendDL()`, `punchKeyboard()`, or `bellKeyboard()` from Paste.
- Host pause has an explicit lifecycle seam: `EmulationControl.register(name, { pause, resume })` immediately reports the current paused state on registration and notifies registered handlers on transitions. A Paste operation manager can use this to abort its not-yet-enqueued remainder, in addition to checking `isPaused()` immediately before every enqueue/continuation.
- Important existing device behavior: `ConsoleDL11` freezes its feed timer while paused but retains already-enqueued `typeAhead` bytes. A batch submitted before pause may therefore continue after resume. The queue-drained observer reports the last byte accepted into RBUF, not guest consumption. The Text Input contract must distinguish (a) no enqueue while paused / aborting the unsent remainder from (b) bytes already handed to DL11 before pause, which are device-owned and remain pending. If the requirement is to retract even pre-pause, not-yet-RBUF-accepted Paste bytes while preserving interleaved keyboard/reader input, the current byte-only shared `typeAhead` queue has no ownership/cancellation primitive; that requires a separately designed tagged-input seam and tests, not clearing the entire queue.
- The async canvas clipboard path and native paste path must converge on one captured-context API. Concurrent Paste operations targeting the same unit must be explicitly serialized or rejected. The existing per-unit queue-drained observer is an aggregate queue-empty signal, not a per-producer acknowledgement; don't claim it identifies a particular Paste operation or guest consumption.

No PasteUtil production routing has been changed in this audit. Next implementation should first add a DOM-free Paste operation/delivery coordinator with injected pause, enqueue, drain-subscription, and local-paper dependencies; test lifecycle, captured context, bounded batches, pause abort, and per-unit concurrency before wiring browser handlers. Keep StepEngine raw-byte input and PaperTape AUTO untouched.


### 11.15 Producer-owned DL11 input cancellation (2026-12-30)

The strict host-pause policy is now explicit: on pause, cancel every Paste-owned
byte that has not yet been accepted into RBUF, including bytes already handed
to the DL11 queue. Do not retract a byte already accepted into RBUF; that is the
device acceptance boundary. Do not clear the shared queue, because keyboard,
paper-tape and other producer input must survive.

Implementation seam:

- `ConsoleDL11.receive(bytes, owner)` optionally tags each queued byte with
  an opaque producer token held in parallel transient metadata.
- `ConsoleDL11.cancelReceive(owner)` removes only still-pending bytes with
  the identical token, preserving all other producers' FIFO order.
- `snapshot()/restore()` persist the legacy byte queue only; owner tokens are
  host lifecycle metadata and are restored as unowned bytes.
- `__yapdpBridge.dlReceiveQueue(unit, bytes, owner)` forwards ownership and
  `__yapdpBridge.cancelInput(unit, owner)` exposes scoped cancellation.
- The focused DL11 host-contract test covers the accepted-RBUF boundary,
  selective cancellation and survival/delivery of another producer's byte.

This is the queue primitive required by the Paste coordinator. The coordinator
must still abort its unsent remainder on pause, call `cancelInput` for the
current operation token, and never enqueue on resume. The drain observer remains
aggregate queue-empty/RBUF acceptance, not a producer-specific acknowledgement
or guest-consumption signal. PaperTape AUTO and StepEngine raw-byte producers
remain unowned and unchanged.


### 11.16 DOM-free Paste coordinator implementation and CI acceptance (2026-12-30)

The DOM-free coordinator is implemented in `src/paste-coordinator.js` with dedicated tests in `tests/paste-coordinator.test.js`.

- One active operation is allowed per DL11 unit; operations on different units can proceed independently.
- DL11 routes use bounded batches and wait for the matching unit's queue-drained observer before continuing. The drain event remains an aggregate queue-empty/RBUF-acceptance boundary, not guest consumption or a producer-specific acknowledgement.
- Each operation has an opaque owner token. Abort cancels its unsent remainder and calls the scoped bridge cancellation for bytes still pending in DL11; already accepted RBUF bytes remain device-owned. Other producers' bytes are preserved.
- Model 33 LOCAL is a separate local-paper route and does not use DL11 drain. OFF is rejected by the pure policy; LINE uses unit 0.
- Partial enqueue failure is handled transactionally: if an enqueue throws after partially accepting a batch, the coordinator cancels the operation's still-pending owned bytes, then propagates the original error. A dedicated regression test covers this case and subscription cleanup.
- The coordinator remains DOM-free and injected with host dependencies. It has **not yet been connected to PasteUtil or the browser paste entry points**.

The first coordinator integration attempt exposed a regression in the pre-existing queue-drained observer snapshot contract; this was corrected by preserving the observer snapshot at event publication time and ensuring a pre-existing queued event cannot release a batch that has not yet been enqueued. Cross-realm test assertions were made realm-safe.

**Full CI acceptance:** run #1142, ID `52761642896`, exact HEAD `71307e4dd2c5c87113f8424d93a400abcadc1ddd`: Node 20 unit, Node 22 unit and every E2E suite all passed. [GitHub Actions run](https://github.com/amesk/yaPDP/actions/runs/52761642896).

**Next:** review coordinator failure/abort edge cases, then integrate it into PasteUtil and terminal handlers with captured policy snapshots. Preserve StepEngine raw-byte input and PaperTape AUTO unchanged. See roadmap current handoff.


### 11.17 Paste coordinator edge-case review and CI #1146 (2026-12-30)

The coordinator failure/concurrency review added regression coverage for:

- Observer registration throwing synchronously: no enqueue and no owner cancellation occur because no producer bytes have been submitted.
- Disposal before first enqueue: no DL11 cancellation is issued.
- Cancellation throwing: cancellation is attempted once only; cleanup does not retry and mask/re-enter the failing host operation.
- Independent operations on different DL11 units: each drain advances only its own operation and each observer is disposed independently.

Implementation correction: producer cancellation is now gated by an actual enqueue attempt. The operation records the attempt before invoking the injected enqueue function, so a synchronous partial-enqueue throw still enters owner cleanup. Cancellation is marked attempted before invoking the host to avoid unsafe retries if the host throws.

**Full CI:** run #1146, ID `52773891566`, HEAD `06106e8a68c7ed960d173950a598e9cf844b813e`: Node 20 unit, Node 22 unit and full E2E all passed. [GitHub Actions run](https://github.com/amesk/yaPDP/actions/runs/52773891566).

**Remaining review before production integration:** capture immutable terminal/input policy context before asynchronous clipboard reads; verify pause during clipboard-read latency aborts without replay on resume; settle/report synchronous enqueue and cancellation failures consistently. Then integrate incrementally through PasteUtil and terminal adapters. StepEngine and PaperTape remain separate raw-byte producers.


### 11.18 Clipboard operation adapter and pause race acceptance (2026-12-30)

The DOM-free clipboard lifecycle adapter is implemented in `src/paste-clipboard-adapter.js`, with dedicated tests in `tests/paste-clipboard-adapter.test.js`.

- The adapter checks pause state and captures terminal/input context synchronously before invoking the injected clipboard reader. Native paste text uses the same capture-before-encoding path.
- Pause invalidates active operations and resolves their lifecycle as aborted immediately; the adapter does not wait for a pending Clipboard API promise. Resume cannot revive an invalidated operation, and a late clipboard result is neither encoded nor delivered.
- Read rejection and synchronous reader exceptions clean up the operation. Independent concurrent reads have independent cancellation state.
- Pause/invalidated state is checked before encoding and again before delivery. Encoding and delivery are injected; terminal policy selection and production routing remain outside this adapter.

**Full CI acceptance:** run #1155, ID `52800870569`, implementation HEAD `0bc864a79e29e203fc508ba12feffcfbbefd1ab7`: Node 20 unit, Node 22 unit and every E2E suite all passed. [GitHub Actions run](https://github.com/amesk/yaPDP/actions/runs/52800870569).

The adapter is not yet loaded by `pdp11.html` and is not connected to PasteCoordinator, PasteUtil or any production paste entry point. This stage therefore does not change current browser behavior. StepEngine raw-byte input and PaperTape AUTO remain unchanged.

**Next:** review adapter disposal/lifecycle ownership, then wire only the native VT textarea paste path through the adapter and existing coordinator, with focused integration tests. Continue separately with canvas Ctrl+V (capturing before asynchronous clipboard read), Model 33 and MobileInput `insertFromPaste`. Do not claim production integration until each path is migrated and tested.

### 11.19 Request-aware shared clipboard adapter and CI #1161 (2026-12-30)

The clipboard adapter now accepts a per-operation request:

- `beginOperation(request)` passes the request to `captureContext(request)` synchronously, before any asynchronous clipboard read.
- `read(readText, request)` and `pasteText(text, request)` preserve that request.
- A dedicated test starts concurrent operations for different units and terminal profiles and verifies that each captured context remains associated with its own encode/deliver path.

**Lifecycle ownership decision:** production should create one page-lifetime clipboard adapter. `EmulationControl.register(name, handler)` is keyed by handler name and a later registration with the same name replaces the earlier handler. Per-terminal adapter instances using a common fixed pause-handler name would therefore interfere with one another. A shared adapter avoids that collision; each operation supplies its own `{unit, dialect/profile}` request, and the capture callback resolves and snapshots the corresponding terminal state.

**Full CI acceptance:** [run #1161](https://github.com/amesk/yaPDP/actions/runs/52816528666), run ID `52816528666`, exact HEAD `d2bc51e971af7d8ffab294b1672def8da949bee1`: Node 20 unit tests **passed**, Node 22 unit tests **passed**, complete E2E **passed**, overall **success**. PR #252 head was checked and matches this exact commit.

**Production integration status:** unchanged. The adapter and coordinator are not loaded by `pdp11.html`; PasteUtil and browser paste handlers still use the legacy path.

**Exact next task:** wire only the native VT textarea paste event through a single shared page-lifetime adapter and PasteCoordinator. Supply the logical unit and terminal profile as the request; capture the terminal instance and immutable encoding context synchronously (IE15 RUS/LAT and N2 included), encode through the pure Text Input policy, and deliver through bounded coordinator batches and owner-aware DL11 cancellation. Add dedicated tests for production context capture/routing and E2E coverage for clipboard paste. Do not yet change canvas Ctrl+V, Model 33 or MobileInput `insertFromPaste`. Keep StepEngine raw-byte input and PaperTape AUTO untouched.


### 11.20 Native VT textarea Text Input production integration (2026-12-30)

The first production Text Input entry point is now migrated: native paste events on VT-family terminal textareas.

**Production wiring**

- `pdp11.html` loads the DOM-free PasteCoordinator and clipboard adapter.
- `src/pdp11-app.js` lazily creates one page-lifetime pair of services. A single shared adapter is required because `EmulationControl.register(name, handler)` replaces registrations with the same name.
- Each textarea handler passes its closed-over `unit` and `dialect`. The context capture validates both, resolves the terminal registry entry, and freezes the captured context before encoding.
- IE15 captures the current RUS/LAT selection and N2 mode once; it calls the pure `IE15.encodeText()`. VT52/VT100 use their existing 7-bit text conversion.
- The coordinator delivers owner-tagged bytes in bounded batches, waits on the matching unit's queue-drained observer, and selectively cancels still-pending Paste-owned bytes on pause. RBUF-accepted bytes remain non-retractable.
- The native paste event calls `preventDefault()`; errors from the asynchronous operation are reported rather than silently discarded.

**Tests and acceptance**

- `tests/paste-browser-adapter.test.js`: immutable IE15 policy snapshot, VT/IE15 encoders, shared page-lifetime services, distinct per-operation unit/profile requests, pause abort/no replay, fail-closed invalid requests, and a source-level guard that only the native textarea path is migrated.
- `tests/e2e-vt100.js`: dispatches a native paste event and verifies default prevention, owner-aware unit-0 DL11 enqueue and the queue-drained notification.
- Full CI #1166: [run 52822474649](https://github.com/amesk/yaPDP/actions/runs/52822474649), exact HEAD `af279557235e5c877bc1ac9a16c64f5241242c52`; Node 20 unit, Node 22 unit and all E2E suites completed successfully.

**Remaining separate input paths:** canvas Ctrl+V is still legacy PasteUtil and is the next migration. Model 33 paste and MobileInput `insertFromPaste` remain untouched. StepEngine and PaperTape AUTO remain raw-byte producers and are not routed through Text Input.


### 11.21 Model 33 and MobileInput production Paste integration (2026-12-31)

The remaining production clipboard entry points have now been migrated through the shared Text Input services.

**Model 33**
- The paste handler on the Model 33 keyboard surface calls the shared Text Input adapter rather than the legacy direct `PasteUtil.pasteIntoUnit(0, text)` path.
- Operation context snapshots `window.ttyMode` and `Config.get().upperCaseOnly`.
- OFF rejects without paper or guest output; LOCAL writes through the existing local-paper output; LINE uses the coordinator and DL11 unit 0.
- The policy path does not synthesize physical key events, punch output, modifier latches, key repeat or bell/key-click effects.
- Browser adapter tests verify captured CCU policy, uppercase transformation, CR normalization and each route. `tests/e2e-teletype.js` covers OFF, LOCAL and LINE.

**MobileInput**
- `MobileInput.create()` accepts an optional `onPasteText(text)` callback separate from physical `onBytes(bytes)`.
- Native `paste` events read text from `clipboardData`, prevent native textarea insertion and call the Text Input callback.
- Where a browser reports `insertFromPaste` without a usable native ClipboardEvent, the input handler uses event data when nonempty and otherwise the textarea value, clears that value and calls the same Text Input callback.
- Paste does not pass through the physical-key encoder and does not consume the global Ctrl latch. Ordinary typing and IME behavior retain their existing paths.
- The production mobile bridge supplies its logical DL11 unit and current terminal dialect to the shared page-lifetime adapter. Errors are reported through the existing application path.
- `tests/mobile-input.test.js` covers native paste, empty-data fallback, bypass of physical byte delivery, Ctrl-latch preservation and continued ordinary Ctrl-modified typing. `tests/e2e-mobile-input.js` verifies prevention and owner-aware delivery through the shared Text Input route.

**Acceptance:** [full CI #1187](https://github.com/amesk/yaPDP/actions/runs/52923498863), run ID `52923498863`, exact verified branch/PR HEAD `8eaa662fe244eb496c8d60cacb1252acba3bc031`: Node 20 unit, Node 22 unit and all E2E suites passed.

**Paste migration status:** all identified production user-facing Paste entry points (VT textarea, Canvas Ctrl+V, Model 33 and MobileInput) are migrated. StepEngine and PaperTape AUTO remain deliberately outside Text Input as raw-byte/reader contracts. Do not reopen Paste migration absent a newly discovered production path or regression.

**Next audit:** resume the broader Worker roadmap with a source-backed classification of remaining peripheral timers and host scheduler responsibilities. Audio Engine behavioral acceptance remains outstanding; Media Manager, Snapshot Service, Storage, application-level orchestration, transport-neutral runtime assembly and Worker protocol remain separate architecture stages.

### 11.22 Remaining timer ownership audit (2026-12-31)

A source-level pass over the core devices and host integration separates guest-visible device timing from host scheduling and presentation cadence. Do not treat every JavaScript timer as a machine deadline.

**Guest-visible device timing / shared deadline queue**

- **DL11:** receiver input pacing, transmitter completion and BREAK already use the shared machine deadline queue when the production IO seam provides it. Host-timer fallbacks remain for standalone/legacy harnesses. The queue callback is drained in CPU/scheduler context. Preserve the existing baud, pause, reset, snapshot and XCSR completion contracts.
- **KW11-P:** the production path already uses the shared deadline queue for its 50 Hz clock tick, with cadence re-armed from the previous absolute deadline. Its `setInterval` path is only a fallback when a standalone/legacy IO seam has no deadline queue. Do not count this as an outstanding production timer migration.

**Host presentation polling embedded in a device**

- **LP11 READY indication:** `src/devices/lp11.js::_startReadyTick()` starts a 120 ms interval only when `document` exists. `readyTick()` reads `G60Printer.isBusy()` and updates the DOM READY LED plus `NavActivity`. This is presentation telemetry, not guest printer timing: LP11 register DONE/interrupt behavior is driven by the printer's `onChar` callback, not by this polling interval. The timer should ultimately be owned by the browser presentation adapter (or an equivalent host UI lifecycle owner), with a tested disposer/teardown boundary. Do not move it to the guest deadline queue. The current device constructor starts it implicitly, so first characterize all production construction/bridge consumers before extracting it.

**Host storage persistence cadence**

- **Dirty-drive flush:** `src/browser-machine.js` runs `flushDirtyDrives()` every 1000 ms and on `pagehide`. This is a host storage durability cadence, not guest device timing. It belongs to host/storage integration and must not enter the machine deadline queue. Any later extraction must preserve both periodic flushing and page-hide flush, as well as awaited flush-before-reset ordering.

**Host event-loop ordering / compatibility deferrals**

- **UDA50:** the 1 ms `setTimeout` in `makeResponse()` retries when the response ring cannot accept a response; the 1 ms `setTimeout` in `access()` defers `cmdPoll()` because RSTS reboot code cannot handle an instant response. These are currently documented as host callback/order compatibility deferrals, not measured hardware durations. Do not migrate them into machine time or replace them with a zero-delay/microtask callback without characterizing guest-visible ordering and RSTS behavior. A future host scheduling abstraction may own them only if it preserves their event-loop semantics and has focused regression coverage.

**CPU host wake-up and reset delay**

- `src/pdp11.js` schedules CPU-loop wakeups through `createHostScheduler()` in the browser path; this is host execution scheduling, not a guest peripheral deadline. The reset-delay controller uses a monotonic clock and freezes remaining duration across host pause; its completion is observed by the CPU loop. Keep both distinct from device deadlines.
- `src/core/deadline-queue.js` is the guest device deadline queue, drained from the CPU execution path. Its entries must represent machine-visible device timing, not DOM refresh, persistence cadence or arbitrary host callback ordering.

**Other inspected device modules:** PTR11, RK11, RL11, RP11, TM11 and drive mechanics contain no direct JavaScript timer scheduling in the inspected source. This is a source finding, not proof that their timing behavior is complete; review any future timer-like behavior against the same ownership classification.

**Audit conclusion / next task:** the remaining concrete timer ownership leak is LP11's DOM/`NavActivity` READY polling inside the device. Before changing it, trace the LP11 instance construction and browser bridge ownership, then add a narrow presentation-adapter lifecycle seam and dedicated tests. Preserve printer register DONE/interrupt timing and existing paper/print behavior. The dirty-drive cadence stays host/storage-owned; UDA50 deferrals stay host-ordering-owned; KW11 production scheduling is already on machine deadlines. Do not perform a broad timer rewrite.
### 11.23 LP11 READY polling moved to presentation adapter (2026-12-31)

The remaining concrete timer ownership leak identified in §11.22 has been corrected and accepted by full CI.

**Implementation**
- `src/devices/lp11.js` no longer initializes `_readyTimer`, starts `_startReadyTick()`, or exposes `readyTick()`. Device construction is no longer coupled to the presence of `document`.
- New `src/lp11-presentation-adapter.js` provides the host-side `Lp11ReadyPresentation` lifecycle. It receives the existing printer, READY LED element, `NavActivity` and injected interval functions.
- The adapter preserves the 120 ms sampling cadence, samples `printer.isBusy()` once per tick, changes the LED class only on transitions and publishes the corresponding printer activity state.
- `start()` and `dispose()` are idempotent; starting after disposal is rejected. Missing LED or activity presentation targets are safe.
- `src/browser-machine.js` creates and starts the adapter as part of browser composition and exposes `window.__yapdpDisposeLp11ReadyPresentation` as an explicit teardown seam. The adapter script is loaded before the device/browser composition scripts.
- Dedicated `tests/lp11-presentation-adapter.test.js` cover lifecycle, cadence, state transitions, single sampling, missing targets and source-level ownership guards. `tests/lp11-online.test.js` verifies that the device no longer contains the polling lifecycle.

**Behavioral boundary preserved:** this is presentation telemetry only. LP11 guest register DONE/interrupt behavior remains on the printer `onChar` path. Dirty-drive flush cadence remains host/storage-owned; UDA50 1 ms deferrals remain host event-loop ordering compatibility behavior; DL11 and production KW11-P guest deadlines remain on the shared machine deadline queue. No broad timer rewrite was performed.

**Full CI acceptance:** [run #1194](https://github.com/amesk/yaPDP/actions/runs/52933324675), run ID `52933324675`, exact HEAD `d597d04254b8dd2ea00a1fd884364286bc8ee674`: Node 20 unit, Node 22 unit and every E2E suite all passed.

**Next audit:** application-level Machine Control orchestration. Audit the existing POWER/OFF/LOCK, RESET, BOOT/REBOOT, host pause/resume, front-panel CONT/START and guest `run/step/halt` call paths as one composition/ownership problem. The primitive paths already exist; do not duplicate or redesign them without a source-backed defect. Compare browser and headless behavior, characterize uncovered ordering/interlock contracts, and only then decide whether a narrow adapter/boundary is warranted.
### 11.24 QuickBoot state-link restore quiescence (2026-12-31)

A powered-on state-link scenario exposed a real orchestration gap: applyStateLink() started the asynchronous SnapshotStore.loadFromUrl() operation without first halting the existing guest. The initial delayed-response E2E observed the CPU in WAIT rather than HALT while the state file was withheld. WAIT is not a safe restore barrier: the old guest can still be awakened and execute while the replacement state is fetched/prepared.

**Implementation**

- src/quickboot.js now captures the prior numeric CPU run state and sets CPU.runState = STATE_HALT synchronously immediately before starting the async state load.
- If the load resolves with result.ok === false, the code restores the previous run state. This is the known pre-apply refusal path.
- On successful restore, the snapshot-installed run state remains authoritative; the pre-restore run state is not written back.
- Promise rejection/exception paths do not blindly resume the old guest, because the failure may occur after partial CPU/RAM mutation. Leaving the CPU halted is the fail-closed policy until a stronger transactional apply boundary is established.
- tests/quickboot-state-quiescence.test.js verifies synchronous quiescence, restoration after a resolved refusal, preservation of the snapshot's run state after success, and rejected-Promise fail-closed behavior. The rejection case also verifies that the preparing indicator is dismissed and the existing network failure presentation receives the original URL.
- tests/e2e-state-deeplink.js covers a powered-on initial configuration and holds the state-file response to verify that the guest is halted during the fetch window.

**Commits:** 167fdaf (powered-on delayed-response E2E characterization), 957b9af (production quiescence fix), 2d63629 (refusal/success unit tests), ae7674b (rejected-Promise fail-closed and failure-presentation test).

**Full CI acceptance:** [CI #1201](https://github.com/amesk/yaPDP/actions/runs/52971487370), run ID 52971487370, exact code HEAD ae7674b1a904e548806325dd041ffac8591ebe01: Node 20 unit, Node 22 unit and all E2E suites passed.

**Next:** continue the application-level Machine Control composition audit across browser and headless POWER/OFF/LOCK, BOOT/REBOOT, RESET, host pause/resume and panel CONT/START. Existing primitive operations are already implemented; do not duplicate them.

### 11.25 Application-level Machine Control composition audit (2026-12-31)

The existing application-level control paths were traced as a composition of separate responsibilities. No new Machine Control service or duplicate orchestration facade is warranted by the current implementation.

**Browser composition**

- POWER/OFF/LOCK enter through the panel power adapter and `applyMachinePower()`. LOCK is an operator interlock; it does not mean host pause or guest HALT. OFF removes machine power; POWER restores it according to the existing power-on path.
- BOOT/REBOOT use `doReboot()`. REBOOT clears host pause, resets operator/panel state and proceeds through the existing disk-cache reset and Boot ROM selection path. Boot-ROM launch and guest run state remain separate from host pause.
- RESET is handled by the existing CPU/panel reset boundary; it must not be conflated with a virtual power cycle or host pause.
- Front-panel CONT/START use `PanelController` semantic operations and their power/HALT interlocks, then invoke the guest `MachineControl` contract.
- `EmulationControl` owns host pause/resume independently of guest RUN/WAIT/HALT. The QuickBoot state-link path now explicitly quiesces the guest during asynchronous state fetch, as recorded in §11.24.

**Headless composition and correction**

- The headless API already exposes `machineControl.run/step/halt`. Its convenience `halt()` helper previously assigned `CPU.runState` directly, bypassing the shared command contract.
- `tools/headless-machine.js` now exposes that helper as an alias of `window.yapdpMachineControl.halt`. `tests/headless-machine.test.js` asserts identity, so the legacy convenience API cannot silently diverge from the shared Machine Control command.
- This is a narrow consistency correction; it does not add new machine behavior or change the guest command API.

**Test/CI evidence**

- Existing characterization coverage includes POWER/OFF/LOCK and RESET sequencing, BOOT/REBOOT orchestration and panel command interlocks. The headless alias has its own focused assertion.
- Full CI [#1204](https://github.com/amesk/yaPDP/actions/runs/52975314707), run ID `52975314707`, exact code HEAD `40059bcb6a3e6a0489d107a4b90cbaa466414697`: Node 20 unit tests, Node 22 unit tests and every E2E suite passed.

**Conclusion:** retain the current division between host power/pause orchestration, panel interlocks, guest Machine Control and boot/reset workflow. Do not add a generic command bus or a second Machine Control facade. Continue to treat host pause, guest RUN/WAIT/HALT, machine power and operator LOCK as independent state dimensions.

**Next:** Audio Engine behavioral/listening acceptance against disk, panel, terminal, Model 33 and printer activity. The implementation is already complete; this is a behavior-validation gate, not a redesign task.

### 11.26 Audio Engine host-pause lifecycle (2026-12-31)

The Audio Engine source/producer audit found one concrete mismatch against the contract in `docs/AUDIO-ENGINE.md` §3.5: the LP11/Model 33 G60 printer already registers pause-aware pacing and stops its continuous whirr, but physical disk spindle loops were not registered with `EmulationControl`. A host pause could therefore leave an RK/RP/RL/RA spindle audible while guest execution was frozen.

**Correction**

- `src/audio/audio-drive.js` now exposes `pauseDriveMotors()` and `resumeDriveMotors()`.
- Pause stops every active spindle source immediately; it deliberately does not use the normal 3.8-second media-unmount coast-down. The engine retains the desired motor state separately from the active source registry.
- Motor requests received while paused update desired state but do not create an audible source.
- Resume recreates each still-desired spindle once. A media unmount during pause clears that drive's desired state, so resume cannot restart an ejected medium.
- `src/audio/audio-bootstrap.js` registers this lifecycle with the existing host `EmulationControl` coordinator. Its initial `resume-if-needed` callback runs before the existing pending-drive reconciliation, so a session restored paused remains silent even when mounted media are reconciled afterward.
- The PSU/fan hum remains tied to machine power, not guest instruction progress. Panel operator effects remain available while paused. G60 printer pacing and LP11 whirr retain their existing pause-aware behavior.

**Focused tests**

- `tests/audio-engine.test.js`: immediate spindle stop, preserved desired state, motor request while paused, idempotent resume, and unmount during pause.
- `tests/audio-bootstrap.test.js`: registration name, initial callback ordering, and forwarding of host pause/resume.
- Existing `tests/audio-routing.test.js` continues to guard the single-owner Web Audio boundary.

**Code commits:** `5cdbdaa` (drive pause/resume), `b95b782` (host pause registration), `0625cac` and `0d38c61` (focused tests).

**CI:** full CI for these changes is pending. CI #1204 remains the last accepted baseline, not evidence for the new code.

**Remaining acceptance:** human listening checks are still required for timbre, balance, overlap and the real-world impression of disk, panel, terminal, Model 33 and LP11 sounds. Automated fake-Web-Audio tests establish routing and lifecycle semantics, not audible quality. No audio redesign or sound-profile tuning is justified until listening identifies a concrete mismatch.


### 11.27 Media ownership and mount lifecycle audit (2026-12-31)

The current source does not have one Media Manager. It has several useful, already-tested lower-level seams, while application-level mount/assignment orchestration is split between the Storage UI, browser composition, QuickBoot and SnapshotStore. This section records observed ownership; it does not propose moving persistence or block I/O into a new monolith.

**Current ownership**

- `MountMap` (`src/mountmap.js`) owns logical drive → image URL bindings and default-name fallback. Its core table operations are DOM-free, but browser startup auto-loads it from localStorage. Snapshot application has explicit replace-not-merge semantics; an absent field in a legacy state leaves the local table untouched, while a present empty table clears overrides.
- `DataLoader` (`src/dataloader.js`) owns in-memory decompressed image bytes and a source hint per URL. Mounting also registers the canonical image fingerprint with DiskStore. It is not the persistent image library and is not the block provider.
- `dragdrop.js` owns the user image library/catalog, IndexedDB image bytes, import/hash sequencing, image deletion, Storage UI and Drive Assignments UI. It directly composes MountMap, DataLoader, DiskStore and browser-machine compatibility hooks. The file is a UI/application coordinator, not a device/runtime module.
- `browser-machine.js` owns the lazy provider factory and attaches providers to `machine.disk`. The provider resolves current DataLoader bytes or lazy network media, overlays DiskStore writes, and records guest writes. The same composition root owns drive control-block invalidation, physical drive mechanics reconciliation, and the 1 s transfer of dirty DiskService blocks into provider write-back.
- `DiskService` (`src/devices/disk-service.js`) owns block cache, guest block I/O, async provider reads/writes and per-drive dirty-block bookkeeping. It knows provider operations, not file pickers, IndexedDB catalogs or UI assignments.
- `DiskStore` owns the persistent guest-write overlay, image fingerprints, overlay restore and its own 30 s IndexedDB flush. This is distinct from the 1 s DiskService-cache → provider write-back step; these are two stages, not duplicate timers. Both page-hide paths matter, and their current registration order must be preserved unless separately characterized.
- `QuickBoot` changes the drive binding for a scenario and calls the browser invalidation seam so a controller cannot keep using a cached previous URL.
- `SnapshotStore` captures image source/fingerprint/version metadata and MountMap bindings. Restore performs image compatibility preflight before applying a present state binding table, registers providers for bound URLs, loads the state media, and reconciles drive mechanics before the restored guest resumes. Keep the serialized state format unchanged.

**Observed operation ordering / invariants**

1. Drive assignment first awaits `ensureMounted(url)` (which may legitimately leave streamed network media to the lazy provider), then changes and persists MountMap, then invalidates the affected controller control blocks through `__yapdpForgetDriveMounts`. A changed binding without invalidation can leave a controller serving its old cached URL.
2. Ejecting an image from the in-memory machine is intentionally not unassignment: `removeMounted(url)` removes DataLoader bytes while retaining the drive binding and the persistent library copy. A future read may fetch the image again; it must not silently fall back to a different default image.
3. Unassignment is a binding operation: the Storage UI removes the relevant MountMap entry and invalidates the affected drive. It is distinct from ejecting bytes and from deleting the image.
4. Image deletion is destructive and is UI-disabled while the image is assigned. It clears the DiskStore overlay and image-library bytes, then removes DataLoader/catalog/ownership state and any binding that names the URL. Preserve the explicit detach-before-delete rule; any future coordinator must enforce it at the operation boundary, not rely only on a disabled button.
5. Snapshot restore is not an ordinary assignment: it replaces the complete table only when the snapshot actually carries that field, and only after compatibility checks. It must not be collapsed into a merge or a sequence of user-facing UI assignments.
6. Drive media identity, DataLoader byte residency, provider registration, controller control-block cache, first guest access and DiskStore overlay are separate state dimensions. Do not use any one of them as a proxy for all the others.

**Call-site matrix and characterization status (2026-12-31)**

| Path | Binding operation | Resident bytes / persistence | Cache or device reconciliation | Characterization |
|---|---|---|---|---|
| Storage assignment / reassignment (`dragdrop.js → applyAssignment()`) | Await `ensureMounted`, update and persist MountMap | DataLoader may load bytes; streamed media may remain lazy | Invalidate affected drive control blocks | Existing E2E assignment coverage; stale-delete test also reassigns while confirmation is open |
| QuickBoot (`quickboot.js → mountScenarioMedium()`) | Changes scenario drive binding | Registers scenario provider through existing seam | Persists binding, registers provider, invalidates drive, then refreshes Storage UI | `tests/quickboot-media-order.test.js` asserts exact order; paper-tape and missing scenarios leave disk bindings unchanged |
| Unmount (`dragdrop.js`, assigned image) | Removes MountMap binding | Removes DataLoader bytes; library copy remains | Invalidates previously bound drives and refreshes assignment UI | Existing unmount/reboot E2E plus new detach/eject distinction checks |
| Detach (`dragdrop.js`, release binding) | Removes binding only | Leaves loaded bytes and library copy intact | Invalidates released drive | New E2E asserts binding gone while image remains mounted and in library |
| Eject (`dragdrop.js → removeMounted()`, unbound loaded image) | No binding change (must already be unbound) | Removes DataLoader bytes only; persistent library copy remains | Syncs drive motors; no drive cache to invalidate when unbound | New E2E asserts bytes removed, library retained, then remount restores bytes and binding |
| Delete (`dragdrop.js → deleteImage()`) | Rejects while currently bound; after async deletion re-checks live bindings and removes any remaining URL binding | Clears DiskStore overlay and IndexedDB image, then DataLoader/catalog ownership | Invalidates every affected drive after binding cleanup | E2E covers stale confirmation after reassignment; confirms no deletion while assigned and successful deletion after detach |
| Snapshot restore (`snapshots.js → applyStateMountMap()`) | Replaces complete table only when snapshot field exists | Compatibility preflight precedes binding mutation; state media/provider restoration follows | Device/overlay restore and drive-mechanics reconciliation complete before guest resumes | `tests/snapshotstore.test.js` asserts the ordering and replace-not-merge behavior |
| System Reset (`maintenance.js`) | Full reset followed by page reload | Browser startup reconstructs persistent state | Full application restart | Existing reset flow; not an ordinary media transition |

**SnapshotStore and QuickBoot characterization (2026-12-31)**

- `tests/snapshotstore.test.js` adds a restore-ordering test against the real SnapshotStore implementation with instrumented collaborators. It verifies image-compatibility preflight before MountMap mutation; replace-not-merge application and persistence of a present table; provider registration for snapshot bindings; CPU/device state restoration; stale overlay clearing; registration of providers for restored mounted media; drive-motor reconciliation; overlay restoration; and only then restoration of the saved CPU run state. The test also checks that restored RAM is present before the guest resumes.
- `tests/quickboot-media-order.test.js` extracts the production `scenarioImageUrl()` and `mountScenarioMedium()` functions into a small VM harness with instrumented MountMap, provider, invalidation and UI seams. It asserts the observed sequence: set binding → persist → register provider → invalidate controller cache → refresh Storage UI. Paper-tape and missing scenarios are characterized as no-op for disk binding.
- These are characterization tests, not a new coordinator implementation. They pin existing production order; they do not prove that the different callers should be collapsed into one API.

**Full CI acceptance:** [CI #1222](https://github.com/amesk/yaPDP/actions/runs/53025663582), run ID `53025663582`, exact HEAD `7e71c2f3bcc601c37fe7b3047cf15d820965a44f`: Node 20 unit, Node 22 unit and every sequential E2E suite all passed.
The new E2E characterization is in `tests/e2e-unmount-reboot.js`. It distinguishes Detach, Eject, remount-after-Eject and Unmount; it also exercises the delayed-delete race by assigning an image after the confirmation dialog opens. Production deletion now revalidates the live binding both at confirmation and after asynchronous storage work, and invalidates affected drive caches after cleanup.

**Architecture conclusion**

The lower-level boundaries are real and should remain: MountMap (binding), DataLoader (resident bytes), DiskService (block I/O/cache), DiskStore (persistent guest overlay), and the user image catalog (host persistence/UI). The call-site comparison is now characterized: Storage Assignment, QuickBoot and SnapshotStore share the MountMap and browser drive-cache invalidation seam, but their transition semantics are materially different. Storage Assignment must attempt to rehydrate a user image with `ensureMounted()` before changing the binding; QuickBoot intentionally relies on the lazy provider for the scenario medium; SnapshotStore replaces a complete machine binding table as part of a larger restore transaction, including compatibility preflight and delayed guest resume. Provider registration and UI refresh also occur at different points for valid reasons. The repeated persistence/invalidation lines are small and already converge on the same invalidation hook; a common coordinator would need callbacks or policy flags to hide these differences without removing meaningful duplication. **Decision: do not introduce `DriveMediaCoordinator` at this stage.** Revisit only if another concrete caller appears or a new invariant cannot be enforced by the existing owners. A general Media Manager that absorbs image-library UI, storage providers, DiskService or snapshot codecs remains unjustified.

**Media-coordination decision:** no shared `DriveMediaCoordinator` is warranted by the current call sites; rationale is recorded above. Media ownership and primary lifecycle characterization are complete for this audit stage.

**Exact next task:** move to the Snapshot Service boundary audit. Trace the full restore/capture transaction, including the point at which CPU/RAM/device state becomes mutated, how run state is deferred, what happens on asynchronous media/overlay failure after partial application, and whether direct restore callers receive the same quiescence guarantees as QuickBoot state links. Characterize failure atomicity and the minimum runtime snapshot barrier with focused tests before extracting a service. Preserve existing serialized formats and keep codecs/persistence host-side.


### 11.28 Snapshot Service boundary and fail-closed restore (2027-01-01)

**Restore phases observed in `src/snapshots.js`**

1. `restore()` performs state-version compatibility handling and delegates to `restoreApply()` after acceptance.
2. `restoreApply()` mounts embedded resources, waits for `__yapdpImagesReady`, adopts local image copies, loads required state media and verifies image compatibility. These preflight steps occur before live CPU/RAM/MountMap mutation.
3. Immediately before `applyStateMountMap()` and `restoreCPU()`, the implementation records the prior CPU run state and forces `STATE_HALT`. RAM and device state, old overlay clearing, provider/media registration and snapshot overlay restoration then run while halted.
4. The saved run state is released only after the remaining restore reconciliation. A snapshot's explicit CPU run state is used when present; otherwise the prior caller run state is restored.

**Failure contract and tests**

- A failure after the first live mutation leaves CPU in HALT. This is intentionally fail-closed.
- Restore is not atomic: MountMap, CPU/RAM or device state already applied before a later rejection is not rolled back. No rollback layer is introduced; that would be a separate architectural requirement with substantial state-ownership implications.
- Test 25 in `tests/snapshotstore.test.js` rejects `DiskStore.restoreOverlay()` after MountMap replacement and asserts both that the partial binding mutation occurred and that CPU remains HALT.
- Tests 23/24 cover synchronous failures during `exportBytes()` and `capture()`, ensuring a guest halted for capture is returned to its prior run state when the synchronous capture stage throws. Existing async rejection handling remains covered.

**Full CI acceptance:** [CI #1233](https://github.com/amesk/yaPDP/actions/runs/53053091332), run ID `53053091332`, exact HEAD `0d86b66b319202b1d7e5184b761fe3d81d28e60f`: Node 20 unit, Node 22 unit and every sequential E2E suite all passed.

**Remaining audit:** enumerate all production entry points to `restore()`, `restoreApply()` and `loadFromUrl()`. For each, distinguish the asynchronous image-preflight interval (before live mutation) from the restore mutation interval (now centrally halted), and characterize cancellation/refusal behavior. Then audit capture-side consistency and define the minimum snapshot barrier before extracting a service. Do not change serialized formats or add rollback without evidence.

### 11.29 Snapshot restore caller quiescence (2027-01-01)

**Production entry paths traced**

- QuickBoot state-link restore: the old guest is quiesced before the asynchronous state fetch. Compatibility refusal may later yield to the operator; that decision interval is intentionally separate from live mutation.
- Startup pending-state loading: runs during startup with the guest halted before state images are loaded.
- Operator-supplied image retry (`acceptSuppliedImage()` in `src/snapshots.js`): previously mounted replacement bytes into `DataLoader` before the central `restoreApply()` HALT barrier. This allowed the old guest to run against changed media during the gap. The function now forces `STATE_HALT` before `DataLoader.mount()`. A successful retry restores the snapshot's run state only after the restore transaction completes; a refused or failed retry remains halted.
- Direct `restore()` calls converge on `restoreApply()`; the first-live-mutation HALT barrier remains centralized there. The operator-supplied-image path is now protected before its earlier media mutation as well.

**Regression coverage**

- `tests/snapshot-supplied-image-quiescence.test.js` checks that the CPU is halted at the instant `DataLoader.mount()` receives replacement bytes, that successful restore can establish the snapshot run state, and that a rejected retry does not resume the old guest.
- `tests/snapshotstore.test.js` Tests 23–25 cover synchronous capture/export error recovery and fail-closed behavior after partial restore mutation.

**Full CI #1235:** [run 53061448301](https://github.com/amesk/yaPDP/actions/runs/53061448301), exact HEAD `90d25712b55692017dcd0505f8f67a01349e803f`: Node 20 unit, Node 22 unit and all E2E suites passed.

**Remaining Snapshot Service work:** audit capture consistency across CPU, RAM, devices and media; determine whether the existing CPU HALT interval spans every data read, including asynchronous stages, and add tests for the actual consistency contract before extracting a service. Keep serialized formats unchanged and persistence/codecs host-side.


### 11.30 Snapshot capture quiescence and DiskStore overlay boundary (2027-01-01)

**Capture barrier**

- `SnapshotStore.capture()` and `exportBytes()` acquire a temporary pause lease through `EmulationControl.acquirePause()`. The lease freezes guest virtual time without changing the persisted user pause preference.
- Before reading CPU/RAM/device/config/mount metadata or the DiskStore overlay, capture preparation calls the optional I/O quiescence and dirty-disk flush seams. The browser machine adapter drains `machine.disk.waitForIdle()`, pending I/O callbacks and pending callback counts, then flushes dirty drives through their providers.
- The CPU run state is sampled after the drain: disk completion callbacks can wake a WAITing CPU, and the snapshot must record the state at the actual quiescent boundary.
- The pause lease spans asynchronous capture preparation and overlay packaging and is released on success and all covered synchronous/asynchronous failure paths.
- DiskService write-back now participates in its idle accounting. Per-drive flushes are single-flight; per-block dirty versions prevent an older asynchronous write from clearing a newer guest write; a failed provider write leaves dirty state available for retry.

**DiskStore overlay boundary**

- `DiskStore.captureOverlay()` copies resident cache blocks synchronously. For blocks not resident in cache it performs asynchronous IndexedDB reads. The periodic IndexedDB flush operates on persistence copies and does not change the authoritative in-memory cache.
- `tests/diskstore.test.js` Test 9 characterizes capture while an IndexedDB flush remains pending and verifies that the overlay contains the bytes copied at its capture boundary.
- `tests/snapshotstore.test.js` and `tests/disk-callback-wait.test.js` cover deferred quiescence/flush, WAIT-to-RUN state sampling, capture-lease cleanup on failures, overlapping provider write-back and dirty-version retention.

**Full CI #1258:** [run 53134079766](https://github.com/amesk/yaPDP/actions/runs/53134079766), exact HEAD `6e174ba1a54237630f65d8051e67811284794547`: Node 20 unit, Node 22 unit and every E2E suite passed.

**Remaining audit:** trace the other capture inputs across the pause lease: asynchronous memory compression, embedded media/resource capture, tape-reader and terminal/device state, and host callbacks that may mutate these values independently of guest execution. Separate guest-time quiescence from host-side persistence/UI activity. Add regression tests before changing implementation; keep serialized formats unchanged.


### 11.31 Embedded snapshot media capture boundary (2027-01-01)

`SnapshotStore.exportBytes()` previously retained mutable `DataLoader` byte-array references while asynchronous overlay/version packaging was pending. Because DataLoader exposes mutable image bytes, a host-side mutation after capture setup could alter the bytes ultimately embedded in the snapshot even though the rest of the snapshot metadata had already been sampled.

**Regression and fix**
- Added a regression to `tests/snapshotstore.test.js`: mutate the source image buffer while export is blocked on asynchronous overlay work; assert the embedded resource contains the bytes present at the capture boundary.
- `src/snapshots.js` now copies each embedded resource immediately during collection using `new Uint8Array(bytes)`, before asynchronous packaging.
- Snapshot serialization shape and resource identifiers are unchanged; only the captured byte ownership is strengthened.
- Full CI #1262: [run 53142827720](https://github.com/amesk/yaPDP/actions/runs/53142827720), exact HEAD `c8adcf0b83a6c8aa083ca1a5fa5b37a9bc132ee3`: Node 20 unit, Node 22 unit, all E2E suites passed.

**Additional capture paths inspected**
- Tape Reader: EmulationControl pauses timers; snapshot records bytes/position/mode and timer remainder.
- Paper Tape: synchronous buffer copy.
- G60 printer: pause-aware pacing timers; synchronous snapshot of printer state.
- VT52: synchronous per-terminal snapshot collection.
- DiskStore: resident overlay blocks copied at capture boundary; IndexedDB reads only for cache-missing blocks.
- No further confirmed race was found in these paths in this audit pass.

**Remaining audit:** inspect host-side image import/delete and source identity/version metadata during an in-progress export; inspect VT100/other terminal snapshots not covered by VT52; then reconcile the Snapshot Service extraction boundary against the characterized capture and restore lifecycle. Preserve serialized formats. PR #252 remains open and unmerged pending explicit approval.


### 11.32 IndexedDB overlay snapshot consistency and terminal presentation dependency (2027-01-01)

**Full CI #1266:** [run 53150285825](https://github.com/amesk/yaPDP/actions/runs/53150285825), exact code HEAD `ed0c09faa9b9d3230accdbe4c942a80131365950`: Node 20 unit, Node 22 unit and every E2E suite passed.

**DiskStore IndexedDB race**
- `captureOverlay()` previously awaited missing blocks one by one, each potentially using a separate IndexedDB read transaction. A concurrent `clear(url)` could commit between reads and leave the captured overlay containing only a subset of the blocks that existed at capture start.
- Added a multi-block regression for a clear racing with capture.
- The implementation now freezes membership, fingerprints and cache-resident bytes synchronously, then reads all cache-missing blocks in one readonly IndexedDB transaction. This gives the IndexedDB portion one consistent transaction view relative to readwrite clears.
- Returned block bytes are copied; serialized snapshot structure is unchanged.

**Terminal boundary**
- VT100 derives from VT52 and is included through the shared registered-terminal snapshot collector.
- `TerminalCore.snapshot()` synchronously captures logical terminal state.
- Hardcopy mode still reads/writes its text and scroll state directly through a DOM `textarea`. This is an architectural presentation dependency, not a race found under the capture pause lease. It must be addressed separately by moving hardcopy state into Terminal Core and leaving textarea as a view/adapter.

**Snapshot Service extraction seam**
- Capture orchestration must preserve the temporary pause lease, I/O drain and dirty-provider flush before sampling, immutable media/overlay capture boundaries, and cleanup on every failure path.
- Restore orchestration must preserve compatibility preflight, optional replace-not-merge MountMap application, first-live-mutation HALT barrier, fail-closed behavior after partial mutation, media/provider/overlay restoration, drive-mechanics reconciliation and CPU run-state release only after success.
- Keep compression/serialization, IndexedDB, media loading and browser persistence as host-side adapters. Keep the existing SnapshotStore facade and serialized format compatible.

**Next task:** specify the host-independent Snapshot Service contract and map all current SnapshotStore callers before extracting implementation. Contract must cover dependencies, capture preparation, immutable payload ownership, restore preflight, mutation barrier, failure/cancellation semantics and run-state release. Validate against existing tests first; no format change or broad refactor in the contract step. PR #252 remains open and unmerged pending explicit approval.


### 11.33 Snapshot Service contract draft and caller quiescence map (2027-01-01)

**Contract:** `docs/SNAPSHOT-SERVICE-CONTRACT.md`, introduced by commit `b52ba43f4604614a7c99766d022e4249faf92f2b`.

The proposed boundary assigns capture/restore ordering, quiescence, immutable payload ownership, mutation barriers and failure semantics to a host-independent service. Runtime, media loading, DiskStore/IndexedDB, codecs, persistence, presentation and UI/policy remain injected host adapters. `SnapshotStore` remains the compatibility facade; serialized snapshot/container formats are unchanged.

**Capture contract characterized from production code**
- `capture()` and `exportBytes()` acquire the temporary pause lease, drain disk provider continuations and CPU-context callbacks, flush dirty DiskService blocks, then sample the run state and synchronously capture machine/presentation state.
- Mutable RAM/media/overlay inputs must be owned before asynchronous compression, overlay packaging and version identity work. Embedded DataLoader media is copied immediately; DiskStore freezes membership/fingerprints/cache bytes and reads cache-missing blocks in one readonly transaction.
- `save()` persists only after capture resolves (the lease is already released); live `exportBytes()` holds the lease through resource packaging and compression. Exporting an already stored snapshot is not a live capture.
- Pause lease release is required on success and all covered synchronous/asynchronous failure paths.

**Restore caller map**
- `restore()` performs version policy then delegates to `restoreApply()`. `restoreApply()` stages embedded/external media and validates image compatibility before the first CPU/RAM/device/MountMap mutation.
- QuickBoot `applyStateLink()` halts before network fetch/preparation and conditionally restores the previous run state after a pre-mutation refusal/failure.
- Startup pending-state handling halts before async record lookup/config preparation; a device-set mismatch reloads before applying.
- `loadFromUrl()` fetches/decodes the state, may apply its config profile or reload for a changed device set, then flows through `applyStateBytes()` to the same restore barrier.
- `acceptSuppliedImage()` now halts before replacing DataLoader bytes and retries the refused restore.
- A direct `restore(snap)` call does not halt at entry: the old guest may continue during asynchronous media preflight. The central HALT barrier is mandatory immediately before the first live-machine mutation. This is a caller contract difference, not an atomic rollback guarantee.
- Snapshot import stores a decoded record; it is not itself a live restore. Stored-snapshot export is not a live capture.

**Restore finalization nuance**
The current implementation restores CPU run state after RAM/devices/media/overlay and drive-mechanics reconciliation, then performs the remaining synchronous panel/tape/terminal/printer/page presentation restoration in the same Promise continuation before yielding back to the event loop. Extraction must preserve this ordering or deliberately change it only with focused scheduler-order tests; do not describe the CPU release as occurring after an asynchronous presentation phase.

**Verification baseline**
- Full CI #1268, run `53161643344`, exact HEAD `df399fe7b9d53e9495bfab14c67026e2eddc24e7`: Node 20, Node 22 and all E2E suites passed.
- Contract and handoff documentation commits after that run require a new full CI check on the final branch HEAD.

**Next:** review the proposed contract against these exact call paths and existing tests, settle any mismatches and define the smallest service/adapter seam before implementation. Keep the hardcopy textarea-to-Terminal-Core work separate. PR #252 remains open pending explicit merge approval.


### 11.34 Late SnapshotStore presentation restore failure (2027-01-01)

**Defect found during contract review**

The earlier fail-closed guard covered failures through overlay/media restoration, but the code assigned the snapshot CPU run state before invoking the remaining synchronous presentation callbacks. A throw from panel, paper tape, tape reader, terminal, printer or page restoration therefore rejected the Promise after CPU had been released from HALT.

**Regression and correction**

- Test 30 in `tests/snapshotstore.test.js` makes the panel restore callback throw after the snapshot requests RUN and asserts that restore rejects with CPU still in HALT.
- `restoreApply()` now records whether the first live mutation has started and uses an outer failure handler to reassert HALT for every later failure, including synchronous presentation exceptions.
- Preflight failures remain distinct: the outer handler does not force HALT before the mutation barrier.
- The restore is still non-atomic; partial machine/media changes are not rolled back. No format or public API change was made.
- Commit `832f23ecafb4f5b31c1ae365bb58fd2784394239` — regression test.
- Commit `0d970221482f2afeca586366a5a558979ff19422` — production fix.

**Full CI #1273:** [run 53178167608](https://github.com/amesk/yaPDP/actions/runs/53178167608), exact implementation HEAD `0d970221482f2afeca586366a5a558979ff19422`: Node 20 unit, Node 22 unit and all E2E suites passed.

**Current contract:** `docs/SNAPSHOT-SERVICE-CONTRACT.md` now explicitly records this late-failure guarantee and the regression evidence. PR #252 remains open and unmerged pending explicit user approval.

**Next:** complete the contract/caller review and define the smallest Snapshot Service extraction seam before moving implementation. Keep the Terminal Core hardcopy DOM dependency separate; preserve snapshot formats and do not add rollback without a demonstrated requirement.


### 11.35 QuickBoot post-restore preview failure boundary (2027-01-01)

`SnapshotStore.loadFromUrl()` can continue with boot-image/preview loading after `applyStateBytes()` has successfully applied the snapshot. The QuickBoot state-link caller previously treated a failure in this later continuation like a restore refusal and could resume the pre-restore CPU run state over the restored machine.

Correction:
- `src/quickboot.js` records `stateApplied` from the `onApplied` callback.
- Previous-run-state recovery now occurs only before snapshot application. A later preview/image failure is still reported but cannot resume the old guest.
- `tests/quickboot-state-quiescence.test.js` covers the post-restore failure path.
- Snapshot Service contract records this distinction; preview remains caller orchestration, not a rollback of the already-applied machine state.

**Full CI #1278:** [run 53184471299](https://github.com/amesk/yaPDP/actions/runs/53184471299), exact implementation HEAD `4e89620c1f3c1008a96fae3ef8e3a1ad33d84e73`: Node 20, Node 22 and all E2E suites passed.

PR #252 remains open/unmerged. Next: finish source-to-contract review and specify the narrow extraction seam before implementation moves.


### 11.36 Snapshot Service: minimal extraction seam (2027-01-01)

The proposed first extraction is deliberately limited to two orchestration operations: live capture under a temporary pause lease, and live restore with preflight/mutation/fail-closed ordering. `SnapshotStore` remains the browser compatibility facade. Capture finalization remains path-specific (`capture()/save()` versus `exportBytes()`); persistence, container/codec handling, embedded-resource collection, download/share policy and UI stay outside the service.

The proposed injected ports cover capture lifecycle, restore preflight, ordered restore mutation, presentation restoration and synchronous fail-closed HALT. The service must not access browser globals or host APIs directly. Caller-specific preflight quiescence is preserved: QuickBoot/startup halt before preflight, direct restore may not. The central mutation barrier remains immediately before live state mutation.

Documentation-only commit: `5e646a35aa01879249100570642afe494eabc4d4` (`docs: define minimal Snapshot Service extraction seam`). The preceding exact HEAD `5211580dbbdd1cdbb6af7f0365314e6bb39a7d24` passed CI #1279 in full (Node 20, Node 22, all E2E suites). CI for the new documentation commit must be checked separately.

Next: map each current helper/caller to orchestration or adapter, test the proposed service boundary (including synchronous port throws, preflight refusal, exact ordering and late presentation failure), then extract only the proven orchestration. No production extraction or PR merge is implied by this audit entry.


### 11.37 Snapshot Service production-helper mapping (2027-01-01)

Reviewed the live `src/snapshots.js` paths and mapped them in `docs/SNAPSHOT-SERVICE-CONTRACT.md` §9. `capture()` and `exportBytes()` share only the capture boundary; their finalizers remain separate. `restoreApply()` is the candidate restore orchestrator; `restore()` compatibility policy, transport/decoding/codecs, operator UI and caller-specific quiescence remain outside. Runtime, media, overlay persistence and presentation operations become injected ports. Mutable capture payload bytes must be owned before asynchronous packaging; restore's fail-closed catch must cover the complete synchronous presentation restore sequence.

Mapping commit: `c597bb8030ca95ba020a2b0b36d9636b1ace41ec`. No production code changed. Next: implement the minimal orchestration module with focused service-level tests, then wire the existing facade; do not broaden into codec/persistence/UI extraction.


### 11.38 Initial Snapshot Service extraction implemented (2027-01-02)

The first narrow orchestration extraction is now implemented in `src/snapshot-service.js` and wired into the existing browser facade.

- `captureLiveState(ports)` owns the temporary pause lease across preparation and path-specific asynchronous capture finalization, with exactly-once release on the tested success and failure paths.
- `restoreLiveState(ports, snapshot)` owns preflight acceptance, the first-mutation HALT barrier, machine-state sequencing, restored run-state assignment, synchronous presentation restoration and fail-closed HALT after post-barrier errors.
- `src/snapshots.js` remains the host adapter and compatibility facade. `capture()` and `exportBytes()` retain distinct finalizers; `restore()` policy, media loading, codecs, persistence, UI and caller-owned quiescence remain outside the service.
- `pdp11.html` loads `src/snapshot-service.js` before `src/snapshots.js`. The service has no direct DOM, storage, IndexedDB, fetch or compression dependency.
- Added `tests/snapshot-service.test.js` and registered it in `tools/run-tests.js`; isolated VM snapshot harnesses load the actual service implementation.
- No snapshot/container format change or rollback mechanism was introduced.

**Full CI #1296:** [run 53202808869](https://github.com/amesk/yaPDP/actions/runs/53202808869), exact HEAD `21e887a4a5f67d318c9930f79da84b1aed7cfc53`: Node 20 unit, Node 22 unit and every E2E suite all passed.

**Next exact task:** audit all production HTML/entry points that load `snapshots.js`, ensuring the service script is loaded first, then verify the facade call sites and existing Promise/refusal behavior. Keep Terminal Core hardcopy DOM separation as a separate task. PR #252 remains open and unmerged pending explicit approval.


### 11.39 Snapshot Service integration and lease validation (2027-01-02)

The initial extraction was audited against the production page entry points and the three facade integrations.

- `pdp11.html` is the production page loading `src/snapshots.js`; it loads `src/snapshot-service.js` first. The other inspected HTML entry points do not load `snapshots.js`.
- `SnapshotStore.capture()` and live `exportBytes()` share the capture lease/preparation boundary but retain distinct asynchronous finalizers and output formats.
- `restoreApply()` delegates only sequencing. The facade retains preflight implementation, media/persistence adapters and presentation callbacks. Refusal remains before live mutation; post-barrier failures reassert HALT.
- A contract gap was found: an invalid value returned by `acquirePause()` had been treated as a no-op release callback, allowing capture to proceed without a guaranteed pause. The service now rejects unless a release function is returned; the test proves neither preparation nor capture runs on this path.
- Commits: `3b65c76` — `fix: reject snapshot capture without pause lease`; `5b77df7` — `test: reject snapshot capture without pause lease`.
- **Full CI #1298:** [run 53214657517](https://github.com/amesk/yaPDP/actions/runs/53214657517), exact HEAD `5b77df7d7600210a8375af1cf5144c6fca3fcb4d`: Node 20, Node 22 and all E2E suites passed.

No format, public facade or caller-owned quiescence change was made. PR #252 remains open and unmerged.


### 11.40 Storage boundary source audit (2027-01-02)

The current storage-related code was traced across the machine service, browser composition and headless assembly. This is an ownership audit, not an authorization to add a new storage service.

| Component | Current responsibility | Host dependency / boundary |
|---|---|---|
| `src/devices/disk-service.js` | Block cache, guest block I/O, dirty tracking, async provider reads/writes, CPU-context callback scheduling, in-flight I/O/flush accounting | Provider interface (`readBlock`, `writeBlock`, optional length) and injected machine host; no direct IndexedDB, fetch, localStorage or DOM |
| `src/dataloader.js` | In-memory decompressed image bytes and source hints; registers known image fingerprints with DiskStore | Browser-side memory/media catalog; hashing seam is optional and best-effort |
| `src/diskstore.js` | Persistent guest-write overlay, dirty-block persistence, fingerprint matching, overlay capture/restore and IndexedDB transactions | IndexedDB and browser persistence; not part of the machine runtime |
| `src/mountmap.js` | Logical drive key → image URL overrides; snapshot replacement semantics | localStorage persistence is injected for explicit calls, with browser auto-load at script startup |
| `src/browser-machine.js` | Lazy provider joining DiskService to DataLoader, DiskStore and network media loading; browser warning/activity hooks | Browser composition/host adapter |
| `tools/headless-machine.js` | Supplies file-backed providers to the same DiskService | Node host adapter; does not need DataLoader or browser IndexedDB |

The source confirms an existing useful boundary: DiskService consumes providers, while browser and Node hosts supply different providers. A generic Storage Manager would duplicate responsibilities already separated among drive binding, byte residency, block I/O/cache, and persistent overlay. Do not merge those state dimensions into one abstraction.

**Open lifecycle question:** `DiskService.unmountDrive()` currently removes the drive record, while asynchronous provider reads/flushes may already hold references to the prior drive/provider. `mountDrive()` replaces the drive record for a URL. The next task is to characterize pending I/O, dirty flush and provider replacement/unmount ordering, including whether completions can be applied against stale control blocks and whether any dirty writes can be lost. Add tests before changing behavior. Do not assume a defect solely from the presence of asynchronous work; trace the exact controller and caller ordering first.


## 11.41 Storage unmount does not retire the live disk cache

The browser Storage UI's non-destructive `removeMounted(url)` path calls
`DataLoader.unmount(url)`, refreshes drive-motor presentation, and refreshes
the mounted-image list. It does not call `DiskService.unmountDrive(url)`,
replace the provider record, or invalidate the corresponding DiskService cache.
This matters because the browser provider created by `dataLoaderProvider(url)`
reads from DataLoader only on a cache miss: a block already resident in
`machine.disk.drives[url].cache` remains readable after DataLoader drops its
byte entry.

A focused characterization was added to `tests/dataloader.test.js`: read a
block through a DataLoader-backed provider, unmount the DataLoader bytes, and
read the same block again. The second read is served from the old DiskService
cache and does not consult the provider. This pins the lower-level behavior;
it does not yet test the complete Storage DOM click path or prescribe whether
unmount should flush, reject, or discard dirty guest writes.

**Next:** trace the exact Storage control event to `removeMounted()` and the
delete path, then characterize dirty and pending I/O at those real lifecycle
boundaries. Decide the intended operator contract before changing production
code. In particular, do not discard a dirty cache merely to make Unmount
appear immediate, and do not conflate taking a medium out with deleting its
persistent copy.


### 11.42 Safe destructive disk-image deletion and failure handling (2027-01-02)

The Storage delete path was traced beyond the earlier DataLoader unmount characterization. Deleting an image previously removed DataLoader bytes and the persistent DiskStore overlay but could leave a live DiskService provider/cache record. A delayed or already-pending dirty flush could therefore recreate persistent overlay data for an image that the user had deleted.

The implementation now introduces a browser-host retirement handshake (`window.__yapdpRetireDiskImage(url)`) and makes the Storage delete operation asynchronous:

- acquire an EmulationControl pause lease;
- quiesce/drain disk I/O before retiring the provider;
- re-check that the image is no longer assigned to any logical drive;
- unmount the DiskService provider record before deleting persistent image/overlay data;
- hold the pause lease across persistent deletion and release it in cleanup;
- block reassignment through the Storage assignment path while deletion is in progress.

The E2E regression creates a dirty cached block before deletion, starts a delayed provider flush, confirms deletion waits at the pause/quiescence boundary, then checks that no provider or overlay survives and DataLoader no longer contains the image. The Storage unit harness was updated to model the asynchronous retirement contract and its pause-release lifetime.

The browser-host retirement handshake (`window.__yapdpRetireDiskImage(url)`) and asynchronous delete operation are now covered through the UI and storage failure paths:

- acquire an EmulationControl pause lease, quiesce/drain disk I/O, and retire the DiskService provider before deleting persistent state;
- re-check drive assignment before and after asynchronous storage work, and block Storage assignment while retirement is in progress;
- keep the pause lease through persistent deletion; release it in `finally`;
- the confirmation handler disables the confirm control while pending, awaits deletion, closes only on success, leaves the dialog open with a warning on failure, and re-enables the control in cleanup;
- `dbDelete()` rejects on transaction creation, error and abort rather than resolving on failure;
- `DiskStore.clear()` rejects on transaction setup/error/abort and only clears its in-memory dirty/index/origin state after the IndexedDB transaction completes; `dbGetAllKeys()` also propagates request errors;
- the delete path no longer suppresses failures from either persistent deletion operation.

The image and overlay live in separate IndexedDB databases, so there is no cross-database atomic transaction. The delete path now orders the operations and compensates the known partial-failure direction: it deletes the base image first, then clears the DiskStore overlay. If overlay clearing fails after the base-image transaction committed, it restores the image bytes from a private in-memory copy with the strict image-store put helper before surfacing the original error. If that compensation also fails, the UI receives both errors and keeps the delete dialog open; manual recovery may then be required. If the base-image deletion itself fails, the overlay is left untouched. `dbDelete()` returns whether a persistent record was actually deleted so the compensation is only attempted when needed. This is safer and retryable for the characterized overlay-failure case, but it is still **not an atomic cross-database transaction**. When `openDB()` resolves with no database handle, the image helper retains its memory-only/no-persistent-store behavior; that is distinct from an IndexedDB transaction error, which rejects.

A separate import-path defect was then found after `DiskStore.clear()` became rejecting: the import chain previously started the clear without awaiting it. Import now waits for old overlay retirement before writing the new bytes to IndexedDB, mounting/replacing DataLoader bytes, and publishing the image in the catalogue. A clear failure is reported through `reportImageLoadError` and prevents the new image from being persisted, mounted or published. The test injects the failure only after successful import setup and verifies those effects do not occur.

Focused coverage includes:
- `tests/diskstore.test.js`: failed overlay clear rejects while retaining the dirty/index state and readable saved block;
- `tests/storage-library.test.js`: failed delete keeps the confirmation dialog open, reports the warning, restores the base-image bytes after overlay-clear failure, and allows a subsequent retry to complete deletion; import cleanup failure prevents publication/mount;
- `tests/e2e-unmount-reboot.js`: dirty cached block plus deferred provider flush cannot recreate the deleted overlay after retirement.

Relevant commits include `9fc6569` (report media deletion failures), `3e088cf` (propagate overlay deletion errors), `c3a8f4c` and `2ae8e41` (failure tests), `a961a3b` (Storage test DOM stub fix), `63b3384` (await overlay retirement during import), and `16f76bb` (import failure regression).

**Full CI #1326:** [run 53253626487](https://github.com/amesk/yaPDP/actions/runs/53253626487), exact implementation/test HEAD `16f76bb94f8fad03435e9186177534079cef17cf`: Node 20 unit, Node 22 unit and all four E2E shards passed.

**Remaining limitation:** destructive image deletion spans separate IndexedDB operations and is not atomic. The characterized base-image-success / overlay-failure case now compensates by restoring the base bytes, and the test verifies that retry can complete deletion. If that compensating write itself fails, the operation reports both failures but cannot guarantee recovery automatically. Keep non-destructive unmount/eject distinct from destructive delete. PR #252 remains open and unmerged pending explicit user approval.

**Next exact task:** continue the Storage lifecycle audit from this accepted baseline. In particular, characterize the post-retirement reassignment check and the residual partial-delete recovery semantics before considering any additional abstraction or behavior change.


### 11.43 Compensate partial image deletion (2027-01-02)

The first characterization in §11.42 proved that concurrent deletion of the image bytes and DiskStore overlay could leave the library entry visible while its base bytes had already been removed. The delete sequence is now ordered: retain a private copy of the imported image bytes, delete the base-image record, then clear the overlay. If overlay clearing rejects after the base-image delete committed, restore the base bytes through `dbPutStrict()` before reporting failure. The base-delete helper now reports whether a persistent record was actually removed, avoiding an unnecessary compensation when no image DB exists or the base delete failed.

The Storage unit regression now injects an overlay-clear failure, verifies the image bytes are restored and the dialog remains retryable, then retries with a successful overlay clear and verifies that both the base image and library entry are removed. This is a compensating workflow, not a cross-database atomic transaction: if the compensation write itself fails, both errors are reported and automatic recovery is not guaranteed.

Implementation: `a1b375b` (`fix: compensate partial disk image deletion`). Regression: `d600400` (`test: verify partial delete recovery and retry`). Full CI for the exact code/test HEAD is pending; do not treat this stage as accepted until Node 20, Node 22 and all four E2E shards pass.


### 11.44 Provider re-registration during destructive deletion (2027-01-02)

The existing §11.42 race test changed `MountMap` during the asynchronous persistent-delete window and verified that the post-storage cleanup removed the new binding and invalidated the controller control block. That was incomplete: snapshot restore's real path is `applyStateMountMap()` → `window.__yapdpMountProvider(url)` in `src/snapshots.js`; the browser-machine seam `ensureProvider(url)` calls `machine.mountDrive(url, dataLoaderProvider(url))` in `src/browser-machine.js`. Replacing the binding and invalidating the controller cache does not itself retire this newly registered DiskService provider record.

The Storage unit characterization now models the actual provider-registration seam while `DiskStore.clear(url)` is pending. It confirms the current delete cleanup removes the raced MountMap binding and calls `forgetDriveMounts(drive)`, but the provider re-registration remains active afterward. This is a confirmed lifecycle gap in the current production ordering, not a proposed desired behavior.

The concurrency is possible at the API level: destructive deletion holds an EmulationControl pause lease, but that lease is a pause reference count, not an exclusive machine-mutation lock. Snapshot restore independently acquires a pause lease and mutates MountMap / calls the provider-registration seam during its async restore sequence. The delete helper's initial binding check happens after disk-I/O quiescence, but does not serialize the entire later persistence window against a concurrent restore.

Characterization: `tests/storage-library.test.js`, Test 11b, commit `7184131` (adds an explicit provider-registration seam to the test page) following `8ad2f6b` (race scenario). CI for the exact current code/test HEAD is pending; this test is deliberately descriptive and does not claim the provider leak is fixed.

**Next exact task:** design an exclusive media-lifecycle coordination boundary shared by snapshot restore and destructive deletion, or another demonstrably safe protocol. A second unmount at delete completion may close the observed during-persistence window but is not sufficient if a restore that started earlier can register the provider after deletion's final cleanup. Characterize both interleavings before implementing; do not mistake EmulationControl pause leases for an exclusive lock.


### 11.45 Shared media lifecycle serialization (2027-01-02)

The §11.44 provider re-registration race showed that an EmulationControl pause lease is not an exclusive host-side mutation lock. A shared FIFO mutex has now been introduced as a separate primitive: `src/media-lifecycle-lock.js` publishes `window.__yapdpMediaLifecycleLock` and is loaded before the browser machine and page adapters. It is intentionally independent of guest RUN/WAIT/HALT and the pause lease used to quiesce guest I/O.

The current integration serializes these operations through the same lock:

- Snapshot restore acquires it before restore preflight begins and holds it through embedded/local media staging, MountMap replacement, provider registration, overlay/device restore and presentation completion. This prevents a restore that started before deletion from registering its provider after deletion's retirement boundary.
- The operator-supplied-image retry holds it across DataLoader replacement and the replayed restore, avoiding a gap between the supplied bytes becoming live and restore acquiring the lock.
- Destructive image deletion sets its per-URL deleting guard, then holds the shared lock across DiskService retirement, persistent base/overlay deletion or compensation, DataLoader/catalog cleanup and release of the browser pause lease.
- Storage drive assignment/detach uses the same lock across `ensureMounted()` and MountMap/provider-cache changes. It rechecks the deleting guard after asynchronous mount preparation so an assignment already in flight cannot bind the image after deletion starts.

The lock is FIFO and transfers ownership directly to the next waiter; release is idempotent. It is a host-side exclusion primitive, not a replacement for `EmulationControl.acquirePause()`: deletion still needs the latter to stop guest I/O and drain DiskService continuations before provider retirement. Snapshot restore retains its existing fail-closed HALT barrier.

Dedicated unit coverage is in `tests/media-lifecycle-lock.test.js` (FIFO order, no entry while held, idempotent release, and release after success/failure). `tests/state-mountmap.test.js` now holds the lock externally and verifies that `restoreApply()` does not replace MountMap or register providers until it acquires the lock. `tests/storage-library.test.js` models a restore queued during a deferred delete and asserts the serial order: delete fully retires/removes the image first, then the later restore mutation enters and registers its provider. The storage harness loads the same lock module as the browser page.

**Current code/test commits:** `8a20184` (lock primitive), `b4a8735` (unit tests), `f4e134a` (page load order), `c491dbc` (serialize restore), `96b8940` (serialize deletion and assignment), `49cb5c5` (test registration), `63a2e6d` (Storage harness), `1a0faa0` (supplied-image restore), `6985203` (restore lock test), `411b739` (delete/restore serialization regression), `5eb2959` (test harness provider seam correction), `f9c2778` and `eaad229` (serialize image import/re-import), `62386cf` (serialize disk export), `395f7e0` (import lock regression), `ec59c96` and `4b1d282` (snapshot test harness lock setup), `05443c3` (empty-image harness lock setup), `98ba3ed` (supplied-image async test), `e0e4e4f` (capture delete compensation bytes after lock acquisition), `d9d0ea3` (import/delete ordering regression), `130af0c` (recheck residency inside import lock), `86cd2a3` (queued restore/import residency regression), and `1bb56d8` (assert no early retirement).

The follow-up source audit found two additional disk-provider paths and brought them under the same lock:

- Image import/re-import now holds the lock across stale-overlay cleanup, IndexedDB byte replacement, optional provider registration/DataLoader mount and catalogue publication. If deletion already owns the lock, the import waits; if deletion has marked the URL as deleting before the import enters, the import refuses rather than replacing the bytes mid-delete.
- Disk export now holds the lock across `ensureMounted()` and `exportDiskImage()`, because exporting an unmounted library image can register its provider and must not race provider retirement.
- Startup catalog hydration is not separately locked: it completes the sequential image/provider registration chain before `__yapdpImagesReady` resolves and before the library list is refreshed; Snapshot restore preflight waits for that readiness promise, and the destructive Delete control is not available from the library until the list is built. This ordering is the startup boundary, not a general claim that startup mutations use the mutex.

**Remaining audit boundary:** non-destructive Eject/Unmount and Reset image/Reset all still mutate DataLoader or DiskStore state outside the shared lock. They do not use the Snapshot restore provider-registration path, but their interaction with an in-flight delete (especially Reset's flush-then-clear sequence) should be characterized next. Do not claim every media mutation is globally serialized until those paths are audited. Do not extend the lock to unrelated media or tape operations without a concrete race.


### 11.46 Compensation and queued-import ordering under the shared lock (2027-01-02)

The first full unit run after introducing the shared lock exposed test-harness omissions in four VM suites. The snapshot fingerprint and legacy-version harnesses now supply the same lock contract as the browser; the supplied-image retry harness now models the asynchronous locked replay; and the empty-image Storage harness loads the production lock module. These changes preserve the production behavior and assertions rather than weakening them.

A second ordering review found that `deleteImage()` initially copied `catalog[url]` before waiting for the shared lock. An import already holding the lock could replace the base bytes before deletion entered, leaving compensation with an obsolete backup. The private backup is now captured only after delete acquires the lock and sees the latest catalogue bytes. Test 11a holds a re-import inside deferred overlay cleanup, queues deletion behind it, then injects a failure in deletion's overlay clear; the compensation assertion verifies that the latest re-imported bytes (not the older pre-import bytes) are restored.

The same review found that the import path computed `shouldMount` before acquiring the lock. A Snapshot restore ahead of a queued import could mount that URL while the import waited, leaving the import with a stale `shouldMount === false` and causing it to persist new bytes without replacing the live DataLoader copy. Residency is now checked inside the lock. Storage test 13 models a restore mounting/registering the URL while it owns the lock, then verifies the queued import registers/replaces the provider and updates the DataLoader bytes after it enters.

**Full CI #1364:** [run 53274367410](https://github.com/amesk/yaPDP/actions/runs/53274367410), exact code/test HEAD `1bb56d8d62ddba301bbdc7b5bf805d156dfcfd5a`: Node 20 unit tests, Node 22 unit tests, and all four E2E shards passed. The snapshot/delete/import/export/assignment serialization stage is accepted at this HEAD.

**Remaining audit boundary:** non-destructive Eject/Unmount, Reset image/Reset all, and empty-image creation still mutate DataLoader or DiskStore state outside the shared lock. Their interaction with an in-flight delete should be characterized next (particularly Reset's flush-then-clear and empty-image creation's unawaited stale-overlay clear). Do not claim every Storage media mutation is globally serialized until those paths are audited. PR #252 remains open and unmerged pending explicit user approval.

### 11.47 Remaining Storage lifecycle paths: Eject/Unmount, Reset and empty-image creation (2027-01-02)

A source-to-caller audit was performed after accepting the shared lifecycle lock in §11.46. No production changes are made in this characterization step.

**Eject and Unmount are distinct UI paths but neither retires the DiskService provider record.** Eject calls `removeMounted(url)`, which only calls `DataLoader.unmount(url)` and refreshes drive-motor/list presentation. Unmount first removes and persists the MountMap binding, then calls the same `removeMounted(url)` and `forgetDriveMounts(drive)`; the latter resets drive mechanics/controller presentation state, not `machine.disk.unmountDrive(url)`. The provider record and any resident DiskService block cache therefore remain unless a separate machine lifecycle operation retires them. This is consistent with the earlier §11.41 observation that DataLoader residency and DiskService provider/cache are separate state dimensions, but it means Eject/Unmount currently mutate DataLoader and binding state outside the shared lock. The intended persistence contract must remain: Unmount/Eject keep the stored image and must not discard dirty guest writes.

**Reset image and Reset all have a larger critical section than their names suggest.** Both UI handlers call `window.__yapdpFlushAndResetDisks()` and only after it resolves call `DiskStore.clear(url)` or `DiskStore.clearAll()`. The machine helper flushes dirty blocks for every drive and then drops all live disk caches; on flush rejection it also drops those caches. Neither handler holds the media lifecycle lock across the flush/reset/overlay-clear sequence. They can therefore interleave with destructive deletion while a flush or overlay clear is pending. The broad all-drive flush/reset is existing behavior and should not be narrowed without separate compatibility evidence.

**Reset All's persistent failure behavior needs its own test.** `DiskStore.clearAll()` clears pending dirty sets and the in-memory saved index before opening the database, and its IndexedDB transaction currently resolves on `tx.onerror` rather than rejecting. This differs from the corrected per-image `clear(url)` contract in §11.42 and can make the UI report success while persisted overlay data remains. Characterize and then align failure handling without weakening the per-image guarantees.

**Empty-image creation has an ordering defect.** `createEmptyImage()` writes the new base bytes and publishes `catalog`/`userImages` before calling `DiskStore.clear(made.url)`; the call is neither awaited nor protected by the shared lifecycle lock, and synchronous exceptions alone are caught. Since blank images of the same model/name can reuse a URL/fingerprint, an old overlay may survive and be applied to the newly created blank image. The safe order to test is: acquire the lifecycle lock, await stale-overlay clear, persist base bytes, then publish the catalog/ownership entry; on clear failure, do not persist or publish the new image.

**Next exact task:** add focused tests before production edits:
1. Hold the lifecycle lock during Reset image / Reset all and prove the operation does not begin flush/clear until it owns the lock; queue deletion on both sides to verify FIFO order and no late flush can recreate a deleted overlay.
2. Inject an IndexedDB failure in `DiskStore.clearAll()`; assert rejection and preservation of in-memory dirty/index state as well as persisted records.
3. Inject a stale-overlay clear failure during empty-image creation; assert no new base bytes/catalog entry are published. Add a queued delete/create ordering test if the harness can model the lock deterministically.
4. Characterize Eject and Unmount while deletion is queued and while provider I/O/cache is resident. Preserve dirty writes and distinguish DataLoader unmount from DiskService provider retirement.

Do not change behavior until these regressions establish the exact caller-level contract. Do not treat all Storage lifecycle operations as serialized yet. PR #252 remains open and unmerged.

### 11.48 Reset, empty-image creation and Eject/Unmount lifecycle serialization (2027-01-02)

The §11.47 test-first findings have now been addressed in production code and focused tests.

- `DiskStore.clearAll()` now waits for IndexedDB transaction completion before clearing pending dirty sets, saved block index and origins. Transaction setup, error and abort reject; failure leaves the in-memory state available for retry. A dedicated failure-injection test verifies a real persisted block remains readable after failure.
- Reset image and Reset all now acquire the shared media lifecycle lock around the existing all-drive flush/cache-reset followed by per-image or all-overlay clear. The existing all-drive behavior is intentionally unchanged. The UI disables the initiating control while the operation is pending and reports a warning on failure.
- Empty-image creation now acquires the same lock, awaits stale-overlay cleanup, persists base bytes, and only then publishes the catalog/ownership entry. A failed cleanup does not write or publish the new image. A deferred-clear test proves publication waits; a failure-injection test proves the operation fails closed.
- Eject and Unmount now use the same lock. Unmount re-reads current MountMap bindings only after lock acquisition, then removes the binding, saves it, unmounts DataLoader bytes and invalidates drive presentation. Eject rechecks that the image is still unassigned after acquiring the lock. Both controls remain disabled while queued/running and surface failures.
- A storage-library test holds the lock and proves Unmount does not mutate DataLoader until it obtains ownership.

**Important boundary retained:** Eject/Unmount still do not call `DiskService.unmountDrive()`. They remove DataLoader residency and, for Unmount, the binding; the DiskService provider/cache lifetime remains separate. This is deliberate for now: blindly retiring a provider could discard dirty guest writes. The next step is a provider-level characterization with resident dirty blocks and pending I/O, then decide whether a safe flush-and-retire handshake is required. Do not equate DataLoader unmount with provider retirement.

**CI feedback and correction:** CI #1373 failed both Node unit jobs (all four E2E shards passed). The failures were test-fixture defects: the clearAll test had not initialized a compressed disk cache before asserting a persisted block, and empty-image creation combined overlay-cleanup and strict-put errors into a message that broke the existing quota-failure contract. The fixture now initializes a real block; error reporting distinguishes cleanup from base-image persistence. Additional tests cover failed cleanup and Unmount lock ordering. CI #1373 is not accepted as a green baseline.

**Next exact task:** characterize provider/cache behavior across Eject and Unmount when DiskService has resident dirty blocks and a pending read/write; assert whether the existing flush path drains writes before DataLoader unmount and whether a late completion can still mutate guest memory. Do not add provider retirement until this is proven safe. PR #252 remains open and unmerged.

**Follow-up consistency correction:** the Storage UI comment beside `removeMounted()` was stale: it claimed Unmount preserved the drive binding, while the actual handler removes the binding and invalidates the controller assignment. The comment now matches the tested behavior. No runtime semantics changed in this follow-up.

### 11.49 Dirty DiskService cache across Eject/Unmount and provider re-registration (2027-01-02)

The §11.48 provider-lifecycle characterization now covers the dirty-cache boundary. No production behavior was changed in this step.

- Storage Eject/Unmount removes DataLoader byte residency but intentionally leaves the DiskService provider record and its control-block cache alive. A dirty guest-write block can therefore remain resident in that provider after DataLoader unmount.
- When a later assignment needs the bytes again, the browser mount path can call the provider-registration seam, which calls `machine.mountDrive(url, dataLoaderProvider(url))`. DiskService's `mountDrive()` replaces the drive record. Replacement can discard the prior record's unflushed dirty cache and its cache state. This is a potential dirty-write loss boundary, not evidence that every Eject/Unmount loses data: it depends on a subsequent provider re-registration occurring before the dirty state is safely flushed.
- Test 9 in `tests/dataloader.test.js` characterizes the provider/cache sequence with a headless analogue: dirty a mounted DiskService provider, unmount DataLoader, then model provider registration via `DiskService.mountDrive()` and verify the replacement record no longer contains the old dirty cache. It does not drive the real browser Storage UI or the full `registerMountProvider()` caller.
- Test 10 uses a delayed custom provider flush to characterize that a flush already in flight can complete after DataLoader unmount and clear its dirty generation on success. It does not establish that all UI unmount/re-registration paths await or initiate that flush.
- Full CI #1383: [run 53279933889](https://github.com/amesk/yaPDP/actions/runs/53279933889), exact code/test HEAD `edc89336eddee3d5c7e96c29c5511bd16e038de5`: Node 20 unit tests, Node 22 unit tests, and all four E2E shards passed.

**Next exact task:** trace the real browser call chain from Eject/Unmount through DataLoader remount, `registerMountProvider()`, `machine.mountDrive()`, and DiskService provider replacement. Add a caller-level regression that exercises the actual registration seam with dirty resident blocks and queued/in-flight flushes. Then decide, based on proven ownership and ordering, whether re-registration should reuse an existing provider, await a flush before replacement, or use another explicit safe lifecycle operation. Do not implement provider retirement or silently drop dirty cache as a shortcut. Keep Eject/Unmount's existing non-destructive image semantics. PR #252 remains open and unmerged.


### 11.50 Real browser provider-registration call chain (2027-01-02)

The caller-level source trace is now complete. It narrows the defect and distinguishes ordinary remount from deliberate content replacement; no runtime behavior was changed in this audit step.

- `ensureMounted(url)` is used when Storage assignment/export needs an image that is currently absent from DataLoader. If the bytes are already in the in-memory catalog, it calls `registerMountProvider(url)` and then `mountStoredImage(url, catalog[url])`; the IndexedDB fallback does the same after loading the catalog.
- `registerMountProvider(url)` calls `window.__yapdpMountProvider(url)` and intentionally swallows synchronous errors. The production callback is `ensureProvider(url)` in `src/browser-machine.js`.
- `ensureProvider(url)` currently always calls `machine.mountDrive(url, dataLoaderProvider(url))`. `DiskService.mountDrive()` unconditionally replaces the complete drive record (`provider`, `cache`, `dirty`, dirty versions and flush state). This is the actual production path behind the headless Test 9 analogue.
- `dataLoaderProvider(url)` is deliberately lazy: its `baseBytes()` reads `DataLoader.get(url)` on each access. Therefore, ordinary Eject/Unmount followed by assignment does not need a newly-created provider merely because DataLoader bytes were reloaded. Reusing the existing provider preserves its DiskService cache and provider-owned control-block state.
- Import/re-import is different: it intentionally changes the bytes behind the same URL and clears the old persistent DiskStore overlay. It cannot be treated as ordinary registration or fixed by blindly making all registrations idempotent. Before replacement, the old provider's dirty cache and any in-flight flush must be brought to a defined completion point; otherwise a late old flush can repopulate the overlay after it was cleared, or replacement can discard dirty cache state.
- The current import ordering is `DiskStore.clear(url)` → persist new base bytes → `registerMountProvider(url)` → `mountStoredImage(url, payload)`. The shared media lifecycle lock serializes host-side Storage/Snapshot operations, but does not itself pause guest I/O or serialize the periodic DiskService flush path. Thus the lock alone is not proof that provider replacement is safe.

**Decision for the next implementation stage:** split provider registration into two explicit intents. Ordinary ensure/remount must reuse an existing provider record. Intentional same-URL content replacement must use a separate, awaited replacement handshake that prevents guest I/O, drains pending disk I/O and flushes, then retires/replaces the old provider in an order that cannot write the old overlay after cleanup. Add caller-level tests through the real browser registration seam for both paths, including a delayed old flush. Do not silently change `DiskService.mountDrive()` globally: other callers may rely on its replacement semantics. Do not use the destructive-delete retirement hook as a shortcut; its documented discard semantics are not an import contract.

PR #252 remains open and unmerged pending explicit user approval.


### 11.51 Provider registration split: reuse versus content replacement (2027-01-02)

Implemented the distinction established in §11.50.

- `ensureProvider(url)` now returns without calling `machine.mountDrive()` when `machine.disk.hasDrive(url)` is already true. This is the ordinary registration path used after DataLoader remount; it preserves the exact DiskService record, including dirty cache and provider state.
- Intentional same-URL import uses a separate `__yapdpPrepareDiskImageReplacement(url)` handshake. When a provider record exists, it acquires an emulation pause lease, awaits `iopage.quiesceDiskIO()`, flushes that URL through the old provider, and waits for DiskService idle. It returns the still-held release function to Storage. Errors release the lease and abort import.
- Storage holds that lease while clearing the old DiskStore overlay, persisting the new base bytes, and installing a fresh provider via `__yapdpReplaceMountProvider(url)`. It releases the lease on both success and failure. If no old provider exists, no pause lease is needed; a mounted image is registered through the explicit replacement hook after the new bytes are persisted.
- `tests/dataloader.test.js` extracts and executes the actual production `ensureProvider`, prepare-replacement and replace-provider functions. Coverage asserts ordinary registration preserves the exact dirty record and that a delayed old-provider flush blocks replacement while the guest remains paused.

**Validation status:** code and focused tests are committed; full Node 20/22 and E2E CI is the required next gate. Do not treat this stage as accepted until CI passes. The storage-library caller tests still characterize the Storage import ordering; the new DiskService/browser seam test covers the production provider functions and delayed flush.



### 11.52 Storage caller-level replacement ordering coverage (2027-01-02)

`tests/storage-library.test.js` now exercises the real `dragdrop.js` import flow with a deliberately delayed `__yapdpPrepareDiskImageReplacement()` promise. It asserts that the new bytes are neither persisted nor made visible while old-provider preparation is unresolved, then verifies that the replacement provider is installed before the pause-release callback runs. This complements §11.51's tests that execute the actual browser-machine provider functions against a real `DiskService` instance.


### 11.53 Deterministic synchronization in provider-flush regression (2027-01-02)

The first full-CI run for the same-URL provider-replacement stage exposed a test-harness timing assumption, not a demonstrated production failure. Test 12 in `tests/dataloader.test.js` waited for two guessed microtask turns before asserting that the old provider's `writeBlock()` had started. The real path crosses the async pause/quiesce boundary and DiskService's separately scheduled provider write, so the number of turns is not a stable contract across the host and VM realms.

The test now waits on an explicit `writeStarted` promise signalled by the test provider's `writeBlock()` itself. It still holds that write open and verifies that replacement preparation remains pending, dirty state is only cleared after the write succeeds, the guest pause remains held through provider replacement, and the lease is released only afterwards. No production timing or assertions about data preservation were weakened.

**Validation status:** corrected focused test is committed in `2cafbb0`; a fresh full CI run on the updated branch head is required. The failed run remains evidence that the earlier test version was not accepted; do not mark the stage green until Node 20, Node 22 and every E2E shard pass.


### 11.54 Full-CI acceptance of provider reuse/replacement stage (2027-01-02)

The deterministic provider-flush regression from §11.53 and its production/caller-level coverage are now accepted by the complete CI pipeline.

- Exact PR HEAD: `b4aef461efa1d4936517e19a218242c161c0ea1d`.
- **CI #1398 passed:** https://github.com/amesk/yaPDP/actions/runs/53284668425. Node 20 unit tests, Node 22 unit tests and E2E shards 1/4 through 4/4 all completed successfully.
- The accepted behavior remains the explicit split: ordinary provider ensure/remount reuses the existing DiskService record; same-URL content replacement waits for pause-protected disk quiescence and old-provider flush before clearing the overlay, persisting new base bytes and installing the replacement provider. The pause lease is released after replacement.
- The CI #1395 test failure is retained as historical evidence only; it was caused by guessed microtask scheduling in the test. The corrected test waits for the provider's explicit write-start signal and passed in #1398. No production code change was made to mask the failure.
- **Next investigation:** characterize failures at each step of the same-URL replacement transaction (preparation/flush, overlay clear, base-byte persistence, provider installation). Determine the recoverable old/new media state and whether compensation is needed. Add tests first; do not assume the shared lifecycle lock makes cross-store replacement atomic.
