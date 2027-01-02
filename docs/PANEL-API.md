# Panel API — Design Contract

**Status:** the operator state model, telemetry projection and incremental semantic controller are implemented. The controller owns rotary/toggle transitions, LOAD ADRS, EXAM/DEP interlocks, CONT, START, switch-register rocker operations and operator-state reset. Machine-side LOAD ADRS address transfer, switch-register storage and START's device reset, PC load and optional RUN remain in the machine adapter; EXAM/DEP memory access lives in `src/core/front-panel-memory.js`. LOAD ADRS harness correction is accepted by full CI run #1062 (Node 20, Node 22 and E2E). The switch-register extraction and production-path characterization are covered by full CI #1064 (`52512615878`) on Node 20, Node 22 and all E2E suites.
**Scope:** separate the PDP-11/70 operator console semantics from its current DOM renderer so the same panel can be presented by DOM, Three.js, text/headless clients, automation and tests.

## 1. Design goals

- Preserve the semantics of the existing PDP-11/70 physical controls.
- Make the panel model and command semantics independent of DOM, CSS, canvas, audio and browser globals.
- Use one controller for all presentations. DOM and Three.js are renderers/input adapters, not separate panel implementations.
- Keep the CPU and device implementation as the single source of machine behaviour.
- Preserve the existing saved-state panel fields and the public JS automation surface through compatibility adapters.
- Make panel state and derived telemetry inspectable in Node unit tests.

## 2. Two kinds of panel state

The current global `panel` object combines persistent operator settings, transient interaction state and cached presentation data. The new contract must distinguish them.

### 2.1 Operator settings (persistent)

These are the six fields already whitelisted by `StateFormat.PANEL_FIELDS`:

| Field | Range | Meaning |
|---|---:|---|
| `powerSwitch` | -1..1 | POWER LOCK: OFF / POWER / LOCK |
| `rotary0` | 0..7 | Upper rotary selector |
| `rotary1` | 0..3 | Lower rotary selector |
| `lampTest` | 0..1 | Lamp-test toggle |
| `halt` | 0..1 | ENABLE/HALT interlock |
| `step` | 0..1 | S INST / S BUS selector |

These names and ranges are part of the compatibility boundary. Do not silently rename them in serialized states.

### 2.2 Transient operator state

- `switchRegister` — data/address rocker bank; it is currently stored on CPU and included in CPU snapshots. The compatibility codec must preserve its existing location/meaning even if its owner changes internally.
- `autoIncr` — EXAM/DEP auto-increment latch; transient and deliberately not serialized.
- momentary switch press/release feedback — presentation interaction, not machine state.

### 2.3 Derived machine telemetry

The following are observations, not independently editable state:
- address and data-path display values;
- status and physical-address indicators;
- MMU/CPU lamp masks;
- RUN/WAIT/HALT/STEP indications;
- bus/register/micro-address display fields;
- address-error and other derived lamp conditions.

The current implementation calculates lamp masks in `updateLights()`. The new projection must reproduce its existing rules, but return plain data rather than mutating DOM classes.

DOM element references, CSS class bookkeeping, prior lamp masks used only for repaint optimisation, scroll/focus/navigation state and audio playback state do not belong in the panel model.

## 3. Proposed public shape

The application-facing API is deliberately semantic. It does not expose `CPU`, `iopage`, DOM nodes, Worker messages or internal device objects.

Conceptual interface (names are proposed, not yet committed as runtime exports):

```js
const panel = machine.panel;

panel.getState();              // persistent + transient operator settings
panel.getTelemetry();          // derived read-only machine/panel display
panel.subscribe(listener);     // observe coherent panel updates
panel.setRotary(index, detent);
panel.setToggle(name, value);
panel.setSwitchRegister(value);
panel.toggleDataBit(bit);
panel.loadAddressFromSwitches();
panel.examine();
panel.deposit(value);
panel.continue();
panel.start();
panel.setPower(position);      // -1 OFF, 0 POWER, 1 LOCK
panel.resetControls();         // explicit operator-panel reset
```

The concrete names may be adjusted after mapping the current JS API and tests. The important boundary is that callers ask for operator actions, not CPU mutations.

