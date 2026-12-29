# Console / Terminal API — Design Proposal

**Status:** design proposal; no runtime implementation authorized.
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
| Browser routing to VT / Model 33 | `tests/dl11-host-contract.test.js` | Pins unit-0 VT and Model 33 selection, tty1/tty2 routing, and current renderer-exception behavior. Browser composite callback exceptions currently suppress later prompt/activity calls. |
| StepEngine prompt observation | `tests/step-engine-console-contract.test.js` | Pins bridge observer installation, prompt-driven `waitFor`, output marks, phase-aware matching, `clearOutput()` absolute-position behavior, and the production bridge's single-slot replacement semantics. The observer updates its own buffer synchronously; however, production browser routing invokes it after the renderer in the same composite callback, so a renderer exception suppresses prompt observation. |
| Paper-tape AUTO and LP11 bridges | Existing subsystem tests/flows | Still review AUTO's dependency on the exact drain boundary; keep LP11 output separate. |
| Reset/clear distinctions | Existing paths distributed | Still review current UI action ownership before consolidating or renaming. |

These are characterization gaps, not evidence of defects. Do not change underlying semantics while adding tests.

### StepEngine / bridge characterization

`tests/step-engine-console-contract.test.js` additionally establishes:

- StepEngine installs its observer through `window.__yapdpBridge.setOutputHook(pushOutput)` when the bridge is available, with a legacy `window.__consoleOutputHook` fallback.
- Prompt bytes delivered to the observer update StepEngine's private output buffer and release `waitFor`; output marks and phase-aware matching use that buffer.
- `clearOutput()` clears retained text without rewinding the absolute output position, preventing stale output from satisfying later prompt phases.
- The production bridge setter replaces its single callback slot and returns the previous callback. It does not chain callbacks itself; StepEngine does not retain or restore the returned callback, so an observer installed earlier can be displaced.
- The StepEngine buffer is independent of terminal screen storage, but production delivery is not currently failure-isolated from rendering: the browser composite callback invokes the renderer before the prompt observer. A renderer exception prevents the observer from receiving that byte. This is a synchronous callback-order dependency, not evidence that StepEngine waits for a repaint.

This test is characterization only; no runtime behavior was changed. The adapter design must make observer ownership and fan-out explicit rather than relying on the legacy setter's replacement semantics.

### Bridge ownership audit and design constraints

The production source confirms that two similarly named mechanisms are separate:

- `ConsoleDL11.installOutputHook()` belongs to the device's `_outputHook` chain. DL11 `_emit()` calls the configured `onOutput` callback first, then this device-level chain.
- `browser-machine.js` owns a separate closure variable, `outputHook`. `__yapdpBridge.setOutputHook(fn)` replaces that one slot and returns its previous value. The `?bridge=1`-gated `window.__consoleOutputHook` getter/setter aliases the same slot. It does not register with the DL11 hook chain.

The browser routing order is currently:
1. For unit 0, render to the selected VT/IE-15 or Model 33 path.
2. Invoke the single bridge `outputHook`, if present.
3. Pulse console navigation activity.
4. For units 1 and 2, render to the corresponding VT writer and pulse terminal activity; the bridge output hook is not called for these units.

The source audit found StepEngine as the in-page production caller of `setOutputHook()`. The `?bridge=1` property remains an explicitly supported external-tooling compatibility surface. Paste and PaperTape use the input/drain side of the bridge; they do not register output observers.

**Implications for the adapter design:**

- Do not conflate the DL11 device hook chain with the browser bridge's legacy single slot.
- Keep `setOutputHook(fn)` and `window.__consoleOutputHook` replacement/return semantics intact for compatibility. Do not silently convert either into a subscription registry.
- StepEngine needs an adapter-owned observer registration with an explicit lifetime/disposer; its prompt observer must not occupy or overwrite the legacy single slot.
- Adapter-owned observers need deterministic registration order and independent exception isolation. A renderer exception must not suppress prompt observation or activity indication.
- The current prompt hook is unit-0-only. Preserve that scope unless a concrete consumer requires a broader stream.
- Delivery scheduling remains an open design decision. Synchronous observer delivery preserves immediate visibility but allows slow callbacks to extend the guest output path; queued/batched delivery protects guest execution but changes callback timing. The contract must explicitly choose and test this boundary, including the legacy tooling callback. Do not claim non-blocking fan-out while invoking arbitrary consumers synchronously.

