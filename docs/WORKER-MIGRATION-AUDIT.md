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
