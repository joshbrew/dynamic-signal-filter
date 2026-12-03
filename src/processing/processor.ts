import { createSource, type SourceIdentity } from '../core/source.js';
import { createFilter, type Filter, type FilterSpec } from './filters.js';
import { validateBlock, type SignalBlock } from './block.js';
import { finite, integer, signalText } from './validation.js';
export { validateBlock } from './block.js';
export type { Samples, SignalChannel, SignalBlock } from './block.js';
export interface ProcessorOptions {
  channels: Readonly<Record<string, readonly FilterSpec[]>>;
  maxStreams?: number;
  maxSamplesPerBlock?: number;
  /** Total float64 state slots across all streams (default 1,048,576, about 8 MiB). */
  maxStateSamples?: number;
  /** Timestamp deviation allowed before reset; default is half of one sample interval. */
  gapToleranceMs?: number;
}
export interface ProcessedBlock extends SignalBlock {
  processing: {
    resetReason?: 'initial' | 'sequence-gap' | 'clock-gap' | 'format-change';
    invalidSamples: number;
    /** Values made non-finite by arithmetic or Float32 overflow, separate from invalid input. */
    overflowSamples: number;
    transformedChannels: readonly string[];
  };
}
interface ChannelState { filters: Filter[]; unit: string }
interface StreamState {
  source: SourceIdentity; sequence: number; nextTimeMs: number; signature: string;
  channels: ChannelState[]; transformed: string[]; stateSamples: number;
}
function stateCost(spec: FilterSpec): number {
  switch (spec.type) {
    case 'median': return integer(spec.samples, 1, 101, 'samples') * 2;
    case 'moving-average': case 'moving-rms': return integer(spec.samples, 1, 65536, 'samples');
    case 'fir': return integer(spec.coefficients.length, 1, 4096, 'FIR taps') * 2;
    case 'butterworth-lowpass': case 'butterworth-highpass': return integer(spec.order ?? 4, 2, 12, 'order');
    case 'bandpass-range': return integer(spec.order ?? 4, 2, 12, 'order') * 2;
    case 'mains': return integer(spec.harmonics ?? 1, 1, 16, 'harmonics') * 2;
    default: return 2;
  }
}
/** Stateful per participant/connection/device/stream. Retains filter state, never historical raw blocks. */
export class SignalProcessor {
  private states = new Map<string, StreamState>();
  private options: ProcessorOptions;
  constructor(options: ProcessorOptions) {
    integer(options.maxStreams ?? 32, 1, 1024, 'maxStreams'); integer(options.maxSamplesPerBlock ?? 1_048_576, 1, 16_777_216, 'maxSamplesPerBlock');
    integer(options.maxStateSamples ?? 1_048_576, 1, 16_777_216, 'maxStateSamples');
    if (options.gapToleranceMs !== undefined && finite(options.gapToleranceMs, 'gapToleranceMs') < 0) throw new RangeError('gapToleranceMs must be nonnegative');
    if (!options.channels || typeof options.channels !== 'object') throw new TypeError('channels configuration is required');
    // Clone configuration once. Later UI mutations cannot silently change active filter state.
    this.options = structuredClone(options);
    for (const [key, specs] of Object.entries(this.options.channels)) { signalText(key, 'filter channel'); integer(specs.length, 0, 32, 'filter stages'); }
  }
  get streamCount() { return this.states.size; }
  reset() { this.states.clear(); }
  release(source: SourceIdentity, streamId: string) { this.states.delete(this.key(source, streamId)); }
  private key(source: SourceIdentity, streamId: string) { return JSON.stringify([source.targetUserId, source.connectionId, source.deviceId, source.transport, streamId]); }
  process(block: SignalBlock, options: { inPlace?: boolean } = {}): ProcessedBlock {
    validateBlock(block, this.options.maxSamplesPerBlock);
    const key = this.key(block.source, block.streamId), old = this.states.get(key);
    // Reject duplicate/out-of-order packets without corrupting state or consuming ownership.
    if (old && block.sequence <= old.sequence) throw new RangeError('Sequence must increase; reset/release before replay');
    const signature = JSON.stringify([block.sampleRateHz, block.clockId, block.channels.map(c => [c.key, c.unit, c.values.constructor.name])]);
    let reason: ProcessedBlock['processing']['resetReason'];
    if (!old) reason = 'initial';
    else if (signature !== old.signature) reason = 'format-change';
    else if (block.sequence !== old.sequence + 1) reason = 'sequence-gap';
    else if (Math.abs(block.startTimeMs - old.nextTimeMs) > (this.options.gapToleranceMs ?? 500 / block.sampleRateHz)) reason = 'clock-gap';
    let state = old;
    if (reason) {
      if (!old && this.states.size >= (this.options.maxStreams ?? 32)) throw new RangeError('Stream state limit reached; release inactive streams');
      // Compile all channels before changing active state; a bad configuration leaves it intact.
      const transformed: string[] = [];
      let stateSamples = 0;
      for (const c of block.channels) if (Object.hasOwn(this.options.channels, c.key)) for (const spec of this.options.channels[c.key]) stateSamples += stateCost(spec);
      let totalState = stateSamples;
      for (const [stateKey, existing] of this.states) if (stateKey !== key) totalState += existing.stateSamples;
      if (totalState > (this.options.maxStateSamples ?? 1_048_576)) throw new RangeError('Filter state memory budget exceeded');
      const channels = block.channels.map(c => {
        const specs = Object.hasOwn(this.options.channels, c.key) ? this.options.channels[c.key] : [];
        const filters = specs.map(spec => createFilter(spec, block.sampleRateHz));
        if (filters.length) transformed.push(c.key);
        let unit = c.unit; for (const spec of specs) if (spec.type === 'affine') unit = spec.outputUnit;
        return { filters, unit };
      });
      state = { source: createSource(block.source), sequence: -1, nextTimeMs: 0, signature, channels, transformed, stateSamples };
    }
    const active = state!;
    let invalidSamples = 0, overflowSamples = 0;
    const output = block.channels.map((channel, index) => {
      const values = options.inPlace ? channel.values : channel.values.slice();
      const { filters, unit } = active.channels[index];
      for (let i = 0; i < values.length; i++) {
        let value = values[i];
        if (!Number.isFinite(value)) { invalidSamples++; values[i] = NaN; for (const f of filters) f.reset(); continue; }
        for (const filter of filters) value = filter.step(value);
        values[i] = value;
        if (!Number.isFinite(values[i])) { overflowSamples++; values[i] = NaN; for (const f of filters) f.reset(); }
      }
      return { key: channel.key, unit, ...(channel.label === undefined ? {} : { label: channel.label }), values };
    });
    active.sequence = block.sequence; active.nextTimeMs = block.startTimeMs + output[0].values.length * 1000 / block.sampleRateHz;
    this.states.set(key, active);
    return { ...block, source: active.source, channels: output, processing: { resetReason: reason, invalidSamples, overflowSamples, transformedChannels: active.transformed.slice() } };
  }
}
