# Console / Terminal API — Design Proposal

**Status:** output-observer contract implemented and accepted by full CI; broader Console Adapter work remains incremental.
**Branch:** `architecture/worker-and-presentation`
**Source audit:** [WORKER-MIGRATION-AUDIT.md](./WORKER-MIGRATION-AUDIT.md), §§9–11.
**Related contracts:** [PANEL-API.md](./PANEL-API.md), [AUDIO-ENGINE.md](./AUDIO-ENGINE.md).

This proposal defines the smallest useful host-side boundary around existing console devices. It does not extract terminal emulators, paper models or device timing into a new runtime subsystem.

## 1. Decision summary

1. Keep each `ConsoleDL11` instance authoritative for guest-visible receive/transmit registers, FIFO, interrupts, BREAK status and character-time deadlines.
2. Introduce a narrow host-side Console Adapter at the machine composition boundary. It routes input by logical unit and fans output out to independent host consumers.
3. Treat output emission, transmitter completion, input-queue drain and guest consumption as four distinct events.
4. Keep terminal rendering, prompt observation, paper/punch rendering and activity indication outside the machine runtime. Their work must not block or delay DL11 deadlines.
5. Keep StepEngine host-side. It consumes the ordered output observation stream and submits input through the adapter; it is not a renderer or Panel API implementation.
6. Preserve current public globals and bridge entry points through compatibility adapters.
7. Do not add a generic event bus, universal byte-pipe framework, Worker messages or a new terminal/paper model in this stage.

**Decision:** the first implementation should be a browser-side adapter over existing callbacks and hooks. It may later be hosted beside a Node/headless runtime using the same narrow contract. Terminal/paper model extraction is a separate stage, justified only by a real non-DOM consumer.

## 2. Current behavior to preserve

### 2.1 Input and logical units

The browser composition routes input to DL11 units by logical identity: console/unit 0, tty1/unit 1, tty2/unit 2. Each DL11 owns its own `typeAhead` FIFO.

- `receive(bytes)` appends 7-bit byte values in order; the queue has no fixed length cap.
- When the receiver is available, the head byte is copied to RBUF and the receiver becomes busy. Further input waits for guest RBUF read and the next character-time pump.
- Reading RBUF clears DONE and retries the pump.
- Input held behind the matching console interrupt frame remains queued regardless of elapsed character periods.
- Typed ETX (0x03) is ordinary received data. On unit 0 it additionally invokes the existing presentation-backlog flush callback. It is not operator BREAK.

Do not normalize input in the adapter beyond existing encoding rules. Keyboard, mobile/IME and paste adapters must produce the same logical byte sequence as today.

### 2.2 Drain is not guest consumption

Legacy `onDrained` fires when the final queued byte has been copied into RBUF and removed from `typeAhead`. It does not mean the guest read RBUF, the receiver became idle, or the guest processed the byte.

A new name such as `onInputQueueDrained(unit)` makes the boundary explicit. During migration preserve the old callback and its unit-0-only behavior. Never reinterpret it as “guest consumed input”. This distinction matters to paper-tape AUTO and producer back-pressure.

### 2.3 Output and transmitter completion

A write to XBUF emits a printable byte immediately through the current output path. XCSR DONE and the transmit interrupt occur later, after the character-time interval. If the shift register is busy, the existing one-byte holding register retains only the most recent subsequent write.

Current `_emit()` calls `onOutput` first and then the installed output-hook chain synchronously; exceptions from each are isolated. Newly installed hooks wrap the previous hook, which runs first; `clearOutputHook()` clears the complete chain. Browser `consoleOutput()` routes unit 0 to the configured VT-family or Model 33 renderer, then prompt observation, then activity indication; units 1 and 2 route to their VT writers and activity indication. Prompt observation is unit-0-only. This is the current characterized order, not a guarantee that a renderer failure is isolated: if the renderer throws inside the browser composite callback, subsequent prompt/activity calls are skipped. Do not silently change that legacy behavior as part of adapter extraction. These callbacks are observations, not acknowledgements of guest transmission completion.

Preserve four distinct moments:

- **Output emitted:** byte entered the host observation path.
- **Transmitter completed:** DL11 character time elapsed; XCSR DONE/interrupt semantics apply.
- **Input queue drained:** queued input moved into RBUF.
- **Guest consumed input:** guest read/processed data; not represented by `onDrained`.

The adapter must preserve per-unit byte order. A renderer or prompt observer must not run synchronously in a way that can consume unbounded time inside the guest transmitter path. Host notifications may be queued/batched, but consumer completion must never gate DL11 deadlines, register transitions or guest execution.

### 2.4 BREAK, ETX and flush

