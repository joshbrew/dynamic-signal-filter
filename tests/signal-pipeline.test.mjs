import test from 'node:test';
import assert from 'node:assert/strict';
import { createSignalPipeline } from '../dist/analysis/index.js';
import { createNodeSignalPipeline, createNodeEventAnalyzer } from '../dist/analysis/node.mjs';
import { referenceFixture, firFixture, chunk } from './fixtures/signal-pipeline.mjs';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

test('JSON saves detector prototypes/scales and reference coefficients; restore reproduces tagging and cleanup on a new recording', async () => {
  const f = referenceFixture(), pipeline = createSignalPipeline(f.options);
  const fit = await pipeline.fit(f.recordings[0], f.labels);assert.equal(fit.status, 'ready');
  const prepared = await pipeline.export(), saved = JSON.parse(JSON.stringify(prepared));assert.ok(Array.isArray(saved.detector.featureScale));assert.ok(Array.isArray(saved.detector.classes[0].prototypes[0].channels[0]));assert.ok(saved.cleanup.referenceModel.gain > 0);assert.equal(saved.detector.trainingRecordingIds.includes(f.recordings[1].id), false);
  const restored = createSignalPipeline({ prepared: saved }), raw = f.recordings[1].streams[0].channels[0].values.slice();
  const a = await pipeline.process(f.recordings[1], { mode: 'filter' }), b = await restored.process(f.recordings[1], { mode: 'filter' });
  assert.deepEqual(a.matches, b.matches);assert.deepEqual(a.output, b.output);assert.ok(a.output.mask.some(x => x === 2));assert.deepEqual(f.recordings[1].streams[0].channels[0].values, raw);
  const tag = await restored.process(f.recordings[1]);assert.deepEqual(tag.matches, b.matches);assert.equal(tag.output, null);assert.deepEqual(tag.raw.values, raw);
  assert.deepEqual(tag.metrics.waveform, { available: false, reason: 'no-clean-reference' });assert.equal(tag.metrics.detection.available, false);
  saved.cleanup.referenceModel.gain = -1;assert.throws(() => createSignalPipeline({ prepared: saved }), /reference weights/);
  prepared.detector.featureScale[0] = 0;assert.throws(() => createSignalPipeline({ prepared }), /dimensions/);
  pipeline.close();restored.close();
});

test('FIR weights/scales survive JSON; independent evaluation never changes predictions or model and uses the same finite timestamps', async () => {
  const f = firFixture(), pipeline = createSignalPipeline(f.options);assert.equal((await pipeline.fit(f.recording, f.labels)).status, 'ready');
  const prepared = await pipeline.export();assert.equal(prepared.cleanup.firModel.coefficients.length, 27);
  const restored = createSignalPipeline({ prepared: JSON.parse(JSON.stringify(prepared)) });
  const target = { ...f.recording, id: 'fir-B' }, clean = { recordingId: 'fir-B', clockId: target.clockId, channelKey: 'ppg', unit: 'mV', sampleRateHz: 100, startTimeMs: 0, values: f.clean };
  const before = await pipeline.process(target, { mode: 'filter' }), measured = await restored.process(target, { mode: 'filter', evaluation: { labels: f.labels, clean } });
  assert.deepEqual(before.matches, measured.matches);assert.deepEqual(before.output, measured.output);assert.deepEqual(await restored.export(), prepared);
  assert.equal(measured.metrics.waveform.available, true);assert.equal(measured.metrics.waveform.pairedSamples, measured.output.values.filter(Number.isFinite).length);assert.equal(measured.metrics.waveform.pairedSamples + measured.metrics.waveform.excludedSamples, measured.raw.values.length);assert.ok(measured.metrics.waveform.outputRmse <= measured.metrics.waveform.rawRmse);assert.equal(measured.metrics.detection.evaluatedTruth, 8);
  const noTruth = await pipeline.process(target);assert.equal(noTruth.metrics.waveform.available, false);
  clean.unit = 'wrong';await assert.rejects(pipeline.process(target, { evaluation: { clean } }), /evaluation reference/);
  const malformed = JSON.parse(JSON.stringify(prepared));malformed.cleanup.firModel.coefficients[0] = null;assert.throws(() => createSignalPipeline({ prepared: malformed }), /FIR weights/);
});

