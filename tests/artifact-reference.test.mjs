import test from 'node:test';
import assert from 'node:assert/strict';
import { correlateArtifactReference } from '../dist/analysis/index.js';
const interval = { recordingId: 'r', clockId: 'c', label: 'motion', channelKeys: ['ppg'], startTimeMs: 2000, endTimeMs: 6000 };
const wave = t => Math.sin(2 * Math.PI * .8 * t) + .6 * Math.sin(2 * Math.PI * 1.7 * t + .3);
const signal = (rate, lag = 0) => ({ recordingId: 'r', clockId: 'c', channelKey: 'ppg', startTimeMs: 0, sampleRateHz: rate, values: Float64Array.from({ length: rate * 10 }, (_, i) => wave(i / rate - lag)) });

test('correlation pairs native-rate signals by clock time and identifies a leading motion reference', () => {
  const evidence = correlateArtifactReference(signal(40, .25), { ...signal(20), channelKey: 'accel' }, interval, { minimumRms: .1, minimumCorrelation: .8, maxLagMs: 500 });
  assert.equal(evidence.confirmed, true);assert.ok(evidence.correlation > .98);assert.equal(evidence.lagMs, 250);assert.equal(evidence.samples, 80);
});

test('quiet movement, unrelated signals, missing samples and too little context cannot confirm artifacts', () => {
  const main = signal(20), quiet = { ...signal(20), values: Float64Array.from({ length: 200 }, () => .01) };
  assert.equal(correlateArtifactReference(main, quiet, interval, { minimumRms: .1 }).reason, 'low-motion');
  const other = { ...signal(20), values: Float64Array.from({ length: 200 }, (_, i) => Math.sin(i * 2.7)) };
  assert.equal(correlateArtifactReference(main, other, interval, { minimumRms: .1, minimumCorrelation: .8 }).confirmed, false);
  assert.equal(correlateArtifactReference(main, main, interval, { minimumRms: .1, receivedThroughTimeMs: 2100 }).reason, 'insufficient-data');
  const gap = { ...signal(20), values: signal(20).values.slice() };gap.values[70] = NaN;
  assert.equal(correlateArtifactReference(main, gap, interval, { minimumRms: .1, maxLagMs: 0 }).reason, 'insufficient-data');
  assert.throws(() => correlateArtifactReference(main, { ...main, clockId: 'other' }, interval, { minimumRms: .1 }), /clock/);
});

test('poisoning unreceived reference readings cannot change live corroboration', () => {
  const main = signal(20), reference = signal(20), poisoned = { ...reference, values: reference.values.slice() };
  poisoned.values.fill(999999, 91);const options = { minimumRms: .1, receivedThroughTimeMs: 4500 };
  assert.deepEqual(correlateArtifactReference(main, reference, interval, options), correlateArtifactReference(main, poisoned, interval, options));
});