- Operator BREAK is `breakSignal()`: sets emulated BREAK status, may request receive interrupt, invokes the current flush callback, and clears BREAK after approximately 150 ms.
- ETX is ordinary input; its unit-0 flush is a host presentation-backlog operation.
- The current browser flush callback targets `flushG60Console()` even when a video terminal is selected. This is a legacy host side effect, not a DL11 hardware rule.
- The existing `tests/dl11-break.test.js` characterizes the 150 ms BREAK lifetime, repeated-BREAK restart, host-pause/resume remainder and RESET cancellation. `tests/dl11-host-contract.test.js` additionally pins the flush callback and receive-interrupt request when receive IE is enabled. Do not alter this lifecycle during adapter extraction.

Keep `sendBreak(unit)`, `sendInput(unit, bytes)` and host-side `flushPresentation(unit, reason)` distinct. Compatibility mapping may preserve legacy behavior, but the runtime contract must not encode “ETX means BREAK” or “BREAK means clear terminal”.

## 3. Proposed minimal host contract

The following is conceptual; it is not an instruction to implement every method or a listener registry.

```js
const consoleHost = createConsoleHost({
  units: { 0: { device: console0 }, 1: { device: tty1 }, 2: { device: tty2 } },
  consumers: {
    output: [terminalRenderer, promptObserver, activityObserver],
    inputQueueDrained: [paperTapeAutoObserver]
  }
});

consoleHost.sendInput(unit, bytes);
consoleHost.sendBreak(unit);
consoleHost.onOutput(listener);            // ordered { unit, byte }
consoleHost.onInputQueueDrained(listener); // exact legacy queue boundary
consoleHost.flushPresentation(unit, reason);
consoleHost.dispose();
```

The first implementation should use existing callback/hook mechanisms and only the methods needed by real callers. Do not add `subscribe()` for symmetry: any registration method needs defined ordering, disposal and exception semantics.

### Contract rules

- Unit identifiers are explicit and validated against configured units.
- Input bytes pass through in order. The adapter does not invent newline, character-set or keyboard policy.
- Output observations include logical unit and preserve byte order within each unit. Cross-unit ordering is not promised unless current production behavior establishes it.
- Consumer failures are isolated and cannot abort guest execution or prevent later consumers receiving output.
- Consumers cannot mutate the stream or DL11 state.
- Output delivery scheduling is host-owned. A slow renderer cannot delay transmitter completion, interrupt arbitration or the next guest instruction.
- The adapter does not own guest timers, DL11 FIFOs, RBUF/XBUF, interrupts or baud calculations.
- `dispose()` detaches only adapter-owned hooks/listeners; it does not reset or destroy devices.

## 4. Input adapters and encodings

Input sources remain separate host adapters converging on `sendInput(unit, bytes)`.

| Source | Responsibility | Constraint |
|---|---|---|
| Physical keyboard | Existing key-to-byte mapping and key lifecycle | Preserve mapping and unit selection. |
| Mobile / IME | Composition and committed-text handling | Do not send incomplete composition; preserve committed byte order. |
| Paste | Existing text-to-byte conversion and batching | Preserve order and current encoding/truncation behavior. |
| IE-15 / KOI-7-H2 | Dialect-specific mapping and SO/SI | Encoding belongs to input adapter, not DL11 or renderer. |
| StepEngine | Scenario byte sequences | Same input path; no direct CPU/RBUF writes. |
| Paper-tape reader AUTO | Existing reader-to-console flow | Preserve drain boundary/back-pressure; drain is not guest consumption. |

Do not merge VT, IE-15 and Model 33 encoding policies. They are distinct host input dialects selected by existing UI/configuration.

## 5. Output consumers

| Consumer | Input / owns | Must not own |
|---|---|---|
| VT52 / VT100 / IE-15 renderer | Ordered bytes for selected unit; screen/parser and DOM/Three.js rendering | DL11 timing or guest state |
| Model 33 / G60 paper renderer | Unit-0 output; paper position, carriage/control rendering and visual backlog | Guest transmitter completion |
| Prompt observer | Ordered output (currently unit 0); prompt matching and output marks | Terminal rendering or machine control |
| Activity observer | Unit identity/output activity; navigation indication | Device timing |
| Paper/punch observer | Explicit stream or device events; paper/punch model | Generic terminal output assumptions |

Preserve current routing: unit 0 selects VT-family/IE-15 or Model 33 from configuration; units 1/2 use VT. Prompt observation is currently unit-0-only. Keep routing in browser composition until a stable configuration contract exists.

Consumers receive ordered output independently. A renderer may schedule repaint or batch DOM/Three.js work. Prompt matching sees the same bytes but does not wait for screen repaint. The adapter never awaits consumers.

