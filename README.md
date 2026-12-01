# Timegrapher

Timegrapher uses a microphone to measure how much a mechanical watch gains or loses per day. It also measures beat rate and beat error, estimates balance amplitude, and shows the sound of each tick and tock. It runs locally on Windows, macOS, and Linux. Your browser processes the audio on your computer.

## Quick start

1. Install Node.js 20 or later and use a current browser with microphone support. [Download Node.js](https://nodejs.org/en/download)
2. Clone this repository or choose **Code → Download ZIP** on GitHub and extract it. Open a terminal in the folder containing `package.json`.
3. Start the app. It has no package dependencies or build step.

   ```sh
   npm start
   ```

The app opens in your default browser. If the browser stays closed, open [Timegrapher on this computer](http://127.0.0.1:47861/). Keep the terminal open while measuring. Press **Ctrl+C** there to shut down the server.

**Try it without a watch.** Select **Demo** or decline the microphone prompt at startup. The demo sends synthetic audio through the same analyzer as a real watch. With the default settings, expect **28,800 vph**, a rate near **+12.4 s/day**, amplitude near **284°**, and a displayed beat error of **0.5 ms**. The rising strands in the screenshot show the gain, and the oscilloscope shows the individual clicks within each beat.

![Timegrapher demo showing a watch gaining 12.4 seconds per day, two rising timing strands, and separate tick and tock waveforms.](docs/timegrapher-demo.jpg)

<details>
<summary>Desktop launchers and other ways to start</summary>

On Windows, double-click **Start Timegrapher.cmd** in the project folder. If PowerShell blocks `npm`, use `npm.cmd start`. On macOS or Linux, you can run `sh start-timegrapher.sh`.

Run `npm run launcher` in your own copy to create a shortcut with the watch icon. It creates `Timegrapher.lnk` on Windows, `Timegrapher.app` on macOS, or `Timegrapher.desktop` on Linux. Regenerate the launcher if you move the project or change the Node.js installation path.

</details>

## Measure a watch

1. Place the watch close to the microphone in a quiet spot and keep it still. A contact microphone or a piezo pickup with a suitable audio interface can help isolate faint ticks.
2. Allow microphone access at startup. If the browser waits for a click, select **Start measurement**. To switch from the demo, select **Microphone**, then **Start measurement**. Use **Microphone input** to select your pickup. Changing inputs during a measurement starts a fresh session.
3. Leave **Expected beat rate** on **Auto detect**, or select the movement’s nominal beat rate. Set **Lift angle** to the value specified for your caliber. The default is **52°**, and **Custom angle…** accepts values from 10° to 90° in 0.1° steps.
4. Wait for **Steady watch signal** and let the rate settle. A brief interruption holds the last readings. If the beat does not return, the readings clear. Choose **Stop measurement** to end capture and keep the readings visible.

| Reading | How to read it |
| --- | --- |
| **Rate** (s/day) | A positive value means the watch gains time. A negative value means it loses time. |
| **Beat rate** (vph) | Vibrations per hour. At 28,800 vph there are eight beats per second, counting both ticks and tocks. |
| **Beat error** (ms) | How far the tock falls from halfway between two ticks. A value near zero means the alternating beats are evenly spaced. |
| **Amplitude** (°) | Estimated angle the balance swings from its center position. For a Swiss lever escapement, the app uses the selected lift angle and the measured time from the unlocking click to the locking click. |

**Lift pulses unresolved** means the app can track a beat but has too little evidence to identify the lift interval. The analyzer compares recurring click patterns across beats to resolve overlapping or faint clicks. When the signal clips or the interval stays ambiguous, amplitude shows a dash. If the interval stays unresolved, try repositioning the watch or pickup to make the individual clicks clearer.

![Live microphone measurement showing +3.2 s/day, 268° amplitude, 0.2 ms beat error, and 21,600 vph, with the timing trace and tick and tock waveforms.](docs/timegrapher-real-watch.jpg)

### Reading the charts

**Timing trace.** Gold dots are ticks, blue dots are tocks, and gray dots are outliers. The chart shows the last 24 seconds on a fixed 5 ms vertical scale. Rising strands mean the watch is fast, falling strands mean it is slow, and the two strands overlap when beat error is near zero. The footer compares detected beats with the expected count.

**Oscilloscope.** The scope shows 3–12 kHz filtered audio as soon as samples arrive. Once it finds a pair, the tick anchors the display at 0 ms. Plain **Tick** and **Tock** labels mark measured clicks. The **impact** suffix marks a later impact, **ref.** marks a position aligned from a measured impact, and **est.** marks an estimate used to position the waveform. Both beats share one vertical scale so you can compare their heights. The scale adjusts gradually to peaks around the markers. This display adjustment is independent of the microphone volume.

### Optional microphone gain

Enable **Automatic input gain** in **Microphone** mode to let Timegrapher adjust the selected input’s system volume. It is off by default. It reduces gain near clipping and raises it gradually for recurring faint beats. The current system level appears beside the switch. When you stop or turn the option off, Timegrapher restores the original level if the input is still at the app’s last setting. A manual volume change takes precedence.

| Platform | Requirements for automatic input gain |
| --- | --- |
| Windows | Core Audio and the included Windows PowerShell. |
| macOS | A writable Core Audio input and Apple’s Command Line Tools (`xcode-select --install`). |
| Linux | `pactl` for PulseAudio or PipeWire’s PulseAudio compatibility layer, or `pw-dump` and `wpctl` for PipeWire with WirePlumber. |

Fixed-gain microphones can still measure a watch. If the input clips even at a lower system volume, reduce the gain on the pickup or audio interface.

## Measurement notes

- **Beat detection.** The analyzer learns the unlocking click of the tick and tock separately. The rate shows **timing settling** while the analyzer is gathering enough first-click observations for the rate fit. When only later impacts are reliable, it matches corresponding impacts and labels the rate **impact timing**.
- **Timing accuracy.** The footer shows the active microphone, sample rate, and capture method. **Direct microphone** capture uses audio sample positions and checks timestamps for clock drift. **Input clock measured** means the app has a stable estimate from at least 30 seconds of timing data and is applying it. The **Web Audio** fallback uses the browser’s audio clock. A clock error of 12 parts per million shifts the rate by about one second per day.
- **Reference measurements.** Compare readings with a reference timing machine to assess accuracy on a particular watch. For background on lift angle, amplitude, and beat error, see [Witschi’s watch measurement training course (PDF)](https://www.javiergutierrezchamorro.com/wp-content/uploads/2022/06/amplitud_lift_angle_beat_error_witschi_training_course.pdf).

## Development

Run `npm test` from the project folder, or `npm.cmd test` in Windows PowerShell. For the source map, focused tests, and hardware checks, see the [development guide](AGENTS.md).
