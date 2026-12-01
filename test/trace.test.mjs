import assert from 'node:assert/strict';
import test from 'node:test';
import { drawScope, nextScopeReference } from '../app/scope.mjs';
import { drawTrace } from '../app/trace.mjs';

test('keeps a fixed vertical scale as the rate changes', () => {
  const positions = [];
  const noop = () => {};
  const context = {
    setTransform: noop, clearRect: noop, beginPath: noop, moveTo: noop, lineTo: noop,
    stroke: noop, fillText: noop, save: noop, rect: noop, clip: noop, fill: noop, restore: noop,
    arc(_x, y) { positions.push(y); },
  };
  const canvas = { clientWidth: 600, clientHeight: 347, getContext: () => context };
  const beats = [{ time: 23, phase: -0.25, kind: 0 }, { time: 23.1, phase: 0.25, kind: 1 }];
  const gap = reading => {
    positions.length = 0;
    drawTrace(canvas, beats, 24, reading);
    assert.equal(positions.length, 2);
    return positions[0] - positions[1];
  };

  for (const rate of [1, 24, -24, 120]) {
    assert.ok(Math.abs(gap({ rate, beatError: 0.5 }) - 30) < 1e-9);
  }
});

test('draws both beats on one linear scale with room above the strongest peak', () => {
  const noop = () => {};
  let positions;
  const context = {
    setTransform: noop, clearRect: noop, setLineDash: noop, fillText: noop, stroke: noop,
    save: noop, rect: noop, clip: noop, restore: noop, moveTo: noop,
    beginPath() { positions = []; },
    lineTo(_x, y) { positions.push(y); },
  };
  const canvas = { clientWidth: 500, clientHeight: 250, getContext: () => context };
  const wave = { triggerOffset: 1, millisecondsPerSample: 20, endMilliseconds: 40, tockMilliseconds: 20 };
  const first = new Float32Array([0, 0.125, 0.5]);
  const reference = nextScopeReference({ ...wave, samples: first }, undefined, 0);
  drawScope(canvas, { ...wave, samples: first }, reference);
  const firstPositions = positions;
  drawScope(canvas, { ...wave, samples: new Float32Array([0, 0.125, 0.25]) }, reference);
  assert.equal(firstPositions.length, 3);
  const centerToEdge = (canvas.clientHeight - 29 - 28) / 2;
  const peakHeight = firstPositions[0] - firstPositions[2];
  assert.ok(peakHeight > 0.8 * centerToEdge && peakHeight < centerToEdge);
  assert.equal(positions[1], firstPositions[1]);
  assert.ok(Math.abs(positions[0] - positions[2] - peakHeight / 2) < 1e-9);
});

test('tracks the stronger beat even with a louder knock between tick and tock', () => {
  const samples = new Float32Array(220);
  const wave = { samples, triggerOffset: 20, tockMilliseconds: 125, millisecondsPerSample: 1 };
  samples[27] = 0.125;
  samples[85] = 1;
  samples[152] = -0.25;
  assert.equal(nextScopeReference(wave, undefined, 0), 0.25);
  samples[27] = -0.5;
  assert.equal(nextScopeReference(wave, undefined, 0), 0.5);
});

test('adjusts scope gain gradually to sustained changes at different frame rates', () => {
  const loud = { samples: Float32Array.of(0.5) };
  const quiet = { samples: Float32Array.of(0.125) };
  const settle = (wave, reference, step) => {
    for (let frame = 0; frame < 10 / step; frame++) {
      reference = nextScopeReference(wave, reference, step);
    }
    return reference;
  };
  for (const [wave, start] of [[quiet, 0.5], [loud, 0.125]]) {
    const first = nextScopeReference(wave, start, 0.25);
    assert.ok(Math.abs(first / start - 1) < 0.2);
    const settled = settle(wave, start, 0.25);
    assert.ok(Math.abs(settled / wave.samples[0] - 1) < 0.02);
    assert.ok(Math.abs(settled - settle(wave, start, 0.1)) < 1e-8);
  }
});

test('makes a detected beat visible even below the preview noise floor', () => {
  const samples = Float32Array.of(0, 0.00001);
  const preview = { samples, millisecondsPerSample: 1 };
  const wave = { ...preview, triggerOffset: 0, tockMilliseconds: 1 };
  let reference = nextScopeReference(preview, undefined, 0);
  assert.ok(reference > samples[1]);
  for (let frame = 0; frame < 60; frame++) {
    reference = nextScopeReference(wave, reference, 0.25);
  }
  assert.ok(Math.abs(reference / samples[1] - 1) < 0.02);
});

test('holds the display scale in silence and limits a loud transient after a gap', () => {
  const silence = { samples: Float32Array.of(0) };
  assert.equal(nextScopeReference(silence, undefined, 0), undefined);
  const reference = 0.01;
  assert.equal(nextScopeReference(silence, reference, 5), reference);
  const afterKnock = nextScopeReference({ samples: Float32Array.of(1) }, reference, 5);
  assert.ok(afterKnock > reference && afterKnock < 1.5 * reference);
});