## 6. Reset and clear semantics

“Clear console” is ambiguous. Keep these operations distinct:

| Operation | Changes | Does not change |
|---|---|---|
| Reset DL11 device | Guest-visible registers, pending device transfer state and device-owned timing per existing reset behavior | Terminal screen, paper history, prompt buffer unless explicitly coordinated |
| Clear terminal screen | VT screen/parser presentation state for one terminal | DL11 registers/FIFOs, Model 33 paper, paper tape |
| Clear paper | Model 33/G60 paper image/history and cursor | DL11 state, VT screen, paper-tape reader |
| Reset paper-tape reader/punch | Reader/punch mechanism, position/buffer per its contract | Terminal screen, paper history, DL11 registers |
| Flush pending presentation output | Host rendering/backlog only | DL11 XCSR/XBUF, transmit deadlines, guest output already emitted |
| Clear prompt/output observation buffer | Host automation history and output marks | Terminal display and guest/device state |

The first adapter stage must not invent these reset APIs. Preserve existing call sites and document which layer each action affects. A future Terminal Model contract may define screen and paper reset methods independently.

## 7. Compatibility and migration

- Keep `window.consoleInput`, `consoleOutput`, `outputHook`, `onOutput`, `onDrained`, `breakSignal()` and existing terminal write/clear functions as compatibility entry points while consumers migrate.
- Keep `?bridge=1` supported. Characterize externally visible functions and ordering before changing implementation.
- StepEngine remains host-side. Prompt waits consume the ordered output observation stream; sends use the adapter. Preserve wait timing, cancellation, output marks and prompt-phase behavior independently of renderer cadence or Worker message timing.
- QuickBoot and snapshot scenarios continue using existing machine/snapshot APIs. Adapter creation/disposal must not change snapshot format or silently clear output buffers during restore.
- Paper-tape reader AUTO retains the exact legacy input-queue-drained boundary until a separate guest-consumption acknowledgement is designed and proven necessary.
- LP11/printer bridges remain separate. Do not route LP11 output through DL11 merely because both can render paper.
- Existing terminal APIs remain compatibility adapters around current implementations. This proposal does not rename/remove them.

Before deleting any legacy entry point, search external/documented usage and add a compatibility test for its replacement. Introducing this adapter implies no compatibility break.

## 8. Characterization and test matrix

Existing device tests establish substantial guest-side behavior:

| Behavior | Existing coverage | Additional characterization before extraction |
|---|---|---|
| Receive FIFO, RBUF/DONE/IE, interrupts, ETX as data | `tests/dl11-recv.test.js` | Existing device coverage; adapter routing remains a separate concern. |
| Feed stall recovery and reset cleanup | `tests/dl11-feed-stall.test.js` | Existing device coverage; adapter disposal still needs its own contract if introduced. |
| Transmit pacing and holding register | `tests/dl11-tx-timing.test.js` | Existing coverage; `tests/dl11-host-contract.test.js` pins immediate emission versus later XCSR DONE. |
| Baud rates, per-unit timing, pause/resume, snapshot/restore | `tests/dl11-baud.test.js` | Existing timing coverage; ensure consumer delay cannot affect guest timing. |
| Input drain callback | `tests/dl11-host-contract.test.js` | Pins exact boundary: final byte moves from typeAhead into RBUF before guest RBUF read; unit-0-only. |
| BREAK lifetime and reset/pause | `tests/dl11-break.test.js`, `tests/dl11-host-contract.test.js` | Pins 150 ms lifetime, retrigger, pause/resume, reset cancellation, flush callback and receive interrupt under IE. |
| Output-hook chaining/order/errors | `tests/dl11-host-contract.test.js` | Pins `onOutput` before hook chain, installation order, exception isolation and full-chain clearing. |
| Browser routing to VT / Model 33 | `tests/dl11-host-contract.test.js` | Pins unit-0 VT and Model 33 selection, tty1/tty2 routing, renderer and legacy-hook exception isolation, queued observer publication, and activity indication. |
| StepEngine prompt observation | `tests/step-engine-console-contract.test.js` | Pins adapter-owned observer registration, queued prompt-driven `waitFor`, output marks, phase-aware matching, `clearOutput()` absolute-position behavior, idempotent disposal, legacy bridge fallback, and the replaceable bridge slot/`?bridge=1` alias. |
| Paper-tape AUTO and LP11 bridges | Existing subsystem tests/flows | Still review AUTO's dependency on the exact drain boundary; keep LP11 output separate. |
| Reset/clear distinctions | Existing paths distributed | Still review current UI action ownership before consolidating or renaming. |

