import test from 'node:test';
import assert from 'node:assert/strict';
import { trainEventModel, scanEventModel, evaluateEvents, filterLabeledArtifacts } from '../dist/analysis/index.js';
import { createHeartRateSimulation, applyHeartRateRiseGate } from '../examples/heart-rate-simulation.js';
import { bestHeartRateLabels } from '../examples/heart-rate-live.js';
import { corroborateHeartRateArtifacts } from '../examples/heart-rate-artifacts.js';
const recipe = { channelKeys: ['heartRate'], analysisRateHz: 2, lowpassHz: .4, detrend: 'none', durationCandidatesPerLabel: 33, prototypesPerLabel: 4 };

test('concurrent positive labels can coexist while background competition remains enforced', async () => {
  const sim = createHeartRateSimulation(), duplicated = [...sim.starters, ...sim.starters.filter(a => !a.background).map(a => ({ ...a, id: a.id + ':other', label: 'Other event' }))];
  const model = trainEventModel([sim.recordings[0]], duplicated, recipe);
  const options = { threshold: .9, minMargin: .02, stepMs: 1000 };
  assert.equal((await scanEventModel(model, sim.recordings[1], options)).events.length, 0, 'exclusive competition rejects tied classes');
  const concurrent = await scanEventModel(model, sim.recordings[1], { ...options, allowConcurrentLabels: true });
  assert.ok(concurrent.events.some(e => e.label === 'spike'));assert.ok(concurrent.events.some(e => e.label === 'Other event'));
  const backgroundWins = { labels: model.classes.map(c => c.label), predictBatch: async (_features, rows) => Float64Array.from({ length: rows * model.classes.length }, (_, i) => model.classes[i % model.classes.length].background ? .99 : .9) };
  const rejected = await scanEventModel(model, sim.recordings[1], { method: 'features', threshold: .7, minMargin: .02, stepMs: 10000, durationScales: [1], allowConcurrentLabels: true }, { featureClassifier: backgroundWins });
  assert.equal(rejected.events.length, 0);
});

test('motion overlapping genuine rises at 7:02 and 10:31 is retained, corroborated and cleaned without modifying ordinary samples', async () => {
  const sim = createHeartRateSimulation({ scenario: 'both', motionTestSeed: 1710 }), recording = sim.recordings[1], block = recording.streams[0];
  const model = trainEventModel([sim.recordings[0]], sim.starters, recipe), annotations = structuredClone(sim.starters);
  const scan = await scanEventModel(model, recording, { threshold: .72, minMargin: 0, stepMs: 500, refractoryMs: 3000, allowConcurrentLabels: true });
  const candidates = bestHeartRateLabels(applyHeartRateRiseGate(scan.events, recording, 8), { allowConcurrentLabels: true });
  const processed = corroborateHeartRateArtifacts(candidates, recording, { artifactLabels: sim.artifactLabels });
  const artifacts = processed.filter(e => e.label === 'Motion artifact' && e.motionEvidence?.confirmed && e.motionBoundaryStatus === 'bounded');
  const truth = sim.truth.filter(e => e.recordingId === recording.id && e.label === 'Motion artifact'), quality = evaluateEvents(artifacts, truth);
  assert.equal(quality.truePositives, 12);assert.equal(quality.falsePositives, 0);
  for (const time of [430000, 636000]) assert.ok(artifacts.some(e => e.startTimeMs <= time && e.endTimeMs > time), 'missed overlap has an artifact interval');
  assert.ok(processed.some(e => e.label === 'spike' && e.startTimeMs < 435000 && e.endTimeMs > 435000), 'a simultaneous genuine pulse proposal remains available');
  const raw = block.channels[0].values.slice(), result = filterLabeledArtifacts({ recordingId: recording.id, clockId: recording.clockId, channelKey: 'heartRate', startTimeMs: block.startTimeMs, sampleRateHz: block.sampleRateHz, values: raw }, artifacts, { labels: sim.artifactLabels, method: 'interpolate', maxInterpolationMs: 120000, contextSamples: 5, receivedThroughTimeMs: 720000 });
  raw.forEach((value, i) => { if (!result.mask[i]) assert.equal(result.values[i], value); });
  assert.deepEqual(raw, block.channels[0].values);assert.deepEqual(sim.starters, annotations);
});
