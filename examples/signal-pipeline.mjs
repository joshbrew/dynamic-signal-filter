// Run from this project root: node examples/signal-pipeline.mjs
// Writes only fitted settings/labels/weights to .temp; no source recordings in the JSON.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import assert from 'node:assert/strict';
import { createNodeSignalPipeline } from '../dist/analysis/node.mjs';
import { createHeartRateSimulation } from './heart-rate-simulation.js';

const { recordings: [training, test], starters, cleanRecordings, truth } = createHeartRateSimulation({ scenario: 'both', motionTestSeed: 1710 });
const labels = starters.map(a => ({ label: a.label, type: a.background ? 'background' : a.label === 'Motion artifact' ? 'artifact' : 'event', startTimeMs: a.startTimeMs, endTimeMs: a.endTimeMs }));
const pipeline = await createNodeSignalPipeline({
  recipe: { channelKeys: ['heartRate'], analysisRateHz: 2, lowpassHz: .4, detrend: 'none', durationCandidatesPerLabel: 7 },
  scan: { stepMs: 500, threshold: .72 },
  cleanup: { signalChannel: 'heartRate', method: 'reference', referenceChannels: ['motion'], application: { maxInterpolationMs: 120000 } },
});
let live;
try {
  const calibration = await pipeline.fit(training, labels);
  const file = resolve('.temp/health-codec-signal-pipeline.json');await mkdir(dirname(file), { recursive: true });await writeFile(file, JSON.stringify(await pipeline.export()));
  // A new worker with only the prepared file. No fit() and no training arrays needed.
  const prepared = JSON.parse(await readFile(file, 'utf8'));
  live = await createNodeSignalPipeline({ prepared });
  const cleanBlock = cleanRecordings[1].streams[0], clean = { recordingId: test.id, clockId: test.clockId, channelKey: 'heartRate', unit: 'bpm', startTimeMs: cleanBlock.startTimeMs, sampleRateHz: cleanBlock.sampleRateHz, values: cleanBlock.channels[0].values };
  const result = await live.process(test, { mode: 'filter', evaluation: { clean, labels: truth.filter(a => a.recordingId === test.id).map(a => ({ label: a.label, type: a.label === 'Motion artifact' ? 'artifact' : 'event', startTimeMs: a.startTimeMs, endTimeMs: a.endTimeMs })) } });
  const before = await pipeline.process(test, { mode: 'filter' });assert.deepEqual(result.matches, before.matches);assert.deepEqual(result.output, before.output);
  // Native chunks can arrive at different sample rates. read() supplies backpressure.
  async function* stream() {
    for (let from = 0; from < 720000; from += 8000) yield { ...test, streams: test.streams.map(b => { const start = Math.round((from - b.startTimeMs) * b.sampleRateHz / 1000), end = Math.round((Math.min(720000, from + 8000) - b.startTimeMs) * b.sampleRateHz / 1000);return { ...b, sequence: from / 8000, startTimeMs: from, channels: b.channels.map(c => ({ ...c, values: c.values.slice(start, end) })) }; }) };
  }
  let chunks = 0, maximumBufferedSamples = 0;
  await live.read(stream(), reading => { chunks++;maximumBufferedSamples = Math.max(maximumBufferedSamples, reading.metrics.bufferedSamples); }, { mode: 'tag' });
  assert.deepEqual(await live.export(), prepared); // streaming has not adapted any weights
  const replacements = result.output.replacements.reduce((counts, r) => { const key = r.status + (r.reason ? ': ' + r.reason : '');counts[key] = (counts[key] || 0) + 1;return counts; }, {});
  console.log(JSON.stringify({ preparedFile: file, calibration, savedReferenceGain: prepared.cleanup.referenceModel?.gain, eventMatches: result.matches.filter(m => m.type === 'event').length, artifactMatches: result.matches.filter(m => m.type === 'artifact').length, replacements, metrics: result.metrics, streaming: { chunks, maximumBufferedSamples, weightsUnchanged: true }, note: 'Fixed synthetic workflow check; masked samples are excluded from both waveform error scores. No real-device accuracy claim.' }, null, 2));
} finally { pipeline.close();live?.close(); }
