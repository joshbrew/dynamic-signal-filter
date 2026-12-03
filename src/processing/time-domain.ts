import { integer, positive } from './validation.js';
import { signalStats } from './tools.js';
/** Removes a constant or least-squares linear trend from each finite run; never fits across a gap. */
export function detrend(values: ArrayLike<number>, mode: 'constant' | 'linear' = 'constant'): Float64Array {
  integer(values.length, 0, 1_048_576, 'sample count');if (!['constant', 'linear'].includes(mode)) throw new TypeError('Unknown detrend mode');
  const output = Float64Array.from(values);
  for (let start = 0; start < values.length;) {
    if (!Number.isFinite(values[start])) { start++;continue; }
    let end = start + 1;while (end < values.length && Number.isFinite(values[end])) end++;
    const count = end - start, center = (count - 1) / 2;let mean = 0, numerator = 0, denominator = 0;
    for (let i = start; i < end; i++) mean += (values[i] - mean) / (i - start + 1);
    if (mode === 'linear') for (let i = start; i < end; i++) { const t = i - start - center;numerator += t * (values[i] - mean);denominator += t * t; }
    const slope = denominator ? numerator / denominator : 0;
    for (let i = start; i < end; i++) output[i] -= mean + slope * (i - start - center);start = end;
  }
  return output;
}
/** Z-score over finite samples; missing values remain NaN and constant runs become zero. */
export function standardize(values: ArrayLike<number>): Float64Array {
  const stats = signalStats(values), sd = Math.sqrt(stats.variance);
  return Float64Array.from(values, x => Number.isFinite(x) ? sd > 1e-12 ? (x - stats.mean) / sd : 0 : NaN);
}
/** Backward derivative in units/second. The first sample and gap boundaries have no derivative. */
export function derivative(values: ArrayLike<number>, sampleRateHz: number): Float64Array {
  positive(sampleRateHz, 'sampleRateHz');return Float64Array.from(values, (x, i) => i && Number.isFinite(x) && Number.isFinite(values[i - 1]) ? (x - values[i - 1]) * sampleRateHz : NaN);
}
export interface SignalPeak { index: number; value: number; prominence: number; }
/** Plateau-aware local maxima. Greedy height-prioritized distance suppression is deterministic. */
export function findPeaks(values: ArrayLike<number>, options: { minHeight?: number; minDistanceSamples?: number; minProminence?: number; prominenceRadius?: number } = {}): SignalPeak[] {
  const distance = integer(options.minDistanceSamples ?? 1, 1, 1_048_576, 'minDistanceSamples'), radius = integer(options.prominenceRadius ?? 32, 1, 4096, 'prominenceRadius');
  const height = options.minHeight ?? -Infinity, prominence = options.minProminence ?? 0;
  if (Number.isNaN(height) || !Number.isFinite(prominence) || prominence < 0) throw new RangeError('Invalid peak threshold');
  const candidates: SignalPeak[] = [];
  for (let i = 1; i < values.length - 1; i++) {
    const value = values[i];if (!Number.isFinite(value) || !(value > values[i - 1]) || value < height) continue;
    let end = i;while (end + 1 < values.length && values[end + 1] === value) end++;
    if (!(value > values[end + 1])) { i = end;continue; }
    const index = Math.floor((i + end) / 2);let left = value, right = value;
    for (let k = i - 1; k >= Math.max(0, i - radius) && Number.isFinite(values[k]); k--) { if (values[k] > value) break;left = Math.min(left, values[k]); }
    for (let k = end + 1; k <= Math.min(values.length - 1, end + radius) && Number.isFinite(values[k]); k++) { if (values[k] > value) break;right = Math.min(right, values[k]); }
    const p = value - Math.max(left, right);if (p >= prominence) candidates.push({ index, value, prominence: p });i = end;
  }
  candidates.sort((a, b) => b.value - a.value || a.index - b.index);
  const accepted: SignalPeak[] = [], occupied = new Uint8Array(values.length);
  for (const candidate of candidates) {
    if (occupied[candidate.index]) continue;accepted.push(candidate);
    occupied.fill(1, Math.max(0, candidate.index - distance + 1), Math.min(values.length, candidate.index + distance));
  }
  return accepted.sort((a, b) => a.index - b.index);
}