test('rolling chunks are bounded, ordered and caller-owned; no future samples or automatic fitting, reset requires explicit acquisition changes', async () => {
  const f = firFixture(), pipeline = createSignalPipeline(f.options);await pipeline.fit(f.recording, f.labels);const prepared = await pipeline.export();
  let result;
  for (let start = 0; start < 90000; start += 5000) result = await pipeline.push(chunk(f.recording, start, start + 5000));
  assert.ok(result.raw.startTimeMs >= 29900);assert.ok(result.raw.values.length <= 6002);assert.ok(result.metrics.bufferedSamples <= 15010);
  const original = result.raw.values.slice();result.raw.values.fill(99999);
  const next = await pipeline.push(chunk(f.recording, 90000, 95000));assert.ok(next.raw.values.every(x => x !== 99999));assert.deepEqual(await pipeline.export(), prepared);
  await assert.rejects(pipeline.push(chunk(f.recording, 90000, 95000)), /overlap|out of order/);
  const changed = { ...chunk(f.recording, 95000, 100000), id: 'another-stream' };await assert.rejects(pipeline.push(changed), /resetStream/);
  await pipeline.resetStream();const reset = await pipeline.push(changed);assert.equal(reset.recordingId, 'another-stream');assert.ok(reset.raw.values.length < original.length);
  const controller = new AbortController();controller.abort();let calls = 0;await pipeline.read([changed], () => { calls++; }, { signal: controller.signal });assert.equal(calls, 0);
  pipeline.close();await assert.rejects(pipeline.push(changed), /closed/);
});

test('future poisoning is fenced before scanning/evaluation and partial truth is not scored as a missed future event', async () => {
  const f = firFixture(), pipeline = createSignalPipeline(f.options);await pipeline.fit(f.recording, f.labels);const through = 35990;
  const poisoned = { ...f.recording, streams: f.recording.streams.map(b => ({ ...b, channels: b.channels.map(c => ({ ...c, values: Float64Array.from(c.values, (x, i) => b.startTimeMs + i * 1000 / b.sampleRateHz > through ? 1e8 : x) })) })) };
  const a = await pipeline.process(f.recording, { receivedThroughTimeMs: through, mode: 'filter', evaluation: { labels: f.labels } }), b = await pipeline.process(poisoned, { receivedThroughTimeMs: through, mode: 'filter' });
  assert.deepEqual(a.matches, b.matches);assert.deepEqual(a.output, b.output);assert.ok(a.raw.startTimeMs + (a.raw.values.length - 1) * 10 <= through);
  assert.equal(a.metrics.detection.evaluatedTruth, 3);assert.equal(a.metrics.detection.excludedTruth, 5);
});

test('Node worker exposes the same handle, freezes fitted weights and transfers fresh outputs without detaching its stream cache', async t => {
  const f = firFixture(), local = createSignalPipeline(f.options), remote = await createNodeSignalPipeline(f.options);t.after(() => { remote.close();local.close(); });
  await remote.fit(f.recording, f.labels);const prepared = await remote.export();
  const restored = createSignalPipeline({ prepared });t.after(() => restored.close());
  const expected = await restored.process(f.recording, { mode: 'filter' }), actual = await remote.process(f.recording, { mode: 'filter' });
  assert.deepEqual(actual.matches, expected.matches);assert.deepEqual(actual.output, expected.output);assert.equal(f.recording.streams[0].channels[0].values.length, 10000);
  const running = remote.process(f.recording);await assert.rejects(remote.export(), /busy/);await running;
  await remote.resetStream();let calls = 0;
  await remote.read([chunk(f.recording, 0, 10000), chunk(f.recording, 10000, 20000)], result => { calls++;result.raw.values.fill(12345); });
  assert.equal(calls, 2);const next = await remote.push(chunk(f.recording, 20000, 30000));assert.ok(next.raw.values.every(x => x !== 12345));assert.deepEqual(await remote.export(), prepared);
  remote.close();await assert.rejects(remote.process(f.recording), /closed/);
});

test('gaps stay missing and event-only examples do not create reconstruction weights; a failed refit preserves the previous prepared state', async () => {
  const f = firFixture(), pipeline = createSignalPipeline(f.options);
  const calibration = await pipeline.fit(f.recording, [{ ...f.labels[0], label: 'Real event', type: 'event' }]);assert.equal(calibration.status, 'unavailable');
  const prepared = await pipeline.export();assert.equal(prepared.cleanup.firModel, undefined);
  await assert.rejects(pipeline.fit(f.recording, [{ ...f.labels[0], endTimeMs: 100 }]), /positive finite/);assert.deepEqual(await pipeline.export(), prepared);
  await pipeline.push(chunk(f.recording, 0, 10000));const gap = await pipeline.push(chunk(f.recording, 20000, 30000));assert.ok(gap.raw.values.slice(1000, 2000).every(Number.isNaN));
  const raw = gap.raw.values.slice();const filtered = await pipeline.process({ ...f.recording, streams: f.recording.streams.map(b => ({ ...b, channels: b.channels.map(c => ({ ...c, unit: c.key === 'ppg' ? 'wrong' : c.unit })) })) }).then(() => null, error => error);
  assert.match(filtered.message, /units/);assert.ok(raw.some(Number.isNaN));
  pipeline.close();
});

