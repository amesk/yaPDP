# Audio Engine — Contract and Design

**Status:** implemented on `integrate/audio-engine` (migrated from `experiment/audio-engine-import`). The architectural contract is in place and the legacy producers listed in §1 route through the shared engine; the acceptance criteria in §6 and the listening checks for timbre and balance remain the release gate.

## 1. Purpose

> **yaPDP should not merely show a running PDP-11/70 — it should let the user hear a running PDP-11/70.**

Audio is not decorative feedback layered on top of the emulator. It is an integral part of reconstructing the experience of operating a historical computer system. The soundscape should reflect the actual state and activity of the emulated machine and its peripherals, preserving their characteristic acoustic behaviour and contributing to the sense of presence.

yaPDP needs one coherent audio subsystem for the PDP-11/70 and its historically modelled peripherals. Before the shared-engine migration, the implementation had several independent playback paths:

- `src/hum.js` owns a dedicated Web Audio context for the power-supply hum and fan noise.
- `src/g60printer.js` owns an HTML Audio based manager for Model 33 ASR and LP11 samples, including a separate looping printer whirr.
- `src/pdp11-app.js` creates another Web Audio context for VT100 key clicks and exposes other sound helpers.
- `src/devices/lp11.js` creates HTML Audio elements directly for paper feed and tear sounds.

These paths have independent gain, mute, autoplay and lifecycle behaviour. The goal is to centralize playback without flattening the distinct mechanical character of the devices.

The reference implementation in Night Shift Boot is a useful architectural starting point: one lazily created AudioContext, a central graph, a master dynamics stage, reusable noise, continuous sound layers and short scheduled effects. yaPDP should adopt that model, not copy its Three.js-, camera-, DOM- or story-specific code.

## 2. Architectural decision

Use **one browser-side AudioContext per running yaPDP page**, owned by an Audio Engine instance.

All audible sources must eventually pass through this engine:

```text
Machine / UI / peripheral events
              |
       MachineAudio adapter
              |
          Audio Engine
              |
    named buses and source nodes
              |
       master gain / limiter
              |
       AudioContext.destination
```

The Audio Engine is a presentation subsystem. It is not part of the PDP-11 machine model.

### Ownership boundaries

| Area | Owns | Must not own |
|---|---|---|
| CPU, bus and device models | Hardware state and hardware events | Web Audio nodes, HTML Audio, browser timers for sound |
| Browser/UI integration | Translating machine and operator actions into audio events; reading CONFIG | Sound synthesis or independent playback contexts |
| MachineAudio adapter | Mapping domain events and machine state to engine operations | Hardware emulation or UI layout |
| Audio Engine | AudioContext, graph, buses, assets, synthesis, scheduling, mute and lifecycle | CPU/device state, DOM, Three.js or a specific visual representation |

A device may report that a mechanical action occurred. It must not instantiate `Audio`, create an AudioContext or import the Audio Engine. This keeps the core and headless machine usable in Node and other non-browser environments.

## 3. Contract

The following is the proposed public contract. Names are provisional until the first implementation review, but the responsibilities and behavioural rules are normative.

### 3.1 Engine lifecycle

The browser composition root creates one engine instance. Creation is cheap and does not start audible playback.

Proposed surface:

```js
const audio = new AudioEngine(options);

audio.unlock();                 // called directly from a user gesture
audio.setMuted(trueOrFalse);
audio.setMasterVolume(0.75);   // normalized engine gain; CONFIG presents 75%
audio.setEnabled("ambient", trueOrFalse);
audio.setMachineState(state);
audio.play(effectName, options);
audio.start(loopName, options);
audio.update(loopName, options);
audio.stop(loopName);
audio.setBusGain(busName, gain);
audio.setBusPan(busName, pan);   // -1 left, 0 center, +1 right
audio.suspend();
audio.resume();                 // after a valid user gesture when required
audio.dispose();
```

The implementation may refine signatures, but must preserve these semantics:

