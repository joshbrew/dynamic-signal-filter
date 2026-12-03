import { integer, positive, signalText } from '../processing/validation.js';
import type { AnalysisRecording, EventAnnotation, DetectedEvent } from './types.js';
export interface EventSimulationOptions {
  id?: string; seed?: number; durationSeconds?: number; fastRateHz?: number; slowRateHz?: number;
  eventDurationSeconds?: number; periodSeconds?: number; eventAmplitude?: number; noiseAmplitude?: number;
  testDurationScale?: number;
  waveform?: 'burst' | 'biphasic' | 'chirp';
}
export interface SimulationTruth { recordingId: string; clockId: string; startTimeMs: number; endTimeMs: number; label: 'event'; }
export interface EventSimulation { id: string; options: Required<EventSimulationOptions>; recordings: AnalysisRecording[]; truth: SimulationTruth[]; starter: EventAnnotation; }
/** Deterministic synthetic sessions. B deliberately changes cadence/phase and sampling rates; no detector receives the event schedule. */
export function simulateEvents(input: EventSimulationOptions = {}): EventSimulation {
  const options: Required<EventSimulationOptions> = { id: input.id ?? 'simulation', seed: input.seed ?? 42, durationSeconds: input.durationSeconds ?? 48, fastRateHz: input.fastRateHz ?? 256,
    slowRateHz: input.slowRateHz ?? 96, eventDurationSeconds: input.eventDurationSeconds ?? 1, periodSeconds: input.periodSeconds ?? 6,
    eventAmplitude: input.eventAmplitude ?? 1.4, noiseAmplitude: input.noiseAmplitude ?? .12, waveform: input.waveform ?? 'burst', testDurationScale: input.testDurationScale ?? 1.2 };
  signalText(options.id, 'simulation id');integer(options.seed, 0, 0xffffffff, 'seed');
  for (const [name, value] of Object.entries(options)) if (typeof value === 'number' && !Number.isFinite(value)) throw new RangeError('Invalid simulation ' + name);
  if (options.durationSeconds < 12 || options.durationSeconds > 300 || options.fastRateHz < 64 || options.fastRateHz > 2000 || options.slowRateHz < 64 || options.slowRateHz > 1000 || options.eventDurationSeconds < .25 || options.eventDurationSeconds > 4 ||
    options.periodSeconds < options.eventDurationSeconds * 2 || options.periodSeconds > options.durationSeconds / 2 || options.eventAmplitude < 0 || options.eventAmplitude > 10 || options.noiseAmplitude < 0 || options.noiseAmplitude > 2 || options.testDurationScale < .5 || options.testDurationScale > 2 || !['burst', 'biphasic', 'chirp'].includes(options.waveform)) throw new RangeError('Simulation settings outside supported range');
  const truth: SimulationTruth[] = [], recordings: AnalysisRecording[] = [];
  for (let session = 0; session < 2; session++) {
    const id = options.id + (session ? ':B' : ':A'), clockId = 'simulation:' + id, starts: number[] = [];
    const first = session ? 4.15 : 3, period = options.periodSeconds * (session ? 1.13 : 1), eventDuration = options.eventDurationSeconds * (session ? options.testDurationScale : 1);
    for (let start = first; start + eventDuration < options.durationSeconds - 1; start += period) { starts.push(start);truth.push({ recordingId: id, clockId, startTimeMs: start * 1000, endTimeMs: (start + eventDuration) * 1000, label: 'event' }); }
    const streams = [options.fastRateHz * (session ? .75 : 1), options.slowRateHz * (session ? 5 / 6 : 1)].map((sampleRateHz, channel) => {
      positive(sampleRateHz, 'simulation sample rate');const count = Math.floor(options.durationSeconds * sampleRateHz), values = new Float64Array(count), background = new Float64Array(count);
      let seed = (options.seed + session * 983 + channel * 7919) >>> 0;
      const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;return seed / 4294967296; };
      for (let i = 0; i < count; i++) {
        const t = i / sampleRateHz, phase = session * .73 + channel * .3;
        let value = .25 * Math.sin(2 * Math.PI * 1.1 * t + phase) + .1 * Math.sin(2 * Math.PI * .17 * t) + options.noiseAmplitude * (random() + random() + random() - 1.5);
        background[i] = value;
        for (const start of starts) {
          const u = (t - start - channel * .025) / eventDuration;if (u < 0 || u >= 1) continue;
          const taper = Math.sin(Math.PI * u) ** 2;
          const event = options.waveform === 'burst' ? taper * Math.sin(2 * Math.PI * 8 * u) : options.waveform === 'chirp' ? taper * Math.sin(2 * Math.PI * (3 * u + 5 * u * u)) : (Math.exp(-(((u - .35) / .09) ** 2)) - .7 * Math.exp(-(((u - .62) / .12) ** 2)));
          value += options.eventAmplitude * (session ? .9 : 1) * (channel ? .75 : 1) * event;
        }
        values[i] = value;
      }
      return { source: { targetUserId: 'synthetic', connectionId: id + ':' + channel, deviceId: channel ? 'slow-sensor' : 'fast-sensor', transport: 'simulation' }, streamId: channel ? 'slow' : 'fast', sequence: 0,
        sampleRateHz, startTimeMs: 0, clockId, channels: [{ key: 'value', unit: 'a.u.', values }, { key: 'background', unit: 'a.u.', values: background }] };
    });
    recordings.push({ id, clockId, streams, channels: { fast: { streamId: 'fast', key: 'value' }, slow: { streamId: 'slow', key: 'value' }, background: { streamId: 'fast', key: 'background' } } });
  }
  const example = truth.find(t => t.recordingId === recordings[0].id)!;
  return { id: options.id, options, recordings, truth, starter: { id: options.id + ':starter', recordingId: example.recordingId, clockId: example.clockId, startTimeMs: example.startTimeMs, endTimeMs: example.endTimeMs, label: 'event', channelKeys: ['fast', 'slow'], origin: 'starter' } };
}
/** One-to-one interval matching. Ground truth is used ONLY after prediction, never by training or scanning. */
export function evaluateEvents(predictions: readonly DetectedEvent[], truth: readonly Pick<DetectedEvent, 'recordingId' | 'clockId' | 'label' | 'startTimeMs' | 'endTimeMs'>[], minimumIou = .4) {
  if (!Number.isFinite(minimumIou) || minimumIou <= 0 || minimumIou > 1) throw new RangeError('Invalid interval overlap threshold');
  const used = new Set<number>();let truePositives = 0;
  for (const prediction of [...predictions].sort((a, b) => b.score - a.score)) {
    let best = -1, overlap = minimumIou;
    for (let i = 0; i < truth.length; i++) {
      const target = truth[i];if (used.has(i) || target.recordingId !== prediction.recordingId || target.clockId !== prediction.clockId || prediction.label !== target.label) continue;
      const intersection = Math.max(0, Math.min(target.endTimeMs, prediction.endTimeMs) - Math.max(target.startTimeMs, prediction.startTimeMs)), union = Math.max(target.endTimeMs, prediction.endTimeMs) - Math.min(target.startTimeMs, prediction.startTimeMs), iou = intersection / union;
      if (iou >= overlap) { overlap = iou;best = i; }
    }
    if (best >= 0) { truePositives++;used.add(best); }
  }
  return { truePositives, falsePositives: predictions.length - truePositives, falseNegatives: truth.length - truePositives, precision: predictions.length ? truePositives / predictions.length : 0, recall: truth.length ? truePositives / truth.length : 0 };
}
