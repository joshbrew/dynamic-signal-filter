import { createEventAnalyzerClient } from './client.js';
import { createSignalPipelineClient } from './signal-pipeline-client.js';
import type { SignalPipelineOptions } from './signal-pipeline-types.js';
export { createEventAnalyzerClient } from './client.js';
export type { EventModelSummary } from './client.js';
export function createBrowserEventAnalyzer(options: { workerUrl?: string | URL; timeoutMs?: number } = {}) {
  if (options.timeoutMs !== undefined && (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1 || options.timeoutMs > 300000)) throw new RangeError('Invalid analyzer timeout');
  const worker = new Worker(options.workerUrl ?? new URL('./event-worker.js', import.meta.url), { type: 'module', name: 'health-codec-events' });
  return createEventAnalyzerClient({ post: message => worker.postMessage(message), terminate: () => worker.terminate(),
    listen(received, failed) {
      const onMessage = (event: MessageEvent) => received(event.data), onError = () => failed(new Error('Event worker failed'));
      worker.addEventListener('message', onMessage);worker.addEventListener('error', onError);worker.addEventListener('messageerror', onError);
      return () => { worker.removeEventListener('message', onMessage);worker.removeEventListener('error', onError);worker.removeEventListener('messageerror', onError); };
    },
  }, options.timeoutMs);
}

/** Same fit/process/push/read/export handle as the portable pipeline, owned by a module worker. */
export function createBrowserSignalPipeline(options: SignalPipelineOptions, workerOptions: { workerUrl?: string | URL; timeoutMs?: number } = {}) {
  const worker = new Worker(workerOptions.workerUrl ?? new URL('./signal-worker.js', import.meta.url), { type: 'module', name: 'health-codec-signal-pipeline' });
  return createSignalPipelineClient({ post: message => worker.postMessage(message), terminate: () => worker.terminate(),
    listen(received, failed) { const message = (event: MessageEvent) => received(event.data), error = () => failed(Error('Signal pipeline worker failed'));worker.addEventListener('message', message);worker.addEventListener('error', error);worker.addEventListener('messageerror', error);return () => { worker.removeEventListener('message', message);worker.removeEventListener('error', error);worker.removeEventListener('messageerror', error); }; },
  }, options, workerOptions.timeoutMs);
}
