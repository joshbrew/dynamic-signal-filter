import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { resampleUniform, detrend, derivative, standardize, findPeaks, fft, correlateValid, welchSpectrum, spectralBandPower, signalStats } from '../dist/processing/index.js';
import { alignRecording, simulateEvents, trainEventModel, scanEventModel, evaluateEvents, dtwDistance, normalizedCorrelation, featureScoresFromVector } from '../dist/analysis/index.js';
import { exportEventOnnx, readEventOnnxMetadata, createOnnxEventClassifier } from '../dist/analysis/onnx.js';
import { createNodeEventAnalyzer } from '../dist/analysis/node.mjs';
const close = (a, b, tolerance = 1e-8) => assert.ok(Math.abs(a - b) <= tolerance, `${a} differs from ${b}`);
const recipe = { channelKeys: ['fast', 'slow'], analysisRateHz: 128, lowpassHz: 20, detrend: 'constant' };
function annotations(simulation) { return simulation.truth.filter(t => t.recordingId.endsWith(':A')).map((t, i) => ({ ...t, id: 'example-' + i, channelKeys: ['fast', 'slow'], origin: 'human' })); }
test('radix-2 FFT preserves a complex signal through inverse; direct and FFT correlation agree on lag convention', () => {
  const re = Float64Array.from({ length: 256 }, (_, i) => Math.sin(i * .12)), im = Float64Array.from(re, (_x, i) => Math.cos(i * .21));
  const transformed = fft(re, im), inverse = fft(transformed.real, transformed.imaginary, true);
  for (let i = 0; i < re.length; i++) { close(inverse.real[i], re[i]);close(inverse.imaginary[i], im[i]); }
  const template = re.slice(27, 58), direct = correlateValid(re, template, 'direct'), fast = correlateValid(re, template, 'fft');
  for (let i = 0; i < direct.length; i++) close(fast[i], direct[i]);assert.throws(() => fft([1, 2, 3]), /power-of-two/);
});
test('Welch PSD has physical power density, frequency peak, band power and explicit invalid segment accounting', () => {
  const fs = 256, values = Float64Array.from({ length: 4096 }, (_, i) => 2 * Math.sin(2 * Math.PI * 20 * i / fs)), spectrum = welchSpectrum(values, fs);
  const peak = spectrum.density.indexOf(Math.max(...spectrum.density));close(spectrum.frequenciesHz[peak], 20);close(spectrum.density.reduce((s, x) => s + x * spectrum.binWidthHz, 0), 2, .01);close(spectralBandPower(spectrum, 18, 23), 2, .02);
  values[1000] = NaN;assert.ok(welchSpectrum(values, fs).skippedSegments > 0);
});
test('detrending, normalization and derivatives preserve gaps and physical time; peak selection handles plateaus', () => {
  assert.deepEqual([...detrend([2, 4, 6, NaN, 10, 12, 14], 'linear')], [0, 0, 0, NaN, 0, 0, 0]);
  assert.deepEqual([...standardize([5, 5, NaN])], [0, 0, NaN]);assert.deepEqual([...derivative([2, 4, 6, NaN, 1], 10)], [NaN, 20, 20, NaN, NaN]);
  assert.deepEqual(findPeaks([0, 1, 3, 3, 3, 1, 0, 2, 0], { minDistanceSamples: 6 }).map(p => p.index), [3]);
});
test('resampling rejects aliases instead of merely skipping samples and preserves fractional-offset phase', () => {
  const input = Float64Array.from({ length: 4096 }, (_, i) => Math.sin(2 * Math.PI * 400 * i / 1024)), down = resampleUniform(input, { sourceRateHz: 1024, targetRateHz: 128 });
  assert.ok(signalStats(down.subarray(30, -30)).rms < .001, '400 Hz must not alias into 128 Hz output');
  const low = Float64Array.from({ length: 1000 }, (_, i) => Math.sin(2 * Math.PI * 10 * i / 100));
  const output = resampleUniform(low, { sourceRateHz: 100, targetRateHz: 80, startSample: .37, count: 700 });
  for (let i = 30; i < output.length - 30; i++) close(output[i], Math.sin(2 * Math.PI * 10 * (.37 / 100 + i / 80)), .001);
});
test('resampling conserves DC with explicit edge extension, propagates missing samples, bounds extreme ratios and leaves raw arrays untouched', () => {
  const input = Float64Array.from({ length: 1000 }, () => 3), before = input.slice();
  const output = resampleUniform(input, { sourceRateHz: 100, targetRateHz: 64, edge: 'extend' });for (const value of output) close(value, 3);
  assert.deepEqual(input, before);input[500] = NaN;const missing = resampleUniform(input, { sourceRateHz: 100, targetRateHz: 64 });assert.ok(Number.isNaN(missing[320]));
  assert.throws(() => resampleUniform(input, { sourceRateHz: 1e8, targetRateHz: 1 }), /staged/);
});
test('multirate recordings require clock mappings, preserve source units, and join contiguous packets before filtering', () => {
  const sim = simulateEvents(), r = structuredClone(sim.recordings[0]), base = alignRecording(r, recipe);
  r.streams[1].clockId = 'device:slow';r.streams[1].startTimeMs = 2000;assert.throws(() => alignRecording(r, recipe), /clock mapping/);
  r.clockMappings = { 'device:slow': { offsetMs: -2000, scale: 1 } };const mapped = alignRecording(r, recipe);
  assert.deepEqual(mapped.channels[1].values, base.channels[1].values);assert.equal(mapped.channels[0].unit, 'a.u.');
  const original = sim.recordings[0].streams[0], size = original.channels[0].values.length / 2;
  const split = { ...sim.recordings[0], streams: [{ ...original, channels: original.channels.map(c => ({ ...c, values: c.values.slice(0, size) })) },
    { ...original, sequence: 1, startTimeMs: size * 1000 / original.sampleRateHz, channels: original.channels.map(c => ({ ...c, values: c.values.slice(size) })) }, sim.recordings[0].streams[1]] };
  assert.deepEqual(alignRecording(split, recipe).channels[0].values, base.channels[0].values);
  split.streams[1].startTimeMs -= 10;assert.throws(() => alignRecording(split, recipe), /Overlapping/);
});
test('one labeled interval finds repeated events in a separate recording with changed cadence, rates and duration', async () => {
  const sim = simulateEvents(), model = trainEventModel(sim.recordings, [sim.starter], recipe), recording = sim.recordings[1];
  const scan = await scanEventModel(model, recording), metric = evaluateEvents(scan.events, sim.truth.filter(t => t.recordingId === recording.id));
  assert.ok(metric.recall >= .85, JSON.stringify(metric));assert.ok(metric.precision >= .85, JSON.stringify(metric));assert.ok(scan.events.every(e => e.endTimeMs - e.startTimeMs > 1000));
  assert.deepEqual(model.trainingRecordingIds, [sim.recordings[0].id]);
});
test('all examples influence compact prototypes; background labels and actual duration coverage are retained without a single-example cap', () => {
  const sim = simulateEvents(), examples = annotations(sim);examples[1].endTimeMs += 100;
  examples.push({ ...sim.starter, id: 'background', startTimeMs: 1000, endTimeMs: 2000, label: 'background', background: true });
  const model = trainEventModel(sim.recordings, examples, recipe), event = model.classes.find(c => c.label === 'event');
  assert.equal(model.annotationCount, examples.length);assert.equal(event.exampleCount, examples.length - 1);assert.ok(event.prototypes.length <= 4);assert.equal(event.prototypes.reduce((n, p) => n + p.count, 0), event.exampleCount);
  assert.ok(event.durationCandidatesMs.some(d => d > 1000));assert.ok(model.classes.find(c => c.background));
  assert.throws(() => trainEventModel(sim.recordings, [sim.starter, { ...sim.starter, id: 'duplicate' }], recipe), /Duplicate labeled/);
  assert.throws(() => trainEventModel(sim.recordings, [{ ...sim.starter, origin: 'prediction' }], recipe), /reviewed/);
});
test('short and long examples fill a broad duration range and suppress duplicate intervals independently of refractory spacing', async () => {
  const short = simulateEvents({ id: 'short', eventDurationSeconds: .5 }), long = simulateEvents({ id: 'long', eventDurationSeconds: 2 });
  const middle = simulateEvents({ id: 'middle', eventDurationSeconds: 1.25 });
  const model = trainEventModel([...short.recordings, ...long.recordings], [short.starter, long.starter], recipe);
  assert.ok(model.classes[0].durationCandidatesMs.length <= 25);assert.equal(model.annotationCount, 2);
  for (const sim of [short, middle, long]) {
    const recording = sim.recordings[1], scan = await scanEventModel(model, recording, { refractoryMs: 0 });
    const quality = evaluateEvents(scan.events, sim.truth.filter(t => t.recordingId === recording.id));
    assert.ok(quality.precision >= .85 && quality.recall >= .85, sim.options.id + ': ' + JSON.stringify(quality));
    for (let i = 0; i < scan.events.length; i++) for (let j = 0; j < i; j++) {
      const a = scan.events[i], b = scan.events[j], overlap = Math.max(0, Math.min(a.endTimeMs, b.endTimeMs) - Math.max(a.startTimeMs, b.startTimeMs));
      assert.ok(overlap <= .5 * Math.min(a.endTimeMs - a.startTimeMs, b.endTimeMs - b.startTimeMs));
    }
  }
});
test('physical frequency features retain a long interval bandwidth independently of a much shorter phase template', () => {
  const fs = 128, recording = { id: 'physical', clockId: 'clock', channels: { signal: { streamId: 'signal', key: 'value' } }, streams: [{ source: { targetUserId: 'u', connectionId: 'c', deviceId: 'd', transport: 'serial' }, streamId: 'signal', sequence: 0, sampleRateHz: fs, startTimeMs: 0, clockId: 'clock', channels: [{ key: 'value', unit: 'a.u.', values: Float64Array.from({ length: fs * 12 }, (_, i) => Math.sin(2 * Math.PI * 12 * i / fs)) }] }] };
  const examples = [[1000, 1250], [2000, 2250], [3000, 3250], [5000, 9000]].map(([startTimeMs, endTimeMs], i) => ({ id: 'frequency-' + i, recordingId: recording.id, clockId: recording.clockId, startTimeMs, endTimeMs, label: 'oscillation', channelKeys: ['signal'], origin: 'human' }));
  const model = trainEventModel([recording], examples, { channelKeys: ['signal'], analysisRateHz: fs, lowpassHz: 25 });
  assert.equal(model.classes[0].durationMs, 250);close(model.classes[0].featureMean[7], 12, .2);
});
test('removing the injected event produces no detections; missing windows and unit substitutions fail safely', async () => {
  const sim = simulateEvents(), model = trainEventModel(sim.recordings, annotations(sim), recipe), absent = simulateEvents({ id: 'absent', eventAmplitude: 0 }).recordings[1];
  assert.equal((await scanEventModel(model, absent)).events.length, 0);
  const changed = structuredClone(sim.recordings[1]);changed.streams[1].channels[0].unit = 'mV';await assert.rejects(scanEventModel(model, changed), /units differ/);
  const x = Float64Array.from({ length: 200 }, (_, i) => Math.sin(i / 5));x[80] = NaN;const score = normalizedCorrelation([x], [x.slice(10, 30)]);assert.ok(Number.isNaN(score[70]));assert.ok(Number.isFinite(score[100]));
});
test('DTW permits timing variation with bounded storage/work and exposes recency weighting without inventing the linked paper formula', () => {
  const a = [Float64Array.from([0, 1, 2, 1, 0])], b = [Float64Array.from([0, 1, 1, 2, 1, 0])];close(dtwDistance(a, b).distance, 0);
  assert.throws(() => dtwDistance(a, b, { maxCells: 1 }), /budget/);assert.throws(() => dtwDistance([[NaN]], [[1]]), /missing/);
  const early = dtwDistance([[0, 0, 0]], [[1, 0, 0]], { recencyDecay: 3 }), late = dtwDistance([[0, 0, 0]], [[0, 0, 1]], { recencyDecay: 3 });assert.ok(early.cost < late.cost);
});
test('Node worker runs the same register/train/scan API, rejects overlap and terminates on close', async () => {
  const client = createNodeEventAnalyzer();
  try { const promise = client.simulate({ id: 'worker' });await assert.rejects(client.simulate(), /busy/);const sim = await promise;
    await client.train([sim.starter], recipe);const result = await client.scan([sim.recordings[1].id], { backend: 'cpu' });assert.ok(result.scans[0].events.length >= 5);assert.equal(result.backend, 'cpu-fft');
  } finally { client.close(); }
  await assert.rejects(client.model(), /closed/);
});
let ortPath = '';
try { const require = createRequire(import.meta.url);ortPath = join(dirname(require.resolve('onnxruntime-web')), 'ort.wasm.min.mjs'); } catch { /* Optional runtime, never downloaded by tests. */ }
test('portable ONNX file restores its recipe, duration candidates and typed feature model without a sidecar', () => {
  const sim = simulateEvents(), model = trainEventModel(sim.recordings, annotations(sim), recipe), portable = exportEventOnnx(model), read = readEventOnnxMetadata(portable.bytes);
  assert.deepEqual(read.featureNames, portable.metadata.featureNames);assert.deepEqual(read.model.recipe, JSON.parse(JSON.stringify(portable.metadata.model.recipe)));assert.deepEqual(read.model.classes[0].durationCandidatesMs, model.classes[0].durationCandidatesMs);
  assert.ok(read.model.featureScale instanceof Float64Array);assert.deepEqual(read.model.featureScale, model.featureScale);assert.deepEqual(read.model.classes[0].featureMean, model.classes[0].featureMean);
  assert.throws(() => readEventOnnxMetadata(portable.bytes.subarray(0, portable.bytes.length - 3)), /Truncated/);assert.throws(() => readEventOnnxMetadata(Uint8Array.from([8, 8])), /no health-codec/);
});
test('real ONNX Runtime WASM executes the exported standard graph with JS score parity and bounded dynamic batches', { skip: !existsSync(ortPath) }, async () => {
  const ort = await import(pathToFileURL(ortPath).href);ort.env.wasm.numThreads = 1;
  const sim = simulateEvents(), examples = annotations(sim);examples.push({ ...sim.starter, id: 'negative', startTimeMs: 1000, endTimeMs: 2000, label: 'background', background: true });
  const model = trainEventModel(sim.recordings, examples, recipe), portable = exportEventOnnx(model), classifier = await createOnnxEventClassifier(ort, portable.bytes);
  try { const f = model.featureScale.length, matrix = new Float64Array(3 * f);matrix.set(model.classes[0].featureMean);matrix.set(model.classes[1].featureMean, f);matrix.set(Float64Array.from(model.classes[0].featureMean, (x, i) => (x + model.classes[1].featureMean[i]) / 2), 2 * f);
    const actual = await classifier.predictBatch(matrix, 3, f);for (let row = 0; row < 3; row++) { const expected = featureScoresFromVector(model, matrix.subarray(row * f, (row + 1) * f));for (let label = 0; label < expected.length; label++) close(actual[row * expected.length + label], expected[label], .001); }
    assert.ok(portable.bytes.length < 30000);assert.ok(portable.metadata.model.classes.every(c => !c.prototypes.length));
  } finally { await classifier.close(); }
  await assert.rejects(classifier.predictBatch(new Float64Array(model.featureScale.length), 1, model.featureScale.length), /closed/);
});
