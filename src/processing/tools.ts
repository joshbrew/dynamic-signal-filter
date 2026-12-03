import { integer, finite, positive } from './filters.js';
/** Fixed-capacity FIFO for acquisition/windows. Overflow is explicit; never grows or silently drops. */
export class SampleRing {
  private buffer: Float64Array; private head = 0; private count = 0;
  constructor(readonly capacity: number) { integer(capacity, 1, 16_777_216, 'capacity'); this.buffer = new Float64Array(capacity); }
  get size() { return this.count; }
  push(values: ArrayLike<number>) {
    integer(values.length, 0, this.capacity, 'input length');
    if (values.length > this.capacity - this.count) throw new RangeError('Sample ring full');
    for (let i = 0; i < values.length; i++) this.buffer[(this.head + this.count + i) % this.capacity] = values[i];
    this.count += values.length;
  }
  readInto(output: Float64Array): number {
    const n = Math.min(output.length, this.count);
    for (let i = 0; i < n; i++) output[i] = this.buffer[(this.head + i) % this.capacity];
    this.head = (this.head + n) % this.capacity; this.count -= n; return n;
  }
  reset() { this.count = this.head = 0; }
}
/** Welford statistics; invalid samples are counted and excluded, never silently imputed. */
export function signalStats(values: ArrayLike<number>) {
  let count = 0, invalid = 0, mean = 0, m2 = 0, min = Infinity, max = -Infinity, squareMean = 0;
  for (let i = 0; i < values.length; i++) {
    const x = values[i]; if (!Number.isFinite(x)) { invalid++; continue; }
    count++; const d = x - mean; mean += d / count; m2 += d * (x - mean); squareMean += (x * x - squareMean) / count; min = Math.min(min, x); max = Math.max(max, x);
  }
  return { count, invalid, mean: count ? mean : NaN, variance: count ? m2 / count : NaN, rms: count ? Math.sqrt(squareMean) : NaN, min: count ? min : NaN, max: count ? max : NaN };
}
/** Orientation-independent vector magnitude; axes must already use the same physical unit. */
export function vectorMagnitude(x: ArrayLike<number>, y: ArrayLike<number>, z: ArrayLike<number>): Float64Array {
  if (x.length !== y.length || y.length !== z.length) throw new RangeError('Axis lengths differ');
  return Float64Array.from({ length: x.length }, (_, i) => Math.hypot(x[i], y[i], z[i]));
}
/** Byte-view-safe signed 24-bit ADC decoding; separate from calibration/filtering. */
export function readInt24(view: DataView, offset: number, littleEndian = false): number {
  const u = littleEndian ? view.getUint8(offset) | view.getUint8(offset + 1) << 8 | view.getUint8(offset + 2) << 16 : view.getUint8(offset) << 16 | view.getUint8(offset + 1) << 8 | view.getUint8(offset + 2);
  return u & 0x800000 ? u - 0x1000000 : u;
}
/** Finite fixed-size framing across arbitrary serial/SDK packet splits. No unbounded byte accumulator. */
export class FixedFrameDecoder {
  private buffer: Uint8Array; private length = 0;
  constructor(readonly frameBytes: number) { integer(frameBytes, 1, 1_048_576, 'frameBytes'); this.buffer = new Uint8Array(frameBytes); }
  push(bytes: Uint8Array, emit: (frame: Uint8Array) => void) {
    let offset = 0;
    while (offset < bytes.length) {
      const n = Math.min(this.frameBytes - this.length, bytes.length - offset);
      this.buffer.set(bytes.subarray(offset, offset + n), this.length); this.length += n; offset += n;
      if (this.length === this.frameBytes) { const frame = this.buffer.slice(); this.length = 0; emit(frame); }
    }
  }
  reset() { this.length = 0; }
}
/** Timestamp arithmetic in the caller's clock domain; does not equate device clocks with host time. */
export function sampleTime(startTimeMs: number, sampleIndex: number, sampleRateHz: number) {
  finite(startTimeMs, 'startTimeMs'); integer(sampleIndex, 0, Number.MAX_SAFE_INTEGER, 'sampleIndex'); positive(sampleRateHz, 'sampleRateHz');
  return finite(startTimeMs + sampleIndex * 1000 / sampleRateHz, 'sample time');
}
