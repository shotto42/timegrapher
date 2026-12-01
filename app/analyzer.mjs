export const BEAT_RATES = [12000, 14400, 16200, 18000, 19800, 21600, 23400, 25200, 28800, 32400, 36000, 43200];
export const TRACE_SECONDS = 24;
export const SCOPE_START_MS = -20;
// Let the timing fit validate the dots before displaying them at their original spacing.
const TRACE_DELAY_SECONDS = 0.7;
const INPUT_HIGH_PASS_HZ = 3000;
const INPUT_LOW_PASS_HZ = 12000;
const INPUT_FILTER_ORDER = 4;
const INPUT_PASSBAND_RIPPLE_DB = 0.1;
const SCOPE_PREVIEW_MS = 200;
const SEARCH_SECONDS = 4.5;
const FIT_SECONDS = 30;
const GROUP_SECONDS = 0.045;
const MAX_PULSE_SECONDS = 0.024;
const MAX_LIFT_PULSE_SECONDS = 0.009;
const LOCK_HOLD_SECONDS = 1.35;
const UNLOCK_HOLD_SECONDS = 1.8;
const FIRST_PULSE_FIT_SECONDS = 2.4;
const FIRST_PULSE_RATE_SECONDS = 8;
const PULSE_SEARCH_SECONDS = 0.0011;
const MAX_PERIOD_DEVIATION = 0.03;
const TRACK_FIT = { medianLimit: 0.0055, maxError: 0.014, inlierFraction: 0.6 };
const LIFT_SECONDS = 10;
const LIFT_MATCH_SECONDS = 0.00065;
const MIN_NOISE = 0.00000025;

function quantile(values, fraction = 0.5) {
  const sorted = [...values].sort((a, b) => a - b);
  const position = (sorted.length - 1) * fraction;
  const lower = Math.floor(position);
  return sorted[lower] + (sorted[Math.ceil(position)] - sorted[lower]) * (position - lower);
}

class Biquad {
  constructor(frequency, sampleRate, highPass, quality = Math.SQRT1_2) {
    const omega = 2 * Math.PI * frequency / sampleRate;
    const cosine = Math.cos(omega);
    const alpha = Math.sin(omega) / (2 * quality);
    const edge = (1 + (highPass ? cosine : -cosine)) / 2;
    this.b0 = edge / (1 + alpha);
    this.b1 = (highPass ? -2 : 2) * this.b0;
    this.b2 = this.b0;
    this.a1 = -2 * cosine / (1 + alpha);
    this.a2 = (1 - alpha) / (1 + alpha);
    this.reset();
  }

  reset() {
    this.z1 = 0;
    this.z2 = 0;
  }

  run(value) {
    const output = this.b0 * value + this.z1;
    this.z1 = this.b1 * value - this.a1 * output + this.z2;
    this.z2 = this.b2 * value - this.a2 * output;
    return output;
  }
}

class ChebyshevFilter {
  constructor(passbandEdge, sampleRate, highPass) {
    const epsilon = Math.sqrt(10 ** (INPUT_PASSBAND_RIPPLE_DB / 10) - 1);
    const scale = Math.asinh(1 / epsilon) / INPUT_FILTER_ORDER;
    const edge = Math.tan(Math.PI * passbandEdge / sampleRate);
    this.sections = [];
    // Build Chebyshev type I pole pairs, with the lowest-Q sections first.
    // Normalizing each section at DC or Nyquist puts the passband minima at unity.
    for (let pair = INPUT_FILTER_ORDER / 2 - 1; pair >= 0; pair--) {
      const angle = Math.PI * (pair + 0.5) / INPUT_FILTER_ORDER;
      const real = -Math.sinh(scale) * Math.sin(angle);
      const imaginary = Math.cosh(scale) * Math.cos(angle);
      const radius = Math.hypot(real, imaginary);
      const quality = radius / (-2 * real);
      const warped = highPass ? edge / radius : edge * radius;
      const sectionFrequency = Math.atan(warped) * sampleRate / Math.PI;
      this.sections.push(new Biquad(sectionFrequency, sampleRate, highPass, quality));
    }
  }

  reset() {
    for (const section of this.sections) section.reset();
  }

  run(value) {
    for (const section of this.sections) value = section.run(value);
    return value;
  }
}

class Band {
  constructor(low, high, sampleRate) {
    const clampedLow = Math.min(low, sampleRate * 0.45);
    const clampedHigh = Math.min(high, sampleRate * 0.45);
    this.highPass = new Biquad(clampedLow, sampleRate, true);
    this.bassReject = new Biquad(clampedLow, sampleRate, true);
    this.lowPass = new Biquad(clampedHigh, sampleRate, false);
    this.noise = MIN_NOISE;
    this.resetFrame();
  }

  resetFrame() {
    this.power = 0;
    this.crossing = null;
  }

  add(sample, index) {
    const filtered = this.lowPass.run(this.bassReject.run(this.highPass.run(sample)));
    this.power += filtered * filtered;
    if (this.crossing === null && Math.abs(filtered) > this.noise * 4) this.crossing = index;
  }

  finish(size) {
    const rms = Math.sqrt(this.power / size);
    const ratio = rms / this.noise;
    // The capped update keeps loud impulses from immediately raising the noise floor.
    const adjustment = Math.min(rms, this.noise * 3) - this.noise;
    this.noise = Math.max(MIN_NOISE, this.noise + adjustment * (adjustment < 0 ? 0.012 : 0.009));
    return ratio;
  }
}

class TransientDetector {
  constructor(sampleRate, ranges, threshold = 3.7, firstSample = 0) {
    this.sampleRate = sampleRate;
    this.firstSample = firstSample;
    this.frameSize = Math.max(1, Math.round(sampleRate * 0.00025));
    this.frameSeconds = this.frameSize / sampleRate;
    this.envelope = new Float32Array(Math.ceil((LIFT_SECONDS + 0.2) / this.frameSeconds));
    this.framesWritten = 0;
    this.bands = ranges.map(([low, high]) => new Band(low, high, sampleRate));
    this.threshold = threshold;
    this.frame = 0;
    this.pulse = null;
    this.group = [];
    this.events = [];
  }

  add(sample, index) {
    for (const band of this.bands) band.add(sample, index);
    this.frame += 1;
    if (this.frame === this.frameSize) this.finishFrame(index + 1);
  }

  finishFrame(endSample) {
    let ratio = 0;
    let onset = Infinity;
    for (const band of this.bands) {
      const strength = band.finish(this.frameSize);
      ratio = Math.max(ratio, strength);
      if (strength >= 3 && band.crossing !== null) onset = Math.min(onset, band.crossing);
      band.resetFrame();
    }
    const time = endSample / this.sampleRate;
    this.envelope[this.framesWritten++ % this.envelope.length] = ratio;

    if (this.pulse) {
      const pulse = this.pulse;
      pulse.peak = Math.max(pulse.peak, ratio);
      const quiet = ratio < Math.max(1.65, pulse.peak * 0.14);
      pulse.quietFrames = quiet ? pulse.quietFrames + 1 : 0;
      if (pulse.quietFrames === 2) {
        // A ringing click can still have a usable onset for beat timing.
        const duration = time - pulse.time;
        if (duration <= MAX_PULSE_SECONDS) {
          pulse.ringing = duration > MAX_LIFT_PULSE_SECONDS;
          pulse.end = time;
          this.addPulse(pulse);
        }
        this.pulse = null;
      }
    } else if (ratio >= this.threshold && time >= 0.13) {
      this.pulse = {
        time: (Number.isFinite(onset) ? onset : endSample - this.frameSize / 2) / this.sampleRate,
        peak: ratio,
        quietFrames: 0,
      };
    }

    if (this.group.length && time - this.group[0].time >= GROUP_SECONDS + 0.01) this.finishGroup();
    this.frame = 0;
  }

  addPulse(pulse) {
    if (this.group.length && pulse.time - this.group[0].time > GROUP_SECONDS) this.finishGroup();
    this.group.push(pulse);
  }

  frameAt(time) {
    return Math.floor((time * this.sampleRate - this.firstSample) / this.frameSize);
  }

  frameStrength(frame) {
    if (frame < Math.max(0, this.framesWritten - this.envelope.length) || frame >= this.framesWritten) return 0;
    return this.envelope[frame % this.envelope.length];
  }

  strengthAt(time) {
    return this.frameStrength(this.frameAt(time));
  }

  finishGroup() {
    const [first] = this.group;
    const strongest = this.group.reduce((best, pulse) => pulse.peak > best.peak ? pulse : best);
    const pulses = this.group.map(pulse => ({
      delay: pulse.time - first.time, end: pulse.end - first.time, peak: pulse.peak, ringing: pulse.ringing,
    }));
    const ringing = this.group.some(pulse => pulse.ringing);
    this.events.push({ time: first.time, peakTime: strongest.time, strength: strongest.peak, pulses, ringing });
    this.group = [];
  }
}

function timingEvents(events, usePeak) {
  return usePeak ? events.map(event => ({ ...event, groupTime: event.time, time: event.peakTime })) : events;
}

function matchGrid(events, anchor, period, tolerance, offsets = [anchor, anchor], recoverPulse = false) {
  const slots = new Map();
  for (const event of events) {
    // A stray click before a beat can put the watch pulse inside the same group.
    // Recover that measured onset only when it closely agrees with a locked strand.
    let time = event.time;
    let recoveredPulse = 0;
    let index = Math.round((time - anchor) / period);
    let residual = Math.abs(time - offsets[parity(index)] - index * period);
    const groupTime = event.groupTime ?? event.time;
    if (recoverPulse) {
      for (const [pulseIndex, pulse] of event.pulses.entries()) {
        const arrival = groupTime + pulse.delay;
        const slot = Math.round((arrival - anchor) / period);
        const error = Math.abs(arrival - offsets[parity(slot)] - slot * period);
        if (error < 0.0015 && error < residual) {
          time = arrival;
          index = slot;
          residual = error;
          recoveredPulse = pulseIndex;
        }
      }
    }
    if (residual > tolerance || residual >= (slots.get(index)?.residual ?? Infinity)) continue;
    slots.set(index, { ...event, groupTime, time, index, residual, recoveredPulse });
  }
  return [...slots.values()].sort((a, b) => a.index - b.index);
}

function expectedBeats(start, end, anchor, period) {
  return Math.floor((end - anchor) / period) - Math.ceil((start - anchor) / period) + 1;
}

function evaluate(events, start, end, anchor, period) {
  const tolerance = Math.min(0.026, period * 0.22);
  const matched = matchGrid(events, anchor, period, tolerance);
  const expected = expectedBeats(start, end, anchor, period);
  const coverage = Math.min(1, matched.length / expected);
  const purity = matched.length / events.length;
  if (matched.length < 9 || coverage < 0.70 || purity < 0.55 || end - matched.at(-1).time > 0.65) return null;
  const precision = 1 - quantile(matched.map(point => point.residual)) / tolerance;
  return { score: coverage * 0.56 + purity * 0.32 + precision * 0.12, coverage, purity, matched, tolerance };
}

