import type { createEventAnalyzerClient } from './client.js';
export function createNodeEventAnalyzer(options?: { timeoutMs?: number }): ReturnType<typeof createEventAnalyzerClient>;
export function createNodeSignalPipeline(options: import('./signal-pipeline-types.js').SignalPipelineOptions, workerOptions?: { timeoutMs?: number }): Promise<import('./signal-pipeline-types.js').SignalPipeline>;