test('native rings do not accumulate timestamp drift at fractional millisecond rates and epoch-sized clock values', async () => {
  const bundle = await build({ entryPoints: [fileURLToPath(new URL('../src/analysis/signal-pipeline-stream.ts', import.meta.url))], bundle: true, format: 'esm', platform: 'node', write: false });
  const { createPipelineStream } = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'));
  const ring = createPipelineStream(['ppg'], 1000), origin = 1700000000000, rate = 300;
  let snapshot;
  for (let i = 0; i < 30000; i += 10) snapshot = ring.push({ id: 'epoch', clockId: 'analysis', clockMappings: { device: { offsetMs: 123, scale: 1.00001 } }, channels: { ppg: { streamId: 'data', key: 'ppg' } }, streams: [{ source: { targetUserId: 'test', connectionId: 'test', deviceId: 'test', transport: 'simulation' }, clockId: 'device', streamId: 'data', sequence: i, startTimeMs: origin + i * 1000 / rate, sampleRateHz: rate, channels: [{ key: 'ppg', unit: 'mV', values: Float64Array.from({ length: 10 }, (_, j) => i + j) }] }] });
  const b = snapshot.streams[0], values = b.channels[0].values;assert.ok(values.length <= 302);assert.equal(values.at(-1), 29999);
  assert.ok(Math.abs(b.startTimeMs - (origin + values[0] * 1000 / rate)) < .001);
});

test('the portable pipeline bundle does not import native, GPU, ONNX or device backends', async () => {
  const bundle = await build({ entryPoints: [fileURLToPath(new URL('../src/analysis/signal-pipeline.ts', import.meta.url))], bundle: true, format: 'esm', platform: 'browser', write: false, metafile: true });
  assert.deepEqual(Object.keys(bundle.metafile.inputs).filter(p => /node_modules|webgpu|onnx|\/integrations\/|\/transports\/|\/cloud\/|\/clinical\//i.test(p.replaceAll('\\', '/'))), []);
});


test('runtime sensitivity and reviewed/domain-refined intervals share cleanup without refitting; invalid provenance is rejected', async () => {
  const f = referenceFixture(), pipeline = createSignalPipeline(f.options);await pipeline.fit(f.recordings[0], f.labels);
  const prepared = await pipeline.export(), source = f.recordings[1];
  const detected = await pipeline.process(source, { includeScan: true, scan: { threshold: .98 } });
  assert.ok(detected.scan.score instanceof Float64Array);assert.equal(detected.metrics.usedSuppliedMatches, false);
  const reviewed = f.truth.filter(e => e.recordingId === source.id && e.label === 'Motion artifact').map(e => ({ ...e, modelId: prepared.detector.id, score: 1, channelKeys: ['heartRate'], type: 'artifact' }));
  const filtered = await pipeline.process(source, { mode: 'filter', matches: reviewed });
  assert.equal(filtered.metrics.usedSuppliedMatches, true);assert.equal(filtered.metrics.scannedWindows, 0);assert.equal(filtered.scan, undefined);assert.ok(filtered.output.mask.some(x => x === 2));
  const masked = await pipeline.process(source, { mode: 'filter', matches: reviewed, cleanupMethod: 'mask' });assert.ok(masked.output.mask.some(x => x === 1));assert.equal(masked.output.mask.some(x => x === 2), false);
  const missing = await pipeline.process(source, { mode: 'filter', matches: reviewed, cleanupMethod: 'fir' });assert.equal(missing.cleanup.status, 'unavailable');assert.equal(missing.output.mask.some(x => x === 2), false);
  const tagged = await pipeline.process(source, { matches: reviewed });assert.equal(tagged.output, null);
  for (const bad of [{ clockId: 'other' }, { recordingId: 'other' }, { label: 'untrained' }, { type: 'event' }, { score: NaN }, { channelKeys: ['not-present'] }]) await assert.rejects(pipeline.process(source, { matches: [{ ...reviewed[0], ...bad }] }), /Supplied match/);
  assert.deepEqual(await pipeline.export(), prepared);pipeline.close();
});


test('optional analysis backends hydrate the same canonical weights without a second fit', async () => {
  const f = referenceFixture(), pipeline = createSignalPipeline(f.options), native = createNodeEventAnalyzer();
  try {
    await pipeline.fit(f.recordings[0], f.labels);const prepared = await pipeline.export();
    await native.register([f.recordings[1]]);await native.loadPrepared(prepared);
    assert.deepEqual((await native.model()).featureScale, Float64Array.from(prepared.detector.featureScale));
    const options = { method: 'features', threshold: .5, stepMs: 500, allowConcurrentLabels: true };
    const portable = await pipeline.process(f.recordings[1], { scan: options });const advanced = await native.scan([f.recordings[1].id], { ...options, backend: 'cpu' });
    assert.deepEqual(advanced.scans[0].events, portable.matches.map(({ type, ...event }) => event));
    assert.deepEqual(await pipeline.export(), prepared);
  } finally { pipeline.close();native.close(); }
});
