import type { AnalyzerTransport } from './client.js';
import type { SignalPipelineCommand } from './signal-pipeline-session.js';
import type {
  PipelineCalibration,
  PipelineResult,
  PreparedSignalPipeline,
  SignalPipeline,
  SignalPipelineOptions,
} from './signal-pipeline-types.js';

/** Same typed handle as the portable API, one worker operation in flight, no unbounded queue. */
export async function createSignalPipelineClient(
  transport: AnalyzerTransport,
  options: SignalPipelineOptions,
  timeoutMs = 120000,
): Promise<SignalPipeline> {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300000) {
    transport.terminate();
    throw Error('Invalid pipeline timeout');
  }
  let sequence = 0,
    closed = false,
    pending:
      | {
          id: number;
          resolve(value: unknown): void;
          reject(error: Error): void;
          timer: ReturnType<typeof setTimeout>;
        }
      | undefined,
    detach = () => {};
  function stop(error: Error) {
    if (closed) return;
    closed = true;
    const job = pending;
    pending = undefined;
    if (job) {
      clearTimeout(job.timer);
      job.reject(error);
    }
    detach();
    transport.terminate();
  }
  const unlisten = transport.listen(
    (message) => {
      if (closed || pending?.id !== message.id) return;
      const job = pending;
      pending = undefined;
      clearTimeout(job.timer);
      message.error ? job.reject(Error(message.error)) : job.resolve(message.result);
    },
    () => stop(Error('Signal pipeline worker failed')),
  );
  detach = unlisten;
  if (closed) unlisten();
  function request<T>(command: SignalPipelineCommand): Promise<T> {
    if (closed) return Promise.reject(Error('Signal pipeline is closed'));
    if (pending) return Promise.reject(Error('Signal pipeline busy; await the current operation'));
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      pending = {
        id,
        resolve: (value) => resolve(value as T),
        reject,
        timer: setTimeout(
          () => stop(Error('Signal pipeline timed out; create a new handle')),
          timeoutMs,
        ),
      };
      try {
        transport.post({ id, command });
      } catch {
        stop(Error('Could not send signal pipeline data'));
      }
    });
  }
  try {
    await request({ kind: 'create', options });
  } catch (error) {
    stop(Error('Could not initialize signal pipeline'));
    throw error;
  }
  const api: SignalPipeline = {
    fit: (recordings, labels) => request<PipelineCalibration>({ kind: 'fit', recordings, labels }),
    process: (recording, options) =>
      request<PipelineResult>({ kind: 'process', recording, options }),
    push: (recording, options) => request<PipelineResult>({ kind: 'push', recording, options }),
    export: () => request<PreparedSignalPipeline>({ kind: 'export' }),
    resetStream: async () => {
      await request({ kind: 'reset' });
    },
    async read(source, onResult, options = {}) {
      const { signal, ...run } = options;
      for await (const chunk of source) {
        if (signal?.aborted) break;
        await onResult(await api.push(chunk, run));
      }
    },
    close: () => stop(Error('Signal pipeline closed')),
  };
  return api;
}
