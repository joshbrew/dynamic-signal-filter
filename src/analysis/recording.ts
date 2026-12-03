import { validateBlock, type Samples } from '../processing/block.js';
import { createFilter } from '../processing/filters.js';
import { detrend } from '../processing/time-domain.js';
import { resampleUniform } from '../processing/resampling.js';
import { finite, integer, positive, signalText } from '../processing/validation.js';
import type { AlignedRecording, AnalysisRecipe, AnalysisRecording } from './types.js';

interface Segment { start: number; rate: number; chunks: Samples[]; count: number; identity: string; }
export function recordingSampleCount(recording: AnalysisRecording): number { return recording.streams.reduce((n, b) => n + b.channels.reduce((m, c) => m + c.values.length, 0), 0); }
/** Aligns native streams on a common time grid AFTER verifying clock mappings, units, ordering and acquisition identity.
 * Contiguous packet fragments are joined before filtering; gaps remain NaN and overlapping packets are rejected.
 */
export function alignRecording(recording: AnalysisRecording, recipe: AnalysisRecipe, maxSamples = 262144): AlignedRecording {
  signalText(recording.id, 'recording id');signalText(recording.clockId, 'clock id');positive(recipe.analysisRateHz, 'analysisRateHz');positive(recipe.lowpassHz, 'lowpassHz');
  integer(recipe.channelKeys.length, 1, 32, 'selected channels');integer(maxSamples, 1, 524288, 'maxAlignedSamples');
  if (new Set(recipe.channelKeys).size !== recipe.channelKeys.length || recipe.lowpassHz > .45 * recipe.analysisRateHz) throw new RangeError('Duplicate roles or unsupported target passband');
  integer(recording.streams.length, 1, 16384, 'stream blocks');
  let total = 0;for (const block of recording.streams) { validateBlock(block);total += block.channels[0].values.length * block.channels.length; }
  if (total > 8_388_608) throw new RangeError('Recording sample budget exceeded; register smaller sessions');
  const groups = recipe.channelKeys.map(key => {
    signalText(key, 'logical channel');const binding = recording.channels[key];if (!binding) throw new Error('Missing logical channel: ' + key);
    const blocks = recording.streams.filter(b => b.streamId === binding.streamId && b.channels.some(c => c.key === binding.key));
    if (!blocks.length) throw new Error('No samples for channel: ' + key);
    let unit: string | undefined;const segments: Segment[] = [], rates: number[] = [];
    const parts = blocks.map(block => {
      const mapping = block.clockId === recording.clockId ? { offsetMs: 0, scale: 1 } : recording.clockMappings?.[block.clockId];
      if (!mapping) throw new Error('An explicit clock mapping is required for ' + block.clockId);
      finite(mapping.offsetMs, 'clock offset');positive(mapping.scale, 'clock scale');
      const channel = block.channels.find(c => c.key === binding.key)!;
      if (unit !== undefined && unit !== channel.unit) throw new Error('Channel units changed within recording');unit = channel.unit;
      const rate = block.sampleRateHz / mapping.scale, start = mapping.offsetMs + mapping.scale * block.startTimeMs;
      finite(start, 'mapped start');if (recipe.lowpassHz > .45 * rate) throw new RangeError('Source sampling rate cannot support the model passband: ' + key);
      rates.push(rate);return { start, rate, values: channel.values, identity: JSON.stringify([block.source.targetUserId, block.source.connectionId, block.source.deviceId, block.source.transport, block.clockId]), sequence: block.sequence };
    }).sort((a, b) => a.start - b.start);
    for (const part of parts) {
      const previous = segments.at(-1), end = previous ? previous.start + previous.count * 1000 / previous.rate : -Infinity;
      if (previous && part.identity !== previous.identity) throw new Error('Acquisition identity changed; use a separate recording or logical stream');
      if (part.start < end - .001 * 1000 / part.rate) throw new Error('Overlapping stream blocks');
      if (previous && previous.rate === part.rate && Math.abs(part.start - end) < .001 * 1000 / part.rate) { previous.chunks.push(part.values);previous.count += part.values.length; }
      else segments.push({ start: part.start, rate: part.rate, chunks: [part.values], count: part.values.length, identity: part.identity });
    }
    return { key, unit: unit!, segments, nativeRatesHz: [...new Set(rates)] };
  });
  const startTimeMs = Math.max(...groups.map(g => g.segments[0].start));
  const endTimeMs = Math.min(...groups.map(g => { const s = g.segments.at(-1)!;return s.start + s.count * 1000 / s.rate; }));
  if (!(endTimeMs > startTimeMs)) throw new Error('Selected channels do not overlap in time');
  const count = Math.ceil((endTimeMs - startTimeMs) * recipe.analysisRateHz / 1000 - 1e-8);
  integer(count, 1, maxSamples, 'aligned sample count');if (count * groups.length > 4_194_304) throw new RangeError('Aligned channel budget exceeded');
  const channels = groups.map(group => {
    let values: Float64Array = new Float64Array(count).fill(NaN);
    for (const segment of group.segments) {
      let input: Samples = segment.chunks[0];
      if (segment.chunks.length > 1) { const joined = new Float64Array(segment.count);let at = 0;for (const chunk of segment.chunks) { joined.set(chunk, at);at += chunk.length; }input = joined; }
      const begin = Math.max(0, Math.ceil((segment.start - startTimeMs) * recipe.analysisRateHz / 1000 - 1e-7));
      const end = Math.min(count, Math.ceil((segment.start + segment.count * 1000 / segment.rate - startTimeMs) * recipe.analysisRateHz / 1000 - 1e-7));
      if (end <= begin) continue;
      const startSample = (startTimeMs + begin * 1000 / recipe.analysisRateHz - segment.start) * segment.rate / 1000;
      // An explicit lowpass also applies at equal rates: never pretend equal-rate copying supplies a passband filter.
      const sampled = resampleUniform(input, { sourceRateHz: segment.rate, targetRateHz: recipe.analysisRateHz, startSample, count: end - begin, cutoffHz: recipe.lowpassHz, edge: recipe.resamplingEdge });
      values.set(sampled, begin);
    }
    if (recipe.detrend && recipe.detrend !== 'none') values = detrend(values, recipe.detrend);
    for (const spec of recipe.filters?.[group.key] || []) {
      const filter = createFilter(spec, recipe.analysisRateHz);
      for (let i = 0; i < values.length; i++) { if (!Number.isFinite(values[i])) { filter.reset();continue; }values[i] = filter.step(values[i]); }
    }
    return { key: group.key, unit: group.unit, values, nativeRatesHz: group.nativeRatesHz };
  });
  return { recordingId: recording.id, clockId: recording.clockId, startTimeMs, endTimeMs: startTimeMs + count * 1000 / recipe.analysisRateHz, sampleRateHz: recipe.analysisRateHz, channels };
}
/** Extracts an interval into N phase-aligned points. Annotation time remains in the original recording clock. */
export function annotationWindow(recording: AlignedRecording, startTimeMs: number, endTimeMs: number, count: number, edge: 'missing' | 'extend' = 'missing'): Float64Array[] {
  finite(startTimeMs, 'annotation start');finite(endTimeMs, 'annotation end');integer(count, 8, 65536, 'template samples');
  if (startTimeMs < recording.startTimeMs || endTimeMs > recording.endTimeMs + 1e-6 || endTimeMs <= startTimeMs) throw new RangeError('Annotation is outside its recording');
  const rate = count * 1000 / (endTimeMs - startTimeMs), start = (startTimeMs - recording.startTimeMs) * recording.sampleRateHz / 1000;
  return recording.channels.map(c => resampleUniform(c.values, { sourceRateHz: recording.sampleRateHz, targetRateHz: rate, startSample: start, count, edge }));
}
