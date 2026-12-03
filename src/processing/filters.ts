import { finite, integer, positive } from './validation.js';
export { finite, integer, positive } from './validation.js';

/** Streaming filters. Coefficients and state use JS float64; no allocations/trigonometry in step(). */
export interface Filter { step(value: number): number; reset(): void }
export type BiquadType = 'lowpass' | 'highpass' | 'bandpass' | 'notch' | 'allpass' | 'peak' | 'lowshelf' | 'highshelf';
export type FilterSpec =
  | { type: BiquadType; frequencyHz: number; q?: number; gainDb?: number }
  | { type: 'butterworth-lowpass' | 'butterworth-highpass'; frequencyHz: number; order?: number }
  | { type: 'bandpass-range'; lowHz: number; highHz: number; order?: number }
  | { type: 'mains'; frequencyHz: 50 | 60; harmonics?: number; q?: number }
  | { type: 'dc-block'; frequencyHz: number }
  | { type: 'moving-average' | 'moving-rms' | 'median'; samples: number }
  | { type: 'ema'; timeConstantMs: number }
  | { type: 'rectify' }
  | { type: 'affine'; scale: number; offset?: number; outputUnit: string }
  | { type: 'fir'; coefficients: readonly number[] };

export function frequency(value: number, sampleRateHz: number): number {
  positive(sampleRateHz, 'sampleRateHz');
  if (positive(value, 'frequencyHz') >= sampleRateHz / 2) throw new RangeError('frequencyHz must be below Nyquist');
  return value;
}
export interface BiquadCoefficients { b0: number; b1: number; b2: number; a1: number; a2: number }
function checkedCoefficients(c: BiquadCoefficients): Readonly<BiquadCoefficients> {
  const result = { b0: c.b0, b1: c.b1, b2: c.b2, a1: c.a1, a2: c.a2 };
  if (!Object.values(result).every(Number.isFinite) || !(Math.abs(result.a2) < 1 && 1 + result.a1 + result.a2 > 0 && 1 - result.a1 + result.a2 > 0)) throw new RangeError('Numerically unstable biquad parameters');
  return Object.freeze(result);
}
/** RBJ/W3C cookbook. Shelves use Q parameterization; default Q gives shelf slope S=1. */
export function designBiquad(type: BiquadType, frequencyHz: number, sampleRateHz: number, q = Math.SQRT1_2, gainDb = 0): Readonly<BiquadCoefficients> {
  frequency(frequencyHz, sampleRateHz); positive(q, 'q'); finite(gainDb, 'gainDb');
  if (Math.abs(gainDb) > 120) throw new RangeError('gainDb must be in -120..120');
  const w = 2 * Math.PI * frequencyHz / sampleRateHz, c = Math.cos(w), s = Math.sin(w);
  const alpha = s / (2 * q), A = 10 ** (gainDb / 40), beta = 2 * Math.sqrt(A) * alpha;
  let b0: number, b1: number, b2: number, a0 = 1 + alpha, a1 = -2 * c, a2 = 1 - alpha;
  switch (type) {
    case 'lowpass': b0 = b2 = (1 - c) / 2; b1 = 1 - c; break;
    case 'highpass': b0 = b2 = (1 + c) / 2; b1 = -(1 + c); break;
    case 'bandpass': b0 = alpha; b1 = 0; b2 = -alpha; break; // constant 0 dB peak
    case 'notch': b0 = b2 = 1; b1 = -2 * c; break;
    case 'allpass': b0 = 1 - alpha; b1 = -2 * c; b2 = 1 + alpha; break;
    case 'peak': b0 = 1 + alpha * A; b1 = -2 * c; b2 = 1 - alpha * A; a0 = 1 + alpha / A; a2 = 1 - alpha / A; break;
    case 'lowshelf':
      b0 = A * ((A + 1) - (A - 1) * c + beta); b1 = 2 * A * ((A - 1) - (A + 1) * c); b2 = A * ((A + 1) - (A - 1) * c - beta);
      a0 = (A + 1) + (A - 1) * c + beta; a1 = -2 * ((A - 1) + (A + 1) * c); a2 = (A + 1) + (A - 1) * c - beta; break;
    case 'highshelf':
      b0 = A * ((A + 1) + (A - 1) * c + beta); b1 = -2 * A * ((A - 1) + (A + 1) * c); b2 = A * ((A + 1) + (A - 1) * c - beta);
      a0 = (A + 1) - (A - 1) * c + beta; a1 = 2 * ((A - 1) - (A + 1) * c); a2 = (A + 1) - (A - 1) * c - beta; break;
    default: throw new TypeError(`Unknown biquad: ${type}`);
  }
  const result = { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 };
  return checkedCoefficients(result);
}
export class Biquad implements Filter {
  private z1 = 0; private z2 = 0;
  readonly coefficients: Readonly<BiquadCoefficients>;
  constructor(coefficients: Readonly<BiquadCoefficients>) { this.coefficients = checkedCoefficients(coefficients); }
  step(x: number): number {
    const c = this.coefficients, y = c.b0 * x + this.z1;
    this.z1 = c.b1 * x - c.a1 * y + this.z2; this.z2 = c.b2 * x - c.a2 * y;
    return y;
  }
  reset() { this.z1 = this.z2 = 0; }
}
/** Complex frequency response: useful for inspecting designs before acquisition. */
export function biquadResponse(c: BiquadCoefficients, frequencyHz: number, sampleRateHz: number) {
  positive(sampleRateHz, 'sampleRateHz'); finite(frequencyHz, 'frequencyHz');
  if (frequencyHz < 0 || frequencyHz > sampleRateHz / 2) throw new RangeError('Response frequency outside 0..Nyquist');
  const w = 2 * Math.PI * frequencyHz / sampleRateHz;
  const nr = c.b0 + c.b1 * Math.cos(w) + c.b2 * Math.cos(2 * w), ni = -c.b1 * Math.sin(w) - c.b2 * Math.sin(2 * w);
  const dr = 1 + c.a1 * Math.cos(w) + c.a2 * Math.cos(2 * w), di = -c.a1 * Math.sin(w) - c.a2 * Math.sin(2 * w);
  return { magnitude: Math.hypot(nr, ni) / Math.hypot(dr, di), phaseRadians: Math.atan2(ni, nr) - Math.atan2(di, dr) };
}
class Cascade implements Filter {
  constructor(private filters: Filter[]) {}
  step(x: number) { for (const f of this.filters) x = f.step(x); return x; }
  reset() { for (const f of this.filters) f.reset(); }
}
/** Even-order Butterworth SOS; each section has its own pole Q, rather than repeated identical Q. */
export function butterworth(type: 'lowpass' | 'highpass', cutoffHz: number, sampleRateHz: number, order = 4): Filter {
  integer(order, 2, 12, 'order'); if (order % 2) throw new RangeError('Butterworth order must be even');
  const sections: Filter[] = [];
  for (let k = 0; k < order / 2; k++) sections.push(new Biquad(designBiquad(type, cutoffHz, sampleRateHz, 1 / (2 * Math.cos((2 * k + 1) * Math.PI / (2 * order))))));
  return new Cascade(sections);
}
class WindowFilter implements Filter {
  private buffer: Float64Array; private index = 0; private count = 0; private sum = 0; private scratch: Float64Array;
  constructor(private type: 'moving-average' | 'moving-rms' | 'median', size: number) {
    integer(size, 1, type === 'median' ? 101 : 65536, 'samples');
    this.buffer = new Float64Array(size); this.scratch = type === 'median' ? new Float64Array(size) : new Float64Array(0);
  }
  step(x: number) {
    const v = this.type === 'moving-rms' ? x * x : x;
    if (this.type !== 'median') this.sum += v - this.buffer[this.index];
    this.buffer[this.index] = v;
    this.index = (this.index + 1) % this.buffer.length; this.count = Math.min(this.count + 1, this.buffer.length);
    if (this.type === 'median') {
      // Insertion sort into reusable scratch; intentionally bounded to small artifact windows.
      for (let i = 0; i < this.count; i++) { const n = this.buffer[i]; let j = i; while (j > 0 && this.scratch[j - 1] > n) { this.scratch[j] = this.scratch[j - 1]; j--; } this.scratch[j] = n; }
      const mid = this.count >> 1; return this.count % 2 ? this.scratch[mid] : (this.scratch[mid - 1] + this.scratch[mid]) / 2;
    }
    return this.type === 'moving-rms' ? Math.sqrt(Math.max(0, this.sum / this.count)) : this.sum / this.count;
  }
  reset() { this.buffer.fill(0); this.index = this.count = this.sum = 0; }
}
class FIR implements Filter {
  private coefficients: Float64Array; private buffer: Float64Array; private index = 0;
  constructor(coefficients: readonly number[]) {
    integer(coefficients.length, 1, 4096, 'FIR taps'); for (let i = 0; i < coefficients.length; i++) finite(coefficients[i], 'coefficient');
    this.coefficients = Float64Array.from(coefficients); this.buffer = new Float64Array(coefficients.length);
  }
  step(x: number) {
    this.buffer[this.index] = x; let y = 0, j = this.index;
    for (let k = 0; k < this.coefficients.length; k++) { y += this.coefficients[k] * this.buffer[j]; if (--j < 0) j = this.buffer.length - 1; }
    this.index = (this.index + 1) % this.buffer.length; return y;
  }
  reset() { this.buffer.fill(0); this.index = 0; }
}
/** Odd-length Hamming-windowed sinc lowpass, normalized to unity DC; delay=(taps-1)/2 samples. */
export function designFIRLowpass(cutoffHz: number, sampleRateHz: number, taps = 63): number[] {
  frequency(cutoffHz, sampleRateHz); integer(taps, 3, 4095, 'taps'); if (!(taps % 2)) throw new RangeError('taps must be odd');
  const fc = cutoffHz / sampleRateHz, mid = (taps - 1) / 2;
  const c = Array.from({ length: taps }, (_, i) => {
    const d = i - mid;
    return (d === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * d) / (Math.PI * d)) * (0.54 - 0.46 * Math.cos(2 * Math.PI * i / (taps - 1)));
  });
  const sum = c.reduce((a, b) => a + b, 0); return c.map(v => v / sum);
}
export function createFilter(spec: FilterSpec, sampleRateHz: number): Filter {
  positive(sampleRateHz, 'sampleRateHz');
  switch (spec.type) {
    case 'butterworth-lowpass': case 'butterworth-highpass': return butterworth(spec.type === 'butterworth-lowpass' ? 'lowpass' : 'highpass', spec.frequencyHz, sampleRateHz, spec.order);
    case 'bandpass-range':
      if (!(spec.lowHz < spec.highHz)) throw new RangeError('lowHz must be below highHz');
      return new Cascade([butterworth('highpass', spec.lowHz, sampleRateHz, spec.order), butterworth('lowpass', spec.highHz, sampleRateHz, spec.order)]);
    case 'mains': {
      if (spec.frequencyHz !== 50 && spec.frequencyHz !== 60) throw new RangeError('Mains frequency must be 50 or 60 Hz');
      const count = integer(spec.harmonics ?? 1, 1, 16, 'harmonics'), filters: Filter[] = [];
      frequency(spec.frequencyHz, sampleRateHz);
      for (let i = 1; i <= count && spec.frequencyHz * i < sampleRateHz / 2; i++) filters.push(new Biquad(designBiquad('notch', spec.frequencyHz * i, sampleRateHz, spec.q ?? 30)));
      return new Cascade(filters);
    }
    case 'dc-block': {
      frequency(spec.frequencyHz, sampleRateHz); const r = Math.exp(-2 * Math.PI * spec.frequencyHz / sampleRateHz), gain = (1 + r) / 2;
      let previous = 0, output = 0;
      return { step(x) { const y = gain * (x - previous) + r * output; previous = x; output = y; return y; }, reset() { previous = output = 0; } };
    }
    case 'moving-average': case 'moving-rms': case 'median': return new WindowFilter(spec.type, spec.samples);
    case 'ema': {
      positive(spec.timeConstantMs, 'timeConstantMs'); const alpha = -Math.expm1(-1000 / (sampleRateHz * spec.timeConstantMs)); let y = 0, started = false;
      return { step(x) { y = started ? y + alpha * (x - y) : x; started = true; return y; }, reset() { y = 0; started = false; } };
    }
    case 'rectify': return { step: Math.abs, reset() {} };
    case 'affine': {
      const scale = finite(spec.scale, 'scale'), offset = finite(spec.offset ?? 0, 'offset'); if (!spec.outputUnit?.trim()) throw new TypeError('Affine conversion requires outputUnit');
      return { step: x => x * scale + offset, reset() {} };
    }
    case 'fir': return new FIR(spec.coefficients);
    default: return new Biquad(designBiquad(spec.type, spec.frequencyHz, sampleRateHz, spec.q, spec.gainDb));
  }
}
