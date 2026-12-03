import { createSource, type SourceIdentity } from '../core/source.js';
import { finite, integer, positive, signalText } from './validation.js';

export type Samples = Float32Array | Float64Array;
export interface SignalChannel { key: string; unit: string; label?: string; values: Samples }

/** One uniformly sampled channel group. Different sampling rates or clocks require separate streams. */
export interface SignalBlock {
  source: SourceIdentity;
  streamId: string;
  sequence: number;
  sampleRateHz: number;
  startTimeMs: number;
  /** Clock domain, e.g. device:boot-id or unix:host. startTimeMs is never assumed to be Unix. */
  clockId: string;
  channels: readonly SignalChannel[];
}

export function validateBlock(block: SignalBlock, maxSamples = 1_048_576): void {
  createSource(block.source);
  signalText(block.streamId, 'streamId');
  signalText(block.clockId, 'clockId');
  integer(block.sequence, 0, Number.MAX_SAFE_INTEGER, 'sequence');
  positive(block.sampleRateHz, 'sampleRateHz');
  finite(block.startTimeMs, 'startTimeMs');
  integer(block.channels.length, 1, 256, 'channel count');
  const count = block.channels[0].values.length;
  integer(count, 1, maxSamples, 'sample count');
  if (count * block.channels.length > maxSamples) throw new RangeError('Block sample budget exceeded');

  const keys = new Set<string>();
  const viewsByBuffer = new Map<ArrayBuffer, Samples | Samples[]>();
  for (const { key, unit, values } of block.channels) {
    signalText(key, 'channel key');
    signalText(unit, 'channel unit');
    if (keys.has(key)) throw new TypeError('Duplicate channel key');
    keys.add(key);
    if (!(values instanceof Float32Array || values instanceof Float64Array) || !(values.buffer instanceof ArrayBuffer) || values.length !== count) {
      throw new TypeError('Channels require equally sized, non-shared Float32/Float64 arrays');
    }

    const views = viewsByBuffer.get(values.buffer);
    if (Array.isArray(views)) views.push(values);
    else viewsByBuffer.set(values.buffer, views ? [views, values] : values);
  }

  for (const views of viewsByBuffer.values()) {
    if (!Array.isArray(views)) continue;
    views.sort((left, right) => left.byteOffset - right.byteOffset);
    for (let i = 1; i < views.length; i++) {
      const previous = views[i - 1];
      if (previous.byteOffset + previous.byteLength > views[i].byteOffset) {
        throw new TypeError('Overlapping channel views are not supported');
      }
    }
  }
  if (!Number.isFinite(block.startTimeMs + count * 1000 / block.sampleRateHz)) throw new RangeError('Block duration is not finite');
}