function refineAcquisition(events, points, start, end, period, recoverPulse) {
  const seed = robustFit(points, { period });
  if (!seed) return null;
  const tolerance = 0.003;
  const matched = matchGrid(events, seed.anchor, seed.period, tolerance, seed.offsets, recoverPulse);
  const timing = robustFit(matched, { period: seed.period, medianLimit: 0.0012, inlierFraction: 0.7 });
  if (!timing) return null;

  const coverage = Math.min(1, timing.clean.length / expectedBeats(start, end, timing.anchor, timing.period));
  const purity = timing.clean.length / events.length;
  if (timing.clean.length < 11 || coverage < 0.54 || purity < 0.44 || end - timing.clean.at(-1).time > 0.65) return null;
  const errors = timing.clean.map(point => Math.abs(point.time - timing.offsets[parity(point.index)] - point.index * timing.period));
  const precision = 1 - quantile(errors) / tolerance;
  return { coverage, purity, score: coverage * 0.56 + purity * 0.32 + precision * 0.12, timing };
}

function acquire(events, start, end, beatRates, focused, usePeak) {
  if (events.length < 9) return null;
  let best = null;
  for (const beatRate of beatRates) {
    const nominal = 3600 / beatRate;
    for (const first of events.slice(0, 6)) {
      const proposed = [nominal];
      for (const last of events.slice(-6)) {
        const distance = last.time - first.time;
        const pairs = distance / (2 * nominal);
        const minimum = Math.max(3, Math.ceil(pairs / (1 + MAX_PERIOD_DEVIATION)));
        for (let cycles = minimum; cycles <= pairs / (1 - MAX_PERIOD_DEVIATION); cycles++) {
          proposed.push(distance / (2 * cycles));
        }
      }
      for (const period of proposed) {
        const fit = evaluate(events, start, end, first.time, period);
        if (!fit) continue;
        // The more sensitive band must also agree with the fitted tick and tock positions.
        const candidate = focused ? refineAcquisition(events, fit.matched, start, end, period, usePeak) : fit;
        if (!candidate || candidate.score <= (best?.score ?? 0)) continue;
        const timing = candidate.timing ?? robustFit(fit.matched);
        if (timing && Math.abs(timing.period / nominal - 1) <= MAX_PERIOD_DEVIATION) best = { ...candidate, beatRate, timing };
      }
    }
  }
  return best;
}

function parity(index) {
  return Math.abs(index % 2);
}

function fitStrands(groups) {
  // Fit each strand around its own center. Tick-to-tick and tock-to-tock
  // spacing determines the period, independent of the tick-to-tock asymmetry.
  let covariance = 0;
  let variance = 0;
  const means = groups.map(group => {
    const index = group.reduce((sum, point) => sum + point.index, 0) / group.length;
    const time = group.reduce((sum, point) => sum + point.time, 0) / group.length;
    for (const point of group) {
      covariance += (point.index - index) * (point.time - time);
      variance += (point.index - index) ** 2;
    }
    return { index, time };
  });
  const period = covariance / variance;
  const offsets = means.map(mean => mean.time - mean.index * period);
  return { period, offsets };
}

function fitTiming(points, seedPeriod) {
  const groups = [[], []];
  for (const point of points) groups[parity(point.index)].push(point);
  if (groups.some(group => group.length < 4)) return null;
  if (seedPeriod !== undefined) {
    const offsets = groups.map(group => quantile(group.map(point => point.time - point.index * seedPeriod)));
    return { period: seedPeriod, offsets };
  }
  const { period, offsets } = fitStrands(groups);
  return { period, offsets, anchor: (offsets[0] + offsets[1]) / 2 };
}

function timingError(point, { offsets, period }) {
  return Math.abs(point.time - offsets[parity(point.index)] - point.index * period);
}

function fitSpan(timing) {
  return timing.clean.at(-1).time - timing.clean[0].time;
}

function inlierLimit(errors, maximum) {
  return Math.min(maximum, Math.max(0.0007, quantile(errors) * 5));
}

function robustFit(points, { period, medianLimit = 0.0032, maxError = 0.008, inlierFraction = 0.65 } = {}) {
  const initial = fitTiming(points, period);
  if (!initial) return null;
  const errors = points.map(point => timingError(point, initial));
  const medianError = quantile(errors);
  if (medianError > medianLimit) return null;
  const limit = inlierLimit(errors, maxError);
  const clean = points.filter((_, index) => errors[index] <= limit);
  const timing = fitTiming(clean);
  return timing && clean.length >= points.length * inlierFraction ? { ...timing, clean } : null;
}

function followAudibleStrand(matched, lock) {
  // Only continue a known cadence this way. A single strand cannot establish
  // the beat rate or measure the separation between tick and tock.
  const strands = [[], []];
  for (const point of matched) {
    if (point.residual <= 0.0015) strands[parity(point.index)].push(point);
  }
  const side = strands[0].length >= strands[1].length ? 0 : 1;
  const clean = strands[side];
  if (clean.length < 5 || strands[1 - side].length >= 4) return null;
  const { period, offsets: [offset] } = fitStrands([clean]);
  const offsets = lock.offsets.map(previous => offset + (previous - lock.offsets[side]));
  return { period, offsets, anchor: (offsets[0] + offsets[1]) / 2, clean, singleStrand: true };
}

function track(events, start, end, lock) {
  const { anchor, period, offsets, beatRate } = lock;
  // A known tick and tock can each be followed around their own predicted arrival.
  const tolerance = lock.tolerance;
  const matched = matchGrid(events, anchor, period, tolerance, offsets, true);
  const timing = robustFit(matched, { period, ...TRACK_FIT }) ?? followAudibleStrand(matched, lock);
  if (!timing || Math.abs(timing.period / (3600 / beatRate) - 1) > MAX_PERIOD_DEVIATION) return null;

  const coverage = Math.min(1, timing.clean.length / expectedBeats(start, end, anchor, period));
  const fresh = timing.clean.filter(point => end - point.time <= Math.max(1, 4 * period + 0.01)).length;
  if (coverage < 0.42 || fresh < 2 || end - timing.clean.at(-1).time > 0.8) return null;
  return { ...lock, timing, tolerance, coverage, purity: timing.clean.length / events.length };
}

function shiftedImpacts(events, start, end, lock) {
  // A discontinuity in the input clock moves both strands together. Look at
  // the shift of the timing pulses and check whether the old pulses still recur.
  const matches = matchGrid(events, lock.anchor, lock.period, Math.min(0.03, lock.period * 0.22), lock.offsets);
  const recent = matches.slice(-6);
  const shifts = [[], []];
  for (const point of recent) {
    const side = parity(point.index);
    shifts[side].push(point.time - lock.offsets[side] - point.index * lock.period);
  }
  if (shifts.some(side => side.length < 3)) return null;
  const [tick, tock] = shifts.map(side => quantile(side));
  const shift = (tick + tock) / 2;
  if (Math.abs(shift) < lock.tolerance || Math.abs(tick - tock) > 0.0015) return null;
  // An earlier click can become audible on both strands while the established
  // pulse continues on the old grid. Keep the timing history in that case.
  if (matchGrid(recent, lock.anchor, lock.period, 0.0015, lock.offsets, true).length >= 5) return null;
  const aligned = matches.filter(point => Math.abs(point.time - lock.offsets[parity(point.index)] - point.index * lock.period - shift) < 0.0015);
  if (aligned.length < 6 || end - aligned.at(-1).time > 0.5) return null;
  const since = aligned[0].groupTime;
  const expected = expectedBeats(Math.max(start, since - 0.003), end, lock.anchor + shift, lock.period);
  if (aligned.length < expected * 0.75 || aligned.at(-6).index < aligned.at(-1).index - 6) return null;
  const timing = robustFit(aligned, { period: lock.period }) ?? {
    period: lock.period, anchor: lock.anchor + shift, offsets: lock.offsets.map(offset => offset + shift), clean: aligned,
  };
  if (Math.abs(timing.period / (3600 / lock.beatRate) - 1) > MAX_PERIOD_DEVIATION) return null;
  const coverage = Math.min(1, timing.clean.length / expected);
  if (coverage < 0.7) return null;
  return { ...lock, timing, since, coverage, purity: timing.clean.length / events.filter(point => point.time >= since).length };
}

function consistentImpactTiming(timing) {
  if (timing.singleStrand) return null;

  // The loudest click can be the middle pulse on one strand and the
  // locking impact on the other. Look for a later strong pulse that recurs.
  const lastTime = timing.clean.at(-1).time;
  const recent = timing.clean.filter(point => lastTime - point.time <= SEARCH_SECONDS);
  const delays = [0, 1].map(side => {
    const strand = recent.filter(point => parity(point.index) === side);
    if (strand.length < 8) return null;
    const observations = strand.flatMap(point => {
      const predicted = timing.offsets[side] + point.index * timing.period;
      return point.pulses.filter(pulse => pulse.peak >= point.strength * 0.65).map(pulse => ({
        index: point.index,
        delay: point.groupTime + pulse.delay - predicted,
      }));
    });
    const required = Math.ceil(strand.length * 0.65);
    const limit = Math.min(0.024, timing.period * 0.2);
    for (let delay = limit; delay >= -limit; delay -= 0.0005) {
      const nearby = observations.filter(point => Math.abs(point.delay - delay) <= 0.00075);
      if (new Set(nearby.map(point => point.index)).size >= required) return quantile(nearby.map(point => point.delay));
    }
    return null;
  });
  if (delays.some(delay => delay == null) || Math.abs(delays[0] - delays[1]) < 0.0025) return null;

  const matches = [];
  for (const point of timing.clean) {
    const side = parity(point.index);
    const predicted = timing.offsets[side] + point.index * timing.period + delays[side];
    let best = null;
    for (const pulse of point.pulses) {
      const time = point.groupTime + pulse.delay;
      const residual = Math.abs(time - predicted);
      if (residual <= 0.0015 && pulse.peak >= point.strength * 0.65 && residual < (best?.residual ?? Infinity)) {
        best = { ...point, time, residual };
      }
    }
    if (best) matches.push(best);
  }
  return robustFit(matches, { period: timing.period, medianLimit: 0.00065, maxError: 0.001 });
}

function splitLiftPulse(detector, groupTime, pulse, endDelay) {
  // Two clicks can merge when the envelope between them stays above the
  // transient detector's floor.
  const start = detector.frameAt(groupTime + pulse.delay);
  const end = detector.frameAt(groupTime + Math.min(pulse.delay + 0.005, endDelay));
  const resolved = [];
  let onset = pulse.delay;
  let peak = detector.frameStrength(start);
  let valley = peak;
  let valleyFrame = start;
  for (let frame = start + 1; frame < end; frame++) {
    const level = detector.frameStrength(frame);
    if (level < valley) {
      valley = level;
      valleyFrame = frame;
    }
    if (peak < 4 || valley > peak * 0.7) {
      if (level > peak) {
        peak = level;
        valley = level;
        valleyFrame = frame;
      }
      continue;
    }
    // A fresh rise can be weaker than the preceding pulse. Require it to
    // build rapidly from the valley, as a second click does.
    if (level < Math.max(peak * 0.9, valley * 1.6)
      || level - detector.frameStrength(frame - 2) < peak * 0.3) continue;
    const threshold = valley + (level - valley) * 0.2;
    let rise = frame;
    while (rise > valleyFrame + 1 && detector.frameStrength(rise - 1) >= threshold) rise--;
    const left = detector.frameStrength(rise - 1);
    const fraction = (threshold - left) / (detector.frameStrength(rise) - left);
    const time = detector.firstSample / detector.sampleRate + (rise - 0.5 + fraction) * detector.frameSeconds;
    const delay = time - groupTime;
    if (delay - onset < 0.0015) continue;
    resolved.push({ delay: onset, peak, precursor: true });
    onset = delay;
    peak = level;
    valley = level;
    valleyFrame = frame;
  }
  return resolved.length ? [...resolved, { delay: onset, peak }] : [pulse];
}

