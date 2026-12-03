import { filterLabeledArtifacts, type ArtifactSignal, type ArtifactInterval, type ArtifactFilterOptions, type ArtifactFilterResult } from './artifacts.js';

/** Scalar coupling learned from explicitly labeled, artifact-only calibration episodes.
 * Keep this model specific to one sensor placement, signal units and reference units.
 * A changed device/placement requires recalibration. This is not a recovered measurement.
 */
export interface ArtifactReferenceModel {
  version: 1; signalChannel: string; referenceChannel: string; labels: string[];
  gain: number; calibrationEpisodes: number; maxLagMs: number;
}
export interface ArtifactReferenceCalibrationOptions {
  labels: readonly string[];
  /** Default 1000, maximum 10000. Positive lag means reference leads signal. */
  maxLagMs?: number;
  /** Default 3 independent labeled episodes; never fewer than 3. */
  minimumEpisodes?: number;
  /** Native-rate signal samples on each quiet side; default 3. */
  contextSamples?: number;
  receivedThroughTimeMs?: number;
}
function validatePair(signal: ArtifactSignal, reference: ArtifactSignal, through?: number) {
  if (signal.clockId !== reference.clockId || signal.recordingId !== reference.recordingId) throw Error('Reference subtraction requires a shared recording and clock');
  for (const s of [signal, reference]) if (!Number.isFinite(s.startTimeMs) || !Number.isFinite(s.sampleRateHz) || s.sampleRateHz <= 0 || !Number.isInteger(s.values.length) || s.values.length < 1 || s.values.length > 1048576) throw Error('Invalid reference signal or sample budget');
  const arrival = through ?? Math.min(...[signal, reference].map(s => s.startTimeMs + (s.values.length - 1) * 1000 / s.sampleRateHz));
  if (!Number.isFinite(arrival)) throw Error('Invalid reference arrival boundary');
  return arrival;
}
function sample(s: ArtifactSignal, time: number, through: number) {
  const p = (time - s.startTimeMs) * s.sampleRateHz / 1000, left = Math.floor(p + 1e-8), f = Math.max(0, p - left), right = f > 1e-7 ? left + 1 : left;
  if (left < 0 || right >= s.values.length || s.startTimeMs + right * 1000 / s.sampleRateHz > through + 1e-7) return NaN;
  return s.values[left] * (1 - f) + s.values[right] * f;
}
const median = (xs: number[]) => { const sorted = [...xs].sort((a, b) => a - b);return sorted[Math.floor(sorted.length / 2)]; };
function lagGrid(signal: ArtifactSignal, reference: ArtifactSignal, maximum: number) {
  if (!Number.isFinite(maximum) || maximum < 0 || maximum > 10000) throw Error('Invalid reference lag limit');
  const dt = 1000 / Math.min(signal.sampleRateHz, reference.sampleRateHz), steps = Math.floor(maximum / dt);
  if (steps > 128) throw Error('Reference lag search budget exceeded');
  return Array.from({ length: 2 * steps + 1 }, (_, i) => (i - steps) * dt);
}
function referenceEpisode(signal: ArtifactSignal, reference: ArtifactSignal, begin: number, end: number, lag: number, context: number, through: number) {
  const dt = 1000 / signal.sampleRateHz, time = (i: number) => signal.startTimeMs + i * dt - lag;
  const left = Array.from({ length: context }, (_, i) => sample(reference, time(begin - 1 - i), through));
  const right = Array.from({ length: context }, (_, i) => sample(reference, time(end + i), through));
  if ([...left, ...right].some(x => !Number.isFinite(x))) return null;
  const baseline = median([...left, ...right]);
  const xs = Array.from({ length: end - begin }, (_, i) => sample(reference, time(begin + i), through) - baseline);
  return xs.every(Number.isFinite) ? xs : null;
}

/** Calibrate on isolated motion examples, never on pulse+motion overlaps. A robust
 * median of independently fitted episode gains prevents one label dominating.
 * No clean/truth channel is accepted. A null result means insufficient consistent
 * evidence; keep a gap instead. Inputs stay untouched. Bounded CPU work, no runtime deps.
 */
