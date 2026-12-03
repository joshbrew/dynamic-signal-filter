import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { empiricalFixture } from './fixtures/empirical-ppg.mjs';
const bundle = await build({ entryPoints: [fileURLToPath(new URL('../examples/anomaly-walkthrough-session.js', import.meta.url))], bundle: true, format: 'esm', platform: 'node', write: false });
const { createAnomalyWalkthroughSession } = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'));
async function labels(session, meta) {
  await session.run({ kind: 'label', labelKind: 'artifact', ...meta.focus, name: 'Motion artifact' });
  return session.run({ kind: 'label', labelKind: 'normal', ...meta.normal });
}

test('guided simulation requires explicit labels, keeps C out of training and scores both models without hiding exclusions', async () => {
  const session = createAnomalyWalkthroughSession();
  await assert.rejects(session.run({ kind: 'train' }), /Start/);
  const meta = await session.run({ kind: 'start', mode: 'simulation' });
  await assert.rejects(session.run({ kind: 'train' }), /at least one event or artifact/);
  await assert.rejects(session.run({ kind: 'view', role: 'C' }), /hidden/);
  await assert.rejects(session.run({ kind: 'label', labelKind: 'artifact', startTimeMs: 1, endTimeMs: 1000 }), /valid example/);
  const saved = await labels(session, meta);assert.equal(saved.annotations.length, 2);
  const first = await session.run({ kind: 'train' });
  assert.equal(first.annotations.length, 2);assert.equal(first.C, undefined);assert.equal(first.comparison, undefined);
  assert.deepEqual(first.B.stats.trainingRecordingIds, ['lesson:A']);assert.ok(first.B.events.length > 0);
  await assert.rejects(session.run({ kind: 'view', role: 'C' }), /hidden/);
  const result = await session.run({ kind: 'refine', approvedIds: meta.more.map(a => a.id), review: { index: 0, decision: 'artifact' } });
  assert.equal(result.testUses, 1);
  assert.deepEqual(result.C.stats.trainingRecordingIds, ['lesson:A', 'lesson:B']);
  assert.ok(result.annotations.every(a => a.recordingId !== 'lesson:C'));
  assert.equal(result.comparison.initial.labels, 2);assert.ok(result.comparison.refined.labels > 2);
  assert.equal(result.C.stats.targets, 12);assert.equal(result.C.stats.cleanupReady, true);
  assert.ok(result.comparison.initial.excluded > 0);assert.equal(result.C.stats.excluded, 0);
  assert.ok(result.C.stats.cleanedRmse < result.C.stats.rawRmse);assert.equal(result.C.stats.pairedSamples, 1441);
  const view = await session.run({ kind: 'view', role: 'C' });
  assert.equal(view.hasTruth, true);assert.equal(view.signal.length, 4);assert.equal(view.signal[0][0], 0);assert.equal(view.signal[0].at(-1), 720);
  for (const values of view.signal) assert.equal(values.length, view.signal[0].length);
  structuredClone(view, { transfer: [...view.signal, ...view.motion].map(values => values.buffer) });
  assert.equal(view.signal[0].byteLength, 0);
  const repeated = await session.run({ kind: 'view', role: 'C' });assert.equal(repeated.signal[0].at(-1), 720);assert.ok(repeated.signal[1].every(Number.isFinite));
  const earlier = await session.run({ kind: 'view', role: 'C', stage: 'initial' });
  assert.equal(earlier.events.length, result.comparison.initial.matches);
  assert.ok(earlier.signal[2].every(Number.isNaN));assert.ok(repeated.signal[2].some(Number.isFinite));
  const exported = await session.run({ kind: 'export' });assert.equal(exported.annotations.length, result.annotations.length);assert.equal(exported.prepared.detector.id.startsWith('guided-refined-'), true);
  const repeatedTest = await session.run({ kind: 'refine', approvedIds: meta.more.map(a => a.id) });assert.equal(repeatedTest.testUses, 2);
});

test('event-only labeling requires no background and cannot enable artifact cleanup or overwrite the signal with templates', async () => {
  const session = createAnomalyWalkthroughSession(), meta = await session.run({ kind: 'start', mode: 'simulation' });
  const saved = await session.run({ kind: 'label', labelKind: 'event', ...meta.eventExample });assert.equal(saved.annotations.length, 1);assert.equal(saved.annotations[0].background, false);
  assert.equal(saved.labelTypes[saved.annotations[0].label], 'event');
  const trained = await session.run({ kind: 'train' });assert.ok(trained.B.stats.eventMatches > 0);assert.equal(trained.B.stats.matches, 0);assert.equal(trained.B.stats.cleanupReady, false);assert.equal(trained.B.stats.estimated, 0);assert.equal(trained.B.stats.excluded, 0);
  assert.ok(trained.B.events.every(e => e.labelType === 'event'));
  const view = await session.run({ kind: 'view', role: 'B' });assert.ok(view.signal[2].every(Number.isNaN));
  await assert.rejects(session.run({ kind: 'label', labelKind: 'artifact', ...meta.focus, name: saved.annotations[0].label }), /distinct name/);
});

test('explicit real-event overlaps are excluded from artifact-only calibration instead of becoming reconstruction templates', async () => {
  const session = createAnomalyWalkthroughSession(), meta = await session.run({ kind: 'start', mode: 'simulation' });
  const artifacts = meta.more.filter(a => a.label === 'Motion artifact' && a.endTimeMs - a.startTimeMs >= 8000).slice(0, 3);
  for (const a of artifacts) await session.run({ kind: 'label', labelKind: 'artifact', ...a });
  const before = await session.run({ kind: 'train' });assert.equal(before.B.stats.cleanupReady, true);
  await session.run({ kind: 'label', labelKind: 'event', ...artifacts[0], name: 'Real event overlapping distortion' });
  const after = await session.run({ kind: 'train' });assert.equal(after.B.stats.calibrationExcludedEventOverlaps, 1);assert.equal(after.B.stats.cleanupReady, false);assert.equal(after.B.stats.estimated, 0);
});

test('refinement adds only explicitly selected examples; recorded final-test views have no invented truth or waveform score', async () => {
  const session = createAnomalyWalkthroughSession(), source = empiricalFixture(300000);
  await assert.rejects(session.run({ kind: 'start', mode: 'recorded', sources: { A: empiricalFixture(), C: source } }), /too short/);
  const meta = await session.run({ kind: 'start', mode: 'recorded', sources: { A: source, C: { ...source, id: 's2_walk' } } });
  await labels(session, meta);await session.run({ kind: 'train' });
  const result = await session.run({ kind: 'refine', approvedIds: [] });assert.equal(result.annotations.length, 2);
  assert.deepEqual(result.C.stats.trainingRecordingIds, ['lesson:A']);assert.equal(result.C.stats.targets, undefined);assert.equal(result.C.stats.cleanedRmse, undefined);
  assert.equal(result.C.stats.cleanupReady, false);
  const view = await session.run({ kind: 'view', role: 'C' });assert.equal(view.hasTruth, false);assert.ok(view.signal[0].length <= 3600);
  assert.ok(view.signal[0].every((t, i, a) => t >= 5 && t <= 245 && (!i || t > a[i - 1])));
  assert.ok(view.signal[1].every(Number.isFinite));
  const reset = await session.run({ kind: 'start', mode: 'simulation' });assert.equal(reset.mode, 'simulation');
  await assert.rejects(session.run({ kind: 'view', role: 'C' }), /hidden/);
  assert.deepEqual((await session.run({ kind: 'export' })).annotations, []);
});