function liftObservations(detector, points, minimum, maximum, openingDetectors) {
  const observations = [];
  for (const [beat, point] of points.entries()) {
    // A long tail can mask the unlocking or locking click in this beat.
    if (point.ringing) continue;
    const [first, ...afterFirst] = point.pulses;
    if (!afterFirst.length) continue;
    // The impulse can rise inside the tail of the unlocking click. It can
    // corroborate a later locking click while the measured start stays fixed.
    const mergedMiddle = first.end == null ? undefined : openingDetectors.flatMap(band =>
      splitLiftPulse(band, point.groupTime, first, first.end).slice(1)).find(pulse => pulse.peak >= 4);
    const later = afterFirst.flatMap((pulse, index) => splitLiftPulse(detector, point.groupTime, pulse,
      (afterFirst[index + 1]?.delay ?? Infinity) - 0.0005));
    // Small artifacts can lie between the real pulses without being an impulse.
    const middle = later.find(pulse => pulse.delay - first.delay >= 0.00065
      && pulse.peak >= Math.max(4, point.strength * 0.15));
    for (const pulse of later) {
      const delay = pulse.delay - first.delay;
      if (delay < minimum || delay > maximum || pulse.peak < 4 || pulse.precursor) continue;
      // With only two pulses, a stronger second pulse supports identifying it as locking.
      // The detector can trigger again as a tail decays. When using the
      // merged impulse as evidence, confirm a fresh rise at the later click.
      const hasMiddle = Boolean((middle && pulse.delay - middle.delay >= 0.00065)
        || (mergedMiddle && pulse.delay - mergedMiddle.delay >= 0.00065 && openingDetectors.some(band => {
          const frame = band.frameAt(point.groupTime + pulse.delay);
          const before = Math.min(band.frameStrength(frame - 2), band.frameStrength(frame - 1));
          const peak = Math.max(band.frameStrength(frame), band.frameStrength(frame + 1), band.frameStrength(frame + 2));
          return peak >= Math.max(4, before * 1.6, before + 2.5);
        })));
      if (!hasMiddle && pulse.peak < first.peak * 1.1) continue;
      observations.push({ beat, delay, strength: pulse.peak / point.strength, hasMiddle });
    }
  }
  return observations.sort((a, b) => a.delay - b.delay);
}

function recurringLifts(detector, points, minimum, maximum, openingDetectors) {
  if (points.length < 5) return [];
  const observations = liftObservations(detector, points, minimum, maximum, openingDetectors);
  const required = Math.max(5, Math.ceil(points.length * 0.45));
  const candidates = [];
  let left = 0;
  let right = 0;
  // Overlapping windows distinguish a recurring delay from occasional clicks and echoes.
  for (let center = minimum; center <= maximum + LIFT_MATCH_SECONDS / 2; center += 0.00025) {
    while (left < observations.length && observations[left].delay < center - LIFT_MATCH_SECONDS) left += 1;
    while (right < observations.length && observations[right].delay <= center + LIFT_MATCH_SECONDS) right += 1;
    if (right - left < required) continue;

    const byBeat = new Map();
    for (let index = left; index < right; index++) {
      const observation = observations[index];
      const previous = byBeat.get(observation.beat);
      if (!previous || Math.abs(observation.delay - center) < Math.abs(previous.delay - center)) {
        byBeat.set(observation.beat, observation);
      }
    }
    if (byBeat.size < required) continue;

    const consistent = [...byBeat.values()];
    const delays = consistent.map(observation => observation.delay);
    const lift = quantile(delays);
    const spread = quantile(delays, 0.8) - quantile(delays, 0.2);
    if (spread > Math.max(0.00055, lift * 0.1)) continue;
    const strength = quantile(consistent.map(observation => observation.strength));
    const count = consistent.length;
    const complete = consistent.filter(observation => observation.hasMiddle).length >= required;
    candidates.push({ lift, count, complete, coverage: count / points.length, score: count * (0.3 + 0.7 * strength) });
  }

  return candidates.sort((a, b) => b.score - a.score);
}

function selectLift(candidates, requireComplete = false) {
  if (!candidates.length) return null;
  // A recurring unlocking–impulse–locking sequence identifies the locking pulse
  // even if the microphone makes the impulse louder. Ignore weak late echoes.
  const complete = candidates.filter(candidate => candidate.complete && candidate.score >= candidates[0].score * 0.65);
  if (requireComplete && !complete.length) return null;
  const ranked = complete.length ? complete : candidates;
  const [best] = ranked;
  const ambiguous = ranked.some(candidate => Math.abs(candidate.lift - best.lift) > LIFT_MATCH_SECONDS * 2
    && candidate.score >= best.score * 0.85);
  return ambiguous ? null : best;
}

function matchLiftStrands([ticks, tocks], [tickCount, tockCount], maxDifference = 2 * LIFT_MATCH_SECONDS) {
  if (!ticks.length || !tocks.length) {
    // A regularly observed strand with unresolved pulses cannot corroborate
    // an estimate from the opposite strand.
    if ((ticks.length ? tockCount : tickCount) >= 5) return null;
    const lift = selectLift(ticks.length ? ticks : tocks);
    return lift && lift.count >= 8 && lift.coverage >= 0.55 ? lift : null;
  }

  // Compare candidate durations before selecting an endpoint. A louder
  // impulse on one strand must not pull the result away from the shared lift.
  const shared = [];
  for (const tick of ticks) {
    for (const tock of tocks) {
      if (Math.abs(tick.lift - tock.lift) > maxDifference) continue;
      shared.push({
        lift: (tick.lift + tock.lift) / 2,
        complete: tick.complete || tock.complete,
        score: tick.score + tock.score,
      });
    }
  }
  const requireComplete = [ticks, tocks].some(strand =>
    strand.some(candidate => candidate.complete && candidate.score >= strand[0].score * 0.65));
  return selectLift(shared.sort((a, b) => b.score - a.score), requireComplete);
}

function intermediateRise(detectors, times, maximum, step) {
  const start = 0.001;
  return Math.min(...detectors.map(band => {
    const levels = Array.from({ length: Math.ceil((maximum - start) / step) + 1 }, (_, index) =>
      quantile(times.map(time => band.strengthAt(time + start + index * step))));
    const index = levels.findIndex((level, index) => {
      if (index < 3) return false;
      const valley = Math.min(levels[index - 1], levels[index - 2], levels[index - 3]);
      return level >= Math.max(4, valley * 1.6)
        && (levels[index + 1] >= valley * 1.6 || (level >= valley * 2 && levels[index + 1] >= valley));
    });
    return index < 0 ? Infinity : start + index * step;
  }));
}

function separatedLiftCandidates(detector, strand, minimum, maximum, requireMiddle = true) {
  // Align on the measured first click. A quiet locking click can recur below
  // the single-beat trigger, and a distinct locking onset can have a long tail.
  const recent = strand.slice(-24);
  const required = Math.max(8, Math.ceil(recent.length * 0.65));
  const beats = [];
  for (const point of recent) {
    const [first, ...later] = point.pulses;
    if (!first) continue;
    let earliest = 0;
    if (requireMiddle) {
      const middle = later.find(pulse => pulse.delay > first.delay + 0.00065 && pulse.peak >= 4);
      if (!middle || point.ringingPulses.some(pulse => pulse.end >= first.delay && pulse.delay <= middle.delay)) continue;
      earliest = middle.end - first.delay;
    } else if (point.ringing) continue;
    beats.push({ time: point.groupTime + first.delay, earliest });
  }
  if (beats.length < required) return [];

  // Each beat starts at a different position within an envelope frame.
  // Sample the aligned profile every half frame to resolve short clicks.
  const frame = detector.frameSeconds;
  const step = frame / 2;
  const levelAt = delay => quantile(beats.map(beat => detector.strengthAt(beat.time + delay)));
  const background = quantile([-0.003, -0.0025, -0.002, -0.0015].map(levelAt));
  const threshold = Math.max(1.7, background * 1.65);
  const peakThreshold = Math.max(2.4, threshold * 1.35);
  const start = minimum - 2 * frame;
  const profile = Array.from({ length: Math.ceil((maximum - start) / step) + 3 }, (_, i) => levelAt(start + i * step));
  const candidates = [];
  for (let i = 4; i < profile.length - 2; i++) {
    const previous = profile[i - 1];
    if (previous >= threshold || profile[i - 4] >= threshold || Math.min(profile[i], profile[i + 2]) < threshold
      || Math.max(profile[i], profile[i + 2]) < peakThreshold) continue;
    const fraction = (threshold - previous) / (profile[i] - previous);
    const lift = start + (i - 1 + fraction) * step;
    if (lift < minimum || lift > maximum) continue;
    const count = beats.filter(({ time, earliest }) => {
      if (lift < earliest + frame) return false;
      const arrival = time + start + i * step;
      return detector.strengthAt(arrival - 2 * frame) < threshold
        && Math.max(detector.strengthAt(arrival), detector.strengthAt(arrival + frame)) >= peakThreshold;
    }).length;
    if (count < required) continue;
    // Two separate rises that both recur on most beats leave locking ambiguous.
    if (candidates.length) return [];
    candidates.push({ lift, count, complete: requireMiddle, coverage: count / recent.length, score: count });
  }
  return candidates;
}

function ringingLiftCandidates(detector, narrowBand, strand, minimum, maximum) {
  // Ringing in the wider band can obscure the start of the locking click.
  // Align the higher band on measured unlocking clicks to expose a recurring
  // rise that is separate from the middle pulse.
  const points = strand.filter(point => point.pulses.length && point.ringingPulses.length).slice(-24);
  if (points.length < 8) return [];
  const times = points.map(point => point.groupTime + point.pulses[0].delay);
  const strength = delay => quantile(times.map(time => narrowBand.strengthAt(time + delay)));
  const background = quantile([-0.003, -0.0025, -0.002, -0.0015].map(strength));
  const threshold = Math.max(2.2, background * 1.8);
  const step = narrowBand.frameSeconds;
  const start = minimum - 3 * step;
  const profile = Array.from({ length: Math.ceil((maximum - start) / step) + 1 },
    (_, index) => strength(start + index * step));
  // When one long transient contains all three clicks, also confirm an
  // intermediate impulse in the aligned envelopes of the same beats.
  const startsAtOnset = points.some(point =>
    point.ringingPulses.some(pulse => pulse.delay <= point.pulses[0].delay + 0.00075));
  const middle = startsAtOnset ? intermediateRise([detector, narrowBand], times, maximum, step) : Infinity;
  const candidates = [];
  for (let index = 3; index < profile.length - 1; index++) {
    const level = profile[index];
    const previous = profile[index - 1];
    const valley = Math.min(previous, profile[index - 2], profile[index - 3]);
    const crossing = Math.max(threshold, valley * 1.6);
    if (previous >= crossing || level < crossing || profile[index + 1] < crossing
      || Math.max(level, profile[index + 1]) < crossing * 1.2) continue;

    const fraction = (crossing - previous) / (level - previous);
    const lift = start + (index - 1 + fraction) * step;
    if (lift < minimum || lift > maximum) continue;
    const count = points.filter((point, beat) => {
      const time = times[beat];
      const insideRinging = point.ringingPulses.some(pulse => {
        const delay = point.groupTime + pulse.delay - time;
        const end = point.groupTime + pulse.end - time;
        const followsImpulse = delay > 0.00075 || middle <= lift - 0.0015;
        return followsImpulse && delay <= lift - 0.0015 && lift <= end + step;
      });
      if (!insideRinging) return false;
      const arrival = time + lift;
      return Math.max(narrowBand.strengthAt(arrival), narrowBand.strengthAt(arrival + step),
        narrowBand.strengthAt(arrival + 2 * step)) >= crossing
        && Math.max(detector.strengthAt(arrival), detector.strengthAt(arrival + 2 * step)) >= 4;
    }).length;
    if (count < Math.max(6, points.length * 0.6)) continue;
    candidates.push({ lift, count, complete: true, coverage: count / points.length, score: count });
  }
  return candidates.sort((a, b) => b.score - a.score);
}

