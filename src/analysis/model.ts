import { integer, signalText } from '../processing/validation.js';
import { signalStats } from '../processing/tools.js';
import { resampleUniform } from '../processing/resampling.js';
import { alignRecording, annotationWindow } from './recording.js';
import { eventFeatures } from './features.js';
import type { AlignedRecording, AnalysisRecording, EventAnnotation, EventClass, EventModel, TrainEventOptions } from './types.js';

export function normalizedShape(values: Float64Array): Float64Array {
  const stats = signalStats(values);if (stats.invalid) throw new Error('A labeled example crosses missing samples or a resampling edge');
  const norm = Math.sqrt(stats.variance * stats.count);
  return Float64Array.from(values, x => norm > 1e-12 ? (x - stats.mean) / norm : 0);
}
function shapeSimilarity(a: readonly Float64Array[], b: readonly Float64Array[]) {
  let score = 0, channels = 0;
  for (let ch = 0; ch < a.length; ch++) { let dot = 0, aa = 0, bb = 0;
    for (let i = 0; i < a[ch].length; i++) { dot += a[ch][i] * b[ch][i];aa += a[ch][i] ** 2;bb += b[ch][i] ** 2; }
    if (aa > 1e-20 && bb > 1e-20) { score += dot / Math.sqrt(aa * bb);channels++; }
  }
  return channels ? score / channels : -1;
}
/** Uses EVERY supplied example: compact multi-prototype waveform aggregation plus a fitted standardized feature centroid.
 * All fitted feature scaling is learned from the annotation windows alone. No unlabeled/held-out examples are used.
 */
