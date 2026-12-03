import { simulateEvents, type EventSimulationOptions } from './simulator.js';
import { createSignalPipeline } from './signal-pipeline.js';
import { restoreDetector } from './signal-pipeline-data.js';
import type { PreparedSignalPipeline } from './signal-pipeline-types.js';
import { trainEventModel } from './model.js';
import { scanEventModel, normalizedCorrelation, type TemplateMatcher, type EventFeatureClassifier } from './scanner.js';
import { alignRecording, recordingSampleCount } from './recording.js';
import { createWebGpuEventMatcher } from './webgpu.js';
import { createOnnxEventClassifier, exportEventOnnx, type OnnxEventRuntime } from './onnx.js';
import type { AnalysisRecording, EventAnnotation, EventModel, ScanEventOptions, TrainEventOptions } from './types.js';
import { validateBlock } from '../processing/block.js';

export type AnalysisCommand =
  { kind: 'load-prepared'; prepared: PreparedSignalPipeline } |
  { kind: 'register'; recordings: AnalysisRecording[] } |
  { kind: 'simulate'; options: EventSimulationOptions } |
  { kind: 'train'; annotations: EventAnnotation[]; options: TrainEventOptions } |
  { kind: 'scan'; recordingIds: string[]; options?: ScanEventOptions; backend?: 'auto' | 'cpu' | 'webgpu' | 'onnx'; ortModuleUrl?: string } |
  { kind: 'preview'; recordingId: string; channelKeys?: string[] } | { kind: 'export-onnx' } | { kind: 'model' };

/** Worker-owned recording cache. Source arrays are registered once; training/scanning messages contain IDs and annotations. */
export function createEventAnalysisSession() {
  let recordings = new Map<string, AnalysisRecording>(), model: EventModel | undefined, closed = false;
  let gpu: TemplateMatcher | null | undefined, classifier: EventFeatureClassifier | undefined;
  async function register(incoming: AnalysisRecording[]) {
    const next = new Map(recordings);for (const recording of incoming) { for (const block of recording.streams) validateBlock(block);next.set(recording.id, recording); }
    if ([...next.values()].reduce((n, r) => n + recordingSampleCount(r), 0) > 8_388_608) throw new Error('Recording cache is full; start a new analyzer or register smaller recordings');
    recordings = next;return { recordingIds: [...recordings.keys()] };
  }
  return {
    async run(command: AnalysisCommand): Promise<unknown> {
      if (closed) throw new Error('Analyzer closed');
      if (command.kind === 'register') return register(command.recordings);
      if (command.kind === 'simulate') { const simulation = simulateEvents(command.options);await register(simulation.recordings);return simulation; }
      if (command.kind === 'load-prepared') {
        // Validate the canonical fitted state; advanced backends consume those same weights.
        const pipeline = createSignalPipeline({ prepared: command.prepared });
        try { const state = await pipeline.export();await classifier?.close?.();classifier = undefined;model = restoreDetector(state);return { loaded: model.id }; }
        finally { pipeline.close(); }
      }
      if (command.kind === 'train') {
        const next = trainEventModel([...recordings.values()], command.annotations, command.options);
        await classifier?.close?.();classifier = undefined;model = next;
        return { id: model.id, annotations: model.annotationCount, trainingRecordingIds: model.trainingRecordingIds, labels: model.classes.map(c => ({ label: c.label, background: c.background, examples: c.exampleCount, durationMs: c.durationMs, durationsMs: c.durationCandidatesMs, prototypes: c.prototypes.length })), featureCount: model.featureScale.length };
      }
      if (!model) throw new Error('Train on labeled examples first');
      if (command.kind === 'model') return model;
      if (command.kind === 'export-onnx') return exportEventOnnx(model);
      if (command.kind === 'preview') { const recording = recordings.get(command.recordingId);if (!recording) throw new Error('Recording not registered');return alignRecording(recording, { ...model.recipe, channelKeys: command.channelKeys ?? model.recipe.channelKeys }); }
      const used = new Set<string>(), backend = command.backend ?? 'auto';let gpuError: string | undefined;
      if (!['auto', 'cpu', 'webgpu', 'onnx'].includes(backend)) throw new Error('Unknown compute backend');
      if (backend === 'onnx' && !classifier) {
        if (!command.ortModuleUrl) throw new Error('Provide a local ONNX Runtime module URL; no runtime is bundled into the core');
        const runtime = await import(/* @vite-ignore */ command.ortModuleUrl) as unknown as OnnxEventRuntime & { env: { wasm: { numThreads: number } } };
        runtime.env.wasm.numThreads = 1;
        const portable = exportEventOnnx(model);classifier = await createOnnxEventClassifier(runtime, portable.bytes, portable.metadata);
      }
      const matcher: TemplateMatcher = { backend,
        async match(channels, template) {
          const work = channels.length * channels[0].length * template[0].length;
          if (backend !== 'cpu' && (backend === 'webgpu' || work >= 1_000_000 && template[0].length <= 2048)) {
            try { if (gpu === undefined) gpu = await createWebGpuEventMatcher();if (gpu) { const result = await gpu.match(channels, template);used.add('webgpu-wgsl');return result; }if (backend === 'webgpu') throw new Error('WebGPU compute is unavailable'); }
            catch (error) { if (backend === 'webgpu') throw error;gpu?.close?.();gpu = null;gpuError = 'GPU unavailable; used the CPU reference'; }
          }
          used.add('cpu-fft');return normalizedCorrelation(channels, template);
        },
      };
      const scans = [];
      for (const id of command.recordingIds) {
        const recording = recordings.get(id);if (!recording) throw new Error('Recording not registered: ' + id);
        scans.push(await scanEventModel(model, recording, { ...command.options, ...(backend === 'onnx' ? { method: 'features' } : {}) }, { templateMatcher: matcher, ...(backend === 'onnx' ? { featureClassifier: classifier } : {}) }));
      }
      return { scans, backend: backend === 'onnx' ? 'onnx-wasm' : command.options?.method === 'features' ? 'cpu-features' : [...used].join(' + '), gpuError };
    },
    async close() { closed = true;recordings.clear();model = undefined;gpu?.close?.();await classifier?.close?.(); },
  };
}
