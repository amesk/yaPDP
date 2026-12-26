# Worker and presentation architecture

**Status:** accepted architectural direction; implementation details remain subject to the source audit.  
**Scope:** browser Worker migration, future 3D presentation, panel abstraction, and the shared browser/headless machine interfaces.

## 1. Purpose

The Worker work is not merely a way to move a busy loop off the browser's main thread. It is an opportunity to make the boundary between the emulated PDP-11 and the ways people and tools interact with it explicit.

The target must support all of the following without duplicating the machine implementation:

- the current 2D browser interface;
- a future 3D machine-room / front-panel presentation;
- automated scenarios driven by `steps-engine`;
- the existing JavaScript integration surface, with compatibility adapters where necessary;
- the Node headless environment and its tests and tools.

The architecture should evolve incrementally. Do not introduce every proposed service up front, and do not create abstractions that merely wrap existing objects without establishing a useful boundary.

## 2. Existing foundations

This design builds on boundaries that already exist:

- `src/core/` contains the machine, bus, device and I/O foundations.
- `src/devices/` contains peripheral cards. Device logic is intended to be DOM-free.
- `src/browser-machine.js` assembles the browser machine and currently also contains browser-specific integration.
- `tools/headless-machine.js` assembles the same core and devices for Node.
- The CPU in `src/pdp11.js` still uses the established global `iopage` contract.
- `src/step-engine.js` is already a shared, UI-independent scenario engine.
- `src/snapshots.js` currently combines substantial machine-state orchestration, browser UI and persistence responsibilities.
- `src/emulation-control.js` coordinates host-level pause/resume. This is deliberately distinct from the guest-visible CPU RUN/WAIT/HALT state.
- The audio subsystem already has its own design in [AUDIO-ENGINE.md](AUDIO-ENGINE.md).

The migration should preserve and strengthen these seams, not replace them wholesale.

## 3. Target component model

The following is a responsibility map, not a requirement to create one class or file per box.

```text
                         PRESENTATION (Main thread)
              +-------------------------------------------+
              | 2D UI / DOM          3D UI / Three.js     |
              | terminal views       machine / panel view |
              +----------------------+--------------------+
                                     |
                         presentation adapters
                                     |
              +----------------------+--------------------+
              | Panel API       Console / Terminal API   |
              | shared interaction and observation       |
              +----------------------+--------------------+
                                     |
                      application-facing machine API
                                     |
              +----------------------+--------------------+
              | Machine Control   Media Manager           |
              | Snapshot Service  compatibility facade    |
              +----------------------+--------------------+
                                     |
                        runtime transport boundary
                     Worker bridge / direct headless host
                                     |
              +----------------------+--------------------+
              |              MACHINE RUNTIME              |
              | CPU · MMU · RAM · Bus · Devices · Timers  |
              | DiskService · machine-owned state         |
              +-------------------------------------------+

              Independent host-side services:
              Audio Engine · Storage · media acquisition
              
              Automation (steps-engine), tests and external
              JS clients use the same application-facing
              contracts, not UI internals or CPU globals.
```

The diagram separates responsibilities; it does not prescribe that every service must run in a separate thread. In particular, audio playback and visual rendering remain host-side. Storage placement is an implementation decision: browser storage APIs may be available in a Worker, but current provider and persistence dependencies must be audited before moving them.

## 4. Component responsibilities

### 4.1 Machine Runtime

Owns emulated hardware state and execution:

- CPU execution, registers, traps and MMU interaction;
- RAM and bus;
- device registers, interrupts and device timing;
- machine timers and disk block I/O;
- machine-level reset, power and execution state.

The runtime must not depend on DOM, Three.js, Web Audio, page navigation or presentation widgets.

The same runtime should be usable through different hosts:
- a browser Dedicated Worker host;
- the existing Node headless host.

A Worker is a deployment/transport boundary, not a second implementation of the PDP-11.

### 4.2 Panel API

The front panel is a machine-facing interaction model, not a DOM component.

Separate three concerns:

1. **Panel model:** operator controls and machine indications — switches, rotary selectors, register/address display, lamp state, lamp test and panel mode.
2. **Panel commands and observations:** stable operations and state/events exposed to clients.
3. **Panel presentation adapters:** current DOM implementation, future 3D controls and any compact/text representation.

The existing DOM-dependent panel code is one presentation adapter. Its DOM structure and event handlers must not become the permanent panel contract.

The Panel API is shared by:
- the 2D panel;
- the future 3D panel;
- `steps-engine` scenarios that reproduce operator actions;
- tests and supported JS automation.

The API should express operator actions (for example, setting a switch, selecting a rotary position, examining or depositing, stepping, starting or halting), rather than exposing arbitrary writes to CPU globals. Exact method names and sync/async semantics are to be determined by the source audit.