A narrow output-observer registry may be justified here; it is not a generic event bus. Its only purpose is independent observation of the existing console output stream, with explicit registration/disposal and no ownership of DL11 state or timing.

### Candidate delivery model for review (not implemented)

The source audit suggests the following narrow design candidate:

1. `consoleOutput(unit, cfg, byte)` captures an immutable `{ unit, byte }` record and appends it to a FIFO owned by the browser Console Adapter. It does not invoke renderers or arbitrary observers on the DL11 callback stack.
2. One scheduled microtask drains the FIFO in insertion order. A single scheduled drain handles a burst; records are not coalesced or dropped.
3. For each record, adapter-owned observers are invoked in registration order. Each observer is isolated so one failure cannot suppress another. StepEngine registers as a unit-0 observer and retains its current buffer/mark/wait logic.
4. The selected renderer is invoked as its own isolated consumer. Activity indication is also isolated. A renderer exception cannot prevent prompt observation or activity indication.
5. The legacy single-slot hook remains a distinct compatibility consumer, invoked at its documented legacy position after rendering. Its setter still replaces the slot and returns the previous callback; the setter does not become a subscription API. Whether its invocation also moves to the queued drain must be explicitly accepted and tested because it changes same-stack timing, even though it preserves byte order and near-immediate delivery.
6. Observer registration returns an idempotent disposer. Dispatch uses a stable snapshot of the observer list for each record, so registration/removal during a callback affects subsequent records, not the current one. Adapter disposal prevents queued records from reaching disposed consumers.

This is a candidate, not an accepted runtime decision. The remaining compatibility question is whether legacy tooling requires same-stack callback execution. The source and existing tests establish callback ordering and replacement, but do not establish that external tooling depends on synchronous invocation. StepEngine polls prompt state on a 200 ms host timer, so microtask delivery should precede its next poll in normal browser scheduling; that assumption must be verified by a focused test and full E2E before implementation is accepted.

If same-stack invocation is found to be a required compatibility guarantee, keep the legacy callback on an explicitly documented synchronous lane and do not claim that arbitrary legacy callbacks are non-blocking. Adapter-owned observers and presentation consumers must still be independently dispatched.



## 9. Recommended implementation sequence

1. **DL11 and browser-routing characterization — complete for the currently identified host boundary.** `tests/dl11-host-contract.test.js` now pins queue-drain timing, BREAK flush/interrupt, output-hook ordering/error behavior, immediate output versus transmitter completion, and production `consoleOutput()` routing for console VT, Model 33, tty1 and tty2. Existing `tests/dl11-break.test.js` supplies BREAK lifetime/retrigger/pause/resume/reset coverage.
2. **StepEngine / PaperTape AUTO / clear ownership characterization — complete.** `tests/step-engine-console-contract.test.js` pins prompt observation, `waitFor`, output marks, phase-aware matching, clear semantics and the legacy bridge setter. `onDrained` remains the queue-to-RBUF acceptance boundary, not guest consumption; PaperTape AUTO relies on that boundary. LP11 output remains separate. `StepEngine.clearConsole()` clears presentation/punch output surfaces but does not clear the ASR input tape; QuickBoot separately stops the reader when entering its working state.
3. **Resolve output-observer ownership before adapter implementation.** `__yapdpBridge.setOutputHook()` is a single mutable callback slot: it replaces the previous callback and returns it, but StepEngine ignores the return value and does not restore the previous callback. The current browser composite callback calls renderer, then prompt observer, then activity indication; a renderer exception therefore suppresses the latter two. The adapter must provide independent fan-out with explicit registration/disposal and per-consumer exception isolation, while preserving compatibility for callers that still use the legacy setter. Do not simply wrap or relocate the current single-slot hook and assume fan-out is solved.
4. **Implement only the minimal browser Console Adapter** after the ownership decision. Route input by unit and fan output to renderer, prompt and activity consumers. Keep prompt observation independent of renderer success and repaint cadence, without changing DL11 timing. Preserve public globals and callbacks. Any deliberate change to the current renderer-exception coupling must be explicit and covered by tests.
4. **Migrate one consumer at a time.** Start with prompt or activity observer, then input adapters, only after characterization. Do not rewrite VT or Model 33.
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