export function trainEventModel(recordings: readonly AnalysisRecording[], annotations: readonly EventAnnotation[], options: TrainEventOptions): EventModel {
  if (!annotations.length) throw new Error('Label at least one event first');
  const recipe = structuredClone({ channelKeys: [...options.channelKeys], analysisRateHz: options.analysisRateHz, lowpassHz: options.lowpassHz, detrend: options.detrend, filters: options.filters, resamplingEdge: options.resamplingEdge });
  const capacity = integer(options.prototypesPerLabel ?? 4, 1, 16, 'prototypesPerLabel'), budget = integer(options.maxModelSamples ?? 1_048_576, 1, 16_777_216, 'maxModelSamples');
  const durationCapacity = integer(options.durationCandidatesPerLabel ?? 25, 3, 65, 'durationCandidatesPerLabel');
  const sources = new Map(recordings.map(r => [r.id, r]));if (sources.size !== recordings.length) throw new Error('Recording IDs must be unique');
  const prepared = new Map<string, AlignedRecording>(), groups = new Map<string, EventAnnotation[]>(), ids = new Set<string>(), intervals = new Set<string>();
  let units: string[] | undefined;
  for (const a of annotations) {
    signalText(a.id, 'annotation id');signalText(a.label, 'label');if (!['human', 'starter'].includes(a.origin)) throw new Error('Predictions must be explicitly reviewed before training');
    if (ids.has(a.id)) throw new Error('Duplicate annotation ID');ids.add(a.id);
    const key = JSON.stringify([a.recordingId, a.startTimeMs, a.endTimeMs, a.label, [...a.channelKeys].sort()]);
    if (intervals.has(key)) throw new Error('Duplicate labeled interval');intervals.add(key);
    const source = sources.get(a.recordingId);if (!source || a.clockId !== source.clockId) throw new Error('Annotation recording or clock does not match');
    if (!recipe.channelKeys.every(k => a.channelKeys.includes(k))) throw new Error('An annotation lacks a required channel; choose common roles or complete its labels');
    if (!Number.isFinite(a.startTimeMs) || !Number.isFinite(a.endTimeMs) || a.endTimeMs <= a.startTimeMs) throw new Error('Annotation requires a positive finite duration');
    integer(Math.round((a.endTimeMs - a.startTimeMs) * recipe.analysisRateHz / 1000), 8, 65536, 'annotation samples');
    if (!prepared.has(source.id)) prepared.set(source.id, alignRecording(source, recipe, options.maxAlignedSamples));
    const aligned = prepared.get(source.id)!, foundUnits = aligned.channels.map(c => c.unit);
    if (units && foundUnits.some((unit, i) => unit !== units![i])) throw new Error('Training channel units differ; convert them explicitly before training');units = foundUnits;
    const rows = groups.get(a.label) || [];if (rows.length && !!rows[0].background !== !!a.background) throw new Error('One label cannot be both event and background');rows.push(a);groups.set(a.label, rows);
  }
  if (![...groups.values()].some(rows => !rows[0].background)) throw new Error('Label at least one non-background event');
  const classes: EventClass[] = [];let allocated = 0, featureCount = 0, featureMean: Float64Array | undefined, featureM2: Float64Array | undefined;
  for (const [label, examples] of groups) {
    const durations = examples.map(a => a.endTimeMs - a.startTimeMs).sort((a, b) => a - b), mid = Math.floor(durations.length / 2);
    const durationMs = durations.length % 2 ? durations[mid] : (durations[mid - 1] + durations[mid]) / 2;
    const n = integer(Math.round(durationMs * recipe.analysisRateHz / 1000), 8, 65536, 'template samples');
    const distinct = [...new Set(durations)], candidates = distinct.flatMap(d => [d * .8, d, d * 1.2]);
    // Fill the range geometrically: a fixed millisecond step undersamples short events.
    // One observed duration keeps the compact three-scale search instead of spending the whole budget.
    if (distinct.length > 1) {
      const low = distinct[0] * .8, high = distinct.at(-1)! * 1.2;
      for (let i = 0; i < durationCapacity; i++) candidates.push(low * (high / low) ** (i / (durationCapacity - 1)));
    }
    const observed = [...new Set(candidates.map(d => Math.min(65536, Math.max(8, Math.round(d * recipe.analysisRateHz / 1000)))))].sort((a, b) => a - b);
    const selected = observed.length <= durationCapacity ? observed : Array.from({ length: durationCapacity }, (_, i) => observed[Math.round(i * (observed.length - 1) / (durationCapacity - 1))]);
    const entry: EventClass = { label, background: !!examples[0].background, exampleCount: 0, durationMs: n * 1000 / recipe.analysisRateHz, durationCandidatesMs: selected.map(n => n * 1000 / recipe.analysisRateHz), prototypes: [], featureMean: new Float64Array(0) };
    for (const a of examples) {
      const aligned = prepared.get(a.recordingId)!, duration = a.endTimeMs - a.startTimeMs;
      // Shape normalization may compress a long example heavily. Extract physical features
      // independently so that compression cannot erase its original frequency content.
      const physicalCount = Math.round(duration * recipe.analysisRateHz / 1000);
      const physicalRate = physicalCount * 1000 / duration;
      const physical = annotationWindow(aligned, a.startTimeMs, a.endTimeMs, physicalCount, recipe.resamplingEdge);
      const features = eventFeatures(physical, physicalRate);
      // Extend only the owned, valid interval during phase conversion. Otherwise a large
      // compression kernel can accidentally pull unrelated/missing samples from outside the label.
      const shape = physical.map(values => normalizedShape(physicalCount === n ? values : resampleUniform(values, { sourceRateHz: physicalRate, targetRateHz: n * 1000 / duration, count: n, edge: 'extend' })));
      if (!featureMean) { featureMean = new Float64Array(features.length);featureM2 = new Float64Array(features.length); }
      if (!entry.featureMean.length) entry.featureMean = new Float64Array(features.length);
      featureCount++;entry.exampleCount++;
      for (let i = 0; i < features.length; i++) { const d = features[i] - featureMean[i];featureMean[i] += d / featureCount;featureM2![i] += d * (features[i] - featureMean[i]);entry.featureMean[i] += (features[i] - entry.featureMean[i]) / entry.exampleCount; }
      if (!shape.some(ch => ch.some(x => x !== 0))) continue;
      let best = -1, similarity = -Infinity;
      for (let i = 0; i < entry.prototypes.length; i++) { const s = shapeSimilarity(shape, entry.prototypes[i].channels);if (s > similarity) { similarity = s;best = i; } }
      if (best < 0 || entry.prototypes.length < capacity && similarity < .9) {
        allocated += n * shape.length;if (allocated > budget) throw new RangeError('Model waveform budget exceeded; lower analysis rate, label duration or prototypes per label');
        entry.prototypes.push({ count: 1, channels: shape });
      } else {
        const prototype = entry.prototypes[best];prototype.count++;
        for (let ch = 0; ch < shape.length; ch++) for (let i = 0; i < n; i++) prototype.channels[ch][i] += (shape[ch][i] - prototype.channels[ch][i]) / prototype.count;
      }
    }
    classes.push(entry);
  }
  const scale = Float64Array.from(featureM2!, (value, i) => Math.max(1e-6, Math.abs(featureMean![i]) * 1e-4, Math.sqrt(value / Math.max(1, featureCount - 1))));
  const id = options.id ?? 'events-' + Date.now().toString(36);signalText(id, 'model id');
  return { version: 1, id, recipe, units: units!, annotationCount: annotations.length, trainingRecordingIds: [...prepared.keys()], classes, featureMean: featureMean!, featureScale: scale };
}
export function featureClassScores(model: EventModel, values: readonly Float64Array[], sampleRateHz: number): Float64Array {
  return featureScoresFromVector(model, eventFeatures(values, sampleRateHz));
}
export function featureScoresFromVector(model: EventModel, features: Float64Array): Float64Array {
  if (features.length !== model.featureScale.length) throw new Error('Feature order/dimension mismatch');
  return Float64Array.from(model.classes, cls => {
    let distance = 0;for (let i = 0; i < features.length; i++) distance += ((features[i] - cls.featureMean[i]) / model.featureScale[i]) ** 2;
    return 1 / (1 + Math.sqrt(distance / features.length));
  });
}
