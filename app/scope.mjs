import { SCOPE_START_MS } from './analyzer.mjs';

const MARKER_SUFFIX = { aligned: ' ref.', estimated: ' est.', impact: ' impact' };
const MIN_PREVIEW_PEAK = 0.0005; // Limit background magnification until the scope has beat markers.

export function waveformPeak(samples) {
  let peak = 0;
  for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
  return peak;
}

export function nextScopeReference(waveform, previousPeak, elapsedSeconds) {
  const { samples, triggerOffset, tockMilliseconds, millisecondsPerSample } = waveform;
  let peak;
  if (triggerOffset == null) {
    peak = waveformPeak(samples);
  } else {
    // Include each beat's lift pulses, while ignoring knocks between the beats.
    const radius = Math.ceil(20 / millisecondsPerSample);
    const peakNear = index => waveformPeak(samples.subarray(Math.max(0, index - radius), index + radius + 1));
    const tockOffset = triggerOffset + Math.round(tockMilliseconds / millisecondsPerSample);
    peak = Math.max(peakNear(triggerOffset), peakNear(tockOffset));
  }
  if (peak === 0) return previousPeak;
  const target = triggerOffset == null ? Math.max(peak, MIN_PREVIEW_PEAK) : peak;
  if (previousPeak == null) return target;

  // Smooth in decibels. Limit the effect of one loud click or a gap in capture.
  const elapsed = Math.min(0.6, Math.max(0, elapsedSeconds));
  const fraction = -Math.expm1(-elapsed / 2);
  const ratio = Math.max(0.25, Math.min(4, target / previousPeak));
  return previousPeak * ratio ** fraction;
}

export function drawScope(canvas, waveform, referencePeak) {
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (!width || !height) return;
  const pixelRatio = Math.min(globalThis.devicePixelRatio || 1, 2);
  const pixelsWide = Math.round(width * pixelRatio);
  const pixelsHigh = Math.round(height * pixelRatio);
  if (canvas.width !== pixelsWide || canvas.height !== pixelsHigh) {
    canvas.width = pixelsWide;
    canvas.height = pixelsHigh;
  }
  const context = canvas.getContext('2d');
  context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
  context.clearRect(0, 0, width, height);

  const left = 16;
  const right = width - 16;
  const top = 29;
  const bottom = height - 28;
  const center = (top + bottom) / 2;
  const triggered = waveform?.triggerOffset != null;
  const start = triggered ? SCOPE_START_MS : 0;
  const end = waveform?.endMilliseconds ?? 200;
  const span = end - start;
  const x = milliseconds => left + (milliseconds - start) / span * (right - left);
  const step = width >= 480 ? 25 : end > 250 ? 100 : 50;
  context.font = '11px Consolas, monospace';
  context.fillStyle = '#a6afa3';
  context.strokeStyle = '#273128';
  context.lineWidth = 1;
  for (let milliseconds = 0; milliseconds <= end; milliseconds += step) {
    const position = Math.round(x(milliseconds)) + 0.5;
    context.beginPath();
    context.moveTo(position, top);
    context.lineTo(position, bottom);
    context.stroke();
    context.textAlign = position > right - 14 ? 'right' : 'center';
    context.fillText(`${milliseconds} ms`, position, bottom + 16);
  }

  context.beginPath();
  context.moveTo(left, center);
  context.lineTo(right, center);
  context.stroke();
  if (!waveform) return;

  const { samples, triggerOffset, millisecondsPerSample, tockMilliseconds, tickSource, tockSource } = waveform;
  if (triggered) {
    const markers = [[0, `Tick${MARKER_SUFFIX[tickSource] ?? ''}`, '#e8c880'],
      [tockMilliseconds, `Tock${MARKER_SUFFIX[tockSource] ?? ''}`, '#92c4ce']];
    context.textAlign = 'center';
    context.setLineDash([3, 4]);
    for (const [milliseconds, label, color] of markers) {
      const position = Math.round(x(milliseconds)) + 0.5;
      context.strokeStyle = color;
      context.globalAlpha = 0.5;
      context.beginPath();
      context.moveTo(position, top);
      context.lineTo(position, bottom);
      context.stroke();
      context.globalAlpha = 1;
      context.fillStyle = color;
      context.fillText(label, position, top - 9);
    }
    context.setLineDash([]);
  }

  const firstMilliseconds = triggered ? -triggerOffset * millisecondsPerSample
    : end - (samples.length - 1) * millisecondsPerSample;
  const sampleX = index => x(firstMilliseconds + index * millisecondsPerSample);
  const scale = (bottom - top) * 0.43 / Math.max(referencePeak ?? waveformPeak(samples), 1e-9);
  const samplesPerColumn = Math.max(1, Math.floor(span / millisecondsPerSample / (right - left)));
  context.save();
  context.beginPath();
  context.rect(left, top, right - left, bottom - top);
  context.clip();
  context.beginPath();
  context.moveTo(sampleX(0), center - samples[0] * scale);
  // Keep both extrema in each column so a narrow watch click stays visible.
  for (let first = 0; first < samples.length; first += samplesPerColumn) {
    let minimum = first;
    let maximum = first;
    const end = Math.min(first + samplesPerColumn, samples.length);
    for (let i = first + 1; i < end; i++) {
      if (samples[i] < samples[minimum]) minimum = i;
      if (samples[i] > samples[maximum]) maximum = i;
    }
    const earlier = Math.min(minimum, maximum);
    const later = Math.max(minimum, maximum);
    context.lineTo(sampleX(earlier), center - samples[earlier] * scale);
    if (later !== earlier) {
      context.lineTo(sampleX(later), center - samples[later] * scale);
    }
  }
  context.strokeStyle = '#e8c880';
  context.lineJoin = 'round';
  context.stroke();
  context.restore();
}
