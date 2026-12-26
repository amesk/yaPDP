# CPU Runtime Boundary — Source Trace

**Status:** design audit; no runtime changes.
**Baseline:** `architecture/worker-and-presentation`, based on `master` at `9e7c3bd6a05b6acde12776925d2d39a9cea1eded`.
**Scope:** trace the existing CPU execution path and identify the minimum boundary needed to host the existing PDP-11 implementation in either the browser main thread, a Dedicated Worker, or the Node headless host.

## 1. Finding

The instruction decoder and architectural CPU state are not inherently tied to the DOM. The current CPU module is nevertheless not a self-contained runtime: its execution loop owns host scheduling, reaches the machine through a global adapter, publishes browser diagnostics through `window`, and refreshes the DOM panel directly.

The migration should preserve the existing instruction implementation. The first extraction should be limited to execution lifecycle and its dependencies; it should not rewrite instruction decoding, MMU logic, traps, or device behaviour.

## 2. Current execution lifecycle

The relevant path in `src/pdp11.js` is:

1. `startWhenReady()` polls for the global `iopage` adapter before starting the processor.
2. `schedulePdp11Processor(delay)` arms one host `setTimeout`, unless host-level `EmulationControl` reports a pause.
3. `pdp11Processor()` processes due device deadlines, then dispatches according to guest `CPU.runState`.
4. In RUN, it executes instructions in a bounded batch. It drains asynchronous machine callbacks and device deadlines, polls interrupts, services pending traps, fetches and executes the next instruction.
5. The batch ends after approximately 12 ms, with a secondary instruction-count check every 2,000 instructions.
6. It computes the next wake-up delay (normally at most 4 ms, shortened by the next device deadline), schedules itself, then calls `updateLights()`.

This combines three distinct clocks/controls:
- guest execution state (`RUN`, `WAIT`, `HALT`, `RESET`, `STEP`);
- host pause/resume (`EmulationControl`);
- host scheduling and device deadlines.

These must remain distinct in the new design.

## 3. Direct dependencies in the CPU module

### 3.1 Machine adapter (`iopage`)

The instruction loop and memory access helpers depend on the global adapter:
- `access(pa, data, byteFlag)` for memory-mapped I/O;
- `poll()` for interrupt arbitration;
- `reset()` for the PDP-11 RESET instruction;
- `processPendingCallbacks()` for asynchronous device/media completions;
- `processPendingTimers()` and `nextTimerDelay()` for device deadlines;
- `snapshotDevices()` / `restoreDevices()` for snapshot integration;
- `register()` for legacy device registration.

The CPU does not need to know about the browser implementation of these operations. It does need a stable machine-facing contract with the same synchronous ordering guarantees for memory-mapped access, interrupt polling and due device events.

Important: `processPendingCallbacks()` currently invokes queued functions synchronously from the CPU execution context. Replacing it with arbitrary asynchronous message handling would change instruction/device ordering. Async I/O completion must enter the runtime through a controlled queue and be applied at a defined execution boundary.

### 3.2 Host scheduler and clock

The CPU module directly uses:
- `setTimeout` / `clearTimeout` to schedule and cancel execution;
- `Date.now()` to bound the RUN batch;
- a fixed 4 ms idle wake-up, shortened by `iopage.nextTimerDelay()`;
- an additional 60 ms timeout for the guest RESET instruction's reset interval;
- a 10 ms retry timer in `startWhenReady()`.

The 12 ms batch is a cooperative-yield policy, not PDP-11 hardware timing. The 4 ms idle wake-up is a host polling policy, not guest time. The 60 ms RESET interval is guest-visible emulation behaviour and must retain its semantics when the scheduler changes. There is also a clock-domain mismatch today: the CPU batch budget uses wall-clock `Date.now()`, while the deadline queue is built around `performance.now()` (with a `Date.now()` fallback). These values are used for separate relative calculations today; a new scheduler must use one injected monotonic clock for runtime deadlines and slice budgeting, and must never compare absolute timestamps from different clock domains.

The runtime should receive an injected monotonic clock and scheduler/host driver. It should not call browser globals directly. A Worker host can use Worker timers; a Node host can use Node timers; tests can use deterministic/fake scheduling. The design must not assume Worker timers are exempt from browser background throttling.

### 3.3 Browser diagnostics and notices

The CPU module contains optional browser-only hooks:
- `window.__yapdpCpuHaltHook` from `notifyCpuHalt()`;
- `window.__trapTrace` in trap diagnostics;
- `window.__tracePC` in the instruction loop;
- developer `console.log` output for HALT and instruction tracing.

