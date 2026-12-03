import { finite, integer, positive } from './validation.js';

export interface UniformResampleOptions {
  sourceRateHz: number; targetRateHz: number;
  /** Output sample zero, measured in source sample positions; may be fractional. */
  startSample?: number; count?: number;
  /** Half-width at unity ratio. Downsampling widens the kernel to retain anti-alias rejection. */
  halfWidth?: number;
  /** Default 90% of the smaller Nyquist frequency. */
  cutoffHz?: number;
  /** Missing is the scientific default. Extend is useful for finite, explicitly padded templates. */
  edge?: 'missing' | 'extend';
}
/** Offline windowed-sinc resampling with anti-alias filtering. NaNs/gaps propagate; no extrapolated timestamps.
 * Phase weights are cached under a bounded coefficient budget. Output is owned; input is never mutated.
 * The centered kernel uses past AND future samples, and is not a zero-latency live filter.
 */
export function resampleUniform(input: ArrayLike<number>, options: UniformResampleOptions): Float64Array {
  const from = positive(options.sourceRateHz, 'sourceRateHz'), to = positive(options.targetRateHz, 'targetRateHz');
  integer(input.length, 1, 16_777_216, 'sample count');
  const start = finite(options.startSample ?? 0, 'startSample'), ratio = from / to;
  const count = options.count ?? Math.max(0, Math.ceil((input.length - start) / ratio));
  integer(count, 0, 1_048_576, 'output sample count');
  const half = integer(options.halfWidth ?? 24, 4, 128, 'halfWidth');
  const edge = options.edge ?? 'missing';if (!['missing', 'extend'].includes(edge)) throw new TypeError('Invalid resampling edge policy');
  const cutoff = positive(options.cutoffHz ?? .45 * Math.min(from, to), 'cutoffHz');
  if (cutoff >= Math.min(from, to) / 2) throw new RangeError('Resampling cutoff must be below both Nyquist frequencies');
  const output = new Float64Array(count);
  if (from === to && Number.isInteger(start) && options.cutoffHz === undefined) {
    for (let i = 0; i < count; i++) { const p = start + i;output[i] = p >= 0 && p < input.length ? input[p] : edge === 'extend' ? input[Math.max(0, Math.min(input.length - 1, p))] : NaN; }
    return output;
  }
  const radius = Math.ceil(half * Math.max(1, ratio));
  if (radius > 8192 || count * (2 * radius + 1) > 200_000_000) throw new RangeError('Resampling work budget exceeded; use staged decimation or smaller chunks');
  const fc = cutoff / from, phases = new Map<number, Float64Array>(), maxPhases = Math.max(1, Math.floor(65536 / (2 * radius + 1)));
  for (let i = 0; i < count; i++) {
    const position = start + i * ratio, center = Math.floor(position), fraction = position - center;
    const phase = Math.round(fraction * 1e10) / 1e10;
    let weights = phases.get(phase);
    if (!weights) {
      weights = new Float64Array(2 * radius + 1);let sum = 0;
      for (let k = -radius; k <= radius; k++) {
        const d = k - phase, z = 2 * fc * d;
        const taper = Math.abs(d) > radius ? 0 : .42 + .5 * Math.cos(Math.PI * d / radius) + .08 * Math.cos(2 * Math.PI * d / radius);
        const w = 2 * fc * (Math.abs(z) < 1e-12 ? 1 : Math.sin(Math.PI * z) / (Math.PI * z)) * taper;
        weights[k + radius] = w;sum += w;
      }
      for (let k = 0; k < weights.length; k++) weights[k] /= sum;
      if (phases.size >= maxPhases) phases.delete(phases.keys().next().value!);phases.set(phase, weights);
    }
    let value = 0, valid = true;
    for (let k = -radius; k <= radius; k++) {
      const w = weights[k + radius];if (Math.abs(w) < 1e-14) continue;
      let p = center + k;
      if (p < 0 || p >= input.length) { if (edge === 'missing') { valid = false;break; }p = Math.max(0, Math.min(input.length - 1, p)); }
      const x = input[p];if (!Number.isFinite(x)) { valid = false;break; }value += w * x;
    }
    output[i] = valid ? value : NaN;
  }
  return output;
}