function unlockingPhase(detector, aligned, maximum, sensitivity = 1.6, minimumLead = 0.0025) {
  const step = detector.frameSeconds;
  const profile = [];
  for (let delay = -maximum - 0.003; delay <= 0; delay += step) {
    profile.push(quantile(aligned.map(point => detector.strengthAt(point.time + delay))));
  }
  const baseline = quantile(profile.slice(0, Math.round(0.002 / step)));
  const threshold = Math.max(sensitivity, baseline * sensitivity);
  const first = profile.findIndex((level, i) => level >= threshold && profile[i + 1] >= threshold
    && Math.max(level, profile[i + 1]) >= threshold * 1.15);
  if (first < 1) return null;
  const phase = -maximum - 0.003 + first * step;
  if (phase > -minimumLead) return null;
  if (phase > -0.0025) {
    // A close first pulse needs a quiet interval before the later impact.
    const beforeImpact = profile.length - Math.ceil(0.0005 / step);
    if (!profile.slice(first + 2, beforeImpact).some(level => level < threshold)) return null;
  }
  return { phase, threshold, detector };
}

function envelopeRiseNear(detector, prediction, threshold) {
  const center = detector.frameAt(prediction);
  for (let frame = center - 3; frame <= center + 3; frame++) {
    const level = detector.frameStrength(frame);
    const previous = detector.frameStrength(frame - 1);
    if (level < threshold || detector.frameStrength(frame + 1) < threshold || previous >= threshold) continue;
    const fraction = (threshold - previous) / (level - previous);
    const time = detector.firstSample / detector.sampleRate + (frame - 0.5 + fraction) * detector.frameSeconds;
    return { time, level };
  }
  return null;
}

function recoverUnlocks(detectors, strand, maximum) {
  // Align the envelopes on observed impacts. The first recurring click can
  // be clearer in a different frequency band from the impact used for rate.
  const aligned = strand.filter(point => point.residual < 0.002);
  if (aligned.length < 8) return;
  const phases = detectors.map(detector => unlockingPhase(detector, aligned, maximum)).filter(Boolean);
  if (!phases.length) return;
  const { phase, threshold, detector } = phases.sort((a, b) => a.phase - b.phase)[0];
  for (const point of aligned) {
    const predicted = point.time + phase;
    // Retain a measured onset when available. Otherwise search locally in
    // this beat and require a rise above its own background.
    const observed = point.pulses.findIndex(p => Math.abs(point.groupTime + p.delay - predicted) <= 0.001);
    if (observed >= 0) {
      point.pulses = point.pulses.slice(observed);
      continue;
    }
    const pulses = point.pulses;
    const rise = envelopeRiseNear(detector, predicted, threshold);
    const delay = rise ? rise.time - point.groupTime : 0;
    point.pulses = rise ? [{ delay, peak: rise.level }, ...pulses.filter(p => p.delay > delay + 0.001)] : [];
  }
}

const PULSE_LEAD_FRAMES = 3;
const PULSE_SHAPE_FRAMES = 10;

function firstRisePhase(detector, aligned, peakPhase, background, height) {
  // Measure each rise against its own peak. Missing or fading clicks can
  // move the crossing of the median envelope toward the next, louder pulse.
  const onsets = [];
  for (const point of aligned) {
    const frame = detector.frameAt(point.time + peakPhase);
    const level = detector.frameStrength(frame);
    if (level < background + Math.max(0.7, height * 0.4)) continue;
    const threshold = background + (level - background) * 0.35;
    let rise = frame;
    while (rise > frame - 4 && detector.frameStrength(rise - 1) >= threshold) rise--;
    if (rise === frame - 4) continue;
    const left = detector.frameStrength(rise - 1);
    const fraction = (threshold - left) / (detector.frameStrength(rise) - left);
    const time = detector.firstSample / detector.sampleRate + (rise - 0.5 + fraction) * detector.frameSeconds;
    onsets.push(time - point.time);
  }
  return onsets.length >= aligned.length * 0.65 ? quantile(onsets) : null;
}

function templateOnset({ detector, phase, threshold: detected }, aligned) {
  const step = detector.frameSeconds;
  const profile = Array.from({ length: 10 }, (_, index) => quantile(aligned.map(point =>
    detector.strengthAt(point.time + phase + (index - 4) * step))));
  const background = quantile(profile.slice(0, 3));
  const firstPeak = profile.find((level, index) => index >= 3 && level >= detected * 1.15
    && level >= profile[index - 1] && level > profile[index + 1]);
  // The median envelope can contain a stronger crest after a small onset.
  const threshold = background + ((firstPeak ?? Math.max(...profile.slice(3))) - background) * 0.35;
  const crossing = profile.findIndex((level, index) => index > 0 && level >= threshold
    && profile[index - 1] < threshold && profile[index + 1] >= threshold);
  if (crossing < 1) return phase;
  const fraction = (threshold - profile[crossing - 1]) / (profile[crossing] - profile[crossing - 1]);
  return phase + (crossing - 5 + fraction) * step;
}

function pulseTemplate(detectors, predictions, shapeFrames = PULSE_SHAPE_FRAMES) {
  return detectors.map(detector => {
    const { frameSize, sampleRate, firstSample } = detector;
    const values = Array.from({ length: shapeFrames }, (_, index) => quantile(predictions.map(time => {
      const center = (time * sampleRate - firstSample) / frameSize - 0.5;
      const frame = Math.floor(center) + index - PULSE_LEAD_FRAMES;
      const left = Math.log(Math.max(1, detector.frameStrength(frame)));
      const right = Math.log(Math.max(1, detector.frameStrength(frame + 1)));
      return left + (right - left) * (center - Math.floor(center));
    })));
    const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
    const centered = values.map(value => value - mean);
    const energy = centered.reduce((sum, value) => sum + value * value, 0);
    return { detector, centered, energy };
  }).filter(template => template.energy >= 0.075);
}

function pulseArrival(template, prediction, searchSeconds = PULSE_SEARCH_SECONDS) {
  if (!template.length) return null;
  const { frameSeconds } = template[0].detector;
  const step = frameSeconds / 3;
  const radius = Math.round(searchSeconds / step);
  const bands = template.map(({ detector, centered, energy }) => {
    const start = (prediction * detector.sampleRate - detector.firstSample) / detector.frameSize - 0.5 - PULSE_LEAD_FRAMES;
    const first = Math.floor(start - radius / 3);
    const values = Array.from({ length: centered.length + Math.ceil(2 * radius / 3) + 2 },
      (_, index) => Math.log(Math.max(1, detector.frameStrength(first + index))));
    return { offset: start - first, centered, energy, values };
  });
  const totalEnergy = bands.reduce((sum, band) => sum + band.energy, 0);
  const scores = [];
  for (let shift = -radius; shift <= radius; shift++) {
    let combined = 0;
    let strongest = 0;
    for (const { offset, centered, energy, values } of bands) {
      const position = offset + shift / 3;
      const start = Math.floor(position);
      const fraction = position - start;
      let sum = 0;
      let squares = 0;
      let product = 0;
      for (let index = 0; index < centered.length; index++) {
        const left = values[start + index];
        const value = left + (values[start + index + 1] - left) * fraction;
        sum += value;
        squares += value * value;
        product += value * centered[index];
      }
      const variance = squares - sum * sum / centered.length;
      if (variance >= energy * 0.25) {
        const similarity = product / Math.sqrt(energy * variance);
        strongest = Math.max(strongest, similarity);
        combined += energy * similarity;
      }
    }
    // A faint click can be clear in one band. Give additional weight to
    // agreement between the bands that have a matching envelope.
    scores.push((strongest + combined / totalEnergy) / 2);
  }
  const peak = Math.max(...scores);
  const best = scores.indexOf(peak);
  if (peak < 0.71 || best <= 0 || best >= scores.length - 1) return null;
  // A parabolic interpolation places the peak between the sampled offsets.
  const left = scores[best - 1];
  const right = scores[best + 1];
  const denominator = 2 * (2 * peak - left - right);
  const fraction = denominator > 0 ? (right - left) / denominator : 0;
  return prediction + (best - radius + fraction) * step;
}

function traceTimingOffset(points, arrivals) {
  const delays = arrivals.flatMap((time, index) => time == null ? [] : [points[index].time - time]);
  if (delays.length < Math.max(10, points.length * 0.8)) return null;
  const middle = Math.floor(delays.length / 2);
  if (Math.abs(quantile(delays.slice(0, middle)) - quantile(delays.slice(middle))) > 0.00009) return null;
  const offset = quantile(delays);
  const original = [];
  const refined = [];
  for (let index = 2; index < points.length; index++) {
    const first = points[index - 2];
    const second = points[index - 1];
    const third = points[index];
    const span = third.index - first.index;
    if (span > 8) continue;
    const fraction = (second.index - first.index) / span;
    const a = arrivals[index - 2] ?? first.time - offset;
    const b = arrivals[index - 1] ?? second.time - offset;
    const c = arrivals[index] ?? third.time - offset;
    original.push(Math.abs(second.time - first.time - (third.time - first.time) * fraction));
    refined.push(Math.abs(b - a - (c - a) * fraction));
  }
  if (original.length < 8) return null;
  // Compare local timing scatter without treating steady drift as noise.
  const before = quantile(original, 0.75);
  const after = quantile(refined, 0.75);
  return after <= before * 0.8 && before - after >= 0.000025 ? offset : null;
}

function refineTraceTiming(detectors, points, trackedByGroup) {
  if (trackedByGroup) {
    if (points.length < 16) return null;
    const offset = traceTimingOffset(points, points.map(point => trackedByGroup.get(point.groupTime)?.time));
    return offset == null ? null : point => {
      const tracked = trackedByGroup.get(point.groupTime);
      return tracked ? tracked.time + offset : point.time;
    };
  }

  // Learn the shape from older clicks and test it on the following beats.
  if (points.length < 20) return null;
  const template = pulseTemplate(detectors, points.slice(0, -12).map(point => point.time));
  if (!template.length) return null;
  const validation = points.slice(-12);
  const offset = traceTimingOffset(validation, validation.map(point => pulseArrival(template, point.time)));
  return offset == null ? null : point => {
    const time = pulseArrival(template, point.time);
    return time == null ? point.time : time + offset;
  };
}

