import { readFile, writeFile } from 'node:fs/promises';
import { empiricalRecording, empiricalSignals, empiricalMotionSuggestions, empiricalWindow } from '../examples/empirical-ppg-data.js';
import { trainEventModel, scanEventModel, fitArtifactReferenceModel, filterReferenceArtifacts, filterLabeledArtifacts, fitArtifactFirModel, filterFirArtifacts } from '../dist/analysis/index.js';
const folder = new URL('../dist/examples/empirical-ppg-data/', import.meta.url);
const get = async id => JSON.parse(await readFile(new URL(id + '.json', folder), 'utf8'));
const calibrationData = await get('s1_walk'), calibration = empiricalRecording(calibrationData), labels = empiricalMotionSuggestions(calibration, 125000);
const model = trainEventModel([calibration], labels, { channelKeys: ['ppg', 'motion'], analysisRateHz: 25, lowpassHz: 8, detrend: 'constant', durationCandidatesPerLabel: 7, prototypesPerLabel: 3 });
const { signal, reference, references } = empiricalSignals(calibration);
const coupling = fitArtifactReferenceModel(signal, reference, labels, { labels: ['Motion'], contextSamples: 25, maxLagMs: 500, receivedThroughTimeMs: 125000 });
const firCalibration = fitArtifactFirModel(signal, references, labels, { labels: ['Motion'], backgroundLabels: ['Background'], receivedThroughTimeMs: 125000 });
const rows = [];
for (const id of ['s1_walk', 's1_run', 's1_sit', 's2_walk', 's2_run']) {
  const data = await get(id), recording = empiricalRecording(data), snapshot = recording.streams[0].channels[0].values.slice(), checks = [];
  for (let through = id === 's1_walk' ? 155000 : 65000; through < data.durationMs; through += 30000) {
    const window = empiricalWindow(recording, through), inputs = empiricalSignals(window), start = performance.now();
    const scan = await scanEventModel(model, window, { method: 'features', threshold: .5, minMargin: 0, stepMs: 500, refractoryMs: 2000 });
    const options = { labels: ['Motion'], contextSamples: 25, maxInterpolationMs: 10000, receivedThroughTimeMs: through };
    const result = firCalibration.model ? filterFirArtifacts(inputs.signal, inputs.references, scan.events, firCalibration.model, options) : filterLabeledArtifacts(inputs.signal, scan.events, { ...options, method: 'mask' });
    if (scan.events.some(e => e.endTimeMs > through)) throw Error('Future event leaked');
    for (let i = 0; i < result.values.length; i++) if (!result.mask[i] && !Object.is(result.values[i], inputs.signal.values[i])) throw Error('Unmarked samples changed');
    checks.push({ throughMs: through, proposals: scan.events.length, estimatedIntervals: result.replacements.filter(r => r.status === 'estimated').length, maskedIntervals: result.replacements.filter(r => r.status !== 'estimated').length, elapsedMs: performance.now() - start, receivedSamples: inputs.signal.values.length });
  }
  if (snapshot.some((x, i) => !Object.is(x, recording.streams[0].channels[0].values[i]))) throw Error('Raw input mutated');
  rows.push({ id, subject: data.subject, activity: data.activity, sourceSha256: data.source.sha256, scope: id === 's1_walk' ? 'Later nonoverlapping time; same participant/session' : id.startsWith('s1_') ? 'Unlabeled activity, same participant' : 'Unlabeled different participant; model frozen', checks });
}
const times = rows.flatMap(r => r.checks.map(c => c.elapsedMs)).sort((a, b) => a - b);
const report = { dataset: calibrationData.source, training: { recordingId: 's1_walk', fromMs: 10000, throughMs: 125000, motionLabels: 8, backgroundLabels: 4, labelProvenance: 'Accelerometer RMS heuristic proposals, not expert artifact labels', classifier: 'Existing generic feature classifier; PPG + motion,25 Hz analysis', threshold: .5 }, referenceCalibration: coupling, firCalibration, summary: { windows: times.length, medianComputeMs: times[Math.floor(times.length / 2)], p95ComputeMs: times[Math.floor(times.length * .95)], maximumReceivedPpgSamples: Math.max(...rows.flatMap(r => r.checks.map(c => c.receivedSamples))), inference: 'Node CPU reference, excludes loading and chart rendering', outcome: firCalibration.model ? 'Signed FIR calibration accepted; recovery accuracy not established.' : 'Signed FIR failed validation/background checks on current heuristic examples. No reference-subtracted waveform claimed; fallback is explicitly masked.', unchangedRawAndUnmarkedSamples: true }, limitations: ['Two participants, three activities only; not a generalization benchmark across the full dataset.', 'No clean PPG waveform or expert artifact intervals: no recovery RMSE, precision/recall or clinical accuracy reported.', 'ECG and R-peak annotations never used by training, scanning or cleanup.', 'Causal passband phase delay retained; first 5 seconds excluded.'], rows };
await writeFile(new URL('../docs/empirical-ppg-benchmark.json', import.meta.url), JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({ training: report.training, referenceCalibration: coupling, firCalibration, summary: report.summary }));
