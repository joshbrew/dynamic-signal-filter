import { createSignalPipeline, evaluateEvents } from '../dist/analysis/index.js';
import { createHeartRateSimulation, applyHeartRateRiseGate } from './heart-rate-simulation.js';
import { bestHeartRateLabels } from './heart-rate-live.js';
import { corroborateHeartRateArtifacts, heartRateArtifactSignals } from './heart-rate-artifacts.js';
import { empiricalRecording, empiricalMotionSuggestions, empiricalSignals } from './empirical-ppg-data.js';

import { signalLabels, withMotionAxes, withMotionReference } from './signal-workflow.js';

const rename = (recording, id, from = -Infinity, to = Infinity) => ({ ...recording, id, clockId: id + ':clock', streams: recording.streams.map(b => {
  const begin = Math.max(0, Math.ceil((from - b.startTimeMs) * b.sampleRateHz / 1000)), end = Math.min(b.channels[0].values.length, Math.floor((to - b.startTimeMs) * b.sampleRateHz / 1000) + 1);
  return { ...b, clockId: id + ':clock', startTimeMs: b.startTimeMs + begin * 1000 / b.sampleRateHz, channels: b.channels.map(c => ({ ...c, values: c.values.slice(begin, end) })) };
}) });
const rowKey = a => [a.recordingId, a.label, a.startTimeMs, a.endTimeMs].join('|');

/** Guided UI session using the existing public classifier and cleanup APIs. Labels
 * are explicit; final C is never available to labeling or refinement commands.
 * Synthetic truth is used only for teaching hints and post-inference evaluation.
 */