- **Lazy creation:** the AudioContext and graph are created only when audio is first requested or explicitly unlocked. No audio work is required to construct the emulator or run headless tests.
- **Gesture unlock:** `unlock()` is invoked synchronously from a real pointer or keyboard gesture. No polling loop may repeatedly call `resume()` as a substitute for a user gesture.
- **Single owner:** no sound-producing module creates a second AudioContext.
- **Idempotence:** repeated unlock/resume/start/stop calls must not create duplicate graphs or duplicate continuous sources.
- **Failure isolation:** missing Web Audio support, autoplay rejection, a missing asset or a failed source must leave the emulator operational and silent rather than breaking machine execution.
- **Disposal:** `dispose()` stops sources, clears scheduled work, disconnects nodes and closes the context when possible. It is safe to call more than once.

### 3.2 Audio graph and buses

The initial graph has a small, explicit set of buses:

| Bus | Intended sources |
|---|---|
| `ambient` | PSU hum, cooling fans and other continuous room/machine ambience |
| `drives` | Disk and tape motors, seek and transport mechanisms |
| `peripherals` | Model 33 ASR, LP11, paper tape reader/punch and other mechanical peripherals |
| `terminals` | VT100 key clicks, terminal bell and terminal-local feedback |
| `panel` | Front-panel switch and operator-interface feedback |
| `master` | Global gain, mute and final dynamics processing |

Each bus has an independent gain and a well-defined route through the dynamics processor, then the final master gain, before the destination. Initial limiter values may use the Night Shift starting point (threshold -12 dB, ratio 5), but must be tuned by listening and must not be treated as historically meaningful parameters.

The engine also supports a normalized stereo pan per bus through `setBusPan(name, pan)`, where -1 is full left, 0 is center and +1 is full right. Initial positions are deliberately restrained: `peripherals` -0.35 (left), `drives` +0.35 (right), and `ambient`, `terminals` and `panel` centered. The neutral path bypasses `StereoPannerNode` so existing centered sounds retain their original level. Browsers without stereo-panner support fall back to the original centered routing.

Do not create a bus for every sound effect. Bus-level positioning is the first 2D mix; per-device overrides can be added when a concrete use case justifies them. Device identity should be carried in event metadata from the beginning.

### 3.3 Effects, loops and assets

The engine supports two playback classes:

1. **One-shot effects** — short synthesized or sampled events such as a key click, switch click, bell, latch, paper tear or disk seek.
2. **Continuous loops** — sustained sounds such as PSU/fan ambience, disk spindle, tape transport and printer whirr.

A loop has a stable identity. Starting it twice updates or reuses the existing loop instead of layering a duplicate. Stopping a loop is immediate at the API level and uses a short gain ramp to avoid clicks. A restart may cancel a pending fade-out.

Effects are scheduled against `AudioContext.currentTime`, not wall-clock timers, so envelopes and frequency sweeps remain stable under UI load.

The engine can use both:
- Web Audio synthesis for tonal/mechanical components and procedural noise;
- decoded audio assets for recordings whose timbre is better preserved as samples.

The choice is made per sound, not by imposing a synthesis-only or sample-only rule. Existing Model 33 / LP11 recordings should be retained where they provide the more convincing sound. Assets must be decoded/cached once and played through the common graph (for example, with `AudioBufferSourceNode`), not through detached `HTMLAudioElement` playback.

### 3.4 Volume, mute, enable flags and gain

There are three distinct controls:

- **Global volume** sets the master output gain for every bus. The engine accepts a normalized gain; CONFIG stores an integer percentage and presents it as `0–100%`. It applies immediately and is independent of mute.
- **Global mute** silences every bus immediately, including already-running loops. Unmuting restores the configured master volume; it must not restart one-shot effects that happened while muted.
- **Per-feature enable flags** control whether a category is allowed to produce sound. For example, CONFIG `hum` controls ambient machine sound, while `keyClick` remains per terminal.

