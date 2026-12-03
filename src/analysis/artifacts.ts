import type { DetectedEvent } from './types.js';

export interface ArtifactSignal {
  recordingId: string; clockId: string; channelKey: string;
  startTimeMs: number; sampleRateHz: number; values: ArrayLike<number>;
}
export type ArtifactInterval = Pick<DetectedEvent, 'recordingId' | 'clockId' | 'label' | 'startTimeMs' | 'endTimeMs' | 'channelKeys'>;
export interface ArtifactFilterOptions {
  /** Only these explicitly designated classes are artifacts. Other events are untouched. */
  labels: readonly string[];
  /** Mask is conservative. Interpolation estimates missing signal; it cannot recover measurements. */
  method?: 'mask' | 'interpolate';
  /** Default 2000 ms. Longer intervals stay masked rather than inventing long waveforms. */
  maxInterpolationMs?: number;
  /** Minimum finite, unmasked samples on EACH side; default 3. */
  contextSamples?: number;
  /** Live arrival boundary. Later readings are never used as interpolation anchors. */
  receivedThroughTimeMs?: number;
}
export interface ArtifactReplacement {
  startTimeMs: number; endTimeMs: number; labels: string[];
  status: 'estimated' | 'masked' | 'pending';
  reason?: 'mask-requested' | 'too-long' | 'missing-context' | 'missing-reference' | 'excessive-removal';
  referenceMethod?: 'signed-fir';
  /** Present for calibrated reference subtraction; positive lag means reference leads. */
  referenceGain?: number; referenceLagMs?: number;
}
export interface ArtifactFilterResult {
  /** Fresh array; raw values are never modified. */
  values: Float64Array;
  /** 0 original, 1 masked/unavailable, 2 estimated. Same native sampling grid. */
  mask: Uint8Array;
  replacements: ArtifactReplacement[];
}

/** Apply learned artifact detections (or human intervals) to one native-rate channel.
 * Overlapping intervals merge before choosing clean anchors. Different recordings,
 * clocks and channels are excluded. Gaps/insufficient anchors stay masked. Re-run on
 * bounded live windows as detections change; incomplete right context stays pending.
 * This is optional reconstruction after classification, never automatic retraining.
 */
export function filterLabeledArtifacts(signal: ArtifactSignal, intervals: readonly ArtifactInterval[], options: ArtifactFilterOptions): ArtifactFilterResult {
  const { sampleRateHz: fs, startTimeMs: start } = signal, n = signal.values.length;
  const method = options.method ?? 'mask', context = options.contextSamples ?? 3, maximum = options.maxInterpolationMs ?? 2000;
  const through = options.receivedThroughTimeMs ?? start + (n - 1) * 1000 / fs;
  if (!Number.isFinite(fs) || fs <= 0 || !Number.isFinite(start) || !Number.isFinite(through) || !Number.isInteger(n) || n < 1 || n > 1048576 || !Number.isInteger(context) || context < 1 || context > 1024 || !Number.isFinite(maximum) || maximum < 0 || !['mask', 'interpolate'].includes(method)) throw Error('Invalid artifact filter options or sample budget');
  if (intervals.length > 16384) throw Error('Artifact interval budget exceeded');
  const wanted = new Set(options.labels), available = Math.max(0, Math.min(n, Math.floor((through - start) * fs / 1000 + 1e-8) + 1));
  const selected = intervals.filter(e => wanted.has(e.label) && e.recordingId === signal.recordingId && e.clockId === signal.clockId && e.channelKeys.includes(signal.channelKey));
  const ranges = selected.map(e => {
    if (!Number.isFinite(e.startTimeMs) || !Number.isFinite(e.endTimeMs) || e.endTimeMs <= e.startTimeMs) throw Error('Invalid artifact interval');
    return { begin: Math.max(0, Math.ceil((e.startTimeMs - start) * fs / 1000 - 1e-8)), end: Math.min(available, Math.ceil((e.endTimeMs - start) * fs / 1000 - 1e-8)), requestedStart: e.startTimeMs, requestedEnd: e.endTimeMs, labels: [e.label] };
  }).filter(r => r.end > r.begin).sort((a, b) => a.begin - b.begin);
  const merged: typeof ranges = [];
  for (const range of ranges) {
    const previous = merged.at(-1);
    if (previous && range.begin <= previous.end) { previous.end = Math.max(previous.end, range.end);previous.requestedStart = Math.min(previous.requestedStart, range.requestedStart);previous.requestedEnd = Math.max(previous.requestedEnd, range.requestedEnd);previous.labels = [...new Set([...previous.labels, ...range.labels])]; }
    else merged.push({ ...range });
  }
  const values = Float64Array.from(signal.values), mask = new Uint8Array(n), replacements: ArtifactReplacement[] = [];
  for (const r of merged) { mask.fill(1, r.begin, r.end);values.fill(NaN, r.begin, r.end); }
  for (const r of merged) {
    const result: ArtifactReplacement = { startTimeMs: start + r.begin * 1000 / fs, endTimeMs: start + r.end * 1000 / fs, labels: r.labels, status: 'masked' };
    replacements.push(result);
    if (method === 'mask') { result.reason = 'mask-requested';continue; }
    if (r.requestedEnd - r.requestedStart > maximum) { result.reason = 'too-long';continue; }
    if (r.end + context > available || r.requestedEnd > through) { result.status = 'pending';result.reason = 'missing-context';continue; }
    if (r.begin < context) { result.reason = 'missing-context';continue; }
    const indices = [...Array.from({ length: context }, (_, i) => r.begin - context + i), ...Array.from({ length: context }, (_, i) => r.end + i)];
    if (indices.some(i => mask[i] || !Number.isFinite(signal.values[i]))) { result.reason = 'missing-context';continue; }
    const left = signal.values[r.begin - 1], right = signal.values[r.end], length = r.end - r.begin;
    for (let i = 0; i < length; i++) { values[r.begin + i] = left + (right - left) * (i + 1) / (length + 1);mask[r.begin + i] = 2; }
    result.status = 'estimated';
  }
  return { values, mask, replacements };
}