Panel indications should be published as compact state updates. They must not require copying RAM or the full CPU/device state on every refresh.

### 4.3 Console and Terminal

Keep the logical console path separate from its visual representation.

- The DL11 and other terminal-facing devices remain machine devices in the runtime.
- Console input/output is exposed through a stable byte-oriented or otherwise explicitly specified interface.
- Terminal emulators and views (VT52, VT100, 15IE, Model 33 ASR presentation) remain host-side presentation components.
- A terminal view must not reach into CPU or device internals to deliver input or obtain output.

This distinction allows a device to retain its real timing and protocol behaviour while its presentation changes, is hidden, or is replaced.

### 4.4 Audio Engine

Audio remains a host-side service. It consumes semantic machine/peripheral activity events and maps them to sound sources.

Responsibilities include:
- source lifecycle and mixing;
- per-source gain and stereo pan;
- activity-specific sound behaviour (spindle, seek, printer, fan, etc.);
- browser audio-context lifecycle and user-gesture policy.

The runtime reports events; it does not create or play audio. The existing Audio Engine design remains authoritative. Worker migration should adapt its event input rather than redesigning audio as part of the CPU move.

### 4.5 Machine Control

Coordinates application-level machine lifecycle and operator commands:

- power on/off;
- reset;
- run, pause and resume;
- halt and single-step;
- boot orchestration and machine readiness.

It must preserve the distinction between:
- guest-visible CPU state (RUN, WAIT, HALT, etc.);
- host-level pause, which freezes virtual execution without changing guest-visible state.

The existing `EmulationControl` behaviour is a relevant foundation, but it is not automatically identical to the complete Machine Control service.

### 4.6 Media Manager

Owns the logical relationship between media and machine devices:

- available media identity and metadata;
- image-to-drive assignment;
- mount and unmount requests;
- changed-block / write-back state;
- import, export and media replacement workflows.

The file picker, upload UI and media catalogue presentation remain in the host UI. The machine runtime receives mounted providers or transferred media data through a defined boundary. Device cards should continue to consume block I/O through the existing DiskService/provider seam.

Do not move IndexedDB or all media acquisition into the Worker until the current DataLoader, DiskStore and provider call paths have been traced. A temporary host-side storage provider is acceptable if its ordering, failure and completion semantics are explicit.

### 4.7 Snapshot Service

Separate three responsibilities that are currently intertwined:

1. **Machine snapshot operation:** obtain a consistent CPU, RAM and device state.
2. **Snapshot format and codec:** validate, encode, decode and migrate the portable state representation.
3. **Persistence and sharing:** IndexedDB, files, downloads, URLs and share packaging.

A snapshot must represent one coherent machine instant. In a Worker architecture, capture/restore should be explicit runtime operations with a barrier:
- finish or suspend execution at a defined instruction boundary;
- capture or apply CPU, RAM and device state as one operation;
- transfer large buffers efficiently (Transferable ArrayBuffers where ownership can move);
- resume according to the pre-operation execution state and documented restore semantics.

Do not use high-frequency UI telemetry as a snapshot mechanism. Do not copy RAM for ordinary panel or status updates.

### 4.8 Storage

Storage is a host capability, not a PDP-11 device and not synonymous with Media Manager.

It provides persistence primitives to snapshot and media services. Browser IndexedDB, in-memory test storage and Node file storage are different providers behind explicit contracts. The location of a provider (Main thread or Worker) should be decided from actual API and lifecycle constraints, not assumed in advance.

### 4.9 Presentation adapters

2D DOM and future 3D/Three.js are alternative presentations of the same application-facing contracts.

The 3D interface should not implement a second panel controller or talk directly to the Worker protocol. It should use the same Panel API and application services as the 2D interface. This also keeps terminal, printer and other equipment presentation replaceable without changing device emulation.

### 4.10 Automation and JavaScript API

`steps-engine`, Quick Boot, snapshot-guided steps, tests and supported external JS clients must use the same stable application-facing operations as interactive UI.

In particular:
- scenarios describe operator actions and observable conditions;
- they do not mutate CPU globals or depend on DOM selectors;
- headless execution uses the same semantic operations through a direct host adapter;
- existing public JS APIs should be preserved where practical through a compatibility facade, while synchronous access to runtime-owned state may need an asynchronous replacement.

The Worker protocol itself is an implementation detail. It must not become the public API consumed independently by every UI module.

## 5. Thread and host boundaries

### Main thread

Expected responsibilities:
- DOM and navigation;
- 2D and 3D rendering and input;
- terminal, teletype and printer presentation;
- Web Audio;
- media selection, uploads and user-facing dialogs;
- host storage providers where required;
- application services and compatibility facade.

### Dedicated Worker

