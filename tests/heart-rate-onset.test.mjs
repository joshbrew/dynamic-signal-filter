import test from 'node:test';
import assert from 'node:assert/strict';
import { createHeartRateSimulation, applyHeartRateRiseGate, estimateHeartRateRiseStarts } from '../examples/heart-rate-simulation.js';
import { heartRateLiveWindow } from '../examples/heart-rate-live.js';

test('late matching windows regain the leading rise across pulse lengths, noise levels and sample rates without changing scores or match boundaries', () => {
  for (const noise of [0, 1.5, 5]) {
    const sim = createHeartRateSimulation({ noise });
    for (const recording of sim.recordings) {
      const truth = sim.truth.filter(e => e.recordingId === recording.id);
      const matches = truth.map(e => ({ ...e, score: .9, startTimeMs: e.startTimeMs + .16 * (e.endTimeMs - e.startTimeMs) }));
      const original = applyHeartRateRiseGate(matches, recording, 8), refined = estimateHeartRateRiseStarts(original, recording);
      assert.equal(refined.length, 6);
      refined.forEach((event, i) => {
        assert.equal(event.startTimeMs, original[i].startTimeMs);assert.equal(event.endTimeMs, original[i].endTimeMs);assert.equal(event.score, .9);
        assert.ok(event.riseStartTimeMs < event.startTimeMs);
        assert.ok(Math.abs(event.riseStartTimeMs - truth[i].startTimeMs) <= 4000, 'onset is within four seconds on the synthetic benchmark');
        assert.ok(event.onsetBaselineSamples >= 8);assert.ok((event.onsetBaselineSamples - 1) / recording.streams[0].sampleRateHz >= 8);
        assert.ok(event.onsetRiseSamples >= 3);assert.ok((event.onsetRiseSamples - 1) / recording.streams[0].sampleRateHz >= 1.5);
      });
      assert.ok(original.every(e => !('riseStartTimeMs' in e)), 'inputs are untouched');
    }
  }
});

test('onset estimation uses only arrived data and declines to cross missing readings or guess with too few baseline samples', () => {
  const source = createHeartRateSimulation().recordings[1], event = { recordingId: source.id, startTimeMs: 48000, endTimeMs: 65000, peakTimeMs: 48000, peakBpm: 112, score: .9 };
  const live = heartRateLiveWindow(source, 65000, 320000), poisoned = structuredClone(source);
  const block = poisoned.streams[0];for (let i = 0; i < block.channels[0].values.length; i++) if (block.startTimeMs + i * 1000 / block.sampleRateHz > 65000) block.channels[0].values[i] = 999999;
  assert.deepEqual(estimateHeartRateRiseStarts([event], live, 65000), estimateHeartRateRiseStarts([event], poisoned, 65000));
  assert.ok(estimateHeartRateRiseStarts([event], live, 65000)[0].riseStartTimeMs < event.startTimeMs);
  const gap = structuredClone(live);gap.streams[0].channels[0].values[Math.round((46000 - gap.streams[0].startTimeMs) * 2 / 1000)] = NaN;
  assert.equal(estimateHeartRateRiseStarts([event], gap, 65000)[0].riseStartTimeMs, undefined);
  const short = heartRateLiveWindow(source, 50000, 6000);
  assert.equal(estimateHeartRateRiseStarts([event], short, 50000)[0].riseStartTimeMs, undefined);
});

test('a quiet gap separates nearby pulses instead of extending a match across an earlier pulse', () => {
  const source = createHeartRateSimulation({ noise: 0 }).recordings[1], block = source.streams[0];block.startTimeMs = 0;
  block.channels[0].values = Float64Array.from({ length: 140 }, (_, i) => i >= 20 && i < 40 || i >= 60 && i < 85 ? 100 : 68);
  const event = { recordingId: source.id, startTimeMs: 33000, endTimeMs: 40000, peakTimeMs: 34000, peakBpm: 100 };
  const result = estimateHeartRateRiseStarts([event], source, 50000)[0];
  assert.ok(result.riseStartTimeMs >= 29000 && result.riseStartTimeMs <= 31000);
});