These are characterization gaps, not evidence of defects. Do not change underlying semantics while adding tests.

### StepEngine / bridge integration audit (2026-12-30)

The output-observer implementation has been audited against the production browser bridge and all in-page StepEngine callers.

- The browser host always exposes `__yapdpBridge.subscribeOutput`; StepEngine prefers it and therefore does not occupy or replace the legacy output slot.
- The legacy `setOutputHook(fn)` setter remains a synchronous, replaceable single slot and returns the previous callback. The `?bridge=1`-gated `window.__consoleOutputHook` property reads and writes that exact same slot. It is not a subscription API and is not part of the DL11 device hook chain.
- StepEngine is a page-lifetime singleton shared by QuickBoot and SnapshotStore guided sequences. Individual `runSteps()` calls do not create or own observer registrations. There is currently no in-page host teardown path for the singleton; do not dispose it when one scenario completes. `disposeOutputObserver()` is the explicit idempotent lifetime boundary for a future host teardown or isolated embedding.
- On hosts predating `subscribeOutput`, StepEngine retains its compatibility fallback to `setOutputHook` or `window.__consoleOutputHook`. That fallback necessarily inherits the legacy slot's replacement semantics and has no independent disposer. The production browser host does not take this fallback.
- Production unit routing is explicit: unit 0 renders, invokes the synchronous legacy hook, publishes to queued observers, then pulses console activity; units 1 and 2 render, publish to queued observers, and pulse their own activity. The legacy hook remains unit-0-only.
- Renderer and legacy-hook exceptions are isolated from later consumers. Observer callbacks are independently isolated during the registry drain. FIFO order, unit filtering, pending-record disposal, and StepEngine disposal are covered by focused tests.

The integration audit found no production lifecycle defect and no reason to add pagehide/unload disposal: the StepEngine singleton lives with the page, and pagehide is not a safe destruction signal for pages restored from the back-forward cache. The audit adds focused assertions for the previously uncovered `?bridge=1` alias, old-host fallback, and legacy-hook exception path; it does not change runtime behavior.

### Accepted output-observer delivery contract (implemented)

The source audit did not establish a safe basis for changing the timing of the public legacy hook. The implementation therefore preserves its current synchronous lane and introduces a separate queued lane for adapter-owned observers.

1. `consoleOutput(unit, cfg, byte)` retains the current synchronous rendering path. Renderer exceptions are caught at this boundary so they cannot suppress other consumers.
2. The legacy `outputHook` remains a synchronous unit-0 compatibility callback, invoked after the renderer and before the activity pulse. Its setter still replaces the single slot and returns the previous callback; the `?bridge=1` property remains an alias. Exceptions remain isolated. This lane is explicitly allowed to extend the guest output callback, as it does today; external tooling compatibility takes precedence over claiming that arbitrary legacy callbacks are non-blocking.
3. Adapter-owned observers use a separate registration API. Publishing a unit-0 byte appends an immutable record to a FIFO and schedules at most one microtask drain. The drain preserves byte order, does not coalesce/drop records, and invokes a stable snapshot of registered observers in registration order.
4. Each observer is exception-isolated. A renderer or legacy-hook failure cannot prevent queued prompt observation; one observer failure cannot prevent another. Observer work never gates DL11 deadlines or XCSR completion.
5. Registration returns an idempotent disposer. Disposing an observer prevents it from receiving future records, including records already queued but not yet dispatched. Disposing the registry cancels its logical delivery and clears pending records.
6. StepEngine uses the adapter-owned `subscribeOutput(pushOutput, 0)` registration. Its prompt buffer, marks, phase matching and wait policy remain unchanged. `StepEngine.disposeOutputObserver()` exposes the idempotent disposer; after disposal no further output is delivered to that StepEngine observer.

The split is deliberate: the legacy callback keeps same-stack timing; adapter-owned observers are queued. The adapter does not promise that legacy tooling is non-blocking. Microtask delivery is appropriate for StepEngine because it polls prompt state on a host timer; the tests prove queued output is visible before the next prompt poll and that FIFO ordering, disposal and exception isolation hold.



## 9. Implementation sequence and current status