export function createAnomalyWalkthroughSession() {
  let data, initialAnnotations = [], annotations = [], initial, refined, artifactLabel = 'Motion artifact', eventLabel = 'Heart-rate rise', labelTypes, sequence = 0, testUses = 0;
  function setup(mode, sources) {
    if (!['simulation', 'recorded'].includes(mode)) throw Error('Choose simulation or recorded data.');
    if (mode === 'simulation') {
      const sim = createHeartRateSimulation({ scenario: 'both', motionTestSeed: 1710 }), unseen = createHeartRateSimulation({ scenario: 'both', seed: 314159, motionTestSeed: 1800 });
      const recordings = { A: rename(sim.recordings[0], 'lesson:A'), B: rename(sim.recordings[1], 'lesson:B'), C: rename(unseen.recordings[1], 'lesson:C') };
      const map = (a, role = a.recordingId === 'pulse:A' ? 'A' : 'B') => ({ ...a, recordingId: recordings[role].id, clockId: recordings[role].clockId });
      data = { mode, recordings, recipe: { channelKeys: ['heartRate'], analysisRateHz: 2, lowpassHz: .4, detrend: 'none', prototypesPerLabel: 4, durationCandidatesPerLabel: 33 },
        more: sim.starters.map(a => map({ ...a, label: a.background ? 'background' : a.label === 'spike' ? 'Heart-rate rise' : a.label })),
        truth: { B: sim.truth.filter(t => t.recordingId === 'pulse:B').map(a => map(a, 'B')), C: unseen.truth.filter(t => t.recordingId === 'pulse:B').map(a => map(a, 'C')) },
        clean: { B: sim.cleanRecordings[1].streams[0], C: unseen.cleanRecordings[1].streams[0] }, ranges: { A: [0, 720000], B: [0, 720000], C: [0, 720000] },
        notes: 'Simulated heart-rate readings and movement. A is 1 Hz; B and C are 2 Hz, with movement at 12.5 Hz. C uses separate noise and motion seeds but shares the synthetic event schedule and additive sensor relationship. This tests the workflow within a toy model, not new physiology. Provided A labels are teaching examples; clean waveforms and C timing score results only.' };
    } else {
      if (!sources?.A || !sources?.C) throw Error('Load the prepared public recordings first.');
      if (sources.A.durationMs < 275000 || sources.C.durationMs < 245000) throw Error('Recordings are too short for the separate training, review and final-test ranges.');
      const original = empiricalRecording(sources.A), test = empiricalRecording(sources.C), recordings = { A: rename(original, 'lesson:A', 5000, 125000), B: rename(original, 'lesson:B', 155000, 275000), C: rename(test, 'lesson:C', 5000, 245000) };
      data = { mode, recordings, recipe: { channelKeys: ['ppg', 'motion'], analysisRateHz: 25, lowpassHz: 8, detrend: 'constant', prototypesPerLabel: 3, durationCandidatesPerLabel: 7 },
        more: empiricalMotionSuggestions(original).map(a => ({ ...a, recordingId: 'lesson:A', clockId: recordings.A.clockId, label: a.background ? 'background' : 'Motion artifact' })),
        truth: {}, clean: {}, ranges: { A: [5000, 125000], B: [155000, 275000], C: [5000, 245000] }, notes: 'PhysioNet PTT v1.1.0: A and B are separate portions of person 1 walking; C is person 2 walking. Suggested motion ranges are not expert artifact labels. No clean PPG waveform is available.' };
    }
    initialAnnotations = [];annotations = [];initial = refined = null;artifactLabel = 'Motion artifact';eventLabel = mode === 'simulation' ? 'Heart-rate rise' : 'Event';labelTypes = { 'Motion artifact': 'artifact', [eventLabel]: 'event' };sequence = 0;testUses = 0;
    const motion = data.more.find(a => !a.background && a.label === 'Motion artifact' && a.endTimeMs - a.startTimeMs >= (data.mode === 'simulation' ? 8000 : 500));
    const normal = data.more.find(a => a.background);
    return { mode, focus: { ...motion }, eventExample: data.more.find(a => !a.background && a.label === eventLabel), normal: { ...normal }, more: data.more, labelTypes: { ...labelTypes }, ranges: data.ranges, notes: data.notes, unit: mode === 'simulation' ? 'bpm' : 'optical amplitude', minimumSelectionMs: mode === 'simulation' ? 8000 : 500 };
  }
  function label(input) {
    const kind = input.labelKind;
    if (!['event', 'artifact', 'normal'].includes(kind)) throw Error('Choose an event or artifact label, or optional background.');
    const [start, end] = [input.startTimeMs, input.endTimeMs], bounds = data.ranges.A;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < bounds[0] || end > bounds[1] || end - start < (data.mode === 'simulation' ? 8000 : 500) || end - start > 120000) throw Error('Choose a complete valid example range.');
    const name = kind === 'normal' ? 'background' : (input.name || (kind === 'event' ? eventLabel : artifactLabel)).trim();
    if (!name || name.length > 80 || kind !== 'normal' && (name.toLowerCase() === 'background' || labelTypes[name] && labelTypes[name] !== kind)) throw Error('Use a distinct name for an event and an artifact.');
    if (kind !== 'normal') { labelTypes[name] = kind;if (!initialAnnotations.some(a => labelTypes[a.label] === kind)) { if (kind === 'event') eventLabel = name;else artifactLabel = name; } }
    const annotation = { id: 'guided-label-' + ++sequence, recordingId: 'lesson:A', clockId: data.recordings.A.clockId, startTimeMs: start, endTimeMs: end, label: name, background: kind === 'normal', channelKeys: [...data.recipe.channelKeys], origin: 'human' };
    if (!initialAnnotations.some(a => rowKey(a) === rowKey(annotation))) initialAnnotations.push(annotation);annotations = structuredClone(initialAnnotations);initial = refined = null;
    return { annotations: structuredClone(annotations), labelTypes: { ...labelTypes } };
  }
  async function scan(pipeline, rows, role, calibration) {
    const recording = data.recordings[role], options = { method: data.mode === 'simulation' ? 'template' : 'features', threshold: data.mode === 'simulation' ? .72 : .5, minMargin: 0, stepMs: 500, refractoryMs: data.mode === 'simulation' ? 3000 : 2000, allowConcurrentLabels: true };
    const artifactLabels = Object.keys(labelTypes).filter(key => labelTypes[key] === 'artifact');
    const source = data.mode === 'simulation' ? withMotionReference(recording) : withMotionAxes(recording);
    const result = await pipeline.process(source, { scan: options });let events = result.matches;
    if (data.mode === 'simulation') {
      const candidates = bestHeartRateLabels(applyHeartRateRiseGate(events, recording, 8), { allowConcurrentLabels: true });
      events = corroborateHeartRateArtifacts(candidates, recording, { artifactLabels, minimumRise: 8 }).filter(e => !artifactLabels.includes(e.label) || e.motionEvidence?.confirmed && e.motionBoundaryStatus === 'bounded');
    }
    events = events.map(e => ({ ...e, labelType: labelTypes[e.label] || 'event' }));
    const artifacts = events.filter(e => e.labelType === 'artifact');
    const inputs = data.mode === 'simulation' ? heartRateArtifactSignals(recording) : empiricalSignals(recording);
    const filtered = await pipeline.process(source, { mode: 'filter', matches: events.map(e => ({ ...e, type: e.labelType })), receivedThroughTimeMs: data.ranges[role][1] });
    const cleaned = filtered.output;
    const stats = { matches: artifacts.length, eventMatches: events.length - artifacts.length, cleanupReady: !!(calibration.scalar || calibration.fir?.model), calibrationReason: calibration.fir?.reason ?? (calibration.scalar ? 'accepted' : 'need-more-isolated-examples'), calibrationExcludedEventOverlaps: calibration.excludedEventOverlaps, estimated: cleaned.replacements.filter(r => r.status === 'estimated').length, excluded: 0, labels: rows.length, trainingRecordingIds: [...new Set(rows.map(a => a.recordingId))] };
    const truth = data.truth[role]?.filter(e => e.label === 'Motion artifact').map(e => ({ ...e, label: artifactLabel }));
    if (truth) Object.assign(stats, evaluateEvents(artifacts, truth), { targets: truth.length });
    const eventTruth = data.truth[role]?.filter(e => e.label === 'spike').map(e => ({ ...e, label: eventLabel }));
    if (eventTruth) { const score = evaluateEvents(events.filter(e => e.labelType === 'event'), eventTruth);Object.assign(stats, { eventTargets: eventTruth.length, eventTruePositives: score.truePositives, eventFalseNegatives: score.falseNegatives, eventFalsePositives: score.falsePositives }); }
    const clean = data.clean[role];
    if (clean) {
      let rawError = 0, error = 0, count = 0;
      for (let i = 0; i < inputs.signal.values.length; i++) {
        const t = inputs.signal.startTimeMs + i * 1000 / inputs.signal.sampleRateHz;if (t < data.ranges[role][0] || t > data.ranges[role][1]) continue;
        const j = Math.round((t - clean.startTimeMs) * clean.sampleRateHz / 1000), target = clean.channels[0].values[j], y = cleaned.values[i];
        if (!Number.isFinite(y)) { stats.excluded++;continue; }if (!Number.isFinite(target)) continue;
        rawError += (inputs.signal.values[i] - target) ** 2;error += (y - target) ** 2;count++;
      }
      Object.assign(stats, { pairedSamples: count, rawRmse: count ? Math.sqrt(rawError / count) : null, cleanedRmse: count ? Math.sqrt(error / count) : null });
    }
    return { events, cleaned, stats };
  }
  async function train(stage, input) {
    if (!initialAnnotations.some(a => !a.background)) throw Error('Label at least one event or artifact before training.');
    let rows = structuredClone(initialAnnotations);
    if (stage === 'refined') {
      if (!initial) throw Error('Train and inspect the first result before refining.');
      const approved = new Set(input.approvedIds || []);
      for (const example of data.more) if (approved.has(example.id)) {
        const a = { ...example, label: example.label === 'Motion artifact' ? artifactLabel : example.label === 'Heart-rate rise' ? eventLabel : example.label };
        if (!rows.some(b => rowKey(b) === rowKey(a))) rows.push(a);
      }
      if (input.review && ['event', 'artifact', 'normal'].includes(input.review.decision)) {
        const event = initial.B.events[input.review.index];if (!event) throw Error('Choose an existing match to review.');
        const a = { id: 'guided-review-' + ++sequence, recordingId: 'lesson:B', clockId: data.recordings.B.clockId, startTimeMs: event.startTimeMs, endTimeMs: event.endTimeMs,
          label: input.review.decision === 'normal' ? 'background' : input.review.decision === 'event' ? (event.labelType === 'event' ? event.label : eventLabel) : (event.labelType === 'artifact' ? event.label : artifactLabel), background: input.review.decision === 'normal', channelKeys: [...data.recipe.channelKeys], origin: 'human' };
        if (!rows.some(b => rowKey(b) === rowKey(a))) rows.push(a);
      }
    }
    // C never enters the fitting sources, even when feedback from B is included.
    const simulated = data.mode === 'simulation';
    const pipeline = createSignalPipeline({ recipe: { ...data.recipe, id: `guided-${stage}-${++sequence}` }, cleanup: {
      signalChannel: simulated ? 'heartRate' : 'ppg', method: simulated ? 'reference' : 'fir',
      referenceChannels: simulated ? ['motion'] : ['a_x', 'a_y', 'a_z'], calibrationRecordingId: data.recordings.A.id,
      reference: { contextSamples: 3, maxLagMs: 1000 }, application: { contextSamples: simulated ? 5 : 25, maxInterpolationMs: simulated ? 120000 : 10000 },
    } });
    try {
      await pipeline.fit([data.recordings.A, data.recordings.B].map(simulated ? withMotionReference : withMotionAxes), signalLabels(rows, Object.keys(labelTypes).filter(k => labelTypes[k] === 'artifact')));
      const prepared = await pipeline.export(), c = prepared.cleanup;
      const calibration = { scalar: c.referenceModel, fir: c.calibration.fir ? { ...c.calibration.fir, model: c.firModel } : undefined, excludedEventOverlaps: c.calibration.excludedEventOverlaps };
      const B = await scan(pipeline, rows, 'B', calibration), C = await scan(pipeline, rows, 'C', calibration), output = { prepared, B, C, annotations: rows };
    if (stage === 'initial') { initial = output;refined = null; } else refined = output;
    annotations = rows;
    if (stage === 'refined') testUses++;
    return { annotations: structuredClone(rows), labelTypes: { ...labelTypes }, testUses, B: { events: B.events, stats: B.stats }, C: stage === 'refined' ? { events: C.events, stats: C.stats } : undefined,
      comparison: stage === 'refined' ? { initial: initial.C.stats, refined: C.stats } : undefined };
    } finally { pipeline.close(); }
  }
  function view(input) {
    const role = input.role || 'A';if (!['A', 'B', 'C'].includes(role)) throw Error('Unknown lesson recording.');
    if (role === 'C' && !refined) throw Error('The final test remains hidden until refinement.');
    const recording = data.recordings[role], signal = recording.streams[0], motion = recording.streams[1], bounds = data.ranges[role];
    const start = Math.max(bounds[0], input.startTimeMs ?? bounds[0]), end = Math.min(bounds[1], input.endTimeMs ?? bounds[1]);if (!(end > start)) throw Error('Choose a positive view range.');
    const output = (input.stage === 'initial' ? initial : refined || initial)?.[role];
    function series(block, extra = []) {
      const begin = Math.max(0, Math.ceil((start - block.startTimeMs) * block.sampleRateHz / 1000)), last = Math.min(block.channels[0].values.length, Math.floor((end - block.startTimeMs) * block.sampleRateHz / 1000) + 1), step = Math.max(1, Math.ceil((last - begin) / 1800));
      const indices = [];
      // Peak-preserving display envelope only. All classification/filtering uses native data.
      for (let i = begin; i < last; i += step) { let low = i, high = i;for (let j = i + 1; j < Math.min(last, i + step); j++) { if (block.channels[0].values[j] < block.channels[0].values[low]) low = j;if (block.channels[0].values[j] > block.channels[0].values[high]) high = j; }indices.push(...new Set([Math.min(low, high), Math.max(low, high)])); }
      return [Float64Array.from(indices, i => (block.startTimeMs + i * 1000 / block.sampleRateHz) / 1000), Float64Array.from(indices, i => block.channels[0].values[i]), ...extra.map(values => Float64Array.from(indices, i => values[i]))];
    }
    const extras = [];
    if (output) extras.push(Float64Array.from(output.cleaned.values, (x, i) => output.cleaned.mask[i] === 2 ? x : NaN));
    const clean = data.clean[role];if (clean) extras.push(clean.channels[0].values);
    return { role, mode: data.mode, range: [start, end], signal: series(signal, extras), motion: series(motion), hasEstimate: !!output, hasTruth: !!clean,
      events: output?.events || [], annotations: annotations.filter(a => a.recordingId === recording.id), unit: data.mode === 'simulation' ? 'bpm' : 'optical amplitude' };
  }
  return { async run(command) {
    if (command.kind === 'start') return setup(command.mode, command.sources);
    if (!data) throw Error('Start the walkthrough first.');
    if (command.kind === 'label') return label(command);
    if (command.kind === 'train') return train('initial', command);
    if (command.kind === 'refine') return train('refined', command);
    if (command.kind === 'view') return view(command);
    if (command.kind === 'export') return { version: 1, mode: data.mode, annotations: structuredClone(annotations), labelTypes: { ...labelTypes }, testUses, recipe: data.recipe, prepared: (refined || initial)?.prepared, notes: data.notes };
    throw Error('Unknown walkthrough action.');
  } };
}
