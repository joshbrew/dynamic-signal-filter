import type { ArtifactInterval, ArtifactSignal } from './artifacts.js';

export interface ArtifactReferenceOptions {
  /** RMS threshold in the reference channel's units; calibrate per device. */
  minimumRms: number;
  minimumCorrelation?: number;
  minimumSamples?: number;
  maxLagMs?: number;
  receivedThroughTimeMs?: number;
}
export interface ArtifactReferenceEvidence {
  confirmed: boolean;
  reason: 'correlated-motion' | 'insufficient-data' | 'low-motion' | 'low-correlation';
  correlation: number | null; rms: number | null; lagMs: number | null; samples: number;
}
export interface ArtifactBoundaryOptions {
  /** Dynamic-reference level considered quiet, in reference units. Calibrate per sensor. */
  quietThreshold: number;
  /** Require both a duration and a count of consecutive quiet readings. Defaults 1s / 3. */
  minimumQuietMs?: number; minimumQuietSamples?: number;
  /** Bounded search around the matching window; default 10s, maximum 60s. */
  maxSearchMs?: number;
  receivedThroughTimeMs?: number;
}
export interface ArtifactBoundaryEstimate {
  interval: ArtifactInterval;
  status: 'bounded' | 'pending' | 'unresolved';
  /** Motion extent mapped into the main signal clock, using the measured lag. */
  referencePeakTimeMs?: number;
}

/** Refine a corroborated artifact to the full connected motion episode. This avoids
 * treating each lobe as a different artifact and putting interpolation anchors inside
 * a still-contaminated section. Quiet readings on both sides are required. A live
 * episode without a quiet right boundary remains pending; gaps are never bridged.
 * Input candidate/evidence and raw reference stay unchanged. No clean target is used.
 */
export function refineArtifactBoundaries(reference: ArtifactSignal, candidate: ArtifactInterval, evidence: ArtifactReferenceEvidence, options: ArtifactBoundaryOptions): ArtifactBoundaryEstimate {
  const fs = reference.sampleRateHz, dt = 1000 / fs, search = options.maxSearchMs ?? 10000;
  const quietMs = options.minimumQuietMs ?? 1000, minimum = options.minimumQuietSamples ?? 3;
  const through = options.receivedThroughTimeMs ?? reference.startTimeMs + (reference.values.length - 1) * dt;
  if (reference.recordingId !== candidate.recordingId || reference.clockId !== candidate.clockId) throw Error('Artifact boundaries require a shared recording and clock');
  if (!Number.isFinite(fs) || fs <= 0 || !Number.isFinite(reference.startTimeMs) || !Number.isFinite(through) || !Number.isFinite(options.quietThreshold) || options.quietThreshold < 0 || !Number.isFinite(search) || search < 0 || search > 60000 || !Number.isFinite(quietMs) || quietMs < 0 || quietMs > 60000 || !Number.isInteger(minimum) || minimum < 1 || minimum > 65536 || !Number.isFinite(candidate.startTimeMs) || !Number.isFinite(candidate.endTimeMs) || candidate.endTimeMs <= candidate.startTimeMs) throw Error('Invalid artifact boundary options');
  const original: ArtifactBoundaryEstimate = { interval: { ...candidate }, status: 'unresolved' };
  if (!evidence.confirmed || evidence.lagMs === null || !Number.isFinite(evidence.lagMs)) return original;
  const lag = evidence.lagMs, quietCount = Math.max(minimum, Math.ceil(quietMs / dt) + 1);
  const available = Math.min(reference.values.length - 1, Math.floor((through - reference.startTimeMs) / dt + 1e-8));
  const index = (t: number) => (t - lag - reference.startTimeMs) / dt;
  const first = Math.max(0, Math.floor(index(candidate.startTimeMs) - search / dt)), last = Math.min(available, Math.ceil(index(candidate.endTimeMs) + search / dt));
  if (last - first > 262144) throw Error('Artifact boundary sample budget exceeded');
  let peak = -1, height = options.quietThreshold;
  for (let i = Math.max(first, Math.ceil(index(candidate.startTimeMs))); i <= Math.min(last, Math.floor(index(Math.min(candidate.endTimeMs, through)))); i++) {
    const x = reference.values[i];if (!Number.isFinite(x)) return original;if (Math.abs(x) > height) { peak = i;height = Math.abs(x); }
  }
  if (peak < 0) return original;
  let left = -1, right = -1, count = 0;
  for (let i = peak; i >= first; i--) {
    const x = reference.values[i];if (!Number.isFinite(x)) return original;
    count = Math.abs(x) <= options.quietThreshold ? count + 1 : 0;
    if (count >= quietCount) { left = i + quietCount - 1;break; }
  }
  if (left < 0) return original;
  count = 0;
  for (let i = peak; i <= last; i++) {
    const x = reference.values[i];if (!Number.isFinite(x)) return original;
    count = Math.abs(x) <= options.quietThreshold ? count + 1 : 0;
    if (count >= quietCount) { right = i - quietCount + 1;break; }
  }
  const start = reference.startTimeMs + left * dt + lag;
  if (right < 0) {
    const reachedArrival = last === available;
    return reachedArrival && start < through ? { interval: { ...candidate, startTimeMs: start, endTimeMs: through }, status: 'pending', referencePeakTimeMs: reference.startTimeMs + peak * dt + lag } : original;
  }
  const end = reference.startTimeMs + right * dt + lag;
  if (end > through || end <= start) return original;
  return { interval: { ...candidate, startTimeMs: start, endTimeMs: end }, status: 'bounded', referencePeakTimeMs: reference.startTimeMs + peak * dt + lag };
}
/** Corroborate a candidate with a separately measured motion/reference channel.
 * Channels retain their native rates; sample pairs use physical timestamps on an
 * explicitly shared clock. Positive lag means the reference leads the main signal.
 * Remove a linear trend from both windows, then test bounded lagged correlation.
 * This is evidence for an artifact, not proof or adaptive cancellation. No clean
 * target/truth is accepted. Missing/future context cannot confirm a candidate.
 * Reference must be dynamic acceleration (gravity removed) or another calibrated
 * noise reference. Band-limit channels before comparing unequal native rates.
 */
