const MEASUREMENT_SECONDS = 30;
const HISTORY_SECONDS = 60;
export const PACKET_JITTER_SECONDS = 0.0015;
const MAX_CLOCK_OFFSET = 0.001;
const MAX_RESIDUAL = 0.00018;

function median(values) {
  const ordered = [...values].sort((a, b) => a - b);
  const halfway = Math.floor(ordered.length / 2);
  return (ordered[halfway] + ordered[Math.floor((ordered.length - 1) / 2)]) / 2;
}

function fitScale(points) {
  const center = points.reduce((sum, point) => sum + point.time, 0) / points.length;
  const average = points.reduce((sum, point) => sum + point.offset, 0) / points.length;
  let covariance = 0;
  let variance = 0;
  for (const point of points) {
    covariance += (point.time - center) * (point.offset - average);
    variance += (point.time - center) ** 2;
  }
  const drift = covariance / variance;
  if (Math.abs(drift) > MAX_CLOCK_OFFSET) return null;
  const residuals = points.map(point => point.offset - average - drift * (point.time - center));
  // A small timestamp jump can survive both the packet-gap test and a
  // whole-window fit. Compare nearby medians to distinguish it from drift.
  const seconds = 4;
  for (let split = seconds; split <= residuals.length - seconds; split++) {
    const before = median(residuals.slice(split - seconds, split));
    const after = median(residuals.slice(split, split + seconds));
    if (Math.abs(after - before) > MAX_RESIDUAL) return null;
  }
  const errors = residuals.map(Math.abs);
  errors.sort((a, b) => a - b);
  return errors[Math.floor(errors.length * 0.9)] <= MAX_RESIDUAL ? 1 + drift : null;
}

export class InputClock {
  constructor(sampleRate) {
    this.sampleRate = sampleRate;
    this.reset();
  }

  reset() {
    this.frames = 0;
    this.epoch = undefined;
    this.expected = undefined;
    this.second = 0;
    this.bucket = [];
    this.history = [];
    this.scale = null;
  }

  observe(frames, timestamp) {
    if (!Number.isFinite(timestamp) || !Number.isInteger(frames) || frames <= 0) return this.scale;
    const time = timestamp / 1e6;
    if (this.expected !== undefined && Math.abs(time - this.expected) > PACKET_JITTER_SECONDS) this.reset();
    this.epoch ??= time;
    this.expected = time + frames / this.sampleRate;

    const nominal = this.frames / this.sampleRate;
    this.frames += frames;
    const second = Math.floor(nominal);
    if (second !== this.second && this.bucket.length) {
      // Fit the slow drift of the capture clock. Individual timestamps can be
      // rounded or jitter within a packet, so combine a second at a time.
      this.history.push({
        time: median(this.bucket.map(point => point.time)),
        offset: median(this.bucket.map(point => point.offset)),
      });
      if (this.history.length > HISTORY_SECONDS) this.history.shift();
      if (this.history.length >= MEASUREMENT_SECONDS) this.scale = fitScale(this.history);
      this.bucket = [];
      this.second = second;
    }
    this.bucket.push({ time: nominal, offset: time - this.epoch - nominal });
    return this.scale;
  }
}

export function openMeasurementContext(sampleRate) {
  function open(options) {
    if (typeof AudioContext.prototype.setSinkId === 'function') {
      try {
        return new AudioContext({ ...options, sinkId: { type: 'none' } });
      } catch {
        // The default graph can still capture on browsers without a silent sink.
      }
    }
    return new AudioContext(options);
  }

  const options = { latencyHint: 'interactive' };
  if (Number.isFinite(sampleRate) && sampleRate > 0) {
    try {
      return open({ ...options, sampleRate });
    } catch {
      // Let the browser choose a compatible rate if it rejects the input rate.
    }
  }
  return open(options);
}
