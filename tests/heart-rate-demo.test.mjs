import test from 'node:test';
import assert from 'node:assert/strict';
import { createHeartRateSimulation, applyHeartRateRiseGate } from '../examples/heart-rate-simulation.js';
import { trainEventModel, scanEventModel, evaluateEvents } from '../dist/analysis/index.js';
const recipe = { channelKeys: ['heartRate'], analysisRateHz: 2, lowpassHz: .4, detrend: 'none', durationCandidatesPerLabel: 33 };
test('synthetic BPM sessions are deterministic, separately clocked, differently sampled and expose variable-duration truth outside raw records', () => {
  const first = createHeartRateSimulation(), second = createHeartRateSimulation();
  assert.deepEqual(first, second);assert.equal(first.recordings[0].streams[0].sampleRateHz, 1);assert.equal(first.recordings[1].streams[0].sampleRateHz, 2);
  assert.notEqual(first.recordings[0].clockId, first.recordings[1].clockId);assert.equal(first.starters.length, 3);assert.equal(first.truth.length, 12);
  assert.ok(!('truth' in first.recordings[0]));assert.ok(first.starters.every(a => a.recordingId === first.recordings[0].id));
  assert.throws(() => createHeartRateSimulation({ spikeHeight: NaN }), /Invalid/);assert.throws(() => createHeartRateSimulation({ seed: .5 }), /integer/);
});
test('real shared detector finds held-out BPM spikes and rejects absent spikes using only raw data in the explicit rise gate', async () => {
  const sim = createHeartRateSimulation(), model = trainEventModel(sim.recordings, sim.starters, recipe);
  assert.deepEqual(model.trainingRecordingIds, ['pulse:A']);
  const raw = await scanEventModel(model, sim.recordings[1], { threshold: .72, minMargin: .02, stepMs: 500, refractoryMs: 8000 });
  const events = applyHeartRateRiseGate(raw.events, sim.recordings[1], 12);
  const quality = evaluateEvents(events.map(e => ({ ...e, label: 'event' })), sim.truth.filter(t => t.recordingId === 'pulse:B').map(t => ({ ...t, label: 'event' })));
  assert.equal(events.length, 6);assert.equal(quality.precision, 1);assert.equal(quality.recall, 1);
  assert.ok(events.every(e => e.peakBpm > 90 && e.riseBpm >= 12));
  const absent = createHeartRateSimulation({ spikeHeight: 0 }).recordings[1];
  const absentScan = await scanEventModel(model, absent, { threshold: .72, stepMs: 500 });assert.equal(applyHeartRateRiseGate(absentScan.events, absent, 12).length, 0);
  const missingTruth = createHeartRateSimulation({ spikeHeight: 0 });assert.equal(missingTruth.truth.length, 0);assert.equal(missingTruth.starters.length, 0);
});