### 3.1 Read methods

- `getState()` returns a defensive plain-object copy, including transient operator state. It must not expose mutable internal state or CPU objects.
- `getTelemetry()` returns a defensive snapshot of derived display values. The production controller requires an injected projection provider; a missing provider is an explicit error, not an empty/partial snapshot. The result must be safe to serialize and transfer to a Worker client.
- `subscribe(listener)` is deliberately deferred. There is not yet a consumer that needs independent push notifications: the current DOM renderer is driven by the existing CPU-pass repaint, and the 3D renderer does not exist yet. Do not add a subscription mechanism until a real consumer and its lifecycle requirements are defined.

The current coherent publication/repaint point is `CpuRuntimeDriver.runPass()`, after guest execution and scheduling decisions; it invokes `updateLights()` once per pass. Pause/resume also repaint explicitly. This preserves the existing bounded cadence and avoids per-instruction notifications or a second timer. Operator actions continue to become visible on the next existing pass, matching current behaviour. When a real subscriber is introduced, publish at this same boundary plus explicit pause/resume and restore points where required.

Telemetry shape should be versionable and stable enough for both DOM and 3D renderers. It should include the values the physical panel actually displays, not a dump of the entire CPU object.

### 3.2 Settings methods

- `setRotary(0, detent)`: integer detent 0..7.
- `setRotary(1, detent)`: integer detent 0..3.
- `setToggle("lampTest" | "halt" | "step", value)`: boolean/0/1 input normalised to 0/1.
- `setSwitchRegister(value)`: unsigned 16-bit value.
- `toggleDataBit(bit)`: bit index 0..15.

The switch-register methods are implemented by `PanelController`: `setSwitchRegister(value)` validates an unsigned 16-bit value and delegates storage to the machine adapter; `toggleDataBit(bit)` validates the 0..15 bit index, reads the current value through the adapter and writes the toggled value. The existing physical interaction is a click on one of the 16 rocker switches, so a bit-toggle operation reflects an actual operator gesture. The DOM adapter no longer writes `CPU.switchRegister` directly. The machine adapter remains the owner of the CPU field; `StateFormat.captureCPU()` serializes CPU fields generically, so the existing snapshot location and format remain unchanged. Core initialization still clears the CPU field as part of machine initialization.

Invalid values must be rejected explicitly (prefer `RangeError`/ `TypeError`) rather than silently clamped. The DOM adapter can map physical gestures (click/shift-click) to these semantic setters.

### 3.3 Commands

Commands are not simple property setters because several coordinate machine state, devices or host services.

- `loadAddressFromSwitches()`: copies the switch register into the console display address and clears transient auto-increment.
- `examine()`: performs the current virtual/physical address selection, auto-increment, MMU mode and trap-suppression behaviour, then publishes the resulting data-path display.
- `deposit(value)`: performs the corresponding write path and preserves PSW-write special handling and address-error behaviour.
- `continue()`: honours the physical ENABLE/HALT interlock and S INST/S BUS selection; does not resume a host-paused machine by accident.
- `start()`: applies the POWER/guest-HALT interlocks and delegates the display address plus the physical HALT decision to the machine adapter. The machine adapter resets the I/O page, loads the low 16 bits of the display address into PC, and enters RUN only when the physical HALT interlock allows it.
- `setPower(position)`: delegates to Machine Control for power transitions, config synchronization and configured auto-boot behaviour. The panel model records the exact OFF/POWER/LOCK detent, but does not itself manipulate configuration, storage or audio.
- `resetControls()`: resets the six persistent operator settings and transient `autoIncr` latch to their powered-on defaults, and clears the CPU-owned switch register through the machine adapter. It returns `false` when that adapter operation is unavailable; an adapter failure is propagated before panel state is mutated. It does not change CPU run state, flush disks, resume host pause, synchronize configuration/audio, or select/start a bootstrap. The DOM adapter repaints the controls and requests the powered-on transition from the application power service; `doReboot()` retains reboot/bootstrap orchestration. (Implemented with controller unit tests and DOM/reboot characterization.)

Commands should return a small result describing success/failure and relevant displayed data where appropriate. They should not leak internal CPU error codes as the public API without a deliberate compatibility mapping.

