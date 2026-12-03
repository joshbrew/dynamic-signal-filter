import test from 'node:test';
import assert from 'node:assert/strict';
import { createHeartRateSimulation, applyHeartRateRiseGate } from '../examples/heart-rate-simulation.js';
import { heartRateLiveWindow, reconcileHeartRateLiveEvents, heartRatePlaybackStep } from '../examples/heart-rate-live.js';
import { trainEventModel, scanEventModel, evaluateEvents } from '../dist/analysis/index.js';
const recipe = { channelKeys: ['heartRate'], analysisRateHz: 2, lowpassHz: .4, detrend: 'none', durationCandidatesPerLabel: 33 };

test('a stale first animation frame cannot send live input negative or freeze startup/resume', () => {
  const source = createHeartRateSimulation().recordings[1];
  for (const start of [0, 42, 850]) {
    let position = start, lastFrame = 1000;
    for (const frame of [995.17, 1016.67, 1033.34, 1050]) {
      const next = heartRatePlaybackStep(position, lastFrame, frame, 60, start + 30);
      assert.ok(next.timeSeconds >= position);position = next.timeSeconds;lastFrame = next.lastFrameMs;
      assert.doesNotThrow(() => heartRateLiveWindow(source, position * 1000, 320000));
    }
    assert.ok(position > start + 2, 'input advances after the stale frame, including resume and a later loop');
    const delayed = heartRatePlaybackStep(position, lastFrame, 10000, 600, start + 30);
    assert.equal(delayed.timeSeconds, start + 30, 'worker backpressure still caps advance');
  }
});
test('live input is bounded and excludes every future sample, including end padding; poisoning unseen data has no effect', () => {
  const sim = createHeartRateSimulation(), source = sim.recordings[1], poisoned = structuredClone(source), block = poisoned.streams[0];
  for (let i = 0; i < block.channels[0].values.length; i++) if (block.startTimeMs + i * 1000 / block.sampleRateHz > 123450) block.channels[0].values[i] = 999999;
  assert.deepEqual(heartRateLiveWindow(source, 123450, 320000), heartRateLiveWindow(poisoned, 123450, 320000));
  for (const t of [0, 123450, 600000, 720000]) {
    const window = heartRateLiveWindow(source, t, 320000), b = window.streams[0], count = b.channels[0].values.length;
    assert.ok(b.startTimeMs + (count - 1) * 1000 / b.sampleRateHz <= t);assert.ok(count <= 641);assert.ok(b.startTimeMs >= Math.max(-60000, t - 320000));
  }
  assert.throws(() => heartRateLiveWindow(source, -1, 320000), /Invalid/);
});
test('rolling past-only detection marks earlier intervals, revises their bounds, retains first-seen time and never becomes training annotations', async () => {
  const sim = createHeartRateSimulation(), initialLabels = structuredClone(sim.starters);
  const model = trainEventModel([sim.recordings[0]], sim.starters, recipe), maximumDurationMs = Math.max(...model.classes.flatMap(c => c.durationCandidatesMs));
  assert.deepEqual(model.trainingRecordingIds, ['pulse:A']);let events = [], firstSeen = new Map(), revised = false;
  for (let t = 0; t <= 720; t += 15) {
    const window = heartRateLiveWindow(sim.recordings[1], t * 1000, maximumDurationMs * 2 + 120000);
    const scan = await scanEventModel(model, window, { threshold: .72, minMargin: .02, stepMs: 500, refractoryMs: 8000 });
    const previous = events;events = reconcileHeartRateLiveEvents(events, applyHeartRateRiseGate(scan.events, window, 12), { throughTimeMs: t * 1000, windowStartMs: window.streams[0].startTimeMs, maximumDurationMs });
    if (t < 45) assert.equal(events.length, 0);
    for (const event of events) {
      assert.ok(event.endTimeMs <= t * 1000);assert.ok(event.firstSeenAtMs <= t * 1000);
      if (firstSeen.has(event.liveId)) assert.equal(firstSeen.get(event.liveId), event.firstSeenAtMs);else firstSeen.set(event.liveId, event.firstSeenAtMs);
      const old = previous.find(e => e.liveId === event.liveId);if (old && old.endTimeMs !== event.endTimeMs) revised = true;
    }
  }
  assert.equal(revised, true);assert.equal(events.length, 6);assert.equal(new Set(events.map(e => e.liveId)).size, 6);
  assert.ok(events.every(e => e.startTimeMs < e.firstSeenAtMs));assert.deepEqual(sim.starters, initialLabels);
  const quality = evaluateEvents(events.map(e => ({ ...e, label: 'event' })), sim.truth.filter(e => e.recordingId === 'pulse:B').map(e => ({ ...e, label: 'event' })));
  assert.equal(quality.precision, 1);assert.equal(quality.recall, 1);
});
test('a disappeared recent proposal is retracted while an older result outside the rechecked window stays recorded', () => {
  const base = { recordingId: 'b', clockId: 'clock', modelId: 'model', label: 'spike', score: .9, channelKeys: ['heartRate'] };
  const previous = reconcileHeartRateLiveEvents([], [{ ...base, startTimeMs: 10000, endTimeMs: 20000 }, { ...base, startTimeMs: 110000, endTimeMs: 140000 }], { throughTimeMs: 200000, windowStartMs: 0, maximumDurationMs: 100000 });
  const next = reconcileHeartRateLiveEvents(previous, [], { throughTimeMs: 240000, windowStartMs: 50000, maximumDurationMs: 100000 });
  assert.equal(next.length, 1);assert.equal(next[0].startTimeMs, 10000);
  assert.throws(() => reconcileHeartRateLiveEvents([], [{ ...base, startTimeMs: 10000, endTimeMs: 400000 }], { throughTimeMs: 200000, windowStartMs: 0, maximumDurationMs: 100000 }), /beyond/);
});
