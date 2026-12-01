const IDLE_MS = 8500;
const sameLevels = (a, b) => a.length === b.length && a.every((level, index) => Math.abs(level - b[index]) < 0.006);

export function findInput(inputs, label, role) {
  const normalize = value => value.replace(/\s+\([\da-f]{4}:[\da-f]{4}\)$/i, '').trim().toLowerCase();
  const name = normalize(label);
  const matches = inputs.filter(input => {
    const candidate = normalize(input.name);
    return candidate && (name === candidate || name.endsWith(` - ${candidate}`));
  });
  const preferred = matches.filter(input => input.role === role || (role === 'default' && input.default));
  if (matches.length === 1) return matches[0];
  if (role !== 'explicit' && preferred.length === 1) return preferred[0];
  throw new Error('The selected microphone could not be matched uniquely to a system input.');
}

export class GainController {
  constructor(openInput, idleMs = IDLE_MS) {
    this.openInput = openInput;
    this.idleMs = idleMs;
    this.pending = Promise.resolve();
    this.active = null;
  }

  run(operation) {
    const work = this.pending.then(operation);
    this.pending = work.catch(() => {});
    return work;
  }

  start(token, label, role) {
    return this.run(async () => {
      if (this.active) throw new Error('Automatic input gain is already active in another session.');
      const device = await this.openInput(label, role);
      try {
        const original = await device.read();
        if (!original.length || !original.every(level => Number.isFinite(level) && level >= 0)) {
          throw new Error('This microphone does not expose a readable input gain.');
        }
        const capture = { token, device, original, last: original, quiet: 0, changed: false, overridden: false };
        this.active = capture;
        this.renew(capture);
        return this.status(capture);
      } catch (error) {
        await device.close();
        throw error;
      }
    });
  }

  status(capture, state = 'active') {
    return { state, level: Math.round(Math.max(...capture.last) * 100) };
  }

  renew(capture) {
    clearTimeout(capture.expiry);
    capture.expiry = setTimeout(() => {
      this.run(() => this.active === capture && this.release()).catch(error => console.error(error.message));
    }, this.idleMs);
    capture.expiry.unref();
  }

  sample(token, peak, watchLike) {
    return this.run(async () => {
      const capture = this.active;
      if (!capture || capture.token !== token) throw new Error('Automatic input gain stopped. Toggle it to start again.');
      this.renew(capture);
      try {
        return await this.adjust(capture, peak, watchLike);
      } catch (error) {
        await this.release().catch(() => {});
        throw error;
      }
    });
  }

  async adjust(capture, peak, watchLike) {
    const { device, original } = capture;
    const levels = await device.read();
    if (!sameLevels(levels, capture.last)) capture.overridden = true;
    capture.last = levels;
    if (capture.overridden) return this.status(capture, 'manual');

    const level = Math.max(...levels);
    if (level === 0) return this.status(capture, 'limited');
    const quiet = watchLike && peak >= 0.00055 && peak < 0.019;
    capture.quiet = quiet ? capture.quiet + 1 : 0;
    let target = level;
    if (peak >= 0.985) target = Math.max(0.025, level * 0.7);
    else if (peak > 0.45) target = Math.max(0.025, level * 0.86);
    else if (capture.quiet >= 4) {
      target = Math.min(1, Math.max(...original) + 0.24, level + 0.035);
      capture.quiet = 0;
    }
    if (target < level && peak <= 0.45) return this.status(capture);
    if (Math.abs(target - level) < 0.009) return this.status(capture, peak > 0.45 ? 'limited' : 'active');

    await device.write(levels.map(channel => channel * target / level));
    capture.changed = true;
    const actual = await device.read();
    const moved = !sameLevels(actual, levels);
    capture.last = actual;
    return this.status(capture, moved ? 'adjusted' : 'limited');
  }

  stop(token) {
    return this.run(() => this.active?.token === token ? this.release() : undefined);
  }

  close() {
    return this.run(() => this.release());
  }

  async release() {
    const capture = this.active;
    if (!capture) return;
    this.active = null;
    clearTimeout(capture.expiry);
    const { device, original, last, changed, overridden } = capture;
    try {
      if (changed && !overridden && sameLevels(await device.read(), last)) await device.write(original);
    } finally {
      await device.close();
    }
  }
}