1. **DL11 and browser-routing characterization — complete for the currently identified host boundary.** `tests/dl11-host-contract.test.js` pins queue-drain timing, BREAK flush/interrupt, output-hook ordering/error behavior, immediate output versus transmitter completion, and production `consoleOutput()` routing for console VT, Model 33, tty1 and tty2, including renderer and legacy-hook failure isolation. Existing `tests/dl11-break.test.js` supplies BREAK lifetime/retrigger/pause/resume/reset coverage.
2. **StepEngine / PaperTape AUTO / clear ownership characterization — complete.** `tests/step-engine-console-contract.test.js` pins prompt observation, `waitFor`, output marks, phase-aware matching, clear semantics and the legacy bridge setter. `onDrained` remains the queue-to-RBUF acceptance boundary, not guest consumption; PaperTape AUTO relies on that boundary. LP11 output remains separate. `StepEngine.clearConsole()` clears presentation/punch output surfaces but does not clear the ASR input tape; QuickBoot separately stops the reader when entering its working state.
3. **Output-observer ownership and delivery — implemented and accepted.** The bridge keeps the synchronous, replaceable legacy `setOutputHook()` slot and exposes a separate `subscribeOutput(fn, unit)` observer lane. Observers receive FIFO microtask delivery, are unit-filtered and exception-isolated, and return idempotent disposers. StepEngine uses the observer lane and exposes `disposeOutputObserver()`. Focused registry, StepEngine and browser-routing tests cover the contract. Full CI #1123 passed on branch head `0e802f0` (code head `9cd22e1`).
4. **Integration audit — complete (2026-12-30).** Production bridge ownership, page-lifetime StepEngine usage, explicit observer disposal, legacy setter/alias semantics, compatibility fallback, per-unit routing, queued delivery and renderer/legacy/observer exception isolation have been checked. Added focused assertions for the alias, fallback and legacy-hook exception paths. No production behavior change was required.
5. **Continue the minimal browser Console Adapter incrementally.** After the audit, identify the next missing contract from actual callers; preserve public globals, input/drain semantics, DL11 timing and VT/Model 33 behavior. Do not extract terminal or paper models absent a real non-DOM consumer.
5. **Exercise headless composition.** Reuse the same contract with headless consumers where useful; do not create a second DL11 or scheduler.
6. **Revisit terminal/paper model extraction only when a real non-DOM consumer (Three.js or text/headless) requires it.**

Every new standalone module or distinct contract gets dedicated unit tests in the same change. Full CI (Node 20, Node 22, all E2E suites) is required before accepting each coherent implementation stage.

## 10. Explicit non-goals

- No Worker protocol/host or Three.js renderer in this stage.
- No generic event bus or general-purpose pub/sub framework.
- No change to DL11 baud, FIFO, interrupt, BREAK or transmitter timing.
- No reinterpretation of input drain as guest consumption.
- No terminal/paper model extraction.
- No removal of legacy browser globals or public bridge APIs.
- No move of StepEngine into machine runtime.


## 4.1 Accepted Text Input / Paste contract

Paste is a user-facing **Text Input** operation: an alternative to typing through the selected terminal. It is not a raw-byte transport or a data-loading mechanism. Paper tape and dedicated image utilities remain the appropriate mechanisms for loading data.

- The selected terminal profile owns text-to-byte encoding and normalization. VT-family terminals retain their applicable 7-bit behavior; 15IE uses its KOI-7/RUS-LAT rules; Model 33 applies its text-level input policy.
- The 15IE RUS/LAT encoding state is snapshotted once at paste start and remains fixed for the entire operation. Paste does not auto-switch layouts mid-stream. Characters not representable in the captured layout are omitted (not replaced by a 7-bit mask or an invented fallback); the remaining encoded characters retain their original order.
- Global host pause blocks Paste delivery; bytes are not silently queued for replay after resume.
- Model 33 OFF/LOCAL/LINE policy applies to Paste. LOCAL routes text to local paper; LINE sends it to unit 0; OFF rejects it. Its configured upper-case-only text transform applies. Paste does not simulate physical key mechanics, modifier latches, repeat, bell/key clicks or punch output.
- Delivery preserves byte order and uses bounded/backpressure-aware batching. Queue enqueue, queue-drained/RBUF acceptance and guest consumption remain separate milestones.
- Raw-byte input remains a separate contract for StepEngine scenarios, paper-tape reader and dedicated automation/data-loading paths. Do not route these producers through Text Input.

This contract is accepted as a behavior decision; it is **not yet implemented**. The first implementation step is a pure, unit-tested text-encoding/policy boundary, followed by pause-aware integration and end-to-end coverage. See WORKER-MIGRATION-AUDIT.md §11.11.


## 4.2 Pure Text Input policy helpers

The first policy stage is implemented without changing PasteUtil delivery:

- 15IE exposes `IE15.encodeText(text, capturedLayout, n2Mode)`. The caller must snapshot RUS/LAT before encoding. The helper is pure, does not emit SO/SI, does not change the live switch, and omits characters unavailable in that fixed register. N2 excludes Cyrillic hard sign (U+042A) because 0x7F is DEL there.
- Model 33 exposes `model33TextInputPolicy(text, ccuMode, upperCaseOnly)`, returning an explicit OFF/LOCAL/LINE route and normalized/transformed text. It does not invoke physical keyboard mechanics.
- These are text-policy decisions, not raw-byte automation or data-loading interfaces.

