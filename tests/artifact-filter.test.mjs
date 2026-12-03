import test from 'node:test';
import assert from 'node:assert/strict';
import { filterLabeledArtifacts, trainEventModel, scanEventModel } from '../dist/analysis/index.js';
import { createHeartRateSimulation, applyHeartRateRiseGate } from '../examples/heart-rate-simulation.js';
const signal = (rate = 10) => ({ recordingId: 'r', clockId: 'c', channelKey: 'ppg', startTimeMs: 0, sampleRateHz: rate, values: Float64Array.from({ length: rate * 10 }, (_, i) => i / rate) });
const interval = (start = 2000, end = 3000, label = 'Motion') => ({ recordingId: 'r', clockId: 'c', channelKeys: ['ppg'], startTimeMs: start, endTimeMs: end, label });

test('only designated artifact classes are reconstructed on each native sample grid; raw and ordinary events are unchanged', () => {
  for (const rate of [2, 10, 100]) {
    const raw = signal(rate), clean = raw.values.slice();raw.values.fill(999, 2 * rate, 3 * rate);const before = raw.values.slice();
    const result = filterLabeledArtifacts(raw, [interval(), interval(5000, 6000, 'Event')], { labels: ['Motion'], method: 'interpolate', contextSamples: 3 });
    assert.deepEqual(raw.values, before);assert.equal(result.replacements[0].status, 'estimated');
    result.values.forEach((value, i) => assert.ok(Math.abs(value - clean[i]) < 1e-10));
    assert.equal(result.mask.reduce((n, value) => n + Number(value === 2), 0), rate);
    assert.ok(result.mask.subarray(5 * rate, 6 * rate).every(x => x === 0));
  }
});

test('live interpolation waits for complete right context and never uses future anchors', () => {
  const raw = signal(), changed = { ...raw, values: raw.values.slice() };changed.values.fill(99999, 30);
  const options = { labels: ['Motion'], method: 'interpolate', receivedThroughTimeMs: 2900, contextSamples: 3 };
  const first = filterLabeledArtifacts(raw, [interval()], options), second = filterLabeledArtifacts(changed, [interval()], options);
  assert.equal(first.replacements[0].status, 'pending');assert.ok(first.values.subarray(20, 30).every(Number.isNaN));
  assert.deepEqual(first.values.subarray(0, 30), second.values.subarray(0, 30));
  const complete = filterLabeledArtifacts(raw, [interval()], { ...options, receivedThroughTimeMs: 3200 });
  assert.equal(complete.replacements[0].status, 'estimated');assert.equal(complete.values[25], 2.5);
});

test('overlapping artifacts merge, while absent context, gaps and long intervals stay masked', () => {
  const raw = signal();
  const merged = filterLabeledArtifacts(raw, [interval(2000, 2800), interval(2500, 3500, 'Shake')], { labels: ['Motion', 'Shake'], method: 'interpolate' });
  assert.equal(merged.replacements.length, 1);assert.equal(merged.replacements[0].status, 'estimated');assert.deepEqual(merged.replacements[0].labels, ['Motion', 'Shake']);
  const long = filterLabeledArtifacts(raw, [interval(1000, 5000)], { labels: ['Motion'], method: 'interpolate' });assert.equal(long.replacements[0].reason, 'too-long');
  const missing = { ...raw, values: raw.values.slice() };missing.values[19] = NaN;
  assert.equal(filterLabeledArtifacts(missing, [interval()], { labels: ['Motion'], method: 'interpolate' }).replacements[0].reason, 'missing-context');
  assert.equal(filterLabeledArtifacts(raw, [interval(0, 1000)], { labels: ['Motion'], method: 'interpolate' }).replacements[0].reason, 'missing-context');
  assert.equal(filterLabeledArtifacts(raw, [interval()], { labels: ['Motion'] }).replacements[0].reason, 'mask-requested');
});

test('different identities are excluded and clipped long artifacts cannot bypass duration limits', () => {
  const raw = signal(), options = { labels: ['Motion'], method: 'interpolate' };
  for (const patch of [{ recordingId: 'other' }, { clockId: 'other' }, { channelKeys: ['eeg'] }]) assert.equal(filterLabeledArtifacts(raw, [{ ...interval(), ...patch }], options).replacements.length, 0);
  const clipped = filterLabeledArtifacts(raw, [interval(-60000, 1000)], options);assert.equal(clipped.replacements[0].reason, 'too-long');
  assert.throws(() => filterLabeledArtifacts(raw, [interval(3000, 2000)], options), /interval/);
});

test('a trained artifact name on unseen data drives filtering without relabeling or retraining from the output', async () => {
  const sim = createHeartRateSimulation(), labels = sim.starters.map(e => e.background ? e : { ...e, label: 'Motion artifact' });
  const originalLabels = structuredClone(labels), model = trainEventModel(sim.recordings, labels, { channelKeys: ['heartRate'], analysisRateHz: 2, lowpassHz: .4, detrend: 'none', durationCandidatesPerLabel: 33 });
  const recording = sim.recordings[1], block = recording.streams[0], originalRaw = block.channels[0].values.slice();
  const scan = await scanEventModel(model, recording, { threshold: .72, stepMs: 500 }), events = applyHeartRateRiseGate(scan.events, recording, 12);
  const result = filterLabeledArtifacts({ recordingId: recording.id, clockId: recording.clockId, channelKey: 'heartRate', startTimeMs: block.startTimeMs, sampleRateHz: block.sampleRateHz, values: block.channels[0].values }, events, { labels: ['Motion artifact'], method: 'interpolate', maxInterpolationMs: 120000 });
  assert.ok(result.replacements.length >= 4);assert.ok(result.replacements.every(r => r.status === 'estimated'));
  assert.deepEqual(block.channels[0].values, originalRaw);assert.deepEqual(labels, originalLabels);assert.equal(model.annotationCount, labels.length);
});
