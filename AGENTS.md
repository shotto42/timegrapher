# Timegrapher development guide

Timegrapher measures mechanical watch timing from microphone audio in a local browser. It supports Windows, macOS, and Linux. The built-in demo generates synthetic watch audio and runs it through the same analyzer as live capture. See [README.md](README.md) for the user workflow and platform requirements.

## Run and test

- Use Node.js 20 or later. The project uses native ES modules (`.mjs`) with no package dependencies or build step.
- `npm start` starts the server and opens the default browser. Use `node server.mjs` to start without opening a browser, then visit `http://127.0.0.1:47861/`. `TIMEGRAPHER_PORT` overrides the port.
- `npm test` runs the full suite using Node's built-in test runner. Run one file with `node --test test/trace.test.mjs`, substituting the relevant file from the verification table below. In Windows PowerShell, use `npm.cmd` if the PowerShell shim is blocked.
- `npm run launcher` regenerates the current platform's desktop launcher in the project folder. The launcher embeds local paths, so regenerate it after moving the project. The launcher source is `create-launcher.mjs`.

## Where to make changes

| Area | Entry points |
| --- | --- |
| UI, measurement sessions, and device selection | `app/index.html`, `app/styles.css`, `app/app.mjs` |
| Microphone PCM capture | `app/microphone-input.mjs` (direct), `app/capture.mjs` (Web Audio), `app/input-clock.mjs` (clock calibration) |
| Transient detection, beat tracking, rate, and beat error | `app/analyzer.mjs` (`WatchAnalyzer`, `findUnlockingTiming`) |
| Lift pulse detection and amplitude | `app/analyzer.mjs` (`findLift`, `measureAmplitude`) |
| Synthetic watch audio and reference values | `app/demo.mjs` (`createWatchAudio`, `DEMO`) |
| Timing trace and oscilloscope | `app/trace.mjs` (phase plot), `app/scope.mjs` (waveform, markers, and display scale), `renderScope` in `app/app.mjs` (scale across frames) |
| Optional system microphone gain | `app/system-gain.mjs` (browser client), `gain/http.mjs` (local API), `gain/controller.mjs` (session and gain policy), `gain/platform.mjs` (OS adapters) |
| Local HTTP server and browser startup | `server.mjs`, `open-browser.ps1`, `Start Timegrapher.cmd`, `start-timegrapher.sh` |

## Behavior to preserve

- Feed ordered mono PCM into `WatchAnalyzer` at the rate used to generate or capture the samples. Direct microphone capture uses sample positions and estimates clock drift from stable packet timestamps. The Web Audio fallback uses the `AudioContext` sample clock and a silent worklet. Capture requests that echo cancellation, noise suppression, and browser auto gain be disabled.
- Detection and waveform display use the same 3–12 kHz band-pass, with 0 to +0.2 dB passband gain and nominal 24 dB/octave roll-off on each side. Track repeatable unlocking clicks separately for tick and tock. Show **timing settling** while the first-click rate fit is still gathering data and **impact timing** when the rate relies on corresponding later impacts.
- Rate is in seconds per day and is positive when the watch gains time. Beat rate is in vibrations per hour, beat error and trace phase are in milliseconds, and amplitude is in degrees. Trace timestamps are in seconds. The timing trace spans 24 seconds horizontally and 5 ms vertically, with rising strands for a fast watch. Trace kinds `0` and `1` are tick and tock, and `2` marks outliers.
- Show the filtered waveform before lock. For a triggered pair, place the tick reference at 0 ms and label measured, impact-based, aligned, and estimated positions accurately. Estimated positions are for display only. Preserve both extrema per pixel column so narrow clicks remain visible.
- Tick and tock share a linear oscilloscope scale. `nextScopeReference` follows the stronger peak within 20 ms of either marker and smooths changes using elapsed audio time. Update the scale once per new waveform, reuse it on resize, hold it through silence, and reset it for a new analyzer. Limit background magnification in preview while allowing faint detected beats to fill the scope. Apply this gain only when drawing the waveform.
- Amplitude is a Swiss lever estimate from the beat period, selected lift angle, and measured interval from unlocking to locking. Look for recurring lift intervals over the latest 10 seconds of the lock. Check agreement when both strands are regularly observed. A single observed strand requires stronger evidence. Envelope rises in the wider and narrower bands can resolve a middle impulse merged with the unlocking click or identify a faint locking click. Confirm a fresh rise when using a merged middle impulse as evidence for locking. Leave amplitude unavailable during clipping or when the lift interval is ambiguous, even if timing is locked.
- A brief signal gap holds the last readings until the beat returns or the lock expires. Stopping a session manually keeps the readings visible. Changing the selected microphone during capture starts a new session.
- Keep the server bound to `127.0.0.1` and preserve its Host and same-origin gain request checks. Add new browser assets to the explicit route map in `server.mjs`. Audio analysis stays in the browser, and gain requests carry session data and peak summaries.
- Keep automatic gain optional. Match the captured track label and device role to a unique OS input. Serialize gain operations and preserve channel balance. Restore the original level when a session ends or expires if the app changed it and the user has left it at the app's last setting. Windows uses Core Audio through `gain/windows.ps1` and `gain/WindowsMicrophone.cs`. macOS uses `gain/macos.swift` and needs Apple's Command Line Tools for gain. Linux tries `pactl` first and falls back to `pw-dump` and `wpctl`.

## Verify changes

| Test file | What it checks |
| --- | --- |
| `test/analyzer.test.mjs` | Synthetic readings at 44.1 and 48 kHz, filtered waveforms, noisy and missing beats, merged and faint lift pulses, ambiguous locking clicks, lock recovery, and trace timing. |
| `test/capture.test.mjs` | Worklet sample order, direct PCM capture, sample rates, and gaps. |
| `test/input-clock.test.mjs` | Clock drift, timestamp jitter and jumps, and corrections to the rate and trace slope. |
| `test/trace.test.mjs` | Fixed trace scale, relative tick and tock heights, gradual scope gain, faint beats, silence, and off-beat knocks. |
| `test/gain.test.mjs` | Device matching, serialized system gain changes, channel balance, manual changes, and restoration using fake devices. |

- Always verify measurement changes with live audio or a recording from the watch under test. Compare readings before and after the change on the same captured audio. Check the affected reading, tick and tock references, rate, and beat error. Use a reference timing machine to assess absolute accuracy.
- For UI changes, start the app and select **Demo**. Startup first requests the microphone and falls back to the demo if it is unavailable or access is denied. With the default settings, expect 28,800 vph, a rate near +12.4 s/day, amplitude near 284°, and a displayed beat error of 0.5 ms. Check for two rising trace strands, distinct tick and tock pulses in the scope, and the behavior of the controls you changed.
- For live capture changes, use a current browser with microphone access. Check start, stop, and switching the selected input during a measurement.
- For system gain changes, run the fake-device tests and check the affected native adapter on its OS with a microphone that exposes writable gain. Verify restoration after stopping and preservation of a manual level change.
