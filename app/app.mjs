import { BEAT_RATES, TRACE_SECONDS, WatchAnalyzer } from './analyzer.mjs';
import { createWatchAudio } from './demo.mjs';
import { openMeasurementContext } from './input-clock.mjs';
import { openDirectMicrophone } from './microphone-input.mjs';
import { drawScope, nextScopeReference } from './scope.mjs';
import { startSystemGain } from './system-gain.mjs';
import { drawTrace } from './trace.mjs';

const byId = id => document.getElementById(id);
const demoButton = byId('demo-source');
const liveButton = byId('live-source');
const runButton = byId('run');
const micSelect = byId('microphone');
const beatSelect = byId('target-beat-rate');
const angleSelect = byId('lift-angle');
const angleInput = byId('custom-angle');
const gainToggle = byId('auto-gain');
const canvas = byId('trace');
const scopeCanvas = byId('scope');
const format = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });
const decimal = new Intl.NumberFormat(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const signed = new Intl.NumberFormat(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1, signDisplay: 'exceptZero' });
const media = navigator.mediaDevices;

let mode = 'live';
let session = null;
let analyzer = null;
let drawnWaveform;
let scopeReferencePeak;
let scopeReferenceTime;
let errorMessage = '';
let knownInputs = [];
let enumeration = 0;
let liftAngle = Number(angleSelect.value);

for (const rate of BEAT_RATES) beatSelect.add(new Option(`${format.format(rate)} vph`, String(rate)));

function createAnalyzer(sampleRate) {
  scopeReferencePeak = undefined;
  scopeReferenceTime = 0;
  return new WatchAnalyzer(sampleRate, { beatRate: Number(beatSelect.value), liftAngle });
}

function closeAudio(current) {
  current.gain?.stop();
  current.captureAbort?.abort();
  clearInterval(current.timer);
  current.stream?.getTracks().forEach(track => track.stop());
  current.node?.disconnect();
  current.source?.disconnect();
  if (current.context && current.context.state !== 'closed') current.context.close().catch(() => {});
}

function stop({ keepReading = true } = {}) {
  const previous = session;
  session = null;
  if (previous) closeAudio(previous);
  if (!keepReading) analyzer = null;
}

function begin() {
  stop({ keepReading: false });
  errorMessage = '';
  session = { phase: 'pending', processed: false, description: '' };
  render();
  return session;
}

function startDemo(description = 'Synthetic watch signal') {
  const current = begin();
  current.description = description;
  const sampleRate = 48000;
  const audio = createWatchAudio(sampleRate);
  analyzer = createAnalyzer(sampleRate);
  current.phase = 'running';
  let previous = performance.now();
  current.timer = setInterval(() => {
    const now = performance.now();
    const size = Math.round(Math.min(110, now - previous) * sampleRate / 1000);
    previous = now;
    consume(audio(size));
  }, 42);
  render();
}

async function refreshInputs() {
  const generation = ++enumeration;
  try {
    const devices = await media?.enumerateDevices();
    if (generation !== enumeration || !devices) return;
    const microphones = devices.filter(device => device.kind === 'audioinput' && device.deviceId && device.deviceId !== 'default');
    if (microphones.length || devices.some(device => device.kind === 'audioinput' && device.label)) knownInputs = microphones;
    const selected = micSelect.value;
    micSelect.replaceChildren(new Option('System default', ''));
    knownInputs.forEach((device, index) => micSelect.add(new Option(device.label || `Microphone ${index + 1}`, device.deviceId)));
    if (selected && !knownInputs.some(device => device.deviceId === selected)) micSelect.add(new Option('Previously selected input', selected));
    micSelect.value = selected;
    byId('microphone-hint').textContent = knownInputs.some(device => device.label)
      ? 'Available audio inputs on this computer.' : 'Start a microphone session to reveal input names.';
  } catch {
    byId('microphone-hint').textContent = 'Your browser could not list audio inputs.';
  }
}

function microphoneError(error) {
  switch (error.name) {
    case 'NotAllowedError': return 'Allow microphone access in your browser and system settings, then try again.';
    case 'NotFoundError':
    case 'OverconstrainedError': return 'Input unavailable. Connect a microphone or select System default.';
    case 'NotReadableError': return 'Could not open the microphone. Check whether another app is using it.';
    default: return 'Could not start audio capture. Try a different input or browser.';
  }
}

function fail(current, message) {
  if (session !== current) return;
  stop({ keepReading: false });
  errorMessage = message;
  render();
}