function traceImpactOffsets(measured, trackedByGroup) {
  const delays = [[], []];
  const start = measured.clean.at(-1).time - Math.max(3, 20 * measured.period);
  for (const point of measured.clean) {
    const impact = trackedByGroup.get(point.groupTime);
    if (point.time >= start && impact) delays[parity(point.index)].push(point.time - impact.time);
  }
  return delays.map(strand => {
    if (strand.length < 8) return null;
    const offset = quantile(strand);
    return quantile(strand.map(delay => Math.abs(delay - offset)), 0.8) <= 0.00025 ? offset : null;
  });
}

function alignedImpactTime(impact, timing, offsets, tolerance) {
  const offset = offsets?.[parity(impact.index)];
  if (offset == null) return null;
  const time = impact.time + offset;
  return timingError({ time, index: impact.index }, timing) <= tolerance ? time : null;
}

function learnUnlockingPhase(detectors, aligned, first) {
  if (!first) return null;
  const phase = first.followingPhase == null ? templateOnset(first, aligned) : first.phase;
  const separation = (first.followingPhase ?? 0) - phase;
  const step = first.detector.frameSeconds;
  const searchSeconds = Math.min(PULSE_SEARCH_SECONDS, separation * 0.4);
  if (searchSeconds < step) return null;
  // Keep the stronger impact outside the short template and its search window.
  const post = Math.max(step, separation - searchSeconds - step);
  const shapeFrames = Math.min(PULSE_SHAPE_FRAMES, PULSE_LEAD_FRAMES + 1 + Math.floor(post / step));
  const template = pulseTemplate(detectors, aligned.map(point => point.time + phase), shapeFrames);
  const focused = template.length > 1 ? template.filter(band => band.detector === first.detector) : [];
  const followingDelay = first.followingPhase == null ? null : separation;
  const envelope = first.threshold == null ? null : { detector: first.detector, threshold: first.threshold };
  return template.length ? { phase, template, focused, searchSeconds, followingDelay, envelope } : null;
}

function closeUnlockingPhase(detector, aligned, center) {
  // The timing reference can fall on either of two close clicks or between them.
  // Successive beats sample different parts of the envelope frame.
  const step = detector.frameSeconds / 2;
  const start = center - 0.004;
  const profile = Array.from({ length: Math.ceil(0.007 / step) }, (_, index) =>
    quantile(aligned.map(point => detector.strengthAt(point.time + start + index * step))));
  const background = quantile(profile.slice(0, Math.round(0.001 / step)));
  for (let peak = Math.ceil(0.001 / step); peak < profile.length - 3; peak++) {
    const height = profile[peak] - background;
    if (height < Math.max(1, background) || profile[peak - 1] > profile[peak] || profile[peak + 1] >= profile[peak]) continue;
    if (Math.max(profile[peak - 1], profile[peak + 1]) < background + height * 0.35) continue;
    let valley = peak + 1;
    for (let next = valley + 1; next < profile.length && (next - peak) * step <= 0.0025; next++) {
      if (profile[next] < profile[valley]) valley = next;
      if (profile[valley] > background + height * 0.55 || profile[next] < background + height) continue;
      const phase = firstRisePhase(detector, aligned, start + peak * step, background, height);
      if (phase == null) break;
      return { detector, phase, followingPhase: start + (valley + 1) * step };
    }
  }
  return null;
}

function matchUnlockingPulse({ template, focused, searchSeconds }, prediction) {
  // A later click can mask the first one in the wider band.
  return pulseArrival(template, prediction, searchSeconds) ?? pulseArrival(focused, prediction, searchSeconds);
}

function hasTwoFollowingPeaks(detector, times, maximumDelay) {
  // A weak second click may be visible only after aligning the envelopes on
  // measured first clicks. Count the distinct rises that recur after the first.
  const step = detector.frameSeconds;
  const strength = delay => quantile(times.map(time => detector.strengthAt(time + delay)));
  const background = quantile([-0.003, -0.0025, -0.002, -0.0015].map(strength));
  const threshold = Math.max(1.65, background * 1.5);
  let count = 0;
  let quiet = false;
  let previous = 0;
  for (let delay = step; delay <= maximumDelay; delay += step) {
    const level = strength(delay);
    if (level < threshold) quiet = true;
    else if (quiet && previous >= threshold) {
      if (delay - step >= 0.00065 && Math.max(previous, level) >= threshold * 1.15) count++;
      quiet = false;
    }
    previous = level;
  }
  return count === 2;
}

function trackedOnsetPhase(detectors, strand, aligned) {
  // One side can already be timed at its first pulse while the other is timed
  // at a later impact. Only use the current arrival if its group starts there.
  const [detector] = detectors;
  const starts = [];
  const phases = [];
  const followingTimes = [];
  const recent = strand.slice(-aligned.length);
  for (const [index, point] of recent.entries()) {
    const phase = point.groupTime - aligned[index].time;
    if (Math.abs(phase) > 0.0007) continue;
    starts.push(point.groupTime);
    phases.push(phase);
    const following = point.pulses.find(pulse => pulse.delay >= 0.00075 && pulse.peak >= 4);
    if (following) followingTimes.push(phase + following.delay);
  }
  if (starts.length < Math.max(8, aligned.length * 0.65)) return null;
  const phase = quantile(phases);
  const followingPhase = followingTimes.length >= starts.length * 0.65 ? quantile(followingTimes)
    : phase + intermediateRise(detectors, starts, 0.018, detector.frameSeconds);
  return Number.isFinite(followingPhase) ? { detector, phase, followingPhase } : null;
}

function findUnlockingTiming(detectors, timing, known, previousPhases, previousFit) {
  const strands = [[], []];
  for (const point of timing.clean) strands[parity(point.index)].push(point);
  const maximumLead = Math.min(0.04, timing.period * 0.24);
  const observations = strands.map((strand, side) => {
    const aligned = strand.slice(-24).map(point => ({
      time: timing.offsets[side] + point.index * timing.period,
    }));
    const lockedPhase = previousFit && strand.length
      ? previousFit.offsets[side] - timing.offsets[side] + strand.at(-1).index * (previousFit.period - timing.period) : null;
    const candidates = aligned.length < 8 ? [] : detectors.map(detector => {
      const wide = unlockingPhase(detector, aligned, maximumLead, 1.5, 0.00135);
      // Resolve the first peak of a close pair even when both precede the loud impact.
      const center = Math.min(wide?.phase ?? 0, lockedPhase ?? 0);
      const close = closeUnlockingPhase(detector, aligned, center);
      return close && (!wide || close.phase <= wide.phase + detector.frameSeconds) ? close : wide;
    }).filter(Boolean).sort((a, b) => a.phase - b.phase);
    return { aligned, candidates, lockedPhase };
  });
  let requireSharedLift = false;
  const phases = observations.map(({ aligned, candidates, lockedPhase }, side) => {
    const previous = previousPhases?.[side];
    const earlier = candidates.find(candidate => !previous || candidate.phase < (lockedPhase ?? previous.phase) - 0.0006);
    if (earlier && previous && earlier.followingPhase == null
      && (lockedPhase ?? previous.phase) - earlier.phase < 0.0015) requireSharedLift = true;
    // Hold the learned reference while it matches. Only a distinct earlier click can replace it.
    return learnUnlockingPhase(detectors, aligned, earlier) ?? previous;
  });
  if (phases.filter(Boolean).length === 1) {
    const side = phases[0] ? 1 : 0;
    const { aligned } = observations[side];
    if (aligned.length >= 8) {
      const tracked = trackedOnsetPhase(detectors, strands[side], aligned);
      phases[side] = learnUnlockingPhase(detectors, aligned, tracked);
    }
  }
  const changedSides = phases.filter((phase, side) => phase !== previousPhases?.[side]).length;
  const anchored = changedSides === 0;
  const candidate = fitUnlockingTiming(detectors, timing, strands, phases, known, anchored ? previousFit : null,
    changedSides === 1, requireSharedLift);
  if (candidate || !previousPhases) return candidate;
  if (!anchored && previousFit) {
    // A candidate heard on only one strand must not displace the established pulse on both.
    const established = fitUnlockingTiming(detectors, timing, strands, previousPhases, known, previousFit);
    if (established) return established;
  }

  // A changed pulse envelope can invalidate the template while its onset remains visible.
  const refreshed = observations.map(({ aligned, candidates }, side) => {
    const previous = previousPhases[side];
    const near = candidates.map(candidate => ({ candidate, distance: Math.abs(candidate.phase - previous.phase) }))
      .filter(({ distance }) => distance <= 0.00125).sort((a, b) => a.distance - b.distance)[0];
    return learnUnlockingPhase(detectors, aligned, near?.candidate);
  });
  return fitUnlockingTiming(detectors, timing, strands, refreshed, known, null);
}

function fitUnlockingTiming(detectors, timing, strands, phases, known, seed, changedOneSide = false, requireSharedLift = false) {
  if (phases.some(phase => !phase)) return null;
  // Unequal delays to the loud impact are possible. When the two references
  // disagree, verify the impulse and locking clicks follow each proposed onset.
  const verifyOrder = !seed && (changedOneSide || Math.abs(phases[0].phase - phases[1].phase) > 0.003);
  const marks = new Map();
  const latest = timing.clean.at(-1).time;
  const freshStart = latest - Math.max(1.25, 7 * timing.period);
  for (const [side, strand] of strands.entries()) {
    const reference = phases[side];
    let recent = 0;
    const recentFirstTimes = [];
    const weaker = [];
    let triplets = 0;
    let fresh = 0;
    for (const point of strand) {
      // Continue tracking the unlocking click if the stronger impact drifts
      // within the beat. The prediction only limits the search in the audio.
      const prediction = seed ? seed.offsets[side] + point.index * seed.period
        : timing.offsets[side] + point.index * timing.period + reference.phase;
      const available = reference.template[0].detector.strengthAt(prediction);
      const time = available ? matchUnlockingPulse(reference, prediction) : seed ? known.get(point.groupTime)?.time : undefined;
      if (time == null || Math.abs(time - prediction) > 0.00125) {
        if (!seed && reference.envelope && latest - point.time <= LIFT_SECONDS) {
          const { detector, threshold } = reference.envelope;
          const rise = envelopeRiseNear(detector, prediction, threshold);
          if (rise && Math.abs(rise.time - prediction) <= 0.0007) weaker.push({ ...point, time: rise.time });
        }
        continue;
      }
      marks.set(point.groupTime, { ...point, time });
      if (latest - point.time <= SEARCH_SECONDS) {
        recent += 1;
        if (verifyOrder) {
          recentFirstTimes.push(time);
          const later = point.pulses.filter(pulse => point.groupTime + pulse.delay > time + 0.00065
            && pulse.peak >= 4);
          const separate = later.length === 2 && later[1].delay - later[0].delay >= 0.00065;
          // The envelope can resolve a close pair that the transient detector grouped
          // into one pulse. Confirm a third click beyond that pair.
          const merged = later.length === 1 && reference.followingDelay != null
            && point.groupTime + later[0].delay > time + reference.followingDelay + 0.0015;
          if (separate || merged) triplets++;
        }
      }
      if (point.time >= freshStart) fresh += 1;
    }
    const expected = strand.filter(point => latest - point.time <= SEARCH_SECONDS).length;
    // After a fade, corroborate the established reference on both strands without waiting for the old gap to scroll out.
    if (recent < Math.max(6, expected * (known.size ? 0.55 : 0.7)) && !(seed && fresh >= 3)) {
      const additional = weaker.filter(point => latest - point.time <= SEARCH_SECONDS).length;
      if (seed || recent + additional < Math.max(6, expected * 0.45)) return null;
      for (const point of weaker) marks.set(point.groupTime, point);
      requireSharedLift = true;
    }
    if (verifyOrder && triplets < Math.max(6, expected * 0.65)
      && !hasTwoFollowingPeaks(reference.template[0].detector, recentFirstTimes, Math.min(0.04, timing.period * 0.24))) requireSharedLift = true;
  }
  const points = [...marks.values()].sort((a, b) => a.index - b.index);
  const fit = robustFit(points, { period: seed?.period ?? timing.period, medianLimit: 0.0007, maxError: 0.0012 });
  if (!fit || fitSpan(fit) < FIRST_PULSE_FIT_SECONDS) return null;
  if (requireSharedLift) {
    const firstTimes = new Map(fit.clean.map(point => [point.index, point.time]));
    if (!findLift(detectors, true, timing, latest - LIFT_SECONDS, firstTimes, 0.0025,
      Math.min(0.04, timing.period * 0.24), true)) return null;
  }
  return { fit, marks, phases };
}

