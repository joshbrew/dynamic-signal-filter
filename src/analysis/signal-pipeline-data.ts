import { validateBlock } from '../processing/block.js';
import type { AnalysisRecording, EventModel } from './types.js';
import type {
  PipelineSignal,
  PortableEventModel,
  PreparedSignalPipeline,
  SignalLabel,
  CanonicalPipelineLabel,
} from './signal-pipeline-types.js';

export const sampleBudget = 1_048_576;
export function pipelineLabels(
  recordings: readonly AnalysisRecording[],
  labels: readonly SignalLabel[],
  channels: readonly string[],
): CanonicalPipelineLabel[] {
  if (!labels.length || labels.length > 16384) throw Error('Supply 1..16384 explicit labels');
  const types = new Map<string, string>();
  return labels.map((a, i) => {
    if (
      !['event', 'artifact', 'background'].includes(a.type) ||
      typeof a.label !== 'string' ||
      !a.label.trim() ||
      a.label.length > 256
    )
      throw Error('Invalid label type or name');
    if (types.has(a.label) && types.get(a.label) !== a.type)
      throw Error('One label name cannot have different types');
    types.set(a.label, a.type);
    if (types.size > 256) throw Error('Pipeline class budget exceeded');
    const source = a.recordingId
      ? recordings.find((r) => r.id === a.recordingId)
      : recordings.length === 1
        ? recordings[0]
        : undefined;
    if (
      !source ||
      !Number.isFinite(a.startTimeMs) ||
      !Number.isFinite(a.endTimeMs) ||
      a.endTimeMs <= a.startTimeMs
    )
      throw Error('Label needs a matching recording and positive finite interval');
    return {
      id: 'pipeline-label-' + i,
      recordingId: source.id,
      clockId: source.clockId,
      label: a.label,
      type: a.type,
      background: a.type === 'background',
      startTimeMs: a.startTimeMs,
      endTimeMs: a.endTimeMs,
      channelKeys: [...channels],
      origin: 'human',
    };
  });
}
export function mappedBlock(
  recording: AnalysisRecording,
  block: AnalysisRecording['streams'][number],
) {
  validateBlock(block);
  const map =
    block.clockId === recording.clockId
      ? { scale: 1, offsetMs: 0 }
      : recording.clockMappings?.[block.clockId];
  if (!map || !Number.isFinite(map.scale) || map.scale <= 0 || !Number.isFinite(map.offsetMs))
    throw Error('An explicit valid clock mapping is required');
  return {
    start: block.startTimeMs * map.scale + map.offsetMs,
    rate: block.sampleRateHz / map.scale,
    scale: map.scale,
    offset: map.offsetMs,
  };
}
/** Native samples on the explicit analysis clock; no hidden resampling or gap filling. */
export function pipelineSignal(recording: AnalysisRecording, role: string): PipelineSignal {
  const binding = recording.channels[role];
  if (!binding) throw Error('Missing logical role: ' + role);
  const parts = recording.streams
    .filter((b) => b.streamId === binding.streamId && b.channels.some((c) => c.key === binding.key))
    .map((block) => ({
      block,
      channel: block.channels.find((c) => c.key === binding.key)!,
      ...mappedBlock(recording, block),
    }))
    .sort((a, b) => a.start - b.start);
  if (!parts.length) throw Error('No received samples for ' + role);
  const rate = parts[0].rate,
    start = parts[0].start,
    unit = parts[0].channel.unit;
  const identity = (p: (typeof parts)[number]) =>
    JSON.stringify([
      p.block.source.targetUserId,
      p.block.source.connectionId,
      p.block.source.deviceId,
      p.block.source.transport,
      p.block.clockId,
    ]);
  let end = start;
  for (const p of parts) {
    if (p.rate !== rate || p.channel.unit !== unit || identity(p) !== identity(parts[0]))
      throw Error('Native rate, unit or acquisition changed; use a new stream');
    if (
      p.start < end - (0.001 * 1000) / rate ||
      Math.abs(((p.start - start) * rate) / 1000 - Math.round(((p.start - start) * rate) / 1000)) >
        0.001
    )
      throw Error('Overlapping or off-grid native samples');
    end = p.start + (p.channel.values.length * 1000) / rate;
  }
  const count = Math.round(((end - start) * rate) / 1000);
  if (count < 1 || count > sampleBudget) throw Error('Native window exceeds the sample budget');
  const values = new Float64Array(count).fill(NaN);
  for (const p of parts)
    values.set(p.channel.values, Math.round(((p.start - start) * rate) / 1000));
  return {
    recordingId: recording.id,
    clockId: recording.clockId,
    channelKey: role,
    unit,
    startTimeMs: start,
    sampleRateHz: rate,
    values,
  };
}
/** Slice before any computation; copies only when ownership is requested. */
export function pipelineWindow(
  recording: AnalysisRecording,
  from = -Infinity,
  through = Infinity,
  own = false,
): AnalysisRecording {
  if (
    !recording.id ||
    !recording.clockId ||
    !Array.isArray(recording.streams) ||
    recording.streams.length > 16384
  )
    throw Error('Invalid pipeline recording');
  let total = 0;
  const streams = recording.streams.flatMap((block: AnalysisRecording['streams'][number]) => {
    const { start, rate } = mappedBlock(recording, block),
      n = block.channels[0].values.length;
    const begin = Math.max(0, Math.min(n, Math.ceil(((from - start) * rate) / 1000 - 1e-7))),
      end = Math.max(0, Math.min(n, Math.floor(((through - start) * rate) / 1000 + 1e-7) + 1));
    if (end <= begin) return [];
    total += (end - begin) * block.channels.length;
    if (total > sampleBudget) throw Error('Pipeline window sample budget exceeded');
    return [
      {
        ...block,
        source: { ...block.source },
        startTimeMs: block.startTimeMs + (begin * 1000) / block.sampleRateHz,
        channels: block.channels.map((c) => ({
          ...c,
          values: own ? c.values.slice(begin, end) : c.values.subarray(begin, end),
        })),
      },
    ];
  });
  return {
    ...recording,
    channels: structuredClone(recording.channels),
    clockMappings: structuredClone(recording.clockMappings),
    streams,
  };
}
export function portableDetector(model: EventModel): PortableEventModel {
  return {
    ...structuredClone(model),
    featureMean: Array.from(model.featureMean),
    featureScale: Array.from(model.featureScale),
    classes: model.classes.map((c) => ({
      ...c,
      featureMean: Array.from(c.featureMean),
      prototypes: c.prototypes.map((p) => ({
        count: p.count,
        channels: p.channels.map((a) => Array.from(a)),
      })),
    })),
  };
}
export function restoreDetector(value: PreparedSignalPipeline): EventModel {
  if (
    value.version !== 1 ||
    value.kind !== 'signal-pipeline' ||
    !value.detector ||
    !Array.isArray(value.detector.classes) ||
    value.detector.classes.length < 1 ||
    value.detector.classes.length > 256
  )
    throw Error('Invalid prepared signal pipeline');
  let count = 0;
  const vector = (array: number[]) => {
    if (
      !Array.isArray(array) ||
      array.length > sampleBudget ||
      (count += array.length) > 4 * sampleBudget ||
      array.some((x) => !Number.isFinite(x))
    )
      throw Error('Invalid prepared model vector or size');
    return Float64Array.from(array);
  };
  const m = value.detector;
  const model: EventModel = {
    ...structuredClone(m),
    featureMean: vector(m.featureMean),
    featureScale: vector(m.featureScale),
    classes: m.classes.map((c) => ({
      ...c,
      featureMean: vector(c.featureMean),
      prototypes: c.prototypes.map((p) => ({ count: p.count, channels: p.channels.map(vector) })),
    })),
  };
  if (
    model.version !== 1 ||
    model.featureMean.length !== model.featureScale.length ||
    model.featureScale.some((x) => x <= 0) ||
    model.classes.some(
      (c) =>
        !['event', 'artifact', 'background'].includes(value.labelTypes[c.label]) ||
        c.background !== (value.labelTypes[c.label] === 'background') ||
        c.featureMean.length !== model.featureMean.length ||
        !Number.isFinite(c.durationMs) ||
        c.durationMs <= 0 ||
        !c.durationCandidatesMs.length ||
        c.durationCandidatesMs.length > 65 ||
        c.durationCandidatesMs.some((x) => !Number.isFinite(x) || x <= 0) ||
        c.prototypes.length > 16 ||
        c.prototypes.some(
          (p) =>
            !Number.isSafeInteger(p.count) ||
            p.count < 1 ||
            p.channels.length !== model.recipe.channelKeys.length,
        ),
    )
  )
    throw Error('Invalid prepared detector dimensions or label types');
  return model;
}