async function startMicrophone({ startup = false } = {}) {
  const current = begin();
  function unavailable(message) {
    if (session !== current) return;
    if (startup) {
      mode = 'demo';
      startDemo(`Synthetic watch signal · ${message}`);
    } else fail(current, message);
  }
  if (!media?.getUserMedia) {
    unavailable('Microphone capture requires a current browser and the local Timegrapher address.');
    return;
  }

  try {
    const audio = { channelCount: 1, echoCancellation: false, autoGainControl: false, noiseSuppression: false };
    let deviceId = micSelect.value;
    const inputs = [deviceId];
    for (const input of inputs) {
      if (session !== current) return;
      deviceId = input;
      if (deviceId) audio.deviceId = { exact: deviceId };
      try {
        current.stream = await media.getUserMedia({ audio, video: false });
        break;
      } catch (error) {
        const unavailableInput = ['NotFoundError', 'NotReadableError', 'OverconstrainedError'].includes(error.name);
        if (!startup || !unavailableInput || session !== current) throw error;
        if (!deviceId) {
          await refreshInputs();
          inputs.push(...knownInputs.map(device => device.deviceId).filter(id => id !== 'communications'));
        }
        if (input === inputs.at(-1)) throw error;
      }
    }
    if (session !== current) {
      closeAudio(current);
      return;
    }

    const track = current.stream.getAudioTracks()[0];
    if (startup && deviceId) micSelect.value = deviceId;
    const role = !deviceId ? 'default' : deviceId === 'communications' ? 'communications' : 'explicit';
    current.input = { label: track.label, role };
    const settings = track.getSettings();
    current.processed = Boolean(settings.echoCancellation || settings.autoGainControl || settings.noiseSuppression);
    track.addEventListener('ended', () => fail(current, 'Microphone disconnected. Select an input and start again.'));
    refreshInputs();

    current.captureAbort = new AbortController();
    const input = await openDirectMicrophone(track, current.captureAbort.signal);
    if (session !== current) return;
    if (input) {
      current.description = `${track.label || 'Microphone'} · ${format.format(input.sampleRate)} Hz · direct microphone`;
      analyzer = createAnalyzer(input.sampleRate);
      current.phase = 'running';
      updateGain(current);
      render();
      const ended = () => fail(current, 'Audio capture stopped. Start a new measurement.');
      void input.run((samples, firstSample, scale) => {
        if (session !== current) return;
        current.clockScale = scale;
        analyzer.clockScale = scale ?? 1;
        consume(samples, firstSample);
      }).then(ended, ended);
      return;
    }

    if (!globalThis.AudioContext || !globalThis.AudioWorkletNode) {
      unavailable('Microphone capture requires a current browser and the local Timegrapher address.');
      return;
    }
    current.context = openMeasurementContext(settings.sampleRate);
    current.description = `${track.label || 'Microphone'} · ${format.format(current.context.sampleRate)} Hz · Web Audio`;
    await current.context.audioWorklet.addModule('/capture.mjs');
    if (session !== current) return;

    current.source = current.context.createMediaStreamSource(current.stream);
    current.node = new AudioWorkletNode(current.context, 'microphone-capture', { outputChannelCount: [1] });
    current.node.addEventListener('processorerror', () => fail(current, 'Audio capture stopped. Start a new measurement.'));
    current.node.port.onmessage = ({ data: { firstFrame, samples } }) => {
      if (session !== current || current.phase !== 'running') return;
      current.firstFrame ??= firstFrame;
      consume(samples, firstFrame - current.firstFrame);
    };
    analyzer = createAnalyzer(current.context.sampleRate);
    current.source.connect(current.node);
    current.node.connect(current.context.destination);
    function activate() {
      if (session !== current) return;
      const phase = current.context.state === 'running' ? 'running' : 'ready';
      if (phase === current.phase) return;
      // Render frames stop advancing while the context is suspended.
      if (current.phase === 'running') {
        current.firstFrame = undefined;
        analyzer = createAnalyzer(current.context.sampleRate);
      }
      current.phase = phase;
      updateGain(current);
      render();
    }
    current.context.addEventListener('statechange', activate);
    activate();
    current.context.resume().catch(error => {
      if (error.name !== 'NotAllowedError') unavailable(microphoneError(error));
    });
  } catch (error) {
    unavailable(microphoneError(error));
  }
}

function setText(id, message) {
  const element = byId(id);
  if (element.textContent !== message) element.textContent = message;
}