function measureAmplitude(detectors, active, liftAngle, timing, start, firstTimes) {
  const { period } = timing;
  const minimum = Math.max(0.0025, 2 * period * Math.asin(liftAngle / 840) / Math.PI);
  const maximum = Math.min(0.04, 2 * period * Math.asin(liftAngle / 90) / Math.PI);
  const lift = findLift(detectors, active.usePeak, timing, start, firstTimes, minimum, maximum);
  return lift ? liftAngle / (2 * Math.sin(Math.PI * lift.lift / (2 * period))) : null;
}

function findLift(detectors, usePeak, timing, start, firstTimes, minimum, maximum, requireBoth = false) {
  const { anchor, offsets, period } = timing;
  const strands = [[], []];
  // A group with an audible unlocking pulse can arrive earlier than the click used for rate.
  // Use the wider band for lift pulses even when timing follows a narrower band.
  const [detector, narrowBand] = detectors;
  const recent = detector.events.filter(event => event.time >= start);
  const points = matchGrid(timingEvents(recent, usePeak), anchor, period, Math.min(0.04, period * 0.24), offsets, true);
  for (const point of points) {
    point.ringingPulses = point.pulses.filter(pulse => pulse.ringing);
    if (firstTimes) {
      const time = firstTimes.get(point.index);
      if (time == null) continue;
      const delay = time - point.groupTime;
      const observed = point.pulses.find(pulse => Math.abs(pulse.delay - delay) < 0.0005);
      const first = { delay, end: observed?.end, peak: observed?.peak ?? detector.strengthAt(time) };
      point.pulses = [first, ...point.pulses.filter(pulse => pulse.delay > delay + 0.0005)];
    } else if (!usePeak && point.recoveredPulse) {
      point.pulses = point.pulses.slice(point.recoveredPulse);
    }
    strands[parity(point.index)].push(point);
  }
  if (!firstTimes && usePeak) {
    for (const strand of strands) recoverUnlocks(detectors, strand, maximum);
  }
  const counts = strands.map(strand => strand.length);
  if (requireBoth && counts.some(count => count < 8)) return null;
  const maxDifference = requireBoth ? LIFT_MATCH_SECONDS : 2 * LIFT_MATCH_SECONDS;
  const openingDetectors = requireBoth ? [] : detectors;
  const lifts = strands.map(strand => recurringLifts(detector, strand, minimum, maximum, openingDetectors));
  let candidates = lifts;
  if (narrowBand && strands.some(strand =>
    strand.filter(point => point.ringingPulses.length).length >= Math.max(5, strand.length * 0.4))) {
    const focused = strands.map(strand => ringingLiftCandidates(detector, narrowBand, strand, minimum, maximum));
    // Ringing can mask the locking pulse on only one strand. A clear pulse
    // from the other strand can corroborate the recovered one.
    candidates = focused.map((side, index) => side.length ? side : lifts[index]);
    if (candidates.every(side => side.length)) {
      const supported = matchLiftStrands(candidates, counts, maxDifference);
      if (supported) return supported;
    }
  }
  const lift = matchLiftStrands(lifts, counts, maxDifference);
  // The timing fit uses only the original lift checks. Recover faint endpoints
  // for amplitude when one or both measured strands lack a candidate.
  if (lift || requireBoth || candidates.every(side => side.length) || counts.some(count => count < 8)) return lift;
  const recovered = candidates.map((side, index) => side.length ? side
    : separatedLiftCandidates(detector, strands[index], minimum, maximum));
  const missing = recovered.findIndex(side => !side.length);
  if (missing >= 0) {
    // A clear three-click sequence can identify which click to look for on
    // the opposite strand. Require an independently observed, unique rise there.
    const reference = selectLift(recovered[1 - missing], true);
    if (!reference || reference.count < 8 || reference.coverage < 0.55) return null;
    recovered[1 - missing] = [reference];
    recovered[missing] = separatedLiftCandidates(detector, strands[missing], minimum, maximum, false);
  }
  return matchLiftStrands(recovered, counts, LIFT_MATCH_SECONDS);
}

function createDetectors(sampleRate, firstSample = 0) {
  const detectors = [new TransientDetector(sampleRate, [[750, 3900], [2900, 10500]], 3.7, firstSample)];
  // Keep high-frequency clicks separate so louder sounds in the wider bands cannot hide them.
  if (sampleRate >= 24000) detectors.push(new TransientDetector(sampleRate, [[8200, 12000]], 3.55, firstSample));
  return detectors;
}

function waveformMatch(samples, offset, shape) {
  let product = 0;
  let power = 0;
  for (let index = 0; index < shape.length; index++) {
    const sample = samples[offset + index];
    product += sample * shape[index];
    power += sample * sample;
  }
  return { product, power };
}

const BEAT_MATCH_MIN_CLIPS = 6;
const BEAT_MATCH_RESEED_MISSES = 3;

class BeatMatcher {
  constructor(sampleRate) {
    this.sampleRate = sampleRate;
    this.lead = Math.round(sampleRate * 0.00035);
    this.length = Math.max(1, Math.round(sampleRate * 0.0015));
    this.alignment = Math.max(1, Math.round(sampleRate * 0.00022));
    this.radius = Math.max(1, Math.round(sampleRate * 0.0012));
    this.reset();
  }

  reset() {
    this.strands = [null, null];
  }

  observe(read, side, time) {
    const first = Math.round(time * this.sampleRate) - this.lead - this.alignment;
    const samples = read(first, this.length + 2 * this.alignment);
    if (!samples) return;
    let previous = this.strands[side];
    let offset = this.alignment;
    if (previous) {
      // Align each new clip with the existing waveform before averaging it.
      let best = 0.72;
      offset = -1;
      for (let index = 0; index <= 2 * this.alignment; index++) {
        const { product, power } = waveformMatch(samples, index, previous.shape);
        const similarity = product / Math.sqrt(power);
        if (similarity <= best || !Number.isFinite(similarity)) continue;
        best = similarity;
        offset = index;
      }
      if (offset <= 0 || offset >= 2 * this.alignment) {
        if (previous.count >= BEAT_MATCH_MIN_CLIPS) return;
        // A poor first clip can keep every subsequent clean beat from matching.
        previous.misses += 1;
        if (previous.misses < BEAT_MATCH_RESEED_MISSES) return;
        previous = null;
        offset = this.alignment;
      }
    }
    const shape = samples.slice(offset, offset + this.length);
    const energy = Math.hypot(...shape);
    if (energy <= MIN_NOISE) return;
    const count = (previous?.count ?? 0) + 1;
    const weight = 1 / Math.min(count, 12);
    for (let index = 0; index < shape.length; index++) {
      shape[index] = shape[index] / energy * weight + (previous?.shape[index] ?? 0) * (1 - weight);
    }
    const norm = Math.hypot(...shape);
    for (let index = 0; index < shape.length; index++) shape[index] /= norm;
    const delay = this.alignment - offset;
    this.strands[side] = { shape, count, misses: 0, delay: (previous?.delay ?? 0) * (1 - weight) + delay * weight };
  }

  find(read, side, prediction) {
    const template = this.strands[side];
    if (!template || template.count < BEAT_MATCH_MIN_CLIPS) return null;
    const { shape, delay } = template;
    const first = Math.round(prediction * this.sampleRate - delay) - this.lead - this.radius;
    const samples = read(first, this.length + 2 * this.radius);
    const step = Math.max(1, Math.round(this.sampleRate * 0.0007));
    // Estimate the background in the same correlation units, between beats.
    const background = read(first + Math.round(this.sampleRate * 0.03), this.length + 23 * step);
    if (!samples || !background) return null;
    const noise = Array.from({ length: 24 }, (_, index) => Math.abs(waveformMatch(background, index * step, shape).product));
    const threshold = Math.max(6 * MIN_NOISE, 5.2 * quantile(noise, 0.75));
    let best = -1;
    let peak = threshold;
    for (let offset = 1; offset < 2 * this.radius; offset++) {
      const { product, power } = waveformMatch(samples, offset, shape);
      if (product <= peak || product < 0.36 * Math.sqrt(power)) continue;
      best = offset;
      peak = product;
    }
    if (best < 0) return null;
    const left = waveformMatch(samples, best - 1, shape).product;
    const right = waveformMatch(samples, best + 1, shape).product;
    if (left >= peak || right >= peak) return null;
    const fraction = (right - left) / (2 * (2 * peak - left - right));
    return (first + best + fraction + this.lead + delay) / this.sampleRate;
  }
}

export class WatchAnalyzer {
  constructor(sampleRate, { beatRate = 0, liftAngle = 52 } = {}) {
    this.sampleRate = sampleRate;
    this.clockScale = 1;
    this.sample = 0;
    this.level = 0;
    this.blockPeak = 0;
    this.lastClip = -Infinity;
    this.signalToNoise = 0;
    this.inputHighPass = new ChebyshevFilter(Math.min(INPUT_HIGH_PASS_HZ, sampleRate * 0.45), sampleRate, true);
    // A low-pass stage is unnecessary when the capture cannot contain frequencies above the cutoff.
    this.inputLowPass = sampleRate > 2 * INPUT_LOW_PASS_HZ
      ? new ChebyshevFilter(INPUT_LOW_PASS_HZ, sampleRate, false) : null;
    this.detectors = createDetectors(sampleRate);
    this.waveformBuffer = new Float32Array(Math.ceil(sampleRate));
    this.beatMatcher = new BeatMatcher(sampleRate);
    this.waveformStart = 0;
    this.waveform = null;
    this.lastWaveformSample = 0;
    this.previewWaveform = null;
    this.nextPreviewSample = 0;
    this.beatRate = beatRate;
    this.liftAngle = liftAngle;
    this.lock = null;
    this.reading = null;
    this.traceHistory = [];
    this.traceThrough = -Infinity;
    this.traceFit = null;
    this.unlockMarks = new Map();
    this.unlockPhases = null;
    this.unlockFit = null;
    this.unlockImpactOffsets = null;
    this.unlockLostAt = null;
    this.scopeOffsets = null;
    this.nextAnalysis = 0.5;
  }

  get time() {
    return this.sample / this.sampleRate;
  }

