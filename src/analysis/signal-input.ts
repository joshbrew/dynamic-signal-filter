import type { SourceIdentity } from '../core/source.js';
import { validateBlock, type Samples, type SignalBlock } from '../processing/block.js';
import { signalText } from '../processing/validation.js';
import type { AnalysisRecording } from './types.js';

/** One evenly sampled channel. Plain arrays are copied to Float64Array; typed arrays are reused. */
export interface SignalInputChannel {
  values: Samples | readonly number[];
  sampleRateHz: number;
  unit: string;
  /** Channel's first sample time on the recording clock. Defaults to the recording start. */
  startTimeMs?: number;
}

export interface SignalInputIdentity {
  /** Use different IDs for training and test recordings; keep one ID throughout a live stream. */
  id: string;
  /** Default 0. For streaming, supply the actual first sample time of each new chunk. */
  startTimeMs?: number;
  /** Default 0. Advance this with each new chunk in a live stream. */
  sequence?: number;
  /** Default 'signal-clock'. All supplied channels must already use this clock. */
  clockId?: string;
  /** Optional acquisition metadata. Default describes local app input, not a physical device. */
  source?: SourceIdentity;
}

/** Short input for one channel. The logical channel name defaults to 'signal'. */
export type SingleSignalInput = SignalInputIdentity &
  SignalInputChannel & {
    channel?: string;
    channels?: never;
  };

/** Short input for channels that share a clock but may have different sample rates. */
export type MultiSignalInput = SignalInputIdentity & {
  channels: Readonly<Record<string, SignalInputChannel>>;
  values?: never;
  sampleRateHz?: never;
  unit?: never;
  channel?: never;
};

/** Wrap arrays in the standard AnalysisRecording format. Does not resample, filter or change readings.
 * Use the full recording format for separate device clocks or existing native stream bindings.
 * @example
 * const training = createSignalRecording({ id: 'training', values, sampleRateHz: 100, unit: 'mV' });
 * @example
 * const training = createSignalRecording({ id: 'training', channels: {
 *   ppg: { values: ppg, sampleRateHz: 100, unit: 'mV' },
 *   motion: { values: acceleration, sampleRateHz: 50, unit: 'g' },
 * } });
 */
export function createSignalRecording(
  input: SingleSignalInput | MultiSignalInput,
): AnalysisRecording {
  signalText(input.id, 'recording id');
  if (input.channels !== undefined && 'values' in input) {
    throw new TypeError('Supply values for one channel or a channels map, not both');
  }
  const clockId = input.clockId ?? 'signal-clock';
  const source = input.source ?? {
    targetUserId: 'local',
    connectionId: input.id,
    deviceId: 'app-input',
    transport: 'local',
  };
  const entries: [string, SignalInputChannel][] =
    input.channels === undefined
      ? [[input.channel ?? 'signal', input as SingleSignalInput]]
      : Object.entries(input.channels);
  if (!entries.length || entries.length > 256) throw new RangeError('Supply 1..256 channels');
  const channels: AnalysisRecording['channels'] = Object.fromEntries(
    entries.map(([key]) => [key, { streamId: key, key }]),
  );
  let totalSamples = 0;
  const streams: SignalBlock[] = entries.map(([key, channel]) => {
    totalSamples += channel.values.length;
    if (totalSamples > 1_048_576) throw new RangeError('Recording sample budget exceeded');
    const values = Array.isArray(channel.values)
      ? Float64Array.from(channel.values)
      : (channel.values as Samples);
    const block: SignalBlock = {
      source: { ...source },
      streamId: key,
      clockId,
      sequence: input.sequence ?? 0,
      startTimeMs: channel.startTimeMs ?? input.startTimeMs ?? 0,
      sampleRateHz: channel.sampleRateHz,
      channels: [{ key, unit: channel.unit, values }],
    };
    validateBlock(block);
    return block;
  });
  return { id: input.id, clockId, channels, streams };
}
