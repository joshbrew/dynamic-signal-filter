import { Worker } from 'node:worker_threads';
import { createEventAnalyzerClient } from './client.js';
import { createSignalPipelineClient } from './signal-pipeline-client.js';
export function createNodeEventAnalyzer(options = {}) {
  if (options.timeoutMs !== undefined && (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1 || options.timeoutMs > 300000)) throw new RangeError('Invalid analyzer timeout');
  const worker = new Worker(new URL('./event-node.mjs', import.meta.url));
  return createEventAnalyzerClient({ post: value => worker.postMessage(value), terminate: () => { void worker.terminate(); },
    listen(received, failed) { worker.on('message', received);worker.on('error', failed);const exit = () => failed(new Error('Event worker exited'));worker.on('exit', exit);return () => { worker.off('message', received);worker.off('error', failed);worker.off('exit', exit); }; },
  }, options.timeoutMs);
}
export function createNodeSignalPipeline(options, workerOptions = {}) {
  const worker = new Worker(new URL('./signal-node.mjs', import.meta.url));
  return createSignalPipelineClient({ post: value => worker.postMessage(value), terminate: () => { void worker.terminate(); },
    listen(received, failed) { worker.on('message', received);worker.on('error', failed);const exit = () => failed(Error('Signal pipeline worker exited'));worker.on('exit', exit);return () => { worker.off('message', received);worker.off('error', failed);worker.off('exit', exit); }; },
  }, options, workerOptions.timeoutMs);
}