PasteUtil still uses the legacy path. Pause-aware delivery, batching/backpressure and integration/E2E coverage are the next stage; paper-tape AUTO and StepEngine raw-byte semantics remain separate.


## 4.3 DL11 input queue-drained observer

The legacy `onConsoleInputDrained` callback remains a unit-0 callback used by PaperTape AUTO. Its event occurs when the DL11 `typeAhead` queue becomes empty after the final byte has been accepted into RBUF; it is not guest consumption.

The browser adapter now exposes `__yapdpBridge.subscribeInputQueueDrained(fn, unit)` as an independent observer lane:

- Unit defaults to 0; explicit units 0, 1 and 2 are accepted only when that serial unit is configured. Invalid or unavailable units raise `RangeError`; non-function callbacks raise `TypeError`.
- Registration returns an idempotent disposer. Disposing before a queued delivery prevents that observer from receiving the event.
- Events are delivered in FIFO order through a host microtask batch, filtered by unit. Observer exceptions are isolated from other observers.
- The callback receives the unit number. It reports only that the queue became empty after a byte was accepted into RBUF; it does not acknowledge guest consumption.
- The existing `onConsoleInputDrained` callback remains separate and unchanged for PaperTape AUTO.

Paste can use this signal to send a bounded batch and wait for the matching unit's event before continuing. Concurrent Paste producers on the same unit still require serialization or explicit rejection; this observer does not itself assign drain events to producers.


## 4.4 Producer-owned pending input cancellation

The browser bridge accepts an optional opaque producer token as the third
argument to `__yapdpBridge.dlReceiveQueue(unit, bytes, owner)`. The matching
`__yapdpBridge.cancelInput(unit, owner)` removes only bytes from that producer
that are still waiting in the DL11 `typeAhead` queue.

- Ownership is transient host metadata parallel to the byte queue; it is not
  part of the guest-visible DL11 state or snapshot format.
- Cancellation preserves FIFO order and all bytes submitted by other
  producers. It never clears the shared queue.
- A byte is no longer cancellable once `_acceptChar()` has placed it in RBUF.
  Cancellation therefore means "discard this producer's not-yet-RBUF-accepted
  remainder", not rollback of a character already delivered to the device.
- Calls without an owner token retain the existing receive semantics.
- The bridge rejects invalid or unconfigured serial units with `RangeError`.


## 4.5 DOM-free Paste coordinator seam

The DOM-free coordinator in `src/paste-coordinator.js` is implemented and unit-tested. It accepts injected host operations rather than depending on DOM/browser globals.

- It enforces one active Paste operation per DL11 unit while allowing independent operations on different units.
- DL11 delivery uses bounded batches, producer ownership, and the per-unit queue-drained observer to wait for queue-empty/RBUF acceptance before continuing.
- Host pause aborts the operation, discards its unsent remainder, and cancels only its still-pending owner-tagged DL11 bytes. Bytes already accepted into RBUF cannot be recalled; unrelated producer input is preserved.
- Model 33 LOCAL uses the injected local-paper route, independently of DL11; LINE uses unit 0; OFF is rejected by the text policy.
- If an enqueue throws after partially queuing a batch, the coordinator cancels the remaining bytes belonging to that operation and rethrows the original error. Cleanup of the observer registration is covered by tests.

The coordinator is a preparation seam, **not yet production Paste integration**. Existing PasteUtil/browser handlers still need to be migrated. Before wiring them, review all injected-dependency failure paths and ensure the operation context is captured before asynchronous clipboard reads. The full CI gate for the current coordinator implementation is green in run #1142 (Node 20, Node 22 and complete E2E).

StepEngine scenario bytes and PaperTape AUTO remain separate raw-byte/reader contracts and must not be routed through this Text Input coordinator.


## 4.6 Coordinator failure semantics and integration boundary review

The coordinator now gates producer-owned cancellation on an actual enqueue attempt. It marks cancellation attempted before calling the injected host cancellation function, preventing cleanup from retrying a host operation that threw. This preserves the key distinction between no submitted input and partially/fully submitted owner-tagged input.

Dedicated tests cover synchronous observer registration failure, disposal before the first enqueue, cancellation failure without retry, and concurrent independent operations on separate DL11 units. Full CI #1146 is green on HEAD `06106e8a68c7ed960d173950a598e9cf844b813e` (Node 20, Node 22, complete E2E).