export function correlateArtifactReference(signal: ArtifactSignal, reference: ArtifactSignal, interval: ArtifactInterval, options: ArtifactReferenceOptions): ArtifactReferenceEvidence {
  const minimum = options.minimumSamples ?? 8, threshold = options.minimumCorrelation ?? .4, lagMs = options.maxLagMs ?? 1000;
  const through = options.receivedThroughTimeMs ?? Math.min(signal.startTimeMs + (signal.values.length - 1) * 1000 / signal.sampleRateHz, reference.startTimeMs + (reference.values.length - 1) * 1000 / reference.sampleRateHz);
  if (signal.clockId !== reference.clockId || signal.clockId !== interval.clockId || signal.recordingId !== reference.recordingId || signal.recordingId !== interval.recordingId) throw Error('Reference correlation requires matched recording and explicit shared clock');
  if (!interval.channelKeys.includes(signal.channelKey)) throw Error('Artifact interval does not select the signal channel');
  if (!Number.isFinite(signal.sampleRateHz) || signal.sampleRateHz <= 0 || !Number.isFinite(reference.sampleRateHz) || reference.sampleRateHz <= 0 || !Number.isInteger(minimum) || minimum < 3 || !Number.isFinite(options.minimumRms) || options.minimumRms < 0 || !Number.isFinite(threshold) || threshold < 0 || threshold > 1 || !Number.isFinite(lagMs) || lagMs < 0 || lagMs > 10000 || !Number.isFinite(through) || !Number.isFinite(interval.startTimeMs) || !Number.isFinite(interval.endTimeMs) || interval.endTimeMs <= interval.startTimeMs) throw Error('Invalid reference correlation options');
  const rate = Math.min(signal.sampleRateHz, reference.sampleRateHz), dt = 1000 / rate, start = interval.startTimeMs, end = Math.min(interval.endTimeMs, through);
  const count = Math.floor((end - start) / dt);
  if (count < minimum) return { confirmed: false, reason: 'insufficient-data', correlation: null, rms: null, lagMs: null, samples: Math.max(0, count) };
  if (count > 65536) throw Error('Reference correlation sample budget exceeded');
  const sample = (s: ArtifactSignal, t: number) => {
    const position = (t - s.startTimeMs) * s.sampleRateHz / 1000, left = Math.floor(position + 1e-8), f = position - left;
    const right = f > 1e-7 ? left + 1 : left;
    if (left < 0 || right >= s.values.length || s.startTimeMs + right * 1000 / s.sampleRateHz > through) return NaN;
    return s.values[left] * (1 - f) + s.values[right] * f;
  };
  const detrend = (values: number[]) => {
    const n = values.length, mean = values.reduce((s, x) => s + x, 0) / n, center = (n - 1) / 2;
    let xy = 0, xx = 0;values.forEach((x, i) => { xy += (i - center) * (x - mean);xx += (i - center) ** 2; });
    return values.map((x, i) => x - mean - xy / Math.max(xx, 1) * (i - center));
  };
  const input = Array.from({ length: count }, (_, i) => sample(signal, start + i * dt));
  if (input.some(x => !Number.isFinite(x))) return { confirmed: false, reason: 'insufficient-data', correlation: null, rms: null, lagMs: null, samples: count };
  const x = detrend(input), energy = x.reduce((s, v) => s + v * v, 0), steps = Math.min(Math.floor(lagMs / dt), Math.floor(count / 4), 128);
  let best = -Infinity, bestRms = 0, bestLag = 0, valid = false;
  for (let lag = -steps; lag <= steps; lag++) {
    const raw = Array.from({ length: count }, (_, i) => sample(reference, start + i * dt - lag * dt));
    if (raw.some(v => !Number.isFinite(v))) continue;valid = true;
    const rms = Math.sqrt(raw.reduce((s, v) => s + v * v, 0) / count), y = detrend(raw), yEnergy = y.reduce((s, v) => s + v * v, 0);
    const correlation = energy > 1e-20 && yEnergy > 1e-20 ? x.reduce((s, v, i) => s + v * y[i], 0) / Math.sqrt(energy * yEnergy) : 0;
    if (correlation > best) { best = correlation;bestRms = rms;bestLag = lag * dt; }
  }
  if (!valid) return { confirmed: false, reason: 'insufficient-data', correlation: null, rms: null, lagMs: null, samples: count };
  const reason = bestRms < options.minimumRms ? 'low-motion' : best < threshold ? 'low-correlation' : 'correlated-motion';
  return { confirmed: reason === 'correlated-motion', reason, correlation: Math.max(-1, Math.min(1, best)), rms: bestRms, lagMs: bestLag, samples: count };
}