## 4. Panel telemetry projection

Replace the side-effecting role of `updateLights()` with a pure projection:

```js
const telemetry = projectPanelTelemetry(machineView, operatorState);
```

The projection:
- reads the minimum CPU/MMU/machine values needed for the real PDP-11/70 lamps and displays;
- applies rotary-selector and lamp-test rules;
- computes lamp masks and display values;
- returns plain immutable-by-convention data;
- performs no DOM access, audio playback, scheduling or machine mutation.

The projection should be deterministic: equal inputs produce equal telemetry. It should have dedicated unit tests for normal RUN/WAIT/HALT, lamp test, rotary modes, MMU/address display and address-error cases.

Do not force a full telemetry broadcast for every instruction. Preserve a bounded publication cadence (the existing CPU batch boundary is a natural first point) and publish immediate updates for operator actions that visibly change the panel.

## 5. Presentation adapters

### DOM adapter (existing UI)

- Binds click/keyboard/gesture input to Panel API methods.
- Renders telemetry into the existing DOM and CSS.
- Owns element lookup, focus, navigation, switch animation and momentary press/release animation.
- Requests audio feedback through the Audio Engine; it does not play audio from the panel model.
- Contains no direct CPU mutation after migration.

### Three.js adapter (future UI)

- Uses the same Panel API and telemetry shape.
- Maps pointer/touch interaction to the same semantic methods.
- Owns meshes, transforms, raycasting and visual animation only.
- Does not duplicate EXAM/DEP, RUN/HALT interlock, power or rotary semantics.

### Headless/text adapter

- Can inspect state/telemetry and invoke semantic commands without a DOM.
- Useful for unit tests, scripts, museum accessibility/alternate presentation and future terminal-only tools.

No renderer communicates with the Worker protocol directly. Renderers call the application-facing Panel API; the host implementation routes operations to the local runtime or Worker as appropriate.

## 6. Cross-boundary operations

Some controls are not purely panel-local:

| Operation | Panel responsibility | Other owner |
|---|---|---|
| POWER LOCK | Record requested detent; expose operator intent | Machine Control applies power/config/auto-boot |
| START / CONT | Apply physical interlock and command semantics | Machine Runtime performs reset/run-state changes |
| Reboot | Reset physical controls as part of the workflow | Machine Control coordinates disk flush, reset and boot |
| HALT | Update physical switch; request guest halt when powered | Runtime/Console integration flushes or gates output as currently required |
| Audio click/hum | Describe interaction or state transition | Audio Engine |
| Save/restore | Expose operator state | Snapshot Service + StateFormat codec |

These operations should be coordinated by explicit application services. Avoid a monolithic panel controller that silently owns storage, config, disk flushing, terminal queues and audio.

## 7. Compatibility requirements

- Keep `StateFormat.PANEL_FIELDS` and the existing serialized values compatible.
- Keep `CPU.switchRegister` snapshot compatibility, including legacy state restore.
- Keep `panel.autoIncr` transient; do not start persisting it.
- Preserve current public JS automation entry points until a compatibility layer is available and tests prove equivalent behaviour.
- Preserve `steps-engine` as a host-side automation consumer. It sends console input and waits for output/prompts; it is not a panel renderer and should not be made dependent on the Panel API. Scenarios that need operator actions may call the application-facing machine/panel facade, never CPU globals.
- Existing E2E selectors and DOM structure can remain unchanged during the first extraction.

## 8. Suggested module responsibilities

Initial module boundaries should stay small:

- `src/panel/panel-state.js`: validated operator settings and transient switch state; no DOM.
- `src/panel/panel-telemetry.js`: pure projection of machine view + panel settings.
- `src/panel/panel-controller.js`: semantic rotary/toggle actions and LOAD ADRS, EXAM/DEP, CONT and START command gating; it delegates memory and machine operations to the runtime.
- `src/pdp11-panel.js`: compatibility DOM adapter during migration; gradually removes direct CPU access.

Do not introduce a class for every control, a generic event bus, or a new state-management framework. Each new standalone module gets focused unit tests in the same commit.

## 9. Migration sequence

