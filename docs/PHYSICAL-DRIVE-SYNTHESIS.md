# Experimental physical disk-drive synthesis

This document describes the listening experiment on
`experiment/physical-drive-synthesis`. It is deliberately separate from the
main audio-engine design because its purpose is to decide whether procedural
drive sounds can be made sufficiently convincing before choosing a sample-based
replacement.

## Motivation

The previous transfer recipe combined broadband noise, triangle/sawtooth
oscillators and relatively sharp envelopes. It was easy to recognize as a
synthetic effect: bright, rattly and too much like a generic UI sound.

This experiment changes the synthesis strategy rather than merely retuning
those effects. A short, spectrally softened excitation is used to excite a
small bank of damped resonant modes. The modes stand in for the mechanical
response of the head/medium assembly, actuator and drive frame.

## Model

- **Transfer excitation:** a short noise burst is low-pass filtered before it
  reaches the output. Read and write operations have slightly different
  excitation levels and spectral cutoffs.
- **Structural response:** low-frequency sine modes ring down with independent
  decay times. This is a deliberately small modal model, not a full physical
  simulation.
- **Seek/carriage movement:** a longer, low-passed force pulse scales with the
  track distance. It excites a lower set of modes than the transfer transient.
- **Settling:** a quiet second modal excitation marks the end of carriage
  travel. It is intentionally rounded rather than represented as a sharp
  click.
- **Drive families:** RK, RP, RL and RA have separate mode frequencies,
  excitation cutoffs and decay times. These are sound-design hypotheses, not
  measured acoustic or modal data for the actual DEC mechanisms.
- **Direction:** a very small detuning differentiates reverse and forward
  movement without pretending that the emulator knows the physical actuator's
  exact directional response.

The continuous spindle implementation is unchanged in this experiment. Its
mount/unmount lifecycle and per-drive independence remain as before.

## What this experiment is testing

The hypothesis is that the perceived harshness came primarily from the
excitation and waveform choices, not from procedural synthesis itself. The
new model should sound softer and more mechanically integrated with the
continuous spindle, with less audible broadband click energy and no buzzy
sawtooth servo sweep.

The model does **not** claim to reproduce measured RK05/RP04/RL01/RL02
recordings. In particular, its mode frequencies and decay constants have not
been fitted to recordings or service measurements. It is a controlled
listening prototype.

## Manual listening protocol

Use the branch in the browser and compare the same scenarios at the same
volume:

1. Mount RK05 and RP media separately; listen to the steady spindle first.
2. Run repeated reads that remain on one track.
3. Run a workload that causes short seeks, then one with larger track jumps.
4. Repeat with writes and with reverse track movement where the workload allows.
5. Compare RK, RP and RL; judge whether their character differs without any
   family sounding like a pitch-shifted copy of another.
6. Listen to two mounted drives at once and verify their sounds remain
   independent.

The critical question is not whether the sound is louder or more noticeable.
It is whether the transient feels like a damped mechanical event occurring
inside the already-running drive, rather than a separate electronic effect.

## Automated coverage

`tests/audio-engine.test.js` verifies that the drive recipe creates modal
sine oscillators and uses low-pass filtering for mechanical excitation. The
existing tests continue to cover the public drive activity API, drive-family
routing and independent spindle lifecycle. Automated tests cannot establish
acoustic plausibility; a human listening check is required.

## Decision after listening

If this still sounds artificial, do not keep adding layers or raising gain.
The next sensible comparison is a sample-based or hybrid model using recordings
with known reuse permissions. Keep the event mapping, per-drive identity and
Audio Engine ownership boundary regardless of which rendering method wins.