CONFIG remains the source of user preferences. The engine does not read DOM controls or reach into `Config` on every audio callback. The browser integration observes configuration changes and applies them through the engine API.

Gain changes use short parameter ramps to avoid clicks. Avoid scattering hard-coded global-mute checks through individual devices and sound producers.

### 3.5 Visibility, pause and machine power

These states are not interchangeable:

- **Machine power off** changes machine-related loops and effects according to the hardware state. It does not automatically mute unrelated operator-interface sounds.
- **Emulation paused** stops or freezes sounds whose timing represents ongoing machine activity. A paused emulator must not continue printing, spinning or reading tape audibly. UI sounds may remain available if they are genuinely operator actions.
  - The browser audio composition root registers disk-spindle lifecycle with `EmulationControl`. Host pause immediately stops active spindle sources (it is not a media unmount and does not play the 3.8 s coast-down), while retaining each drive's desired motor state. Resume starts one fresh spindle for each still-mounted/accessed drive; a media unmount during pause clears that desired state and is not undone on resume.
  - The existing G60 printer pause adapter freezes paced paper/head timers and stops the LP11 whirr; pending output resumes from its remaining delay. The PSU/fan hum remains tied to machine power rather than guest instruction progress, and operator-panel effects remain available while paused.
- **Page hidden** fades the master output to silence with a 60 ms `setTargetAtTime` time constant (about 180 ms to reach 95% attenuation), while keeping the AudioContext and continuous sources running. Returning to a visible page restores the current mute/volume setting with a 25 ms time constant, without requiring another gesture or restarting sources. This mirrors Night Shift's visibility policy without an abrupt tab-switch cut.
- **Global mute** is an explicit user preference and remains independent of all the above.

The adapter owns the mapping from yaPDP's existing pause, visibility and power signals to these engine operations. The engine owns the actual node state and transitions.

### 3.6 Spatialization boundary

The engine must not depend on Three.js, SVG coordinates, DOM geometry or a particular room model.

For the first 2D implementation, each named bus has a normalized pan value supplied through `setBusPan()`. A future 3D presentation can provide per-device position/orientation through a separate spatial adapter. The engine should be able to accept a spatial descriptor without knowing where it came from.

Night Shift's `StereoPannerNode` plus distance attenuation is a useful simple baseline, not a requirement to import its camera calculations. HRTF/3D positioning is explicitly outside this phase.

### 3.7 Event boundary

Sound producers report **what happened**, not how to play it. The adapter translates events to engine calls.

Initial event vocabulary should cover existing yaPDP behaviour:

| Event | Example payload | Audio intent |
|---|---|---|
| `machine.power` | `{ on }` | Start/fade machine ambience and drive state |
| `machine.runState` | `{ state }` | Adjust ambience level where appropriate |
| `terminal.key` | `{ unit }` | Per-terminal key click if enabled and supported |
| `terminal.bell` | `{ unit }` | Terminal/teletype bell |
| `teletype.print` | `{ unit, mode }` | Model 33 punch/print feedback |
| `teletype.lineFeed` | `{ unit }` | Paper/line-feed sound |
| `printer.activity` | `{ device, active }` | Start/stop LP11 continuous print sound |
| `printer.paperFeed` | `{ device, kind }` | Paper feed or form-feed effect |
| `printer.paperTear` | `{ device }` | Paper tear effect |
| `tape.transport` | `{ device, active, direction }` | Reader/punch transport loop |
| `drive.seek` | `{ device, trackDelta, stroke }` | Rate-limited seek effect |
| `drive.transfer` | `{ device, operation, position, byteCount }` | Read/write mechanics and transfer transient |
| `panel.switch` | `{ control, action }` | Switch/latch feedback |

This table is a semantic boundary, not a mandate to add a general-purpose event bus. A small adapter with explicit methods is preferable to a generic event framework unless the implementation demonstrates a real need for one.