function setMode(next) {
  if (mode === next) return;
  stop({ keepReading: false });
  mode = next;
  errorMessage = '';
  if (mode === 'demo') startDemo();
  else {
    refreshInputs();
    render();
  }
}

function consume(samples, firstSample) {
  if (!analyzer) return;
  analyzer.push(samples, firstSample);
  if (session?.gain) {
    const input = analyzer.input;
    session.gain.sample(input.blockPeak, samples.length / analyzer.sampleRate, Boolean(analyzer.reading) || input.snr >= 11);
  }
  render();
}

function updateGain(current) {
  if (!current?.input || current.phase !== 'running') return;
  if (gainToggle.checked && !current.gain) {
    current.gain = startSystemGain(current.input, state => {
      current.gainState = state;
      if (session === current) render();
    });
  } else if (!gainToggle.checked && current.gain) {
    current.gain.stop();
    current.gain = null;
    current.gainState = null;
  }
}

function gainDescription(gain) {
  if (gain?.state === 'error') return gain.message;
  if (gain?.state === 'connecting') return 'Connecting to system input gain…';
  if (gain?.state === 'manual') return `System input ${gain.level}% · paused after manual change`;
  if (gain?.state === 'limited') return `System input ${gain.level}% · adjustment limit reached`;
  if (gain) return `System input ${gain.level}% · automatic gain active`;
  return 'Adjusts system microphone volume during measurement.';
}

function renderSignal(reading, input) {
  const meter = byId('input-level');
  const liveLevel = input && session?.phase === 'running';
  const db = liveLevel ? Math.round(20 * Math.log10(input.level)) : -Infinity;
  meter.value = Math.max(meter.min, db);
  setText('level-value', liveLevel ? `${db < meter.min ? '< −66' : db} dBFS` : '— dBFS');

  let state = 'idle';
  let message = 'Ready to measure';
  if (errorMessage) {
    state = 'warning';
    message = errorMessage;
  } else if (session?.phase === 'pending') {
    state = 'searching';
    message = 'Opening audio input…';
  } else if (session?.phase === 'ready') {
    message = 'Microphone ready. Select Start measurement to enable audio.';
  } else if (session?.phase === 'running') {
    if (input?.clipped) {
      state = 'warning';
      message = ['active', 'adjusted'].includes(session.gainState?.state)
        ? 'Input clipping. Automatic gain is adjusting.' : 'Input clipping. Lower microphone gain.';
    } else if (reading?.holding) {
      state = 'searching';
      message = 'Signal interrupted. Holding the last reading.';
    } else if (session.processed) {
      state = 'warning';
      message = 'Device audio processing is active.';
    } else if (reading) {
      state = 'locked';
      message = reading.coverage >= 0.87 && reading.purity >= 0.8 ? 'Steady watch signal' : 'Tracking with interference';
    } else {
      state = 'searching';
      message = analyzer?.time > 5 && input?.snr < 10 ? 'Weak watch signal' : 'Listening for a steady beat…';
    }
  } else if (analyzer) {
    message = 'Measurement stopped';
  }
  byId('signal-message').dataset.state = state;
  setText('signal-text', message);
}

function renderScope(resized = false) {
  const triggered = analyzer?.waveform;
  const waveform = triggered ?? analyzer?.previewWaveform;
  byId('scope-empty').hidden = Boolean(waveform);
  setText('scope-empty', session ? 'Waiting for audio…' : 'Start a measurement to see the waveform.');
  let reference = 'Untriggered';
  if (triggered) {
    const sources = [triggered.tickSource, triggered.tockSource];
    if (sources.includes('estimated')) reference = 'First-pulse position estimated';
    else if (sources.includes('aligned')) reference = 'Aligned from measured impact';
    else if (sources.includes('impact')) reference = 'Triggered on impact';
    else reference = 'Tick triggers at 0 ms';
  }
  setText('scope-mode', `3–12 kHz band-pass · ${reference}`);
  if (!resized && waveform === drawnWaveform) return;
  if (waveform && waveform !== drawnWaveform) {
    scopeReferencePeak = nextScopeReference(waveform, scopeReferencePeak, analyzer.time - scopeReferenceTime);
    scopeReferenceTime = analyzer.time;
  }
  drawScope(scopeCanvas, waveform, scopeReferencePeak);
  drawnWaveform = waveform;
}

