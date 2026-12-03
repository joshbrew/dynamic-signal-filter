import test from 'node:test';
import assert from 'node:assert/strict';
import { createAdaptiveArtifactFilter, fitArtifactFirModel, filterFirArtifacts } from '../dist/analysis/index.js';
function fixture({ flipValidation = false, sharedPhysiology = false } = {}) {
  const fs = 100, rate = 50, duration = 100, starts = [10, 20, 30, 40, 50, 60, 70, 80];
  const interval = (start, end, label) => ({ recordingId: 'a', clockId: 'c', channelKeys: ['ppg'], label, startTimeMs: start * 1000, endTimeMs: end * 1000 });
  const labels = [...starts.map(t => interval(t, t + 4, 'Motion')), interval(5, 9, 'Background'), interval(15, 19, 'Background')];
  const active = t => starts.some(s => t >= s && t < s + 4), pulse = t => 2 * Math.sin(2 * Math.PI * 1.13 * t);
  let seed = 123;const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;return seed / 4294967296 - .5; };
  const refs = [0, 1, 2].map(c => { let previous = 0;return Float64Array.from({ length: duration * rate }, (_, i) => { previous = .6 * previous + random();return sharedPhysiology ? pulse(i / rate) : active(i / rate) ? previous * 3 : 0; }); });
  const clean = Float64Array.from({ length: duration * fs }, (_, i) => pulse(i / fs));
  const values = Float64Array.from(clean, (x, i) => { const index = Math.floor(i / 2);if (sharedPhysiology) return x;return x + (flipValidation && i / fs >= 60 ? -1 : 1) * (-1.8 * (refs[0][index - 2] || 0) + 1.1 * (refs[1][index - 1] || 0) - .6 * (refs[2][index - 3] || 0)); });
  const signal = { recordingId: 'a', clockId: 'c', channelKey: 'ppg', startTimeMs: 0, sampleRateHz: fs, values };
  const references = refs.map((values, c) => ({ ...signal, channelKey: 'axis' + c, sampleRateHz: rate, values }));
  return { signal, references, labels, clean };
}
const calibrationOptions = { labels: ['Motion'], backgroundLabels: ['Background'], receivedThroughTimeMs: 90000 };
const filterOptions = { labels: ['Motion'], contextSamples: 3, maxInterpolationMs: 10000, receivedThroughTimeMs: 90000, maximumChangeRatio: 1.5 };

test('streaming NLMS learns signed multiaxis lagged coupling; freeze, gap reset and snapshot restore are explicit', () => {
  const filter = createAdaptiveArtifactFilter({ referenceCount: 2, taps: 3, stepSize: .1 }), vector = new Float64Array(2);
  let seed = 22, last = 0, before = 0, error = 0;
  for (let i = 0; i < 5000; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;vector[0] = seed / 4294967296 - .5;
    vector[1] = Math.sin(i * .137);const y = -2 * last + .8 * vector[1];
    const residual = filter.step(y, vector, true);if (i > 4000) { before += y * y;error += residual * residual; }last = vector[0];
  }
  assert.ok(error < before * .001);const weights = filter.snapshot(), updates = filter.updates;
  for (let i = 0; i < 100; i++) filter.step(1, vector);assert.deepEqual(filter.snapshot(), weights);assert.equal(filter.updates, updates);
  filter.step(NaN, vector);assert.ok(Number.isNaN(filter.step(1, vector)));
  const restored = createAdaptiveArtifactFilter({ referenceCount: 2, taps: 3, weights });filter.reset();
  for (let i = 0; i < 8; i++) assert.ok(Object.is(filter.step(1, vector), restored.step(1, vector)));
  assert.throws(() => createAdaptiveArtifactFilter({ referenceCount: 3, taps: 100 }), /options/);
});

test('episode-held-out fit preserves independent pulses under signed delayed motion, without raw/model mutation', () => {
  const { signal, references, labels, clean } = fixture(), snapshot = signal.values.slice();
  const fit = fitArtifactFirModel(signal, references, labels, calibrationOptions);
  assert.equal(fit.reason, 'accepted');assert.equal(fit.trainingEpisodes, 5);assert.equal(fit.validationEpisodes, 3);assert.ok(fit.validationReduction > .2);
  const model = structuredClone(fit.model), cleaned = filterFirArtifacts(signal, references, labels, fit.model, filterOptions);
  let rawError = 0, cleanedError = 0, estimated = 0;
  for (let i = 0; i < cleaned.values.length; i++) {
    if (cleaned.mask[i] === 2) { rawError += (signal.values[i] - clean[i]) ** 2;cleanedError += (cleaned.values[i] - clean[i]) ** 2;estimated++; }
    else if (!cleaned.mask[i]) assert.ok(Object.is(cleaned.values[i], signal.values[i]));
  }
  assert.ok(estimated > 2000);assert.ok(cleanedError < rawError * .2, `${cleanedError} vs ${rawError}`);
  assert.deepEqual(signal.values, snapshot);assert.deepEqual(fit.model, model);
});

test('coupling changes and physiology leaking into the reference fail separate validation or background protection', () => {
  const flipped = fixture({ flipValidation: true });
  assert.equal(fitArtifactFirModel(flipped.signal, flipped.references, flipped.labels, calibrationOptions).reason, 'failed-validation');
  const shared = fixture({ sharedPhysiology: true });
  const fit = fitArtifactFirModel(shared.signal, shared.references, shared.labels, calibrationOptions);assert.equal(fit.reason, 'background-distortion');assert.equal(fit.model, null);
});

test('future poisoning, gaps, identity mismatches and excessive removal cannot silently clean data', () => {
  const { signal, references, labels } = fixture(), fit = fitArtifactFirModel(signal, references, labels, calibrationOptions), through = 73333;
  const poison = s => ({ ...s, values: Float64Array.from(s.values, (x, i) => i * 1000 / s.sampleRateHz > through ? 1e9 : x) });
  const a = filterFirArtifacts(signal, references, labels, fit.model, { ...filterOptions, receivedThroughTimeMs: through });
  const b = filterFirArtifacts(poison(signal), references.map(poison), labels, fit.model, { ...filterOptions, receivedThroughTimeMs: through });
  assert.deepEqual(a.values.slice(0, 7334), b.values.slice(0, 7334));assert.equal(a.replacements.at(-1).status, 'pending');
  const missing = references.map(r => ({ ...r, values: r.values.slice() }));missing[0].values[550] = NaN;
  assert.equal(filterFirArtifacts(signal, missing, labels, fit.model, filterOptions).replacements[0].reason, 'missing-reference');
  const guarded = filterFirArtifacts(signal, references, labels, fit.model, { ...filterOptions, maximumChangeRatio: .001 });assert.equal(guarded.replacements[0].reason, 'excessive-removal');
  assert.throws(() => filterFirArtifacts(signal, [{ ...references[0], clockId: 'different' }, ...references.slice(1)], labels, fit.model, filterOptions), /clock/);
  const poisonedAfterArrival = s => ({ ...s, values: Float64Array.from(s.values, (x, i) => i * 1000 / s.sampleRateHz > 90000 ? 1e9 : x) });
  assert.deepEqual(fit, fitArtifactFirModel(poisonedAfterArrival(signal), references.map(poisonedAfterArrival), labels, calibrationOptions));
});