Events must be emitted at meaningful state transitions or physical actions, not inferred from DOM animation frames. High-rate telemetry (for example disk transfers) may be aggregated and rate-limited by the adapter. The current disk activity recipe also applies a 75 ms per-physical-drive admission interval: rapid same-drive transfers are suppressed, while a seek may supersede a recent transfer; consecutive seeks remain rate-limited. Different drives have independent limits. This bounds transient layering without changing guest I/O or controller timing. The audio subsystem must never affect emulation timing.

## 4. Initial module design

Keep the first implementation deliberately small. Suggested responsibility split:

```text
src/audio/
  audio-engine.js       AudioContext, graph, buses, lifecycle, public API
  audio-drive.js        Per-drive spindle motors, coast-down and activity synthesis
  audio-assets.js       Asset loading/decoding and buffer cache
  audio-effects.js      Shared one-shot synthesis primitives
  audio-ambient.js      PSU hum and fan layers
  audio-peripherals.js  Model 33, LP11, paper tape and terminal sound recipes
  machine-audio.js      Browser-side mapping from yaPDP state/events to audio
```

This is a responsibility map, not a requirement to create empty files or split every sound into its own module. Start with the smallest set that keeps the engine testable. Avoid one file per device until complexity warrants it.

The engine should expose a narrow API to the adapter. Sound recipes may be internal modules that receive the engine's context/bus helpers; they must not create their own contexts or connect directly to `destination`.

## 5. Migration plan

Migrate in controlled slices, keeping the emulator audible and testable after each one:

1. **Foundation:** implement the engine, buses, master gain/limiter, mute, gesture unlock, visibility/pause lifecycle and deterministic disposal. Add unit tests with a fake Web Audio implementation.
2. **Ambient:** move `hum.js` synthesis into the engine's ambient recipe. Preserve the existing CONFIG `hum` behaviour and machine power/run-state distinction.
3. **Terminal feedback:** move VT100 key click and bell helpers from `pdp11-app.js` into the engine. Preserve per-terminal `keyClick` settings and terminal capability checks.
4. **Model 33 and LP11:** route the existing G60 samples and continuous whirr through the common graph. Preserve independent overlapping playback, the short stop debounce for print bursts, and the difference between Model 33 character pacing and LP11 throughput.
5. **Paper tape and operator controls:** migrate tape reader/punch and panel switch sounds, then remove direct playback from device/UI modules.
6. **Disk/tape drive sound:** disk read/write commands emit one browser-side activity notification per guest transfer (including across asynchronous cache-miss continuation); transfer/seek transients and a per-drive spindle loop are routed through `drives`. A confirmed disk medium starts its spindle on the first actual guest access, not on assignment alone. Eject/media replacement stops the old motor; QuickBoot starts a new mechanical generation and stops all old motors, while an ordinary CPU RESET preserves rotation.

### Disk spindle lifecycle

The browser machine layer delegates media and motor lifecycle to `src/devices/drive-mechanics.js`, a Web-Audio-independent state model. It tracks confirmed media identity, first access, desired motor state and the current configuration generation for each physical drive (`rkN`, `rpN`, `rlN`, `raN`). The Audio Engine owns only the corresponding continuous source. The loop is keyed by physical drive identity, so two drives run independently and repeated access cannot layer duplicate motors.

Assigning or mounting a medium confirms its presence but does not start the motor. The first guest read/write records access; if the lazy image has not arrived yet, that access remains pending until the same medium is confirmed by its bytes or manifest. An empty or missing drive stays silent. Replacing/ejecting media clears the old access latch and coasts down its motor. A pending desired motor state survives a locked AudioContext and is reconciled on the next gesture unlock.

QuickBoot is a configuration boundary: it advances the mechanics generation, stops every running spindle and clears all first-access latches, while retaining confirmed media in unchanged drives. Ordinary PDP-11 RESET is not a configuration replacement and does not stop a rotating disk. A page reload creates a fresh mechanics model; restored media remain stopped until the first guest access.

