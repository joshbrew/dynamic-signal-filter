import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { empiricalFixture } from './fixtures/empirical-ppg.mjs';
import { empiricalRecording, empiricalMotionSuggestions, empiricalPreview } from '../examples/empirical-ppg-data.js';
const bundle = await build({ entryPoints: [new URL('../examples/empirical-ppg-session.js', import.meta.url).pathname.replace(/^\/(\w:)/, '$1')], bundle: true, format: 'esm', platform: 'node', write: false });
const { createEmpiricalPpgSession } = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'));
async function prepared() {
  const data = empiricalFixture(), session = createEmpiricalPpgSession(), recording = empiricalRecording(data), annotations = empiricalMotionSuggestions(recording);
  await session.run({ kind: 'load', data });await session.run({ kind: 'train', annotations, calibrationId: data.id, calibrationThroughMs: 125000 });
  return { session, data, recording, annotations, command: { kind: 'analyze', recordingId: data.id, throughMs: 130000, annotations, cleanup: 'mask', method: 'features', threshold: .5 } };
}
test('view changes reuse inference while native views and cleanup stay aligned; transferred slices never detach the cache', async () => {
  const { session, command } = await prepared();
  const full = await session.run({ ...command, showAxes: true });
  const view = await session.run({ ...command, viewStartMs: 100000 });
  assert.equal(full.performance.scanCacheHit, false);assert.equal(view.performance.scanCacheHit, true);assert.equal(view.performance.cleanupCacheHit, true);
  assert.deepEqual(full.events, view.events);assert.equal(view.window.streams.length, 2);assert.equal(view.window.streams[0].channels[0].values.length, 3001);assert.equal(view.cleaned.values.length, 3001);
  assert.ok(view.performance.transferBytes < full.performance.transferBytes * .35);
  assert.deepEqual(view.cleaned.mask, full.cleaned.mask.slice(3000));
  const transfers = view.window.streams.flatMap(b => b.channels.map(c => c.values.buffer));transfers.push(view.cleaned.values.buffer, view.cleaned.mask.buffer);
  structuredClone(view, { transfer: transfers });assert.equal(view.cleaned.values.byteLength, 0);
  const repeated = await session.run({ ...command, viewStartMs: 100000 });assert.equal(repeated.performance.scanCacheHit, true);assert.equal(repeated.cleaned.values.length, 3001);
  assert.deepEqual(repeated.cleaned.mask, full.cleaned.mask.slice(3000));
});
test('only changes affecting a calculation invalidate it; reset cannot return stale detections', async () => {
  const { session, command } = await prepared();await session.run(command);
  const methodChange = await session.run({ ...command, cleanup: 'interpolate' });assert.equal(methodChange.performance.scanCacheHit, true);assert.equal(methodChange.performance.cleanupCacheHit, false);
  const clockChange = await session.run({ ...command, cleanup: 'interpolate', annotations: command.annotations.map(a => ({ ...a, clockId: 'other' })) });assert.equal(clockChange.performance.scanCacheHit, true);assert.equal(clockChange.performance.cleanupCacheHit, false);
  const next = await session.run({ ...command, throughMs: 131000 });assert.equal(next.performance.scanCacheHit, false);assert.ok(next.events.every(e => e.endTimeMs <= 131000));
  await session.run({ kind: 'reset-model' });const reset = await session.run(command);assert.equal(reset.performance.scanCacheHit, false);assert.deepEqual(reset.events, []);
});
test('smooth display updates show raw new arrivals and only past, correctly aligned estimates', async () => {
  const { session, command, recording } = await prepared();
  const old = await session.run({ ...command, cleanup: 'interpolate', viewStartMs: 100000 });
  const preview = empiricalPreview(recording, 130500, 30000, old);
  const b = preview.window.streams[0];
  for (let i = 0; i < preview.cleaned.values.length; i++) {
    const time = b.startTimeMs + i * 10;
    assert.ok(time <= 130500);
    if (time > old.throughMs) { assert.equal(preview.cleaned.mask[i], 0);assert.ok(Number.isNaN(preview.cleaned.values[i])); }
    else if (preview.cleaned.mask[i] === 2) assert.equal(preview.cleaned.values[i], old.cleaned.values[Math.round((time - old.window.streams[0].startTimeMs) / 10)]);
  }
  const incompatible = empiricalPreview({ ...recording, clockId: 'other' }, 130500, 30000, old);assert.ok(incompatible.cleaned.mask.every(x => x === 0));
});


test('the recorded UI saves canonical prepared weights, restores them without fitting, and tags independently of cleanup', async () => {
  const { session, data, command } = await prepared(), weights = await session.run({ kind: 'export' });
  assert.equal(weights.kind, 'signal-pipeline');assert.equal(weights.cleanup.options.method, 'fir');
  const first = await session.run(command), restored = createEmpiricalPpgSession();
  await restored.run({ kind: 'load', data });await restored.run({ kind: 'import', prepared: JSON.parse(JSON.stringify(weights)) });
  const next = await restored.run(command);assert.deepEqual(next.events, first.events);assert.deepEqual(next.cleaned, first.cleaned);
  const tagged = await restored.run({ ...command, mode: 'tag' });assert.deepEqual(tagged.events, first.events);assert.ok(tagged.cleaned.mask.every(x => x === 0));
  assert.deepEqual(await restored.run({ kind: 'export' }), weights);
});
