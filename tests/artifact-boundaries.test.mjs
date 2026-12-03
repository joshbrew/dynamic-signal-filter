import test from 'node:test';
import assert from 'node:assert/strict';
import { refineArtifactBoundaries, trainEventModel, scanEventModel, filterLabeledArtifacts } from '../dist/analysis/index.js';
import { createHeartRateSimulation, applyHeartRateRiseGate } from '../examples/heart-rate-simulation.js';
import { bestHeartRateLabels, heartRateLiveWindow } from '../examples/heart-rate-live.js';
import { corroborateHeartRateArtifacts } from '../examples/heart-rate-artifacts.js';
const candidate = { recordingId: 'r', clockId: 'c', channelKeys: ['ppg'], label: 'Motion', startTimeMs: 3000, endTimeMs: 4000 };
const evidence = { confirmed: true, reason: 'correlated-motion', correlation: .9, rms: 1, lagMs: 0, samples: 10 };
const reference = () => ({ recordingId: 'r', clockId: 'c', channelKey: 'motion', startTimeMs: 0, sampleRateHz: 10, values: Float64Array.from({ length: 140 }, (_, i) => i >= 20 && i < 60 ? (i >= 39 && i < 44 ? .01 : 1) : .01) });
const options = { quietThreshold: .04, minimumQuietMs: 1000, minimumQuietSamples: 3 };

test('quiet-duration support keeps a multi-lobed motion episode together and preserves original inputs', () => {
  const raw = reference(), before = raw.values.slice(), proposal = structuredClone(candidate);
  const result = refineArtifactBoundaries(raw, candidate, evidence, options);
  assert.equal(result.status, 'bounded');assert.equal(result.interval.startTimeMs, 1900);assert.equal(result.interval.endTimeMs, 6000);
  assert.deepEqual(raw.values, before);assert.deepEqual(candidate, proposal);
  const lagged = refineArtifactBoundaries(raw, { ...candidate, startTimeMs: 3500, endTimeMs: 4500 }, { ...evidence, lagMs: 500 }, options);
  assert.equal(lagged.interval.startTimeMs, 2400);assert.equal(lagged.interval.endTimeMs, 6500);
});

test('live episodes stay pending without a quiet right edge and cannot use future readings', () => {
  const raw = reference(), poisoned = { ...raw, values: raw.values.slice() };poisoned.values.fill(0, 46);
  const before = refineArtifactBoundaries(raw, candidate, evidence, { ...options, receivedThroughTimeMs: 4500 });
  assert.equal(before.status, 'pending');assert.equal(before.interval.endTimeMs, 4500);
  assert.deepEqual(before, refineArtifactBoundaries(poisoned, candidate, evidence, { ...options, receivedThroughTimeMs: 4500 }));
  const complete = refineArtifactBoundaries(raw, candidate, evidence, { ...options, receivedThroughTimeMs: 7000 });assert.equal(complete.status, 'bounded');
});

test('missing or insufficient quiet context declines refinement, and a second episode is not joined', () => {
  const gap = reference();gap.values[30] = NaN;assert.equal(refineArtifactBoundaries(gap, candidate, evidence, options).status, 'unresolved');
  const short = { ...reference(), startTimeMs: 2500, values: reference().values.slice(25) };assert.equal(refineArtifactBoundaries(short, candidate, evidence, options).status, 'unresolved');
  assert.equal(refineArtifactBoundaries(reference(), candidate, { ...evidence, confirmed: false }, options).status, 'unresolved');
  const separate = reference();separate.values.fill(1, 80, 100);assert.equal(refineArtifactBoundaries(separate, candidate, evidence, options).interval.endTimeMs, 6000);
  assert.throws(() => refineArtifactBoundaries({ ...separate, clockId: 'other' }, candidate, evidence, options), /clock/);
});

test('native-rate rolling windows stay bounded and past-only for signal and faster acceleration', () => {
  const recording = createHeartRateSimulation({ scenario: 'both' }).recordings[1];
  assert.equal(recording.streams[0].sampleRateHz, 2);assert.equal(recording.streams[1].sampleRateHz, 12.5);
  for (const through of [0, 123456, 900000, 90000000]) for (const block of heartRateLiveWindow(recording, through, 320000).streams) {
    const count = block.channels[0].values.length;
    assert.ok(count <= Math.ceil(320 * block.sampleRateHz) + 1);
    assert.ok(block.startTimeMs + (count - 1) * 1000 / block.sampleRateHz <= through + 1e-7);
  }
});

test('refining complete motion episodes reduces fragmented matches and cleanup error on several new seeds without clean-target input', async () => {
  const training = createHeartRateSimulation({ scenario: 'both' }), labels = structuredClone(training.starters);
  const model = trainEventModel([training.recordings[0]], labels, { channelKeys: ['heartRate'], analysisRateHz: 2, lowpassHz: .4, detrend: 'none', durationCandidatesPerLabel: 33, prototypesPerLabel: 4 });
  let oldError = 0, newError = 0, oldExtra = 0, newExtra = 0;
  for (const seed of [1800, 1801, 1802, 1803, 1804]) {
    const sim = createHeartRateSimulation({ scenario: 'both', motionTestSeed: seed }), r = sim.recordings[1], b = r.streams[0];
    const scan = await scanEventModel(model, r, { threshold: .72, minMargin: 0, stepMs: 500, refractoryMs: 3000 });
    const candidates = bestHeartRateLabels(applyHeartRateRiseGate(scan.events, r, 8)), target = sim.cleanRecordings[1].streams[0].channels[0].values;
    for (const refineBoundaries of [false, true]) {
      const events = corroborateHeartRateArtifacts(candidates, r, { artifactLabels: sim.artifactLabels, refineBoundaries }).filter(e => e.label === 'Motion artifact' && e.motionEvidence?.confirmed && (!refineBoundaries || e.motionBoundaryStatus === 'bounded'));
      const result = filterLabeledArtifacts({ recordingId: r.id, clockId: r.clockId, channelKey: 'heartRate', startTimeMs: b.startTimeMs, sampleRateHz: b.sampleRateHz, values: b.channels[0].values }, events, { labels: sim.artifactLabels, method: 'interpolate', maxInterpolationMs: 120000, contextSamples: 5, receivedThroughTimeMs: 720000 });
      const error = result.values.reduce((sum, x, i) => sum + (x - target[i]) ** 2, 0);
      if (refineBoundaries) { newError += error;newExtra += events.length;assert.ok(events.every(e => e.matchingWindow && e.startTimeMs < e.endTimeMs)); }
      else { oldError += error;oldExtra += events.length; }
    }
  }
  assert.ok(newError < .7 * oldError);assert.ok(newExtra <= oldExtra);assert.deepEqual(training.starters, labels);assert.deepEqual(model.trainingRecordingIds, ['pulse:A']);
});