  get traceEnd() {
    return Math.max(0, this.time * this.clockScale - TRACE_DELAY_SECONDS);
  }

  get trace() {
    return this.traceInWindow(this.traceFit?.end, this.traceFit?.latestSlot);
  }

  get displayedTrace() {
    return this.traceInWindow(this.traceEnd);
  }

  traceInWindow(end, referenceSlot) {
    const fit = this.traceFit;
    if (!fit) return [];
    const start = Math.max(0, end - TRACE_SECONDS);
    const scale = this.clockScale;
    const visible = this.traceHistory.filter(point => point.time * scale >= start && point.time * scale <= end);
    const latestSlot = referenceSlot ?? visible.findLast(point => point.kind < 2)?.slot ?? fit.latestSlot;
    const nominal = 3600 / this.lock.beatRate / scale;
    // Reference the nominal grid to the most recent displayed beat.
    const zero = fit.anchor + fit.phaseCorrection + latestSlot * (fit.period - nominal);
    return visible.map(({ time, phaseTime, slot, kind }) => ({
      time: time * scale,
      phase: (zero + slot * nominal - phaseTime) * scale * 1000,
      kind,
    }));
  }

  get input() {
    return {
      level: this.level,
      blockPeak: this.blockPeak,
      clipped: this.time - this.lastClip < 1.5,
      snr: this.signalToNoise,
    };
  }

  push(samples, firstSample = this.sample) {
    const missing = firstSample - this.sample;
    if (missing < 0) return;
    if (missing > 0) {
      // Keep captures within one continuous segment and discard the filter's history across gaps.
      this.waveformStart = firstSample;
      this.previewWaveform = null;
      this.nextPreviewSample = firstSample;
      this.inputHighPass.reset();
      this.inputLowPass?.reset();
    }
    if (missing > this.sampleRate * LOCK_HOLD_SECONDS) {
      this.clear();
      this.sample = firstSample;
      this.detectors = createDetectors(this.sampleRate, firstSample);
    } else if (missing > 0) {
      // A missing render block is elapsed time. Leave its section silent.
      this.push(new Float32Array(missing));
    }
    let peak = 0;
    for (const sample of samples) {
      const magnitude = Math.abs(sample);
      peak = Math.max(peak, magnitude);
      if (magnitude >= 0.985) this.lastClip = this.time;
      const highPassed = this.inputHighPass.run(sample);
      const filtered = this.inputLowPass?.run(highPassed) ?? highPassed;
      this.waveformBuffer[this.sample % this.waveformBuffer.length] = filtered;
      for (const detector of this.detectors) detector.add(filtered, this.sample);
      this.sample += 1;
    }
    this.blockPeak = peak;
    this.level = Math.max(peak, this.level * Math.exp(-samples.length / this.sampleRate / 0.3));
    if (this.time >= this.nextAnalysis) {
      this.nextAnalysis = this.time + 0.48;
      this.analyze();
    } else if (!this.reading?.holding) {
      this.updateWaveform();
    }
    if (this.waveform && this.sample - this.lastWaveformSample > this.sampleRate * LOCK_HOLD_SECONDS) {
      this.waveform = null;
    }
    if (!this.waveform && this.sample >= this.nextPreviewSample) this.updatePreviewWaveform();
  }

  analyze() {
    const now = this.time;
    const end = now - GROUP_SECONDS - 0.01;
    const start = Math.max(0.13, end - SEARCH_SECONDS);
    const windows = this.detectors.map(({ events }) => {
      while (events.length && events[0].time < now - FIT_SECONDS) events.shift();
      return events.filter(event => event.time >= start && event.time <= end);
    });
    const previous = this.lock;
    const recent = windows[previous?.detectorIndex ?? 0];
    this.signalToNoise = recent.length ? 20 * Math.log10(quantile(recent.map(event => event.strength))) : 0;
    const marks = timingEvents(recent, previous?.usePeak);
    const shifted = previous && shiftedImpacts(marks, start, end, previous);
    if (shifted) {
      this.publish(shifted, shifted.timing);
      return;
    }
    let tracked = previous && track(marks, start, end, previous);
    if (previous && (!tracked || tracked.coverage < 0.8)) {
      for (const [detectorIndex, candidates] of windows.entries()) {
        if (detectorIndex === previous.detectorIndex) continue;
        const alternate = track(timingEvents(candidates, previous.usePeak), start, end, previous);
        if (!alternate) continue;
        const slot = Math.round((end - previous.anchor) / previous.period);
        const drift = slot * (alternate.timing.period - previous.period);
        const aligned = previous.offsets.every((offset, side) => Math.abs(alternate.timing.offsets[side] - offset + drift) < 0.004);
        if (aligned && (!tracked || alternate.coverage > tracked.coverage + 0.15)) {
          tracked = { ...alternate, detectorIndex };
        }
      }
    }
    if (tracked) {
      const { events } = this.detectors[tracked.detectorIndex];
      const history = matchGrid(timingEvents(events.filter(event => event.peakTime >= previous.since), previous.usePeak), previous.anchor,
        previous.period, tracked.tolerance, previous.offsets, true);
      const fit = robustFit(history, { period: previous.period, ...TRACK_FIT })
        ?? (tracked.timing.singleStrand ? followAudibleStrand(history, previous) : null);
      const nominal = 3600 / previous.beatRate;
      const timing = fit && Math.abs(fit.period / nominal - 1) <= MAX_PERIOD_DEVIATION ? fit : tracked.timing;
      this.publish(tracked, timing);
      return;
    }

    if (previous && now - previous.lastBeat <= LOCK_HOLD_SECONDS) {
      this.reading = { ...this.reading, holding: true, amplitude: this.input.clipped ? null : this.reading.amplitude };
      return;
    }

    if (end - start >= 2.8) {
      const beatRates = this.beatRate ? [this.beatRate] : BEAT_RATES;
      let best = null;
      for (const [detectorIndex, candidates] of windows.entries()) {
        for (const usePeak of [false, true]) {
          const acquired = acquire(timingEvents(candidates, usePeak), start, end, beatRates, detectorIndex > 0, usePeak);
          if (!acquired) continue;
          const { timing } = acquired;
          const coverage = timing.clean.length / expectedBeats(start, end, timing.anchor, timing.period);
          const errors = timing.clean.map(point => Math.abs(point.time - timing.offsets[parity(point.index)] - point.index * timing.period));
          // If one strand starts on a faint pre-click and the other on its loud impact,
          // the difference between their onset times masquerades as beat error.
          const delays = [[], []];
          for (const point of timing.clean) delays[parity(point.index)].push(point.peakTime - point.time);
          const mismatch = Math.abs(quantile(delays[0]) - quantile(delays[1]));
          const quality = coverage - quantile(errors) / 0.015 - Math.min(0.5, mismatch / 0.018);
          if (!best || quality > best.quality + 0.025) best = { ...acquired, quality, detectorIndex, usePeak };
          if (quality >= 0.97) break;
        }
        if (best?.quality >= 0.97) break;
      }
      if (best) {
        let { timing } = best;
        if (previous?.beatRate === best.beatRate) {
          // Keep beat numbering continuous when the same cadence is reacquired.
          const last = timing.clean.at(-1);
          const shift = Math.round((last.time - previous.anchor) / previous.period) - last.index;
          timing = {
            ...timing,
            anchor: timing.anchor - shift * timing.period,
            offsets: [0, 1].map(side => timing.offsets[parity(side - shift)] - shift * timing.period),
            clean: timing.clean.map(point => ({ ...point, index: point.index + shift })),
          };
          this.unlockMarks.clear();
          this.unlockPhases = null;
          this.unlockFit = null;
        } else {
          this.clear();
        }
        this.publish({ ...best, timing, since: timing.clean[0].groupTime }, timing);
        return;
      }
    }
    this.clear();
  }

