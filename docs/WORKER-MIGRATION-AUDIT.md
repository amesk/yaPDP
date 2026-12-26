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

The CPU currently dispatches this queue only inside the RUN instruction loop. Device deadline draining happens before state dispatch and therefore continues while WAIT/HALT/RESET, but pending disk callbacks do not. A deterministic characterization test now covers the delayed RK11 cache-miss case: the guest enters WAIT before the provider promise resolves; the disk continuation and controller callback remain queued, controller READY stays clear, and no interrupt wakes the CPU. Dispatching the queued callbacks in FIFO order completes the transfer, updates guest memory and controller state, requests the interrupt, and wakes the CPU. The test is `tests/disk-callback-wait.test.js`.

This confirms a real scheduler liveness defect for that scenario, not merely a theoretical extraction concern. It is still a characterization test, not a fix. Any change to callback dispatch must preserve the existing RUN ordering and must not run guest-memory mutations from an arbitrary host/Worker message callback.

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

The guest RESET 60 ms timeout is not registered with `EmulationControl` and is not retained for cancellation. Therefore it can expire while the host is paused. The timeout callback also mutates `CPU.runState` directly from a host timer callback, outside the CPU scheduler's normal safe point. This is both a pause-accounting gap and an execution-context boundary that should be resolved before scheduler extraction.

The likely operator-facing policy is to preserve the remaining RESET interval across host pause, but this is not yet implemented or fully characterized. Simply moving the timeout into the existing deadline queue is insufficient: because the queue's clock continues advancing during host pause, the deadline would be overdue on resume and RESET would complete immediately. The eventual runtime needs either a pause-aware emulated-time clock or explicit pause/resume handling that freezes and restores the remaining RESET duration. Whichever mechanism is chosen, the state transition should be dispatched by the runtime at a controlled safe point rather than by an untracked host callback.

Other timers (for example startup readiness retries and some peripheral timers) also need classification as machine-time, host-time or presentation-time before they are moved. Do not indiscriminately pause every host timer: some timers are merely UI scheduling, while others represent emulated device timing.

### 11.5.1 What the current pause test does — and does not — establish

`tests/emulation-control.test.js` verifies the coordinator's idempotent pause/resume transitions, persistence within a tab, late participant registration, and selected UI/input pause guard rails. It does not execute the CPU scheduler or the guest RESET instruction.

The CPU participant registered near the end of `src/pdp11.js` cancels the pending processor wake-up on pause and schedules an immediate processor pass on resume. It does not retain or cancel the independent 60 ms RESET timeout. The RESET timeout callback checks only whether `CPU.runState` is still `STATE_RESET` before changing it to RUN. Therefore the following sequence is possible in the current implementation:

1. Guest executes RESET and enters `STATE_RESET`.
2. Operator pauses emulation before the 60 ms timeout expires.
3. The CPU scheduler stops, but the RESET timeout continues on the host clock.
4. The timeout changes the guest run state to RUN while host pause is still active.
5. The CPU remains stopped only because `pdp11Processor()` and `schedulePdp11Processor()` both guard against host pause; resume then starts execution with RESET already completed.

This is a verified source-level consequence, but it is not yet covered by a deterministic CPU-level test. The existing EmulationControl unit test must not be cited as evidence that RESET timing is pause-safe. Before implementing a fix, add a focused test around the real CPU execution path or extract a small independently tested RESET-delay controller as part of the scheduler seam. The test should assert both the remaining RESET duration and that the guest state transition is applied only at a controlled runtime safe point.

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
