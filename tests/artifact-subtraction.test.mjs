import test from 'node:test';
import assert from 'node:assert/strict';
import { fitArtifactReferenceModel, filterReferenceArtifacts, filterLabeledArtifacts, trainEventModel, scanEventModel } from '../dist/analysis/index.js';
import { createHeartRateSimulation, applyHeartRateRiseGate } from '../examples/heart-rate-simulation.js';
import { heartRateArtifactSignals, fitHeartRateArtifactReference, corroborateHeartRateArtifacts } from '../examples/heart-rate-artifacts.js';
import { bestHeartRateLabels } from '../examples/heart-rate-live.js';

const training = createHeartRateSimulation({ scenario: 'both' });
const model = fitHeartRateArtifactReference(training.recordings[0], training.starters, training.artifactLabels);
const options = { labels: training.artifactLabels, maxInterpolationMs: 120000, contextSamples: 5, receivedThroughTimeMs: 720000 };

test('calibration uses isolated labeled examples only, with native clock/rates and a frozen transferable gain', () => {
  assert.ok(model);assert.ok(model.calibrationEpisodes >= 3);assert.ok(Math.abs(model.gain - 35) < 3);
  const { signal, reference } = heartRateArtifactSignals(training.recordings[0]);
  const intervals = training.starters.filter(e => training.artifactLabels.includes(e.label));
  assert.equal(fitArtifactReferenceModel(signal, reference, intervals.slice(0, 2), options), null);
  assert.equal(fitArtifactReferenceModel(signal, { ...reference, values: new Float64Array(reference.values.length) }, intervals, options), null);
  assert.throws(() => fitArtifactReferenceModel(signal, { ...reference, clockId: 'wrong' }, intervals, options), /clock/);
  assert.throws(() => fitArtifactReferenceModel(signal, reference, intervals, { ...options, minimumEpisodes: 2 }), /minimum/);
});

test('actual unseen overlap detections preserve physiological peaks better than straight-line replacement without truth input', async () => {
  const classifier = trainEventModel([training.recordings[0]], training.starters, { channelKeys: ['heartRate'], analysisRateHz: 2, lowpassHz: .4, detrend: 'none', durationCandidatesPerLabel: 33, prototypesPerLabel: 4 });
  let oldError = 0, newError = 0, peakCount = 0;
  const snapshot = structuredClone(model), labelsBefore = structuredClone(training.starters);
  for (const seed of [1710, 1800, 1802, 1810, 1819]) {
    const sim = createHeartRateSimulation({ scenario: 'both', motionTestSeed: seed }), recording = sim.recordings[1];
    const { signal, reference } = heartRateArtifactSignals(recording), rawBefore = signal.values.slice(), refBefore = reference.values.slice();
    const scan = await scanEventModel(classifier, recording, { threshold: .72, minMargin: 0, stepMs: 500, refractoryMs: 3000, allowConcurrentLabels: true });
    const candidates = bestHeartRateLabels(applyHeartRateRiseGate(scan.events, recording, 8), { allowConcurrentLabels: true });
    const events = corroborateHeartRateArtifacts(candidates, recording, { artifactLabels: sim.artifactLabels }).filter(e => sim.artifactLabels.includes(e.label) && e.motionEvidence?.confirmed && e.motionBoundaryStatus === 'bounded');
    const linear = filterLabeledArtifacts(signal, events, { ...options, method: 'interpolate' });
    const cleaned = filterReferenceArtifacts(signal, reference, events, model, options);
    // Truth is deliberately accessed only after both cleanup calls, for scoring.
    const truth = sim.cleanRecordings[1].streams[0].channels[0].values;
    for (const pulse of sim.truth.filter(e => e.recordingId === recording.id && e.label === 'spike')) {
      let peak = Math.ceil((pulse.startTimeMs - signal.startTimeMs) * signal.sampleRateHz / 1000);
      const end = Math.floor((pulse.endTimeMs - signal.startTimeMs) * signal.sampleRateHz / 1000);
      for (let i = peak; i < end; i++) if (truth[i] > truth[peak]) peak = i;
      if (!cleaned.mask[peak]) continue;
      peakCount++;oldError += Math.abs(linear.values[peak] - truth[peak]);newError += Math.abs(cleaned.values[peak] - truth[peak]);
    }
    for (let i = 0; i < cleaned.values.length; i++) if (!cleaned.mask[i]) assert.equal(cleaned.values[i], signal.values[i]);
    assert.deepEqual(signal.values, rawBefore);assert.deepEqual(reference.values, refBefore);
  }
  assert.ok(peakCount >= 2);assert.ok(newError < .3 * oldError, `${newError} vs ${oldError}`);
  assert.deepEqual(model, snapshot);assert.deepEqual(training.starters, labelsBefore);
});

test('live subtraction cannot see future values; missing reference and uncalibrated classes remain gaps', () => {
  const sim = createHeartRateSimulation({ scenario: 'both', motionTestSeed: 1710 });
  const { signal, reference } = heartRateArtifactSignals(sim.recordings[1]);
  const event = { ...sim.truth.find(e => e.recordingId === signal.recordingId && e.label === 'Motion artifact'), channelKeys: ['heartRate'] };
  const through = event.endTimeMs - 1000, a = filterReferenceArtifacts(signal, reference, [event], model, { ...options, receivedThroughTimeMs: through });
  const poisoned = s => ({ ...s, values: Float64Array.from(s.values, (v, i) => s.startTimeMs + i * 1000 / s.sampleRateHz > through ? 1e9 : v) });
  const b = filterReferenceArtifacts(poisoned(signal), poisoned(reference), [event], model, { ...options, receivedThroughTimeMs: through });
  assert.equal(a.replacements[0].status, 'pending');
  const received = Math.floor((through - signal.startTimeMs) * signal.sampleRateHz / 1000) + 1;
  assert.deepEqual(a.values.slice(0, received), b.values.slice(0, received));
  const missing = filterReferenceArtifacts(signal, { ...reference, values: Float64Array.from(reference.values, () => NaN) }, [event], model, options);
  assert.equal(missing.replacements[0].status, 'masked');assert.equal(missing.replacements[0].reason, 'missing-reference');
  const unknown = { ...event, label: 'Other artifact' };
  assert.equal(filterReferenceArtifacts(signal, reference, [unknown], model, { ...options, labels: [unknown.label] }).replacements[0].status, 'masked');
  assert.throws(() => filterReferenceArtifacts(signal, reference, [event], { ...model, gain: NaN }, options), /calibration/);
  assert.throws(() => filterReferenceArtifacts(signal, { ...reference, recordingId: 'other' }, [event], model, options), /clock/);
});
