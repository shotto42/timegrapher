export const DEMO = Object.freeze({ beatRate: 28800, rate: 12.4, amplitude: 284, beatError: 0.46, liftAngle: 52 });

export function createWatchAudio(sampleRate, settings = {}) {
  const { beatRate, rate, amplitude, beatError, liftAngle } = { ...DEMO, ...settings };
  const { noise = 0.0016, hum = 0.006, pulseCount = 3, missingEvery = 0, interference = false,
    tickLevel = 0.066, jitter = 0.00005 } = settings;
  const period = (3600 / beatRate) / (1 + rate / 86400);
  const liftTime = 2 * period / Math.PI * Math.asin(liftAngle / (2 * amplitude));
  const duration = 0.0013;
  const pulses = [
    { offset: 0, frequency: 2800, strength: 0.46 },
    { offset: liftTime * 0.38, frequency: 4550, strength: 0.36 },
    { offset: liftTime, frequency: 3450, strength: 1 },
  ].slice(0, pulseCount);
  let index = 0;
  let beatIndex = 0;
  let beatTime = 0.29;
  let seed = 1533481;

  function random() {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed / 4294967296;
  }

  return size => {
    const audio = new Float32Array(size);
    for (let frame = 0; frame < size; frame++, index++) {
      const time = index / sampleRate;
      let local = time - beatTime;
      if (local > liftTime + duration) {
        beatIndex += 1;
        beatTime = 0.29 + beatIndex * period + (beatIndex % 2) * beatError / 1000 + (random() - 0.5) * jitter;
        local = time - beatTime;
      }
      const air = noise * (random() + random() - 1);
      let signal = air + hum * (Math.sin(2 * Math.PI * 118 * time) + 0.35 * Math.sin(2 * Math.PI * 236 * time));
      if (local >= 0 && (!missingEvery || beatIndex % missingEvery !== 0)) {
        for (const pulse of pulses) {
          const offset = local - pulse.offset;
          if (offset < 0 || offset > duration) continue;
          signal += tickLevel * pulse.strength * Math.sin(2 * Math.PI * pulse.frequency * offset) * Math.exp(-offset / 0.00021);
        }
      }
      if (interference) {
        const bang = (time + 0.055 * Math.floor(time / 0.79)) % 0.79;
        if (bang < 0.002) signal += 0.18 * Math.sin(2 * Math.PI * 3800 * bang) * Math.exp(-bang / 0.00035);
      }
      audio[frame] = signal;
    }
    return audio;
  };
}