Before production wiring, the browser adapter must capture the selected terminal, unit, terminal profile and mutable policy (including IE15 RUS/LAT and N2, and Model 33 CCU/uppercase settings) before asynchronous clipboard access. A pause while clipboard text is pending must abort the operation; it must not enqueue after resume. Synchronous enqueue and cancellation error propagation must be explicit and tested. StepEngine raw bytes and PaperTape AUTO are out of scope and remain on their existing paths.


## 4.7 Clipboard operation lifecycle adapter

`src/paste-clipboard-adapter.js` provides a DOM-free lifecycle boundary for clipboard-backed Text Input. The caller injects the context capture, pause lifecycle, encoder and delivery operation; the adapter does not infer terminal policy.

- `read(readText)` checks that the host is not paused, captures the operation context synchronously, and only then invokes the asynchronous reader.
- `pasteText(text)` applies the same synchronous context-capture boundary for native paste events whose clipboard text is already available.
- A host pause invalidates every active clipboard operation. Pending reads settle as aborted without waiting for the Clipboard API; a later Resume or late read resolution cannot revive them.
- Reader rejection and synchronous reader exceptions remove the operation from the active set. Independent concurrent reads are tracked independently.
- The adapter rechecks pause/invalidated state before encoding and again before delivery. Encoding and delivery remain injected operations.

The adapter is unit-tested and accepted by full CI #1155 (Node 20, Node 22 and complete E2E). It is **not yet connected to PasteCoordinator, PasteUtil or production paste handlers**, and is not loaded by `pdp11.html`. Existing production paste behavior is unchanged.

Next integration should begin with the native VT textarea paste path, then migrate canvas Ctrl+V, Model 33 and MobileInput paste as separate tested stages. Preserve StepEngine raw-byte input and PaperTape AUTO unchanged.

## 4.8 Shared page-lifetime clipboard adapter and operation context

The clipboard lifecycle adapter supports a request argument specific to each operation:

- `beginOperation(request)` calls `captureContext(request)` synchronously.
- `read(readText, request)` and `pasteText(text, request)` pass the request through unchanged.
- The intended browser integration uses one page-lifetime `PasteClipboardAdapter`, not one instance per terminal. Each paste event supplies its own logical unit and terminal profile in the request; concurrent operations therefore capture independent contexts without registering duplicate pause handlers.
- This shared lifetime is required by the current `EmulationControl.register(name, handler)` semantics: registering another handler with the same name replaces the prior registration.

The request is an identifier/input to context capture, not the captured mutable policy itself. The capture callback must resolve the terminal and snapshot its current encoding state immediately. For IE15 this includes the fixed RUS/LAT register and N2 mode. Later changes to the live terminal state must not affect an operation already in progress.

**Implementation and validation:** request-aware behavior is covered by the shared-adapter unit test for concurrent operations targeting distinct units/profiles. Full CI #1161 passed on exact HEAD `d2bc51e971af7d8ffab294b1672def8da949bee1` (Node 20, Node 22 and complete E2E).

This is still a DOM-free adapter contract, not production wiring. The next integration increment is only the native VT textarea paste event, using one page-lifetime adapter and coordinator. Canvas Ctrl+V, Model 33 and MobileInput remain separate later migrations. StepEngine raw-byte input and PaperTape AUTO remain unchanged.


## 4.9 Native VT textarea Text Input integration

The native paste event on the VT-family terminal textareas is now connected to the shared page-lifetime clipboard adapter and PasteCoordinator.

- `initVT52Page(unit, ..., dialect)` supplies the logical unit and dialect as a per-operation request. No active-focus lookup is used.
- `capturePasteTextInputContext(request)` validates the request, resolves the terminal through `window.yapdpCore.terminals.get(unit)`, and freezes the operation context before encoding. For IE15 it snapshots `kbdCyrillic` as fixed `rus`/`lat` and snapshots `n2`.
- `encodePasteTextInput()` uses the pure IE15 text encoder for 15IE. VT52/VT100 retain the existing 7-bit conversion behavior.
- `getPasteTextInputServices()` lazily creates one page-lifetime coordinator and one page-lifetime clipboard adapter. The operation request remains per-call; pause lifecycle registration is not duplicated per terminal.
- Delivery uses the existing owner-aware DL11 bridge, bounded batches and the per-unit queue-drained observer. On pause, unsent text is abandoned and only that operation's pending owner-tagged DL11 bytes are cancelled; bytes already accepted into RBUF remain device-owned.
- The native paste event prevents default textarea insertion. Asynchronous failures are reported through the application console error path.