function render() {
  const running = Boolean(session);
  const reading = analyzer?.reading;
  const input = analyzer?.input;
  demoButton.setAttribute('aria-pressed', String(mode === 'demo'));
  liveButton.setAttribute('aria-pressed', String(mode === 'live'));
  runButton.dataset.stopped = String(!running || session?.phase === 'ready');
  const label = session?.phase === 'ready' ? 'Start measurement' : session?.phase === 'pending' ? 'Cancel' : running ? (mode === 'demo' ? 'Stop demo' : 'Stop measurement')
    : (mode === 'demo' ? 'Start demo' : 'Start measurement');
  setText('run-label', label);
  setText('rate', reading ? signed.format(reading.rate) : '—');
  const rateCaption = reading?.holding ? 'Last measured rate' : !reading || Math.abs(reading.rate) < 0.05
    ? 'Daily gain or loss' : (reading.rate > 0 ? 'Gaining time' : 'Losing time');
  const timingCaption = reading?.timingSettling ? 'timing settling' : reading?.impactTiming ? 'impact timing' : '';
  setText('rate-caption', timingCaption && !reading.holding ? `${rateCaption} · ${timingCaption}` : rateCaption);
  setText('amplitude', reading?.amplitude != null ? format.format(reading.amplitude) : '—');
  const amplitudeCaption = input?.clipped ? 'Input clipping' : (reading && reading.amplitude == null ? 'Lift pulses unresolved' : 'Balance swing');
  setText('amplitude-caption', amplitudeCaption);
  setText('beat-error', reading?.beatError != null ? decimal.format(reading.beatError) : '—');
  setText('beat-rate', reading ? format.format(reading.beatRate) : '—');
  setText('beat-rate-caption', beatSelect.value === '0' ? (reading ? 'Auto detected' : 'Auto detect') : 'Manual setting');
  const trace = analyzer?.displayedTrace ?? [];
  const traceEnd = analyzer?.traceEnd ?? 0;
  byId('trace-empty').hidden = Boolean(trace.length);
  setText('trace-empty', running ? 'Listening for a steady beat…' : 'Start a measurement to see the timing trace.');
  const detectedBeats = format.format(trace.filter(point => point.kind < 2).length);
  const expectedBeats = reading && Math.round(Math.min(traceEnd, TRACE_SECONDS) * reading.beatRate / 3600);
  setText('trace-count', expectedBeats
    ? `${detectedBeats} of about ${format.format(expectedBeats)} expected beats`
    : `${detectedBeats} detected beats`);
  const description = session?.description || (mode === 'demo' ? 'Synthetic watch signal' : 'Microphone source');
  setText('session-detail', session?.clockScale == null ? description : `${description} · input clock measured`);
  byId('gain-setting').hidden = mode !== 'live';
  setText('gain-detail', gainDescription(session?.gainState));
  renderSignal(reading, input);
  drawTrace(canvas, trace, traceEnd, reading);
  renderScope();
}

demoButton.addEventListener('click', () => setMode('demo'));
liveButton.addEventListener('click', () => setMode('live'));
runButton.addEventListener('click', () => {
  if (session?.phase === 'ready') {
    const current = session;
    current.context.resume().catch(error => fail(current, microphoneError(error)));
  } else if (session) {
    stop();
    render();
  } else if (mode === 'demo') startDemo();
  else startMicrophone();
});
micSelect.addEventListener('change', () => {
  if (session && mode === 'live') startMicrophone();
});
gainToggle.addEventListener('change', () => {
  updateGain(session);
  render();
});
beatSelect.addEventListener('change', () => {
  if (analyzer) {
    analyzer.beatRate = Number(beatSelect.value);
    analyzer.clear();
    analyzer.analyze();
  }
  render();
});
function setLiftAngle(value) {
  liftAngle = value;
  if (analyzer) {
    analyzer.liftAngle = liftAngle;
    analyzer.analyze();
  }
  render();
}
angleSelect.addEventListener('change', () => {
  const custom = angleSelect.value === 'custom';
  byId('custom-angle-field').hidden = !custom;
  if (custom) angleInput.focus();
  setLiftAngle(custom ? angleInput.valueAsNumber : Number(angleSelect.value));
});
angleInput.addEventListener('input', () => {
  if (angleInput.value && angleInput.validity.valid) setLiftAngle(angleInput.valueAsNumber);
});
angleInput.addEventListener('change', () => {
  angleInput.value = liftAngle;
});
media?.addEventListener('devicechange', refreshInputs);
window.addEventListener('pagehide', () => stop());
window.addEventListener('pageshow', render);
new ResizeObserver(render).observe(canvas);
new ResizeObserver(() => renderScope(true)).observe(scopeCanvas);
refreshInputs();
startMicrophone({ startup: true });
