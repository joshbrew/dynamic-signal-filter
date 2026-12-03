import { createSignalPipeline } from '../src/analysis/index.js';
import { empiricalRecording, empiricalSignals, empiricalWindow } from './empirical-ppg-data.js';
import { signalLabels, withMotionAxes, suppliedMatches } from './signal-workflow.js';
const recipe = { channelKeys: ['ppg', 'motion'], analysisRateHz: 25, lowpassHz: 8, detrend: 'constant', durationCandidatesPerLabel: 7, prototypesPerLabel: 3, resamplingEdge: 'missing' };

/** Worker owns sources and one bounded view cache. The public pipeline owns all
 * fitted state and numerical operations; display changes never retrain it.
 */
export function createEmpiricalPpgSession() {
  const recordings = new Map();let pipeline, prepared, revision = 0, scanCache, cleanupCache, busy = false;
  const invalidateViews = () => { scanCache = cleanupCache = null;revision++; };
  const summary = () => ({ labels: prepared.labels.length, calibration: prepared.cleanup?.referenceModel,
    firCalibration: { ...prepared.cleanup?.calibration.fir, model: prepared.cleanup?.firModel },
    cleanup: prepared.cleanup?.calibration, trainedRecordings: prepared.detector.trainingRecordingIds });
  return { async run(command) {
    if (busy) throw Error('Wait for the current analysis.');busy = true;
    try {
      if (command.kind === 'load') { const data = withMotionAxes(empiricalRecording(command.data, command.ppg, command.motion));recordings.set(command.data.id, data);invalidateViews();return { loaded: data.id }; }
      if (command.kind === 'reset-model') { pipeline?.close();pipeline = prepared = undefined;invalidateViews();return { reset: true }; }
      if (command.kind === 'export') { if (!pipeline) throw Error('Prepare first.');return pipeline.export(); }
      if (command.kind === 'import') { const next = createSignalPipeline({ prepared: command.prepared });pipeline?.close();pipeline = next;prepared = await pipeline.export();invalidateViews();return summary(); }
      if (command.kind === 'train') {
        const method = command.cleanup || 'fir';
        const next = createSignalPipeline({ recipe, scan: { method: command.method || 'features', threshold: command.threshold ?? .5, minMargin: 0, stepMs: 500, refractoryMs: 2000, allowConcurrentLabels: true }, cleanup: {
          signalChannel: 'ppg', method, referenceChannels: method === 'fir' ? ['a_x', 'a_y', 'a_z'] : ['motion'],
          calibrationRecordingId: command.calibrationId, reference: { contextSamples: 25, maxLagMs: 500 }, application: { contextSamples: 25, maxInterpolationMs: 10000 },
        } });
        try {
          const sources = [...recordings.values()].map(r => r.id === command.calibrationId ? empiricalWindow(r, command.calibrationThroughMs, 600000) : r);
          await next.fit(sources, signalLabels(command.annotations, ['Motion']));
          const weights = await next.export();pipeline?.close();pipeline = next;prepared = weights;invalidateViews();return summary();
        } catch (error) { next.close();throw error; }
      }
      if (command.kind !== 'analyze') throw Error('Unknown empirical worker command');
      const started = performance.now(), key = JSON.stringify([revision, command.recordingId, command.throughMs, command.method, command.threshold]);
      const scanHit = scanCache?.key === key;let scanMs = 0, cleanupMs = 0;
      if (!scanHit) {
        const recording = recordings.get(command.recordingId);if (!recording) throw Error('Load the recording first.');
        const window = empiricalWindow(recording, command.throughMs), { signal } = empiricalSignals(window), begin = performance.now();
        const result = pipeline && signal.values.length >= 800 ? await pipeline.process(window, { scan: { method: command.method, threshold: command.threshold }, receivedThroughTimeMs: command.throughMs }) : null;
        scanMs = performance.now() - begin;scanCache = { key, window, events: result?.matches || [] };cleanupCache = null;
      }
      const { window, events } = scanCache, { signal } = empiricalSignals(window);
      const manual = command.annotations.filter(e => e.recordingId === window.id && e.endTimeMs <= command.throughMs);
      const cleanupKey = JSON.stringify([key, command.mode, command.cleanup, manual.map(e => [e.recordingId, e.clockId, e.startTimeMs, e.endTimeMs, e.label, e.channelKeys])]);
      const cleanupHit = cleanupCache?.key === cleanupKey;
      if (!cleanupHit) {
        const begin = performance.now();
        const result = pipeline && command.mode !== 'tag' ? await pipeline.process(window, { mode: 'filter', cleanupMethod: command.cleanup,
          matches: [...events, ...suppliedMatches(manual, window, prepared)], receivedThroughTimeMs: command.throughMs }) : null;
        cleanupMs = performance.now() - begin;cleanupCache = { key: cleanupKey, result: result?.output || { values: Float64Array.from(signal.values), mask: new Uint8Array(signal.values.length), replacements: [] }, calibration: result?.cleanup };
      }
      const requestedStart = command.viewStartMs ?? window.streams[0].startTimeMs;
      if (!Number.isFinite(requestedStart) || requestedStart > command.throughMs) throw Error('Invalid visible range');
      const view = { ...window, streams: window.streams.filter(b => command.showAxes || b.streamId !== 'motion-axes').map(b => {
        const first = Math.max(0, Math.ceil((requestedStart - b.startTimeMs) * b.sampleRateHz / 1000 - 1e-7));
        return { ...b, startTimeMs: b.startTimeMs + first * 1000 / b.sampleRateHz, channels: b.channels.map(c => ({ ...c, values: c.values.slice(first) })) };
      }) };
      const first = Math.max(0, Math.ceil((requestedStart - signal.startTimeMs) * signal.sampleRateHz / 1000 - 1e-7)), cleaned = cleanupCache.result;
      const visibleCleaned = { ...cleaned, values: cleaned.values.slice(first), mask: cleaned.mask.slice(first), replacements: cleaned.replacements.filter(r => r.endTimeMs > requestedStart) };
      const transferBytes = view.streams.reduce((n, b) => n + b.channels.reduce((s, c) => s + c.values.byteLength, 0), 0) + visibleCleaned.values.byteLength + visibleCleaned.mask.byteLength;
      return { window: view, events, cleaned: visibleCleaned, calibrated: cleanupCache.calibration?.status === 'ready', calibration: cleanupCache.calibration, throughMs: command.throughMs,
        performance: { scanMs, cleanupMs, totalMs: performance.now() - started, scanCacheHit: scanHit, cleanupCacheHit: cleanupHit, transferBytes } };
    } finally { busy = false; }
  } };
}
