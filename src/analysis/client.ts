import type { PreparedSignalPipeline } from './signal-pipeline-types.js';
import type { AnalysisRecording, EventAnnotation, EventModel, EventScan, ScanEventOptions, TrainEventOptions, AlignedRecording } from './types.js';
import type { EventSimulation, EventSimulationOptions } from './simulator.js';
import type { OnnxEventMetadata } from './onnx.js';
import type { AnalysisCommand } from './session.js';
export interface AnalyzerTransport {
  post(message: unknown): void;
  listen(received: (message: { id: number; result?: unknown; error?: string }) => void, failed: (cause: unknown) => void): () => void;
  terminate(): void;
}
export interface EventModelSummary { id: string; annotations: number; featureCount: number; trainingRecordingIds: readonly string[]; labels: { label: string; background: boolean; examples: number; durationMs: number; durationsMs: readonly number[]; prototypes: number }[]; }
/** One in-flight operation, bounded timeout and explicit close. Timeout/failure terminates the owner and rejects pending work. */
export function createEventAnalyzerClient(transport: AnalyzerTransport, timeoutMs = 120000) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300000) throw new RangeError('Invalid analyzer timeout');
  let id = 0, closed = false, pending: { id: number; resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> } | undefined;
  const stop = (error: Error) => { if (closed) return;closed = true;const job = pending;pending = undefined;if (job) { clearTimeout(job.timer);job.reject(error); }unlisten();transport.terminate(); };
  let unlisten = () => {};const detach = transport.listen(message => { if (!pending || pending.id !== message.id || closed) return;const job = pending;pending = undefined;clearTimeout(job.timer);message.error ? job.reject(new Error(message.error)) : job.resolve(message.result); }, () => stop(new Error('Analysis worker failed')));
  unlisten = detach;if (closed) detach();
  function request<T>(command: AnalysisCommand): Promise<T> {
    if (closed) return Promise.reject(new Error('Analyzer is closed'));if (pending) return Promise.reject(new Error('Analyzer busy; await the current operation'));
    return new Promise((resolve, reject) => {
      const requestId = ++id;pending = { id: requestId, resolve: value => resolve(value as T), reject, timer: setTimeout(() => stop(new Error('Analysis timed out; create a new analyzer')), timeoutMs) };
      try { transport.post({ id: requestId, command }); } catch { stop(new Error('Could not send analysis data')); }
    });
  }
  return {
    /** Hydrate optional GPU/ONNX inspection from pipeline weights without fitting twice. */
    loadPrepared: (prepared: PreparedSignalPipeline) => request<{ loaded: string }>({ kind: 'load-prepared', prepared }),
    register: (recordings: AnalysisRecording[]) => request<{ recordingIds: string[] }>({ kind: 'register', recordings }),
    simulate: (options: EventSimulationOptions = {}) => request<EventSimulation>({ kind: 'simulate', options }),
    train: (annotations: EventAnnotation[], options: TrainEventOptions) => request<EventModelSummary>({ kind: 'train', annotations, options }),
    scan: (recordingIds: string[], options: ScanEventOptions & { backend?: 'auto' | 'cpu' | 'webgpu' | 'onnx'; ortModuleUrl?: string } = {}) => request<{ scans: EventScan[]; backend: string; gpuError?: string }>({ kind: 'scan', recordingIds, options, backend: options.backend, ortModuleUrl: options.ortModuleUrl }),
    preview: (recordingId: string, channelKeys?: string[]) => request<AlignedRecording>({ kind: 'preview', recordingId, channelKeys }),
    model: () => request<EventModel>({ kind: 'model' }),
    exportOnnx: () => request<{ bytes: Uint8Array; metadata: OnnxEventMetadata }>({ kind: 'export-onnx' }),
    close: () => stop(new Error('Analyzer closed')),
  };
}
