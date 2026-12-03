import test from 'node:test';
import assert from 'node:assert/strict';
import { createHeartRateSimulation, applyHeartRateRiseGate } from '../examples/heart-rate-simulation.js';
import { bestHeartRateLabels } from '../examples/heart-rate-live.js';
import { trainEventModel, scanEventModel, filterLabeledArtifacts, correlateArtifactReference, evaluateEvents } from '../dist/analysis/index.js';

test('three presets use the same underlying signal and independent, additive motion artifacts', () => {
  const clean = createHeartRateSimulation({ scenario: 'clean' }), motion = createHeartRateSimulation({ scenario: 'motion' }), both = createHeartRateSimulation({ scenario: 'both' });
  assert.equal(clean.truth.length, 12);assert.equal(motion.truth.length, 22);assert.equal(both.truth.length, 34);
  assert.ok(clean.truth.every(e => e.label === 'spike'));assert.ok(motion.truth.every(e => e.label === 'Motion artifact'));
  for (let r = 0; r < 2; r++) {
    const underlying = clean.recordings[r].streams[0].channels[0].values, artifact = motion.recordings[r].streams[0].channels[0].values;
    const steady = motion.cleanRecordings[r].streams[0].channels[0].values, combined = both.recordings[r].streams[0].channels[0].values;
    assert.deepEqual(both.cleanRecordings[r].streams[0].channels[0].values, underlying);
    assert.ok(artifact.some((v, i) => v !== steady[i]), 'motion mode injects actual artifacts');
    combined.forEach((value, i) => assert.ok(Math.abs(value - (underlying[i] + artifact[i] - steady[i])) < 1e-10));
  }
  assert.throws(() => createHeartRateSimulation({ scenario: 'invalid' }), /scenario/);
});

test('ten varied A artifact examples generalize to independently generated B artifacts with reference-supported cleanup', async () => {
  for (const scenario of ['motion', 'both']) {
    const sim = createHeartRateSimulation({ scenario }), recording = sim.recordings[1], block = recording.streams[0];
    const model = trainEventModel([sim.recordings[0]], sim.starters, { channelKeys: ['heartRate'], analysisRateHz: 2, lowpassHz: .4, detrend: 'none', durationCandidatesPerLabel: 33, prototypesPerLabel: 4 });
    assert.deepEqual(model.trainingRecordingIds, ['pulse:A']);
    assert.equal(sim.starters.filter(a => a.label === 'Motion artifact').length, 10);
    const scan = await scanEventModel(model, recording, { threshold: .72, minMargin: scenario === 'both' ? 0 : .02, stepMs: 500, refractoryMs: 3000 });
    const events = bestHeartRateLabels(applyHeartRateRiseGate(scan.events, recording, 8));
    const raw = block.channels[0].values, target = sim.cleanRecordings[1].streams[0].channels[0].values;
    const signal = { recordingId: recording.id, clockId: recording.clockId, channelKey: 'heartRate', startTimeMs: block.startTimeMs, sampleRateHz: block.sampleRateHz, values: raw }, reference = { ...signal, channelKey: 'motion', sampleRateHz: recording.streams[1].sampleRateHz, values: recording.streams[1].channels[0].values };
    const confirmed = events.filter(e => e.label === 'Motion artifact' && correlateArtifactReference(signal, reference, e, { minimumRms: .1, minimumCorrelation: .4 }).confirmed);
    const quality = evaluateEvents(confirmed, sim.truth.filter(e => e.recordingId === recording.id && e.label === 'Motion artifact'));
    assert.ok(quality.truePositives >= 8);assert.ok(quality.falseNegatives > 0 || quality.falsePositives > 0, 'the stochastic benchmark reports imperfect performance');
    const result = filterLabeledArtifacts(signal, confirmed, { labels: sim.artifactLabels, method: 'interpolate', maxInterpolationMs: 120000, contextSamples: 5 });
    const error = values => values.reduce((sum, value, i) => sum + (value - target[i]) ** 2, 0);
    assert.ok(error(result.values) < .25 * error(raw), 'cleanup reduces synthetic artifact error by at least 75%');
    assert.ok(result.replacements.every(r => r.status === 'estimated'));
    if (scenario === 'both') assert.ok(events.some(e => e.label === 'spike'));
  }
});

test('new test seeds change timing and shape in B while preserving the exact ten A training examples', () => {
  const a = createHeartRateSimulation({ scenario: 'both', motionTestSeed: 1709 }), b = createHeartRateSimulation({ scenario: 'both', motionTestSeed: 1710 });
  assert.deepEqual(a.recordings[0], b.recordings[0]);assert.deepEqual(a.starters, b.starters);
  assert.notDeepEqual(a.recordings[1].streams[0].channels[0].values, b.recordings[1].streams[0].channels[0].values);
  assert.deepEqual(a.cleanRecordings[1], b.cleanRecordings[1]);
  const labels = a.starters.filter(e => e.label === 'Motion artifact');assert.ok(new Set(labels.map(e => e.endTimeMs - e.startTimeMs)).size > 4);
});