The sound has an approximately 1.6-second audible spin-up: pitch and level ramp from startup to a steady low mechanical hum with a restrained filtered-noise component. On unmount, the motor now enters an approximately 3.8-second coast-down: the fundamental and harmonic frequencies fall while their levels and the filtered-noise bed decay. The source remains alive for the full coast-down rather than being stopped after a short fade. A renewed motor request during this interval cancels the pending stop and ramps the same motor back to nominal speed without layering a second loop. These timings and family profiles are sound-design approximations, not measured RPM or acoustic recordings. No historical spindle recording is currently asserted.

**Spin-up is not yet an I/O delay.** Guest reads and writes continue through the existing controller and DiskService timing. The current mechanics model records media presence and access, while Audio Engine ramps remain presentation-only. It deliberately has no browser timer and does not assert NOT READY or wait for controller readiness. A future timing model can extend the same drive state with explicit spin-up/ready and coast-down phases advanced by emulated time; guest-visible delays must be calculated in the device/controller layer, independently of Web Audio.

Do not combine this work with a Worker migration, a 3D scene, or a broad device-model refactor. The event boundary is deliberately transport-neutral, so a future Worker can deliver the same events without changing sound recipes.

## 6. Acceptance criteria

The Audio Engine is ready to replace the current fragmented implementation when all of the following hold:

- The browser application creates at most one AudioContext for yaPDP audio.
- No device model or headless module references `Audio`, `AudioContext`, `HTMLAudioElement` or `AudioNode`.
- All audible sources route through named buses and the master stage.
- Global volume controls every active source through the master gain; global mute remains independent and unmute restores the configured level without replaying missed one-shots.
- Per-terminal key-click preferences and the ambient `hum` preference remain intact.
- Model 33 and LP11 playback can overlap without cutting one another off; LP11 whirr start/stop does not regress at short print-burst boundaries.
- Pause, page visibility, machine power and global mute have distinct, tested behaviour.
- Audio failures never stop CPU execution, device I/O, state save/restore or headless tests.
- Repeated start/stop/unlock and teardown do not leak loops, timers, nodes or contexts.
- Existing browser and E2E tests remain green; audio-specific tests cover the lifecycle and event mapping.

## 7. Explicit non-goals for this phase

- Worker conversion or changes to CPU execution architecture.
- Three.js, 3D room geometry, camera-based spatialization or HRTF.
- Night Shift story/voice/dialogue systems.
- Replacing historically useful recordings with synthesis merely for architectural purity.
- Rewriting device models to know about audio.
- A generic plugin/event framework or a sound-editor UI.

## 8. Open design questions for review

These should be resolved against the actual sound assets and listening tests before final tuning:

1. Which existing samples should remain recordings, and which sounds benefit from synthesis?
2. Should hidden-page handling suspend the AudioContext immediately or after a short fade/grace period?
3. Which machine pause states should stop all mechanical loops, and which operator sounds remain available?
4. Which disk/tape telemetry is sufficiently meaningful to drive seek and transport sounds without inventing motion?
5. What default bus levels and limiter settings produce a balanced machine-room mix on typical desktop speakers and headphones?

The contract above intentionally fixes ownership, lifecycle and routing now while leaving timbre, gain values and optional spatial behaviour open to measurement and listening.

## 9. Implementation progress

The implementation on `integrate/audio-engine` establishes one shared browser audio graph and routes the existing sound producers through it:

