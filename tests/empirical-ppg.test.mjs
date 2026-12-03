import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { empiricalRecording, empiricalSignals, empiricalWindow, empiricalMotionSuggestions, empiricalEcgRate } from '../examples/empirical-ppg-data.js';
import { trainEventModel, scanEventModel } from '../dist/analysis/index.js';
import { empiricalFixture as fixture } from './fixtures/empirical-ppg.mjs';

test('independent native grids, missing samples and evaluation-only ECG keep identities and timing', () => {
  const data = fixture();data.channels.pleth_1[501] = null;
  const r = empiricalRecording(data), inputs = empiricalSignals(r);
  assert.equal(inputs.signal.sampleRateHz, 100);assert.equal(inputs.reference.sampleRateHz, 50);assert.ok(Number.isNaN(inputs.signal.values[501]));
  assert.deepEqual(Object.keys(r.channels), ['ppg', 'motion']);assert.equal(empiricalEcgRate(data, 10000, 40000), 60);
  assert.throws(() => empiricalRecording({ ...data, accelerationRateHz: 100 }), /rates/);
  const broken = fixture();broken.channels.a_y.pop();broken.channels.a_y.pop();assert.throws(() => empiricalRecording(broken), /grid/);
  assert.throws(() => empiricalRecording(data, 'ecg'), /Unsupported/);
});
test('arrival windows are bounded and poisoning unseen samples does not affect any received channel', () => {
  const data = fixture(), original = empiricalRecording(data), through = 75234;
  for (const key of Object.keys(data.channels)) {
    const rate = key === 'ecg' ? 125 : key.startsWith('a_') ? 50 : 100;
    for (let i = Math.floor(through * rate / 1000) + 1; i < data.channels[key].length; i++) data.channels[key][i] = 1e9;
  }
  const a = empiricalWindow(original, through), b = empiricalWindow(empiricalRecording(data), through);
  assert.deepEqual(a, b);for (const block of a.streams) {
    assert.ok(block.channels[0].values.length <= 60 * block.sampleRateHz + 1);
    assert.ok(block.startTimeMs + (block.channels[0].values.length - 1) * 1000 / block.sampleRateHz <= through);
  }
  assert.equal(empiricalMotionSuggestions(original, 30000).every(e => e.endTimeMs <= 30000), true);
});
test('motion suggestions and model outputs are independent of ECG/clean target values', async () => {
  const a = fixture(), b = structuredClone(a);b.channels.ecg.fill(999);b.evaluation.ecgRPeaksMs = [];
  const ar = empiricalRecording(a), br = empiricalRecording(b), labels = empiricalMotionSuggestions(ar);
  assert.deepEqual(labels, empiricalMotionSuggestions(br));assert.equal(labels.filter(a => !a.background).length, 8);assert.equal(labels.filter(a => a.background).length, 4);
  const options = { channelKeys: ['ppg', 'motion'], analysisRateHz: 25, lowpassHz: 8, detrend: 'constant', id: 'fixed' };
  const first = trainEventModel([ar], labels, options), second = trainEventModel([br], labels, options);assert.deepEqual(first, second);
  const scan = await scanEventModel(first, empiricalWindow(ar, 130000), { method: 'features', threshold: .5, stepMs: 500 });assert.ok(scan.events.every(e => e.endTimeMs <= 130000));
});
test('prepared empirical report records rejected scalar calibration without inventing recovery accuracy', async () => {
  const report = JSON.parse(await readFile(new URL('../docs/empirical-ppg-benchmark.json', import.meta.url), 'utf8'));
  assert.equal(report.referenceCalibration, null);assert.equal(report.summary.windows, 72);assert.equal(report.summary.unchangedRawAndUnmarkedSamples, true);
  assert.ok(report.rows.some(r => r.subject === 's2'));assert.ok(report.summary.maximumReceivedPpgSamples <= 6001);
  assert.ok(!('rmse' in report.summary));
});