  publish(active, timing) {
    const sameTrack = this.lock?.since === active.since;
    const impacts = consistentImpactTiming(timing);
    if (impacts) {
      timing = impacts;
      active = { ...active, usePeak: true };
      // The impact landmark can change without moving the audible first
      // pulse. Keep its sample-clock reference on the same measurement.
      if (!sameTrack) {
        this.unlockPhases = null;
        this.unlockFit = null;
        this.unlockMarks.clear();
      }
    }
    const now = this.time;
    const nominal = 3600 / active.beatRate;
    const { events } = this.detectors[active.detectorIndex];
    const changedDetector = this.lock?.detectorIndex !== active.detectorIndex;
    const previousUnlock = sameTrack ? this.unlockFit : null;
    this.lock = {
      usePeak: active.usePeak,
      detectorIndex: active.detectorIndex,
      beatRate: active.beatRate,
      anchor: timing.anchor,
      period: timing.period,
      offsets: timing.offsets,
      since: active.since,
      lastBeat: active.timing.clean.at(-1).time,
      // A quiet watch can have several clicks inside the old timing window.
      // Preserve the measured landmark when the loudest click changes.
      tolerance: Math.min(timing.period * 0.25, 0.032, Math.max(0.002,
        4 * quantile(timing.clean.map(p => Math.abs(p.time - timing.offsets[parity(p.index)] - p.index * timing.period)), 0.85))),
    };
    // Relearn the startup template from the longer fit before using it for the readings.
    const recalibrate = previousUnlock && fitSpan(previousUnlock) < FIRST_PULSE_RATE_SECONDS && fitSpan(timing) >= FIRST_PULSE_RATE_SECONDS;
    const recalibrated = recalibrate && !timing.singleStrand
      ? findUnlockingTiming(this.detectors, timing, this.unlockMarks, null, null) : null;
    const unlocking = timing.singleStrand ? null : recalibrated
      ?? findUnlockingTiming(this.detectors, timing, this.unlockMarks, this.unlockPhases, previousUnlock);
    // Keep the first-pulse reference through a brief loss of template matches.
    this.unlockLostAt = !unlocking && previousUnlock && !timing.singleStrand ? this.unlockLostAt ?? now : null;
    const holdUnlock = this.unlockLostAt != null && now - this.unlockLostAt < UNLOCK_HOLD_SECONDS;
    const measured = unlocking?.fit ?? (holdUnlock ? previousUnlock : timing);
    const useUnlocking = Boolean(unlocking) || holdUnlock;
    const impactTiming = !useUnlocking && (active.usePeak || timing.clean.every(point => point.time === point.peakTime));
    const changedClick = unlocking && this.unlockPhases && unlocking.phases.some((phase, side) => phase !== this.unlockPhases[side]);
    const changedTiming = !sameTrack || (impacts && !useUnlocking) || changedClick || Boolean(this.unlockFit) !== useUnlocking
      || this.reading?.impactTiming !== impactTiming;
    if (changedTiming || changedDetector) this.beatMatcher.reset();
    if (!sameTrack || changedDetector || impacts) this.scopeOffsets = null;
    const trackedByGroup = useUnlocking && new Map(timing.clean.map(point => [point.groupTime, point]));
    if (unlocking) {
      this.unlockMarks = unlocking.marks;
      this.unlockFit = unlocking.fit;
      this.unlockPhases = unlocking.phases;
      this.unlockImpactOffsets = traceImpactOffsets(measured, trackedByGroup);
      const slot = measured.clean.at(-1).index;
      this.scopeOffsets = measured.offsets.map((offset, side) => offset - timing.offsets[side] + slot * (measured.period - timing.period));
    } else if (!holdUnlock) {
      this.unlockMarks = new Map();
      this.unlockFit = null;
      this.unlockImpactOffsets = null;
    }
    const timingSettling = useUnlocking && fitSpan(measured) < FIRST_PULSE_RATE_SECONDS;
    const ratePeriod = timingSettling ? timing.period : measured.period;
    // While the rate settles, apply each first pulse's measured delay to its
    // strand. Unequal delays to the loud impact would otherwise inflate beat error.
    const offsets = timingSettling ? timing.offsets.map((offset, side) => offset + this.unlockPhases[side].phase) : measured.offsets;
    const beatError = measured.singleStrand ? null : Math.abs(offsets[0] - offsets[1]) * this.clockScale * 1000;
    let amplitude = null;
    if (now - this.lastClip > 1.5) {
      const start = Math.max(active.since, now - LIFT_SECONDS);
      const firstTimes = useUnlocking && new Map(measured.clean.map(point => [point.index, point.time]));
      amplitude = measureAmplitude(this.detectors, active, this.liftAngle, timing, start, firstTimes);
    }
    this.reading = {
      beatRate: active.beatRate,
      rate: (nominal / (ratePeriod * this.clockScale) - 1) * 86400,
      amplitude,
      beatError,
      impactTiming,
      timingSettling,
      coverage: active.coverage,
      purity: active.purity,
      count: measured.clean.length,
      holding: false,
    };
    this.updateWaveform();

    // Finalize each observed slot once. A later fit or filter change must not
    // recolor earlier beats or turn a previously confirmed tick into an outlier.
    const through = now - GROUP_SECONDS - 0.01;
    const traceStart = (this.traceEnd - TRACE_SECONDS) / this.clockScale;
    const visibleStart = Math.max(traceStart, active.since, useUnlocking ? measured.clean[0].groupTime : -Infinity);
    const visible = events.filter(point => point.time >= visibleStart && point.time > this.traceThrough && point.time <= through);
    const traceLimit = inlierLimit(measured.clean.map(point => timingError(point, measured)), Math.min(0.016, this.lock.tolerance));
    const arrivals = useUnlocking
      ? measured.clean : matchGrid(timingEvents(visible, active.usePeak), timing.anchor, timing.period, traceLimit, timing.offsets, true);
    const assigned = new Map(arrivals.map(point => [point.groupTime, point]));
    this.traceHistory = this.traceHistory.filter(point => point.time >= traceStart);
    const lastSlot = this.traceHistory.findLast(point => point.kind < 2)?.slot ?? -Infinity;
    const latestSlot = measured.clean.at(-1).index;
    const previousTraceFit = this.traceFit;
    let phaseCorrection = previousTraceFit?.phaseCorrection ?? 0;
    if (previousTraceFit && changedTiming) {
      // Align the timing references at the handoff so plotted beats keep their shape.
      phaseCorrection += previousTraceFit.anchor - measured.anchor + latestSlot * (previousTraceFit.period - measured.period);
    }
    this.traceFit = { anchor: measured.anchor, period: measured.period, phaseCorrection, latestSlot, end: now * this.clockScale };
    const refinements = visible.length ? [0, 1].map(side => {
      const recent = measured.clean.filter(point => parity(point.index) === side
        && point.groupTime <= this.traceThrough && now - point.time < 9).slice(-24);
      return refineTraceTiming(this.detectors, recent, trackedByGroup);
    }) : [];
    for (const event of visible) {
      let beat = assigned.get(event.time);
      let impactPhase;
      if (!beat && trackedByGroup) {
        const impact = trackedByGroup.get(event.time);
        if (impact) {
          const time = holdUnlock ? this.unlockingArrival(impact) : null;
          if (time != null && timingError({ time, index: impact.index }, measured) <= traceLimit) beat = { ...impact, time };
          else {
            impactPhase = alignedImpactTime(impact, measured, this.unlockImpactOffsets, traceLimit);
            if (impactPhase != null) beat = { ...impact, time: impactPhase };
          }
        }
      }
      if (beat && beat.index <= lastSlot) continue;
      const time = beat?.time ?? (active.usePeak ? event.peakTime : event.time);
      const slot = beat?.index ?? Math.round((time - measured.anchor) / measured.period);
      const phaseTime = beat ? impactPhase ?? refinements[parity(slot)]?.(beat) ?? time : time;
      this.traceHistory.push({ time, phaseTime: phaseTime + phaseCorrection, slot, kind: beat ? parity(slot) : 2 });
    }
    const from = Math.max(this.traceThrough, visibleStart);
    // Leave displaced transients as outliers instead of matching part of a loud click at a different phase.
    const nearby = events.filter(point => point.time >= from - MAX_PULSE_SECONDS && point.time <= through);
    const observed = matchGrid(nearby, measured.anchor, measured.period, MAX_PULSE_SECONDS, measured.offsets);
    const occupied = new Set([...observed, ...timing.clean, ...arrivals].map(point => point.index));
    const recovered = this.recoverTraceBeats(measured, occupied, from, through, lastSlot);
    if (recovered.length) {
      for (const { time, slot } of recovered) {
        this.traceHistory.push({ time, phaseTime: time + phaseCorrection, slot, kind: parity(slot) });
      }
      this.traceHistory.sort((a, b) => a.time - b.time);
    }
    this.traceThrough = through;
  }

  recoverTraceBeats(timing, occupied, from, through, lastSlot) {
    if (this.input.clipped) return [];
    const earliest = Math.max(this.waveformStart, this.sample - this.waveformBuffer.length);
    const read = (start, length) => start >= earliest && start + length <= this.sample
      ? this.copyWaveformSamples(start, length) : null;
    for (const point of timing.clean) {
      if (point.groupTime <= this.traceThrough || point.groupTime > through || point.time < earliest / this.sampleRate) continue;
      if (point.strength < 6 || timingError(point, timing) > 0.001) continue;
      this.beatMatcher.observe(read, parity(point.index), point.time);
    }

    const firstTime = Math.max(from, earliest / this.sampleRate);
    const firstSlot = Math.max(lastSlot + 1, Math.floor((firstTime - timing.anchor) / timing.period) - 1);
    const endSlot = Math.ceil((through - timing.anchor) / timing.period) + 1;
    const radius = this.beatMatcher.radius / this.sampleRate;
    const recovered = [];
    for (let slot = firstSlot; slot <= endSlot; slot++) {
      if (occupied.has(slot)) continue;
      const side = parity(slot);
      const prediction = timing.offsets[side] + slot * timing.period;
      if (prediction < firstTime - radius || prediction > through + radius) continue;
      const time = this.beatMatcher.find(read, side, prediction);
      if (time != null && time > firstTime && time <= through) recovered.push({ time, slot });
    }
    return recovered;
  }

  unlockingArrival(point) {
    const side = parity(point.index);
    const prediction = this.unlockFit.offsets[side] + point.index * this.unlockFit.period;
    return this.unlockMarks.get(point.groupTime)?.time ?? matchUnlockingPulse(this.unlockPhases[side], prediction);
  }

  scopePulse(point) {
    const side = parity(point.index);
    if (this.unlockFit) {
      const time = this.unlockingArrival(point);
      if (time != null) return { time, source: 'measured' };
      const aligned = alignedImpactTime(point, this.unlockFit, this.unlockImpactOffsets, 0.0007);
      if (aligned != null) return { time: aligned, source: 'aligned' };
      // The prediction positions the waveform only. Timing still requires a measured pulse.
      const predicted = this.unlockFit.offsets[side] + point.index * this.unlockFit.period;
      return { time: predicted, source: 'estimated' };
    }
    if (this.scopeOffsets) return { time: point.time + this.scopeOffsets[side], source: 'estimated' };
    return { time: point.time, source: this.reading?.impactTiming ? 'impact' : 'measured' };
  }

  updateWaveform() {
    const lock = this.lock;
    if (!lock) return;
    const millisecondsPerSample = this.clockScale * 1000 / this.sampleRate;
    // Use a fixed time span for a given beat rate, with room for the tock's lift pulses.
    const nominalPeriod = 3600 / lock.beatRate;
    const endMilliseconds = Math.ceil((nominalPeriod * 1150 + 40) / 25) * 25;
    const before = Math.floor(-SCOPE_START_MS / millisecondsPerSample);
    const after = Math.floor(endMilliseconds / millisecondsPerSample);
    const earliest = Math.max(this.waveformStart, this.sample - this.waveformBuffer.length);
    const { events } = this.detectors[lock.detectorIndex];
    const firstTime = Math.max(lock.since, earliest / this.sampleRate);
    const first = events.findLastIndex(event => event.time < firstTime) + 1;
    // Match the latest completed groups against the current lock between timing fits.
    const marks = timingEvents(events.slice(first), lock.usePeak);
    const beats = matchGrid(marks, lock.anchor, lock.period, lock.tolerance, lock.offsets, true);
    for (let index = beats.length - 2; index >= 0; index--) {
      const tick = beats[index];
      const tock = beats[index + 1];
      if (parity(tick.index) || tock.index !== tick.index + 1) continue;
      if (tick.index <= (this.waveform?.slot ?? -Infinity)) return;
      const tickReference = this.scopePulse(tick);
      const tockReference = this.scopePulse(tock);
      const trigger = Math.round(tickReference.time * this.sampleRate);
      const start = trigger - before;
      if (trigger <= (this.waveform?.trigger ?? -Infinity) || start < earliest) return;
      if (trigger + after >= this.sample) continue;
      const tockMilliseconds = (tockReference.time * this.sampleRate - trigger) * millisecondsPerSample;
      if (tockMilliseconds <= 0 || tockMilliseconds > after * millisecondsPerSample) continue;
      const samples = this.copyWaveformSamples(start, before + after + 1);
      this.waveform = {
        slot: tick.index, trigger, triggerOffset: before, millisecondsPerSample, endMilliseconds, tockMilliseconds,
        tickSource: tickReference.source, tockSource: tockReference.source, samples,
      };
      this.lastWaveformSample = this.sample;
      this.previewWaveform = null;
      return;
    }
  }

  updatePreviewWaveform() {
    const millisecondsPerSample = this.clockScale * 1000 / this.sampleRate;
    const length = Math.floor(SCOPE_PREVIEW_MS / millisecondsPerSample) + 1;
    const start = Math.max(this.waveformStart, this.sample - length);
    if (start >= this.sample) return;
    const samples = this.copyWaveformSamples(start, this.sample - start);
    this.previewWaveform = { samples, millisecondsPerSample, endMilliseconds: SCOPE_PREVIEW_MS };
    this.nextPreviewSample = this.sample + Math.round(0.1 * this.sampleRate);
  }

  copyWaveformSamples(start, length) {
    const buffer = this.waveformBuffer;
    const offset = start % buffer.length;
    const first = buffer.subarray(offset, offset + length);
    const samples = new Float32Array(length);
    samples.set(first);
    if (first.length < length) samples.set(buffer.subarray(0, length - first.length), first.length);
    return samples;
  }

  clear() {
    this.beatMatcher.reset();
    this.unlockMarks.clear();
    this.unlockPhases = null;
    this.unlockFit = null;
    this.unlockImpactOffsets = null;
    this.unlockLostAt = null;
    this.scopeOffsets = null;
    this.traceThrough = -Infinity;
    this.traceHistory = [];
    this.traceFit = null;
    this.lock = null;
    this.reading = null;
    this.waveform = null;
  }
}
