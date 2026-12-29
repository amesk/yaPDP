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

Current `_emit()` calls `onOutput` and the installed output hook synchronously, swallowing callback exceptions. Browser `consoleOutput()` renders the byte before prompt observation and activity indication. These callbacks are observations, not acknowledgements of guest transmission completion.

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
- BREAK-clear timer lifecycle, including reset/pause interaction, is not fully characterized. Do not alter it during adapter extraction.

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
| Receive FIFO, RBUF/DONE/IE, interrupts, ETX as data | `tests/dl11-recv.test.js` | Pin adapter unit routing and byte order end-to-end. |
| Feed stall recovery and reset cleanup | `tests/dl11-feed-stall.test.js` | Verify disposal leaves no stale input callbacks. |
| Transmit pacing and holding register | `tests/dl11-tx-timing.test.js` | Pin immediate output versus later XCSR DONE/interrupt. |
| Baud rates, per-unit timing, pause/resume, snapshot/restore | `tests/dl11-baud.test.js` | Ensure consumer delay cannot affect guest timing. |
| Input drain callback | No exact assertion identified in audit | Assert it fires after final byte moves to RBUF, before guest read; preserve unit-0 scope. |
| BREAK lifetime and reset/pause | No focused assertion identified | Characterize BREAK bit, interrupt, flush and clear timing before lifecycle changes. |
| Output-hook chaining/order/errors | No focused contract assertion identified | Test callback order and prove a throwing consumer cannot suppress later consumers or guest progress. |
| Browser routing to VT / Model 33 | Existing integration behavior, not pinned end-to-end | Test unit-0 configuration routing and units 1/2 VT routing, prompt/activity fan-out. |
| StepEngine prompt observation | Existing tests cover waits, output marks and phase-aware prompts | Prove observation is independent of terminal repaint cadence. |
| Paper-tape AUTO and LP11 bridges | Existing subsystem tests/flows | Pin AUTO drain boundary and keep LP11 output separate. |
| Reset/clear distinctions | Existing paths distributed | Characterize each UI action before consolidating or renaming. |

These are characterization gaps, not evidence of defects. Do not change underlying semantics while adding tests.

## 9. Recommended implementation sequence

1. **Characterize first.** Add focused DL11 tests for drain timing, BREAK lifetime/reset/pause, output-hook ordering/exception isolation, and immediate emission versus transmitter completion. Add browser/headless routing tests where harnesses can observe production composition.
2. **Implement only the browser Console Adapter.** Wrap existing callbacks/hooks; route input by unit; fan output to renderer, prompt and activity consumers without synchronous renderer work in DL11 call path. Preserve legacy globals and callbacks.
3. **Migrate one consumer at a time.** Start with prompt or activity observer, then input adapters, only after characterization. Do not rewrite VT or Model 33.
4. **Exercise headless composition.** Reuse the same contract with headless consumers where useful; do not create a second DL11 or scheduler.
5. **Revisit terminal/paper model extraction only when a real non-DOM consumer (Three.js or text/headless) requires it.**

Every new standalone module or distinct contract gets dedicated unit tests in the same change. Full CI (Node 20, Node 22, all E2E suites) is required before accepting each coherent implementation stage.

## 10. Explicit non-goals

- No Worker protocol/host or Three.js renderer in this stage.
- No generic event bus or general-purpose pub/sub framework.
- No change to DL11 baud, FIFO, interrupt, BREAK or transmitter timing.
- No reinterpretation of input drain as guest consumption.
- No terminal/paper model extraction.
- No removal of legacy browser globals or public bridge APIs.
- No move of StepEngine into machine runtime.
