import { correlateValid } from '../processing/spectrum.js';
import { findPeaks } from '../processing/time-domain.js';
import { resampleUniform } from '../processing/resampling.js';
import { finite, integer } from '../processing/validation.js';
import { alignRecording } from './recording.js';
import { normalizedShape, featureScoresFromVector } from './model.js';
import { eventFeatures } from './features.js';
import type { AnalysisRecording, DetectedEvent, EventModel, EventScan, ScanEventOptions } from './types.js';

/** Backends share this kernel contract. Missing windows return NaN, never a fabricated background score. */
export interface TemplateMatcher { readonly backend: string; match(channels: readonly Float64Array[], template: readonly Float64Array[]): Promise<Float64Array>; close?(): void; }
export interface EventFeatureClassifier {
  readonly labels: readonly string[];
  /** Row-major [rows, features] -> [rows, labels], finite scores in [0,1]. */
  predictBatch(features: Float64Array, rows: number, featureCount: number): Promise<Float64Array>;
  close?(): void | Promise<void>;
}
export interface EventScanBackends { templateMatcher?: TemplateMatcher; featureClassifier?: EventFeatureClassifier; }
/** Double-precision CPU reference; prefix statistics normalize each complete window and FFT accelerates long correlations. */
export function normalizedCorrelation(channels: readonly Float64Array[], template: readonly Float64Array[]): Float64Array {
  if (!channels.length || channels.length !== template.length) throw new Error('Template channel mismatch');
  const n = channels[0].length, m = template[0].length;if (m > n) return new Float64Array(0);
  const score = new Float64Array(n - m + 1), valid = new Uint8Array(score.length).fill(1);let used = 0;
  for (let ch = 0; ch < channels.length; ch++) {
    if (channels[ch].length !== n || template[ch].length !== m) throw new Error('Template sample mismatch');
    const shape = normalizedShape(template[ch]), active = shape.some(x => x !== 0);
    let mean = 0, count = 0;for (const x of channels[ch]) if (Number.isFinite(x)) { count++;mean += (x - mean) / count; }
    const input = Float64Array.from(channels[ch], x => Number.isFinite(x) ? x - mean : 0), sums = new Float64Array(n + 1), squares = new Float64Array(n + 1), missing = new Uint32Array(n + 1);
    for (let i = 0; i < n; i++) { sums[i + 1] = sums[i] + input[i];squares[i + 1] = squares[i] + input[i] ** 2;missing[i + 1] = missing[i] + Number(!Number.isFinite(channels[ch][i])); }
    const dot = active ? correlateValid(input, shape) : undefined;if (active) used++;
    for (let i = 0; i < score.length; i++) {
      if (missing[i + m] !== missing[i]) { valid[i] = 0;continue; }
      if (!dot) continue;const sum = sums[i + m] - sums[i], energy = Math.max(0, squares[i + m] - squares[i] - sum * sum / m);
      score[i] += energy > 1e-20 ? Math.max(-1, Math.min(1, dot[i] / Math.sqrt(energy))) : 0;
    }
  }
  for (let i = 0; i < score.length; i++) score[i] = used && valid[i] ? score[i] / used : NaN;return score;
}
/** Offline event scan. Clock/unit checks and preprocessing are identical to training. Adjacent same-label hits are suppressed; different labels may overlap. */
export async function scanEventModel(model: EventModel, recording: AnalysisRecording, options: ScanEventOptions = {}, backends: EventScanBackends = {}): Promise<EventScan> {
  const started = performance.now();
  if (model.version !== 1 || !model.classes.length || model.units.length !== model.recipe.channelKeys.length) throw new Error('Invalid event model');
  const aligned = alignRecording(recording, model.recipe, options.maxAlignedSamples);
  if (aligned.channels.some((c, i) => c.unit !== model.units[i])) throw new Error('Prediction channel units differ from training');
  const method = options.method ?? 'template';if (!['template', 'features'].includes(method)) throw new TypeError('Unknown event method');
  const { templateMatcher: matcher, featureClassifier } = backends;
  if (featureClassifier && (featureClassifier.labels.length !== model.classes.length || featureClassifier.labels.some((label, i) => label !== model.classes[i].label))) throw new Error('Classifier labels/order differ from the event model');
  if (method === 'template' && model.classes.some(c => !c.background && !c.prototypes.length)) throw new Error('An event has no varying waveform; use features or label a complete shape');
  const threshold = finite(options.threshold ?? (method === 'template' ? .72 : .6), 'threshold'), margin = finite(options.minMargin ?? .02, 'minMargin');
  if (options.allowConcurrentLabels !== undefined && typeof options.allowConcurrentLabels !== 'boolean') throw new TypeError('allowConcurrentLabels must be boolean');
  if (threshold < 0 || threshold > 1 || margin < 0 || margin > 2) throw new RangeError('Invalid classification threshold');
  if (options.durationScales && (!options.durationScales.length || options.durationScales.length > 65 || options.durationScales.some(s => !Number.isFinite(s) || s < .1 || s > 10))) throw new RangeError('Duration scales must be in .1..10 (at most 65)');
  const rate = aligned.sampleRateHz, n = aligned.channels[0].values.length, all = aligned.channels.map(c => c.values), score = new Float64Array(n).fill(NaN);
  if (n * model.classes.length > 16_777_216) throw new RangeError('Score-map budget exceeded; scan smaller recording chunks');
  const step = Math.max(1, Math.round((options.stepMs ?? 1000 / rate) * rate / 1000));integer(step, 1, n, 'scan step');
  const classScores = model.classes.map(() => new Float64Array(n).fill(NaN)), lengths = model.classes.map(() => new Uint32Array(n));let scannedWindows = 0;
  for (let ci = 0; ci < model.classes.length; ci++) {
    const cls = model.classes[ci];
    const scales = options.durationScales ?? cls.durationCandidatesMs.map(d => d / cls.durationMs);
    for (const scale of scales) {
      const m = Math.round(cls.durationMs * rate / 1000 * scale);integer(m, 8, 65536, 'scan window');if (m > n) continue;
      if (method === 'template') {
        for (const prototype of cls.prototypes) {
          if (prototype.channels.length !== all.length) throw new Error('Invalid model prototype');
          const shaped = prototype.channels.map(values => normalizedShape(resampleUniform(values, { sourceRateHz: rate, targetRateHz: rate * scale, count: m, edge: 'extend' })));
          const similarities = matcher ? await matcher.match(all, shaped) : normalizedCorrelation(all, shaped);
          if (similarities.length !== n - m + 1) throw new Error('Matcher returned an invalid result length');
          for (let i = 0; i < similarities.length; i += step) {
            scannedWindows++;const s = similarities[i];if (!Number.isFinite(s)) continue;
            if (!Number.isFinite(classScores[ci][i]) || s > classScores[ci][i]) { classScores[ci][i] = s;lengths[ci][i] = m; }
          }
        }
      } else {
        // Feature inference intentionally has an explicit work budget; template/FFT is preferable for long dense scans.
        if (Math.ceil((n - m + 1) / step) * m * all.length > 30_000_000) throw new RangeError('Feature scan budget exceeded; increase stepMs or use template matching');
        const indices: number[] = [], rows: Float64Array[] = [];
        const flush = async () => {
          if (!indices.length) return;
          const featureCount = rows[0].length, matrix = new Float64Array(rows.length * featureCount);rows.forEach((row, i) => matrix.set(row, i * featureCount));
          const predictions = featureClassifier ? await featureClassifier.predictBatch(matrix, rows.length, featureCount) : undefined;
          if (predictions && (predictions.length !== rows.length * model.classes.length || predictions.some(x => !Number.isFinite(x) || x < 0 || x > 1))) throw new Error('Classifier returned invalid scores');
          for (let row = 0; row < indices.length; row++) {
            const i = indices[row], s = predictions ? predictions[row * model.classes.length + ci] : featureScoresFromVector(model, rows[row])[ci];
            if (!Number.isFinite(classScores[ci][i]) || s > classScores[ci][i]) { classScores[ci][i] = s;lengths[ci][i] = m; }
          }
          rows.length = 0;indices.length = 0;
        };
        for (let i = 0; i + m <= n; i += step) {
          scannedWindows++;const window = all.map(values => values.subarray(i, i + m));if (window.some(values => values.some(x => !Number.isFinite(x)))) continue;
          indices.push(i);rows.push(eventFeatures(window, rate));if (rows.length >= 256) await flush();
        }
        await flush();
      }
    }
  }
  const overlapLimit = options.maxOverlapFraction ?? .5;
  if (!Number.isFinite(overlapLimit) || overlapLimit < 0 || overlapLimit > 1) throw new RangeError('Invalid event overlap fraction');
  const events: DetectedEvent[] = [];let invalidWindows = 0;
  for (let i = 0; i < n; i += step) {
    let best = -Infinity;for (let ci = 0; ci < model.classes.length; ci++) if (!model.classes[ci].background && Number.isFinite(classScores[ci][i])) best = Math.max(best, classScores[ci][i]);
    if (best === -Infinity) invalidWindows++;else score[i] = best;
  }
  for (let ci = 0; ci < model.classes.length; ci++) {
    const cls = model.classes[ci];if (cls.background) continue;
    const dense = new Float64Array(Math.ceil(n / step)).fill(NaN);
    for (let i = 0; i < n; i += step) {
      const own = classScores[ci][i];let competitor = -Infinity;
      for (let other = 0; other < model.classes.length; other++) if (other !== ci && (!options.allowConcurrentLabels || model.classes[other].background) && Number.isFinite(classScores[other][i])) competitor = Math.max(competitor, classScores[other][i]);
      // A class losing a comparison is still valid data. Mark it below threshold,
      // rather than creating a fake gap that would erase an isolated winning peak.
      if (Number.isFinite(own)) dense[i / step] = competitor === -Infinity || own - competitor >= margin ? own : -1;
    }
    const refractory = options.refractoryMs ?? Math.min(...cls.durationCandidatesMs) * .5;if (!Number.isFinite(refractory) || refractory < 0) throw new RangeError('Invalid refractory time');
    const peaks = findPeaks(dense, { minHeight: threshold, minDistanceSamples: Math.max(1, Math.round(refractory * rate / (1000 * step))), prominenceRadius: 32 });
    const proposals = peaks.map(peak => { const index = peak.index * step;return { recordingId: recording.id, clockId: recording.clockId, modelId: model.id, label: cls.label,
      startTimeMs: aligned.startTimeMs + index * 1000 / rate, endTimeMs: aligned.startTimeMs + (index + lengths[ci][index]) * 1000 / rate, score: peak.value, channelKeys: [...model.recipe.channelKeys] }; }).sort((a, b) => b.score - a.score);
    const accepted: DetectedEvent[] = [];
    for (const proposal of proposals) {
      const duplicate = overlapLimit < 1 && accepted.some(other => Math.max(0, Math.min(proposal.endTimeMs, other.endTimeMs) - Math.max(proposal.startTimeMs, other.startTimeMs)) > overlapLimit * Math.min(proposal.endTimeMs - proposal.startTimeMs, other.endTimeMs - other.startTimeMs));
      if (!duplicate) accepted.push(proposal);
    }
    events.push(...accepted);
  }
  return { recordingId: recording.id, modelId: model.id, method, events: events.sort((a, b) => a.startTimeMs - b.startTimeMs || a.label.localeCompare(b.label)), startTimeMs: aligned.startTimeMs, sampleRateHz: rate / step,
    score: Float64Array.from({ length: Math.ceil(n / step) }, (_, i) => score[i * step]), invalidWindows, scannedWindows, elapsedMs: performance.now() - started };
}