1. Add characterization tests for current panel semantics and snapshot fields.
2. Extract the pure telemetry projection and compare it against existing `updateLights()` behaviour. (Implemented.)
3. Extract panel operator state with tests; keep the existing global `panel` as a compatibility facade. (Implemented.)
4. Introduce the controller for one low-risk action at a time. Rotary-selector detents, operator-toggle transitions, LOAD ADRS, EXAM/DEP, CONT and START are implemented behind the controller. LOAD ADRS is accepted by full CI run #1064 (Node 20, Node 22 and E2E).
5. Complete switch-register ownership: characterize all writers/readers, route operator changes through validated controller methods, and preserve `CPU.switchRegister` snapshot/public-API compatibility.
6. Define POWER LOCK and `resetControls()` ownership precisely. POWER LOCK's physical detent belongs to panel state; Machine Control owns power/configuration/auto-boot. `resetControls()` now resets operator-owned settings and the CPU-owned switch register through the machine adapter, while the DOM adapter repaints controls and requests power synchronization. `doReboot()` retains disk-flush, host-resume and bootstrap orchestration. Keep HALT/CONT/START guest-state effects distinct from host pause and presentation feedback. (Implemented; full CI acceptance pending.)
7. Add read-only `getState()` / `getTelemetry()` and bounded `subscribe(listener)` only after identifying real consumers and coherent publication points. The getters are implemented and used by the DOM adapter; subscription is deferred because there is no independent push-notification consumer yet. The current CPU-pass repaint is the publication boundary to preserve if/when subscriptions become necessary. Do not introduce a generic event bus or per-instruction notifications.
8. Expose a single application-facing `machine.panel` facade shared by browser and headless composition. It must use the existing runtime/scheduler, not create a second scheduler or a second machine implementation. Cover it with module and integration tests.
9. Reconcile the public JS compatibility adapter and headless API with the actual facade. Only then make the controller transport-neutral for a Worker-backed runtime.

## 10. Resolved boundary decisions and remaining questions

### 10.1 POWER LOCK is split between panel intent and Machine Control

`setPower()` is **not** a Panel Controller command. POWER LOCK has two distinct responsibilities:

- The panel owns the physical detent (`powerSwitch`: OFF `-1`, POWER `0`, LOCK `1`) and the interlocks that depend on it. A future controller setter may update this operator state, but it must not itself persist configuration, start a Boot ROM, change audio, or manipulate host services.
- Machine Control / the application power service owns the actual power transition: guest HALT on power-off, configuration persistence, ambient hum and status-indicator synchronization, and configured auto-boot. The current `applyMachinePower()` remains the compatibility implementation until that service is extracted.

The DOM adapter's `setPowerState()` is orchestration: it requests the boolean power transition from the application service, then records the exact detent. This last step is essential because the POWER and LOCK positions are both powered-on states, while `applyMachinePower(true, ...)` intentionally normalizes its boolean input to POWER. Reboot uses the same service with `skipAutoBoot=true` so the reboot workflow, not the power-on side effect, owns bootstrap selection.

Do not put configuration, boot, disk, audio or presentation work into `PanelController` merely to make the power key appear unified.

### 10.2 `resetControls()` is a panel operation, not reboot orchestration

The eventual controller operation resets operator-owned settings to their powered-on defaults and clears the transient switch-register bank through the machine adapter. It must not flush disks, resume host pause, write the console newline, choose a bootstrap, or start/stop the CPU as a reboot side effect. The DOM adapter remains responsible for repainting switch/rotary positions and requesting the Machine Control power transition; `doReboot()` remains the upper-level orchestration owner.

This split preserves the observed order: host resume and console handling, asynchronous disk flush request, panel-control reset and power synchronization, then synchronous boot-or-halt selection. Disk flush must remain non-blocking; boot must not await its promise.

### 10.3 Remaining questions

- Which existing public JS functions are used externally (not only by in-repo tests), and which must remain indefinitely?
- Is the `step` selector currently used by guest-visible single-step behaviour in all combinations, and which edge transitions need exact characterization?
- What is the smallest telemetry set consumed by existing DOM lamps and the planned 3D panel?
- Can the current `updateLights()` projection be made pure without changing the order in which the CPU and panel update the display registers?
