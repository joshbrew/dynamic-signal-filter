import test from 'node:test';
import assert from 'node:assert/strict';
import { createHeartRateSimulation, applyHeartRateRiseGate } from '../examples/heart-rate-simulation.js';
import { heartRateLiveWindow, bestHeartRateLabels, heartRateCaptureRecordings } from '../examples/heart-rate-live.js';
import { trainEventModel, scanEventModel, alignRecording } from '../dist/analysis/index.js';
const recipe = { channelKeys: ['heartRate'], analysisRateHz: 2, lowpassHz: .4, detrend: 'none', resamplingEdge: 'extend', durationCandidatesPerLabel: 33 };
test('an explicit live boundary policy can fit a fractional interval ending at the received edge without using future samples', () => {
  const sim = createHeartRateSimulation(), past = heartRateLiveWindow(sim.recordings[1], 72300, 840000);
  const a = { id: 'edge', recordingId: past.id, clockId: past.clockId, startTimeMs: 42300, endTimeMs: 72300, label: 'Fast rise', channelKeys: ['heartRate'], origin: 'human' };
  assert.throws(() => trainEventModel([past], [a], { ...recipe, resamplingEdge: 'missing' }), /gaps|missing/);
  const model = trainEventModel([past], [a], recipe);assert.equal(model.recipe.resamplingEdge, 'extend');assert.equal(model.classes[0].label, 'Fast rise');
  const changed = structuredClone(past);changed.streams[0].channels[0].values[100] = NaN;
  const aligned = alignRecording(changed, recipe);assert.ok(aligned.channels[0].values.some(x => Number.isNaN(x)), 'real gaps remain invalid');
});
test('a named example from received data supplies the same label on later unseen parts of the stream', async () => {
  const sim = createHeartRateSimulation(), past = heartRateLiveWindow(sim.recordings[1], 72000, 840000);
  const a = { id: 'named', recordingId: past.id, clockId: past.clockId, startTimeMs: 42000, endTimeMs: 72000, label: 'Fast rise', channelKeys: ['heartRate'], origin: 'human' };
  const model = trainEventModel([past], [a], recipe), later = heartRateLiveWindow(sim.recordings[1], 600000, 320000);
  const scan = await scanEventModel(model, later, { threshold: .72, minMargin: 0, stepMs: 500 });
  const found = bestHeartRateLabels(applyHeartRateRiseGate(scan.events, later, 12));assert.ok(found.length > 0);assert.ok(found.every(e => e.label === 'Fast rise' && e.startTimeMs > 72000));
});
test('nearby competing classes do not erase an isolated winning score as though it were a data gap', async () => {
  const sim = createHeartRateSimulation(), past = heartRateLiveWindow(sim.recordings[1], 72000, 840000);
  const a = { id: 'specific', recordingId: past.id, clockId: past.clockId, startTimeMs: 42000, endTimeMs: 72000, label: 'Fast rise', channelKeys: ['heartRate'], origin: 'human' };
  const model = trainEventModel([sim.recordings[0], past], [...sim.starters, a], recipe), scan = await scanEventModel(model, sim.recordings[1], { threshold: .72, minMargin: 0, stepMs: 500 });
  assert.ok(scan.events.some(e => e.label === 'Fast rise' && e.startTimeMs >= 40000 && e.startTimeMs <= 44000));
});
test('looped input keeps absolute time and a fixed sample budget even many days into the simulation', () => {
  const recording = createHeartRateSimulation().recordings[1];
  const first = heartRateLiveWindow(recording, 130000, 30000), second = heartRateLiveWindow(recording, 850000, 30000);
  assert.deepEqual(first.streams[0].channels[0].values, second.streams[0].channels[0].values);assert.equal(second.streams[0].startTimeMs - first.streams[0].startTimeMs, 720000);
  const far = heartRateLiveWindow(recording, 90 * 86400000 + 130000, 30000);assert.equal(far.streams[0].channels[0].values.length, 61);
});
test('a saved live clip beyond the original recording can be reconstructed and used after the live buffer has rolled on', () => {
  const recording = createHeartRateSimulation().recordings[1], annotation = { id: 'captured', recordingId: 'pulse:capture:captured', clockId: recording.clockId, startTimeMs: 762000, endTimeMs: 792000, label: 'Fast rise', channelKeys: ['heartRate'], origin: 'human' };
  const clips = heartRateCaptureRecordings(recording, [annotation]);assert.equal(clips.length, 1);assert.ok(clips[0].streams[0].channels[0].values.length <= 181);
  const model = trainEventModel(clips, [annotation], recipe);assert.equal(model.classes[0].label, 'Fast rise');assert.equal(model.annotationCount, 1);
});
