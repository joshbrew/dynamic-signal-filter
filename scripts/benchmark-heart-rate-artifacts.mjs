import { mkdir, writeFile } from 'node:fs/promises';
import { trainEventModel, scanEventModel, evaluateEvents, filterLabeledArtifacts, filterReferenceArtifacts } from '../dist/analysis/index.js';
import { createHeartRateSimulation, applyHeartRateRiseGate } from '../examples/heart-rate-simulation.js';
import { bestHeartRateLabels } from '../examples/heart-rate-live.js';
import { corroborateHeartRateArtifacts, heartRateArtifactSignals, fitHeartRateArtifactReference } from '../examples/heart-rate-artifacts.js';

const training = createHeartRateSimulation({ scenario: 'both' });
const model = trainEventModel([training.recordings[0]], training.starters, { channelKeys: ['heartRate'], analysisRateHz: 2, lowpassHz: .4, detrend: 'none', durationCandidatesPerLabel: 33, prototypesPerLabel: 4 });
const referenceModel = fitHeartRateArtifactReference(training.recordings[0], training.starters, training.artifactLabels);
if (!referenceModel) throw Error('Reference calibration failed');
const sets = [{ name: 'development', first: 1700 }, { name: 'holdout', first: 1800 }], rows = [];
for (const set of sets) for (let seed = set.first; seed < set.first + 20; seed++) {
  const sim = createHeartRateSimulation({ scenario: 'both', motionTestSeed: seed }), recording = sim.recordings[1], block = recording.streams[0];
  const scan = await scanEventModel(model, recording, { threshold: .72, minMargin: 0, stepMs: 500, refractoryMs: 3000 });
  const candidates = bestHeartRateLabels(applyHeartRateRiseGate(scan.events, recording, 8));
  const concurrentScan = await scanEventModel(model, recording, { threshold: .72, minMargin: 0, stepMs: 500, refractoryMs: 3000, allowConcurrentLabels: true });
  const concurrent = bestHeartRateLabels(applyHeartRateRiseGate(concurrentScan.events, recording, 8), { allowConcurrentLabels: true });
  const signal = { recordingId: recording.id, clockId: recording.clockId, channelKey: 'heartRate', startTimeMs: block.startTimeMs, sampleRateHz: block.sampleRateHz, values: block.channels[0].values };
  const truth = sim.truth.filter(e => e.recordingId === recording.id && e.label === 'Motion artifact');
  const score = stage => {
    const refineBoundaries = stage !== 'before';
    const events = corroborateHeartRateArtifacts(['after', 'subtraction'].includes(stage) ? concurrent : candidates, recording, { artifactLabels: sim.artifactLabels, refineBoundaries }).filter(e => e.label === 'Motion artifact' && e.motionEvidence?.confirmed && (!refineBoundaries || e.motionBoundaryStatus === 'bounded'));
    const options = { labels: sim.artifactLabels, maxInterpolationMs: 120000, contextSamples: 5, receivedThroughTimeMs: 720000 };
    const result = stage === 'subtraction' ? filterReferenceArtifacts(signal, heartRateArtifactSignals(recording).reference, events, referenceModel, options) : filterLabeledArtifacts(signal, events, { ...options, method: 'interpolate' });
    const clean = sim.cleanRecordings[1].streams[0].channels[0].values;
    let rawError = 0, cleanedError = 0, count = 0, excluded = 0, artifactSamples = 0, covered = 0, quietSamples = 0, quietChanged = 0;
    for (let i = 60 * block.sampleRateHz; i < 780 * block.sampleRateHz; i++) {
      const injected = Math.abs(signal.values[i] - clean[i]) > 1e-7;
      if (injected) { artifactSamples++;if (result.mask[i]) covered++; }else { quietSamples++;if (result.mask[i]) quietChanged++; }
      if (!Number.isFinite(result.values[i])) { excluded++;continue; }
      rawError += (signal.values[i] - clean[i]) ** 2;cleanedError += (result.values[i] - clean[i]) ** 2;count++;
    }
    let overlapPeakError = 0, overlapPeaks = 0;
    for (const pulse of sim.truth.filter(e => e.recordingId === recording.id && e.label === 'spike')) {
      let peak = Math.ceil((pulse.startTimeMs - block.startTimeMs) * block.sampleRateHz / 1000);
      const end = Math.floor((pulse.endTimeMs - block.startTimeMs) * block.sampleRateHz / 1000);
      for (let i = peak; i < end; i++) if (clean[i] > clean[peak]) peak = i;
      if (Math.abs(signal.values[peak] - clean[peak]) > 1e-7 && Number.isFinite(result.values[peak])) { overlapPeaks++;overlapPeakError += Math.abs(result.values[peak] - clean[peak]); }
    }
    return { overlapPeakError, overlapPeaks, ...evaluateEvents(events, truth), rawError, cleanedError, count, excluded, artifactSamples, covered, quietSamples, quietChanged };
  };
  rows.push({ group: set.name, seed, before: score('before'), boundaries: score('boundaries'), after: score('after'), subtraction: score('subtraction') });
}
const summarize = group => Object.fromEntries(['before', 'boundaries', 'after', 'subtraction'].map(stage => {
  const totals = rows.filter(r => r.group === group).reduce((sum, row) => { for (const key of ['overlapPeakError', 'overlapPeaks', 'truePositives', 'falsePositives', 'falseNegatives', 'rawError', 'cleanedError', 'count', 'excluded', 'artifactSamples', 'covered', 'quietSamples', 'quietChanged']) sum[key] = (sum[key] || 0) + row[stage][key];return sum; }, {});
  return [stage, { overlapPeaks: totals.overlapPeaks, overlapPeakMaeBpm: totals.overlapPeakError / totals.overlapPeaks, found: totals.truePositives, total: totals.truePositives + totals.falseNegatives, extra: totals.falsePositives, rawRmse: Math.sqrt(totals.rawError / totals.count), cleanedRmse: Math.sqrt(totals.cleanedError / totals.count), artifactCoverage: totals.covered / totals.artifactSamples, cleanSamplesChanged: totals.quietChanged / totals.quietSamples, excludedSamples: totals.excluded }];
}));
const report = { scope: 'Synthetic BPM plus dynamic acceleration; no real PPG validation. Clean truth used only for scoring.', referenceModel, stages: { subtraction: 'Same concurrent detections and boundaries; subtract independent A-calibrated reference with frozen gain and bounded lag alignment', before: 'Exclusive positive-label competition and unrefined matching windows', boundaries: 'Exclusive competition plus reference-derived motion boundaries', after: 'Concurrent motion/physiology candidates plus reference-derived boundaries' }, training: { recording: 'pulse:A', motionExamples: 10, genuinePulseExamples: 2, backgroundExamples: 1, signalRateHz: 1, accelerationRateHz: 12.5 }, test: { signalRateHz: 2, accelerationRateHz: 12.5, seedsPerGroup: 20, artifactsPerSeed: 12 }, summary: Object.fromEntries(sets.map(s => [s.name, summarize(s.name)])), rows };
const output = new URL('../docs/artifact-benchmark.json', import.meta.url);await mkdir(new URL('./', output), { recursive: true });await writeFile(output, JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({ training: report.training, summary: report.summary }));