These are not machine requirements. The structured halt reason is already stored on `CPU.haltReason`; the host should observe a runtime event or state transition instead of relying on a global window callback. Debug tracing should be an injected optional diagnostic sink or remain disabled, not a reason to couple CPU execution to a browser global.

### 3.4 Panel state and presentation

The same file defines the global `panel` object, `initPanel()`, `updateLights()`, and panel operations such as `examineDeposit()`.

The current panel state mixes:
- operator controls: power switch, HALT, STEP, lamp test, rotary selectors, auto-increment;
- cached DOM bookkeeping: element arrays and previous lamp masks;
- machine-derived display registers: address, data paths, status and physical address.

`updateLights()` derives lamp masks from CPU and panel state, then mutates DOM classes through `setLamp()`. The CPU calls it after every processor batch, including WAIT/HALT states.

Target split:
- a panel model/controller owns operator settings and semantic actions;
- a pure projection derives observable panel telemetry from runtime state;
- the presentation adapter renders that telemetry (DOM today, Three.js later);
- the runtime publishes changes/snapshots without querying or mutating DOM.

Do not move DOM elements, CSS classes, or element arrays into the Worker. Do not make the 3D presentation implement a second panel controller.

## 4. State ownership observations

The `CPU` object contains both architectural state and console display registers. Architectural state includes registers, PSW/flags, MMU state, RAM, interrupt/trap bookkeeping and guest run state. Display registers such as `displayAddress`, `displayPhysical`, `displayDataPaths`, `displayMicroAdrs`, `displayBusReg`, `displayRegister`, `statusLights` and `switchRegister` exist to support the operator console.

This does not mean all display registers can simply be deleted or moved into a host object: guest software can write the display register through memory-mapped I/O, and Examine/Deposit uses CPU memory/MMU helpers. The first step is to classify each field by hardware/architectural meaning versus operator presentation, and preserve guest-visible behaviour.

The non-enumerable runtime fields (`stepActive`, interrupt frame bookkeeping, etc.) also matter: snapshot serialization intentionally captures a selected set of CPU fields. Any extraction must preserve the state format and the existing snapshot compatibility tests.

## 5. Existing seams worth preserving

- `src/core/Machine` already owns Bus and device composition.
- `Bus` receives a host object for CPU-facing trap/PSW/PIR access rather than importing CPU globals.
- `src/core/deadline-queue.js` provides a clock-injected queue seam, although the current audit indicates the browser machine still has a queue that no devices schedule into yet.
- `tools/headless-machine.js` provides a direct Node composition root; it should continue to run the same CPU/runtime implementation without spinning up a browser Worker.
- `EmulationControl` distinguishes host pause from guest CPU state, but its current browser-global/sessionStorage implementation is not itself a Worker runtime contract.

These are extension points, not proof that the full runtime is already host-neutral.

## 6. Proposed minimum boundary

Do not immediately introduce a large CPU class hierarchy. First define the responsibilities and interfaces:

### Machine runtime driver
Owns the execution lifecycle:
- start/stop/cancel scheduled work;
- run one bounded execution slice;
- process queued external completions at defined safe points;
- process device deadlines and interrupt polling in the existing order;
- calculate the next wake-up from device deadlines and execution state;
- expose guest run state separately from host pause state.

### Runtime host capabilities
Injected capabilities used by the runtime:
- monotonic `now()`;
- schedule/cancel execution wake-ups;
- machine I/O adapter (Bus access/poll/reset);
- controlled completion queue;
- optional diagnostics sink.

Avoid passing `window`, `document`, Web Audio, DOM nodes, or browser storage into this contract.

### Panel controller and projection
Separate operator actions from presentation. Start with the existing behaviour and semantics; do not redesign the physical panel. The projection should be testable without a DOM and should return the lamp/display state needed by any renderer.

### Host adapters
- Browser main-thread host (compatibility / fallback during migration);
- browser Dedicated Worker host (new transport boundary);
- Node headless host (direct runtime, no Worker required).

All hosts must drive the same CPU and machine implementation.

## 7. Ordering and correctness constraints

The following ordering is observable and must be retained unless a separate behaviour change is deliberately designed and tested:

1. Device deadlines are drained before state dispatch.
2. During RUN, pending async completions and due device deadlines are processed before interrupt/trap checks and instruction execution.
3. Interrupt polling honours the existing one-instruction delay after SPL.
4. Pending post-instruction traps are serviced before the next instruction fetch.
5. The guest RESET instruction resets the bus and enters the RESET state for its defined interval.
6. WAIT can be awakened by device deadlines/interrupts; it is not equivalent to HALT.
7. STEP executes one instruction and halts by design.
8. Host pause must prevent further slices without changing guest RUN/WAIT/HALT semantics.
9. Snapshot capture/restore must occur at a coherent execution boundary, not while a slice is mutating CPU or device state.