export function fitArtifactReferenceModel(signal: ArtifactSignal, reference: ArtifactSignal, intervals: readonly ArtifactInterval[], options: ArtifactReferenceCalibrationOptions): ArtifactReferenceModel | null {
  const through = validatePair(signal, reference, options.receivedThroughTimeMs), context = options.contextSamples ?? 3, minimum = options.minimumEpisodes ?? 3, maximum = options.maxLagMs ?? 1000;
  if (!Number.isInteger(minimum) || minimum < 3 || minimum > 1024) throw Error('Invalid minimum calibration episodes');
  const lags = lagGrid(signal, reference, maximum);
  const masked = filterLabeledArtifacts(signal, intervals, { labels: options.labels, method: 'interpolate', contextSamples: context, maxInterpolationMs: 120000, receivedThroughTimeMs: through });
  const gains: number[] = [];
  let work = 0;
  for (const r of masked.replacements) {
    if (r.status !== 'estimated') continue;
    const begin = Math.round((r.startTimeMs - signal.startTimeMs) * signal.sampleRateHz / 1000), end = Math.round((r.endTimeMs - signal.startTimeMs) * signal.sampleRateHz / 1000);
    if (end - begin < 8) continue;
    work += (end - begin) * lags.length;if (work > 4194304) throw Error('Reference calibration work budget exceeded');
    const ys = Array.from({ length: end - begin }, (_, i) => signal.values[begin + i] - masked.values[begin + i]);
    if (!ys.every(Number.isFinite)) continue;
    const energy = ys.reduce((a, b) => a + b * b, 0);
    let best = Infinity, gain = 0;
    for (const lag of lags) {
      const xs = referenceEpisode(signal, reference, begin, end, lag, context, through);if (!xs) continue;
      const xx = xs.reduce((a, b) => a + b * b, 0), xy = xs.reduce((a, b, i) => a + b * ys[i], 0);
      if (xx < 1e-12 || xy <= 0) continue;
      const g = xy / xx, error = xs.reduce((a, b, i) => a + (ys[i] - g * b) ** 2, 0);
      if (error < best) { best = error;gain = g; }
    }
    if (gain > 0 && best < .4 * energy) gains.push(gain);
  }
  if (gains.length < minimum) return null;
  const center = median(gains), consistent = gains.filter(g => g >= .5 * center && g <= 1.5 * center);
  if (consistent.length < minimum) return null;
  return { version: 1, signalChannel: signal.channelKey, referenceChannel: reference.channelKey, labels: [...options.labels], gain: median(consistent), calibrationEpisodes: consistent.length, maxLagMs: maximum };
}

/** Subtract only the motion component predicted by an independent reference.
 * Gain stays frozen from calibration: it is NEVER fitted to an overlapping pulse.
 * A bounded lag search minimizes residual curvature, retaining slower physiological
 * shape rather than flattening it. Native clocks/rates remain intact. Complete
 * context is required; missing reference/uncalibrated labels stay gaps, ongoing
 * intervals stay pending. Unmarked samples and all raw inputs are bit-identical.
 * This scalar coupling assumes a stable approximately linear sensor relationship;
 * nonlinear/saturated artifacts or shared physiology in the reference need a different model.
 */
export function filterReferenceArtifacts(signal: ArtifactSignal, reference: ArtifactSignal, intervals: readonly ArtifactInterval[], model: ArtifactReferenceModel, options: Omit<ArtifactFilterOptions, 'method'>): ArtifactFilterResult {
  const through = validatePair(signal, reference, options.receivedThroughTimeMs);
  if (model.version !== 1 || model.signalChannel !== signal.channelKey || model.referenceChannel !== reference.channelKey || !Number.isFinite(model.gain) || model.gain <= 0 || !Number.isInteger(model.calibrationEpisodes) || model.calibrationEpisodes < 3 || !Array.isArray(model.labels)) throw Error('Invalid or incompatible reference calibration');
  const lags = lagGrid(signal, reference, model.maxLagMs), context = options.contextSamples ?? 3;
  const result = filterLabeledArtifacts(signal, intervals, { ...options, method: 'interpolate', receivedThroughTimeMs: through });
  let work = 0;
  for (const r of result.replacements) {
    if (r.status !== 'estimated') continue;
    const begin = Math.round((r.startTimeMs - signal.startTimeMs) * signal.sampleRateHz / 1000), end = Math.round((r.endTimeMs - signal.startTimeMs) * signal.sampleRateHz / 1000);
    work += (end - begin) * lags.length;if (work > 4194304) throw Error('Reference subtraction work budget exceeded');
    let best = Infinity, bestValues: number[] | null = null, bestLag = 0;
    if (r.labels.every(label => model.labels.includes(label)) && end - begin >= 8) for (const lag of lags) {
      const xs = referenceEpisode(signal, reference, begin, end, lag, context, through);if (!xs) continue;
      const ys = xs.map((x, i) => signal.values[begin + i] - model.gain * x);
      if (!ys.every(Number.isFinite)) continue;
      const path = [signal.values[begin - 1], ...ys, signal.values[end]];
      let error = 0;for (let i = 1; i + 1 < path.length; i++) error += (path[i - 1] - 2 * path[i] + path[i + 1]) ** 2;
      if (error < best) { best = error;bestValues = ys;bestLag = lag; }
    }
    if (!bestValues) { result.values.fill(NaN, begin, end);result.mask.fill(1, begin, end);r.status = 'masked';r.reason = 'missing-reference';continue; }
    result.values.set(bestValues, begin);r.referenceGain = model.gain;r.referenceLagMs = bestLag;
  }
  return result;
}