**Acceptance:** full CI #1166, run ID `52822474649`, exact HEAD `af279557235e5c877bc1ac9a16c64f5241242c52`: Node 20 unit, Node 22 unit and complete E2E all passed. Dedicated `tests/paste-browser-adapter.test.js` coverage checks captured policy, dialect encoding, shared lifetime, pause/no-replay and request validation. `tests/e2e-vt100.js` checks the native textarea event, owner-aware enqueue and queue-drained delivery boundary.

**Not included:** canvas Ctrl+V, Model 33 paste and MobileInput `insertFromPaste` remain separate migrations. StepEngine raw-byte input and PaperTape AUTO are unchanged.

Next: migrate canvas Ctrl+V through the same adapter's asynchronous `read(readText, request)` entry point, ensuring context capture occurs before invoking `navigator.clipboard.readText()` and a pause during the read cannot result in delivery after Resume.


## 4.10 Complete production Text Input paste routing

All identified user-facing clipboard Paste entry points now route through the shared page-lifetime Text Input services:

- VT-family native textarea paste uses the shared clipboard adapter and PasteCoordinator.
- Canvas Ctrl+V captures operation context before starting the asynchronous Clipboard API read; pause aborts the operation, and late clipboard resolution cannot deliver or replay bytes.
- Model 33 paste snapshots CCU mode and Upper-Case-Only policy. OFF rejects; LOCAL writes to local paper; LINE uses DL11 unit 0. It does not invoke physical keyboard side effects.
- MobileInput handles native `paste` and the `insertFromPaste` fallback through `onPasteText`, not `onBytes`. This preserves the physical Ctrl-latch and avoids treating clipboard text as simulated keystrokes. The production callback supplies the bridge's logical unit and current terminal dialect to the shared adapter.

MobileInput module tests cover native paste, fallback when `InputEvent.data` is empty, Ctrl-latch preservation and the unchanged ordinary physical-key path. Browser adapter source guards and mobile-input E2E coverage verify shared-service routing and owner-aware DL11 delivery.

**Full CI acceptance:** [CI #1187](https://github.com/amesk/yaPDP/actions/runs/52923498863), run ID `52923498863`, verified branch/PR HEAD `8eaa662fe244eb496c8d60cacb1252acba3bc031`: Node 20 unit tests **passed**, Node 22 unit tests **passed**, complete E2E **passed**.

StepEngine scenario bytes and PaperTape AUTO remain separate raw-byte/reader contracts. They must not be routed through this Text Input path.

## 4.11 LP11 READY indication is presentation-owned

The LP11 device owns guest-visible printer registers and interrupt behavior, but it does not own the browser READY LED polling lifecycle.

`src/lp11-presentation-adapter.js` is a host presentation adapter created by browser machine composition. It samples the existing printer busy state at the established 120 ms cadence, updates the READY LED on state transitions and reports printer activity through `NavActivity`. Its explicit `dispose()` clears the host interval; the LP11 device itself has no DOM timer or presentation lifecycle.

This boundary does not change printer character delivery, DONE/interrupt timing, paper output or guest-visible device state. Dedicated adapter tests cover cadence, lifecycle, missing presentation targets and idempotent teardown.

**Acceptance:** full CI #1194, [run 52933324675](https://github.com/amesk/yaPDP/actions/runs/52933324675), verified HEAD `d597d04254b8dd2ea00a1fd884364286bc8ee674`: Node 20 unit, Node 22 unit and complete E2E all passed.
## 4.12 QuickBoot state-link restore and host quiescence

State-link restore is a host/application orchestration boundary, not a Console/Terminal operation. The browser QuickBoot path must stop the currently running guest **synchronously before** beginning asynchronous state-file fetch/preparation; otherwise the old guest can continue executing (or wake from WAIT) while a replacement state is being loaded.

The accepted implementation in src/quickboot.js applies this rule:

- Before SnapshotStore.loadFromUrl(), capture the current CPU run state and set the CPU to STATE_HALT.
- If the load resolves with a pre-apply refusal (result.ok === false), restore the previous run state; the snapshot was not applied.
- If restore succeeds, preserve the run state installed from the snapshot.
- If the promise rejects or an exceptional path may have partially mutated machine state, do not blindly restore the previous run state. The fail-closed behavior remains HALT until the mutation boundary is proven safe.

This does not change the page-lifetime Console output observer, Text Input coordinator/clipboard adapter lifetimes, or StepEngine raw-byte contract. The terminal and console layers must not independently resume the guest during state restore.

**Acceptance:** full CI #1201, [run 52971487370](https://github.com/amesk/yaPDP/actions/runs/52971487370), code HEAD ae7674b1a904e548806325dd041ffac8591ebe01: Node 20 unit, Node 22 unit and complete E2E all passed. Dedicated unit coverage also pins rejected-Promise fail-closed behavior and visible network failure handling.