These are strong candidates for runtime-driver unit tests before any Worker transport is added.

## 8. Next design tasks

1. Build a field-level inventory of CPU architectural state versus operator-panel state, including all reads/writes and snapshot treatment.
2. Trace panel command handlers and their direct CPU mutations; specify the semantic Panel API.
3. Specify the runtime driver contract and deterministic scheduling tests, preserving the current execution ordering.
4. Audit device timer/callback producers, especially async disk I/O, before changing the queue or moving it across threads.
5. Only after the direct runtime can be driven without DOM/browser globals, define the Worker RPC protocol.

## 9. Explicit non-goals

- No instruction decoder rewrite.
- No second CPU implementation for Worker.
- No Worker protocol design before the runtime contract is known.
- No DOM or Three.js implementation in the runtime.
- No global replacement of device timers in this step.
- No change to guest-visible CPU/device timing without dedicated regression tests.


## 10. Panel command and snapshot findings

The operator controls are implemented in `src/pdp11-panel.js`, not solely in the CPU module. The current DOM event handlers directly mutate runtime state:

| Operator action | Current effect | Target semantic operation |
|---|---|---|
| LOAD ADRS | Copies `CPU.switchRegister` to `CPU.displayAddress` | `loadAddressFromSwitches()` |
| EXAM / DEP | Calls `examineDeposit()`, temporarily changes trap handling and may change MMU mode while reading/writing memory | `examine()` / `deposit()` |
| CONT | Changes guest `CPU.runState` to RUN or STEP depending on ENABLE/HALT | `continue()` with the physical HALT interlock semantics |
| ENABLE/HALT | Changes panel toggle; when powered and set to HALT, changes guest run state and flushes the teletype console | `setHaltSwitch()` plus the appropriate host-side console action |
| START | Resets devices, loads PC from the panel address, optionally enters RUN | `start()` |
| POWER LOCK | Coordinates power state, guest halt, configuration and optional auto-boot | Machine Control operation, not a raw panel setter |
| Rotary selectors / lamp test | Changes panel settings used by the lamp projection and EXAM/DEP | Panel model setters |

This table is a semantic outline, not yet a final API. In particular, START, POWER, reboot and host pause cross subsystem boundaries and should not be hidden inside a generic `setPanelState()` call.

### Snapshot ownership

`src/state-format.js` already separates the physical panel controls from the CPU object:
- the panel block explicitly whitelists `powerSwitch`, `rotary0`, `rotary1`, `lampTest`, `halt` and `step`;
- lamp masks and DOM element arrays are derived/runtime-only and are not saved as panel state;
- `CPU.switchRegister` remains in the CPU block;
- `captureCPU()` currently serializes every enumerable primitive and supported typed array on CPU (except RAM, which is stored separately).

That last point is important: CPU display registers are currently included in the CPU snapshot because they are enumerable fields on the CPU object. Moving or renaming them changes the serialized state payload unless the codec explicitly preserves compatibility. The runtime extraction must therefore use an explicit state mapping or a compatibility layer; it must not casually move fields and assume the state format will remain unchanged.

Restore ordering is also deliberate: `restoreCPU()` can skip `runState`; memory and device state are restored before the saved execution state is allowed to resume. A future snapshot barrier must preserve this ordering and apply the panel block separately.

### Headless is not yet a DOM-free CPU host

`tools/headless-machine.js` currently:
- installs minimal `window` and `document` stubs;
- loads `src/pdp11-panel.js` before `src/pdp11.js`;
- loads the original CPU script in a VM sandbox;
- supplies the same global `iopage`-style services and callback queue used by the browser path.

This is valuable regression infrastructure, but it is not evidence that the CPU can currently run without browser-shaped globals. The first direct-host milestone should remove the need for panel DOM stubs from the CPU/runtime path, while retaining a compatibility path for existing headless tests until they are migrated. Avoid changing the headless harness and the CPU boundary in one untestable jump.

## 11. Refined extraction order

1. **Characterise current behaviour:** add focused tests around scheduler ordering, WAIT wake-up, STEP, guest RESET, host pause and snapshot safe points before changing the loop.
2. **Panel semantics:** extract a DOM-independent panel model/controller and pure lamp projection. Preserve the existing switch semantics and snapshot fields.
3. **Runtime driver:** make the CPU slice callable under an injected scheduler/clock and machine adapter. Keep the existing instruction body intact.
4. **Headless direct host:** run the same runtime without loading the DOM panel module or installing `window`/`document` stubs for CPU execution.
5. **Browser compatibility host:** adapt the current page to the same runtime contract before adding Worker transport.
6. **Worker host:** transport the stable application-facing operations and telemetry; do not expose CPU globals as the public API.