- `src/audio/audio-engine.js`: one lazy AudioContext, named buses with restrained stereo positioning (peripherals left, drives right, ambience centered), master gain/compressor, cached noise and decoded asset buffers, overlapping sample playback, buffer-backed loops, gesture unlock, visibility-aware master muting and disposal.
- `src/audio/audio-drive.js`: per-drive spindle motors, coast-down/restart handling and family-specific read/write/seek activity synthesis; installed onto the shared engine without owning another context.
- `src/devices/drive-mechanics.js`: Web-Audio-independent per-drive media/access/motor state, including QuickBoot generations and pending first access during lazy image loading.
- `src/audio/audio-bootstrap.js`: the browser composition root creates the single `window.yapdpAudio` instance after the engine and drive capabilities load; importing the engine constructor has no singleton-creation side effect.
- `src/hum.js`: PSU/fan ambience runs as a recipe on the `ambient` bus; the module no longer owns an AudioContext or polls `resume()`.
- VT100 key click in `src/pdp11-app.js`: uses the shared `terminals` bus while preserving per-terminal CONFIG and capability checks.
- `src/g60printer.js`: Model 33 punch/print/line-feed samples and LP11 whirr use decoded buffers on the shared `peripherals` bus; the 150 ms whirr stop debounce and independent overlapping punch events are preserved.
- `src/devices/lp11.js`: paper-feed and paper-tear effects use the shared asset path.
- Front-panel rotary and momentary switch clicks, Model 33 reader ratchet/punch sounds, and the VT52/VT100 bell in `src/pdp11-app.js` are synthesized through the `panel`, `peripherals` and `terminals` buses. No recipe connects directly to the destination.
- The paper-tear, POWER LOCK and ASR punch-button recordings now use cached `AudioBuffer` playback rather than `HTMLAudioElement`.
- Global mute and the CONFIG percentage volume synchronize the engine's master gain independently.
- `tests/audio-engine.test.js` covers engine lifecycle, caching, overlap, loops and disposal. `tests/audio-routing.test.js` guards the ownership boundary by rejecting new direct Web Audio/HTML Audio producers outside the engine.
- Disk read/write activity from RK11, RP11, RL11 and UDA50 passes through the shared `DiskService` host seam into a procedural per-transfer sound on the `drives` bus. A continuation token prevents duplicate sounds when a cache miss resumes the same guest command; the core remains Web-Audio-agnostic. RK11/RP11/RL11 control blocks now expose their physical track byte span, and all four controller families expose a stable physical drive ID. The browser adapter therefore derives seek-distance classes from actual track crossings where geometry exists, while keeping seek history independent for two drives even when they use the same image URL. UDA50 has no CHS geometry in the current model and deliberately falls back to 512-byte logical-block steps. The transfer transient is layered from a filtered head/medium contact burst and a low mechanical body; a real track change adds a separate family-profiled actuator sweep and carriage noise. RK, RP, RL and RA have distinct sound-design resonances. The event carries the signed track delta, physical drive ID and byte count; staying on the same track does not fabricate a seek. This remains procedural sound design, not a measured recording or a controller-timed seek simulation.
- A continuous spindle loop is maintained per physical RK/RP/RL/RA drive. A confirmed mount alone leaves it stopped; the first guest read/write starts it. If that first access precedes a lazy image fetch, the access is held pending until the same medium is confirmed. Media replacement/eject stops the old motor; QuickBoot advances the mechanics generation, stops every old spindle and clears first-access latches, while CPU RESET preserves rotation. A page reload creates fresh stopped mechanics. The loop has an audible ~1.6 s spin-up ramp and a family-specific approximation. It is intentionally **not** a guest-visible readiness delay: no controller or DiskService timing has been changed, so the first transfer is not held back pending spin-up.
- Host pause is now connected to the spindle sound lifecycle through `EmulationControl`: active drive sources stop immediately while the desired motor state remains separate from media state. On resume, still-desired motors are recreated once; mount/eject transitions during pause remain authoritative. `tests/audio-engine.test.js` covers stop-now, deferred motor requests, idempotent resume and unmount-during-pause; `tests/audio-bootstrap.test.js` pins the production pause-handler registration and bootstrap ordering.

This completes the migration of the legacy sound producers identified in the current codebase. The one-context architecture is enforced at source level and covered by the audio-engine and audio-routing tests; the repository CI runs the unit suites on Node 20/22 and the dependent E2E jobs. Listening checks remain important for timbre, balance and the interaction of fast tape/punch events.
