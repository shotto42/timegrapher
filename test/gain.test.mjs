import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { findInput, GainController } from '../gain/controller.mjs';

const token = 'measurement';

function setup(initial, idleMs) {
  let level = [...initial];
  let writes = 0;
  const device = {
    read: async () => [...level],
    async write(value) { level = value; writes++; },
    close() {},
  };
  return {
    gain: new GainController(async () => device, idleMs),
    level: () => [...level],
    writes: () => writes,
    override: value => { level = value; },
  };
}

test('matches the captured browser microphone name and refuses ambiguous explicit inputs', () => {
  const webcam = { name: 'Mikrofon (Logi C270 HD WebCam)', id: 'webcam', default: true };
  const label = 'Standard - Mikrofon (Logi C270 HD WebCam) (046d:0825)';
  const duplicate = { ...webcam, id: 'other', default: false };
  assert.equal(findInput([webcam, duplicate], label, 'default'), webcam);
  assert.throws(() => findInput([webcam, duplicate], label, 'explicit'), /uniquely/);
  assert.throws(() => findInput([webcam], 'Other microphone', 'default'), /uniquely/);
});

test('cuts clipping promptly, keeps channel balance and restores the exact original gain', async () => {
  const subject = setup([1, 0.8]);
  assert.equal((await subject.gain.start(token, 'Input', 'explicit')).level, 100);
  assert.equal((await subject.gain.sample(token, 1, true)).level, 70);
  assert.ok(Math.abs(subject.level()[1] - 0.56) < 1e-10);
  assert.equal((await subject.gain.sample(token, 0.2, true)).level, 70);
  await subject.gain.stop(token);
  assert.deepEqual(subject.level(), [1, 0.8]);
});

test('does not amplify silence and limits slower increases to recurring quiet transients', async () => {
  const subject = setup([0.3]);
  await subject.gain.start(token, 'Input', 'explicit');
  for (let window = 0; window < 12; window++) await subject.gain.sample(token, 0.01, false);
  assert.equal(subject.writes(), 0);
  for (let window = 0; window < 5; window++) await subject.gain.sample(token, 0, true);
  assert.equal(subject.writes(), 0);
  for (let window = 0; window < 36; window++) await subject.gain.sample(token, 0.01, true);
  assert.ok(subject.level()[0] > 0.5 && subject.level()[0] <= 0.54);
  await subject.gain.close();
  assert.deepEqual(subject.level(), [0.3]);
});

test('preserves manual changes and prevents concurrent measurements from adjusting gain', async () => {
  const subject = setup([0.9]);
  await subject.gain.start(token, 'Input', 'explicit');
  await assert.rejects(subject.gain.start('other', 'Different input', 'explicit'), /already active/);
  await assert.rejects(subject.gain.sample('other', 1, true), /stopped/);
  await subject.gain.sample(token, 1, true);
  subject.override([0.49]);
  assert.equal((await subject.gain.sample(token, 1, true)).state, 'manual');
  await subject.gain.stop(token);
  assert.deepEqual(subject.level(), [0.49]);
});

test('restores gain when the browser stops sending sample summaries', async () => {
  const subject = setup([0.95], 20);
  await subject.gain.start(token, 'Input', 'explicit');
  await subject.gain.sample(token, 1, true);
  assert.ok(subject.level()[0] < 0.95);
  await pause(90);
  assert.deepEqual(subject.level(), [0.95]);
});