Expected responsibilities:
- CPU and machine execution;
- RAM, bus and device state;
- device timers and machine scheduling;
- disk block operations where provider boundaries permit;
- machine-side snapshot barriers and capture/restore.

The Worker must not assume that it will receive unlimited timer execution while a page is backgrounded. Moving execution off the Main thread reduces contention with rendering and UI work; it does not guarantee immunity from browser background throttling.

### Node headless host

The headless host should continue to instantiate the same core runtime directly, without requiring a browser Worker or DOM. It is a first-class host for tests, CLI tools and automation, not a second machine implementation.

## 6. Runtime bridge principles

The bridge should be a narrow transport for the application-facing API, not a mirror of every internal method.

The protocol should provide:
- explicit message types and versioning;
- request identifiers for request/response operations;
- deterministic error responses;
- event messages for asynchronous output and activity;
- clear ownership and transfer rules for large buffers;
- ordering guarantees for state-changing operations;
- lifecycle handling for initialization, shutdown and worker failure.

Generation/epoch identifiers should be introduced where they solve a demonstrated stale-response or reinitialization problem; they should not be added as protocol ceremony without a concrete invariant.

The bridge should expose semantic operations (panel action, console input, mount media, capture snapshot), not direct mutable access to CPU, RAM or device objects.

## 7. Migration sequence

The order below minimizes simultaneous change and keeps existing browser and headless paths useful throughout.

1. **Source and dependency audit**
   - Trace `pdp11.js`, `browser-machine.js`, `pdp11-panel.js`, `snapshots.js`, terminal modules, audio integration, media providers and `EmulationControl`.
   - Identify globals, synchronous assumptions, DOM/window access, timers and callbacks.
   - Map current JS API and all `steps-engine` call sites.
   - Record which device modules are already host-independent; do not assume the whole stack is Worker-ready.

2. **Define contracts before moving code**
   - Specify Panel API and its state model.
   - Specify console/terminal byte and event contracts.
   - Specify Machine Control semantics, including host pause versus CPU state.
   - Specify media provider and snapshot transaction boundaries.
   - Keep the first contracts as small as real consumers allow.

3. **Extract and test one boundary at a time**
   - Separate panel state/commands from DOM presentation.
   - Route `steps-engine` through the same panel/console operations.
   - Preserve a compatibility adapter for existing callers.
   - Add focused unit tests for every new module/contract in the same change, plus relevant integration/E2E coverage.

4. **Introduce the Worker host and bridge**
   - Reuse the existing machine core and device modules.
   - Keep the Node host direct.
   - Move execution in controlled increments, initially behind a development/diagnostic switch if useful.
   - Do not maintain two divergent machine implementations.

5. **Move snapshot and media operations**
   - Add explicit barriers and ownership rules.
   - Verify mount/unmount, write-back, export and restore ordering.
   - Exercise failure and interruption paths.

6. **Switch the browser application to the Worker-backed host**
   - Run the full existing guest boot and UI test matrix.
   - Remove transitional direct CPU/device access only after all consumers have migrated.
   - Retain compatibility where it is part of the supported public API.

7. **Add the 3D presentation**
   - Implement it as another adapter over the established contracts.
   - Reuse panel and terminal APIs; do not couple Three.js to Worker messages or CPU internals.

## 8. Acceptance criteria

The architecture is ready to advance when:

- browser Worker and Node headless hosts run the same machine core;
- machine/device modules remain free of DOM and presentation dependencies;
- 2D and 3D panel presentations use the same Panel API;
- `steps-engine` can perform operator-facing panel and console actions without DOM selectors or CPU-global mutation;
- terminal presentation can change independently of DL11/device behaviour;
- audio consumes machine activity events without being coupled to runtime implementation;
- media mount/write-back/export paths preserve ordering and image identity;
- snapshots capture and restore a coherent machine state;
- existing boot, state, panel, terminal, media and headless test coverage remains green;
- each newly introduced module or distinct contract has focused unit tests in the same change.

## 9. Explicit non-goals

This design does not require:
- a new 3D engine or a redesign of the visual style;
- a generic event bus;
- a separate abstraction class for every device;
- moving Web Audio or rendering into the Worker;
- moving all browser storage into the Worker;
- exposing the Worker message protocol as a public API;
- preserving synchronous access to mutable CPU/RAM internals across a thread boundary;
- guaranteeing background-tab execution independent of browser scheduling policy.

## 10. Decision summary

The accepted direction is to make the machine runtime independent from its presentations and hosts, with explicit application-facing contracts for Panel, Console/Terminal, Machine Control, Media Manager and Snapshot Service. Audio Engine and Storage remain independent host services. The current 2D interface, future 3D interface, `steps-engine`, JS API and headless tools are clients of those contracts.

Implementation proceeds incrementally from a source audit. The purpose of each abstraction is to establish a real ownership or dependency boundary, not to maximize the number of modules.
